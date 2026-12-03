import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logAudit } from './audit.js';

const SCREENSHOT_HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'portal_screenshot.py');
const execFileAsync = promisify(execFile);
const SAFE_TOKEN = /^[a-zA-Z0-9@._+-]+$/;

function sanitizeToken(val, label) {
  if (typeof val !== 'string' || !SAFE_TOKEN.test(val.trim())) {
    throw new Error(`Invalid ${label}: "${val}"`);
  }
  return val.trim();
}

async function execSafe(cmd, args = [], timeout = 15000) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout,
      maxBuffer: 1024 * 512
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    return {
      ok: false,
      stdout: (err.stdout || '').trim(),
      stderr: (err.stderr || err.message || '').trim(),
      code: err.code
    };
  }
}

function parseLspciDrivers(raw) {
  const blocks = raw.split(/\n(?=[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]\s)/i);
  const interesting = /VGA|3D|Display|Network|Wireless|Ethernet|Audio|Bluetooth|NVMe|SATA/i;
  const results = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const header = lines[0].replace(/^[0-9a-f:.]+\s+/i, '');
    if (!interesting.test(header) || /Host Bridge|Dummy/i.test(header)) continue;

    let label = 'Device';
    if (/VGA|3D|Display/i.test(header)) label = 'GPU';
    else if (/Wireless|Network/i.test(header)) label = 'Wi-Fi';
    else if (/Ethernet/i.test(header)) label = 'Ethernet';
    else if (/Audio/i.test(header)) label = 'Audio';
    else if (/NVMe|SATA/i.test(header)) label = 'Storage';
    else if (/Bluetooth/i.test(header)) label = 'Bluetooth';

    const cleanName = header
      .replace(/^[^:]+:\s*/, '')
      .replace(/Advanced Micro Devices, Inc\.\s*(\[AMD(?:\/ATI)?\]\s*)?/i, 'AMD ')
      .replace(/Realtek Semiconductor Co\., Ltd\.\s*/i, 'Realtek ')
      .replace(/Intel Corporation\s*/i, 'Intel ')
      .replace(/\s*\(rev [^)]+\)/i, '')
      .slice(0, 48)
      .trim();

    const driverLine = lines.find((l) => l.startsWith('Kernel driver in use:'));
    const driver = driverLine ? driverLine.replace('Kernel driver in use:', '').trim() : 'MISSING';
    results.push(`${label}: ${cleanName} [${driver}]`);
  }
  return results;
}

function getPackageCommands(adapter, pkgName) {
  const pkgManager = adapter?.pkgManager || 'apt';
  switch (pkgManager) {
    case 'apt':
      return { search: ['apt-cache', ['search', pkgName]], install: ['apt-get', ['install', '-y', pkgName]] };
    case 'dnf':
      return { search: ['dnf', ['search', pkgName]], install: ['dnf', ['install', '-y', pkgName]] };
    case 'pacman':
      return { search: ['pacman', ['-Ss', pkgName]], install: ['pacman', ['-S', '--noconfirm', pkgName]] };
    case 'zypper':
      return { search: ['zypper', ['search', pkgName]], install: ['zypper', ['install', '-y', pkgName]] };
    default:
      throw new Error(`Unsupported package manager: ${pkgManager}`);
  }
}

export async function executeTool(name, rawArgs, { profile = {}, askApproval, announce = () => {} }) {
  const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : (rawArgs || {});

  if (name === 'open_url') {
    let target = String(args.url || '').trim();
    if (!target) throw new Error('No URL or site provided.');
    if (!/^https?:\/\//i.test(target)) {
      target = 'https://' + target;
    }
    const parsed = new URL(target);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('Only http and https URLs are allowed.');
    }
    const res = await execSafe('xdg-open', [parsed.toString()], 8000);
    await logAudit({
      tool: name,
      tier: 2,
      command: `xdg-open ${parsed.toString()}`,
      status: res.ok ? 'executed' : 'failed',
      error: res.ok ? undefined : res.stderr
    });
    if (!res.ok) {
      return `Unable to open ${parsed.toString()}: ${res.stderr || 'xdg-open failed'}`;
    }
    return `Opened ${parsed.toString()} in your default browser.`;
  }

  if (name === 'get_system_status') {
    const [df, failed] = await Promise.all([
      execSafe('df', ['-h', '--output=target,size,used,avail,pcent', '/']),
      execSafe('systemctl', ['--failed', '--no-legend', '--plain'])
    ]);

    const rootDisk = (df.stdout.split('\n')[1] || '').trim().replace(/\s+/g, ' ');
    const failedList = failed.stdout
      ? failed.stdout.split('\n').map((l) => l.trim().split(/\s+/)[0]).join(', ')
      : 'None';

    await logAudit({ tool: name, tier: 1, status: 'executed' });
    return [
      `Uptime: ${Math.round(os.uptime() / 60)} min | Load: ${os.loadavg().map((n) => n.toFixed(2)).join(', ')}`,
      `RAM: ${(os.freemem() / 1024 ** 3).toFixed(2)} GB free / ${(os.totalmem() / 1024 ** 3).toFixed(2)} GB total`,
      `Root Disk (/): ${rootDisk || 'unavailable'}`,
      `Failed systemd units: ${failedList}`
    ].join('\n');
  }

  if (name === 'check_drivers_hardware') {
    const [lspci, dkms, btCheck] = await Promise.all([
      execSafe('lspci', ['-k']),
      execSafe('dkms', ['status']),
      execSafe('lsmod')
    ]);

    const devices = parseLspciDrivers(lspci.stdout || '');
    const missing = devices.filter((d) => d.includes('[MISSING]'));
    const hasBtModule = /\bbtusb\b/.test(btCheck.stdout || '');
    const family = profile?.adapter?.family || 'debian';
    const pkgManager = profile?.adapter?.pkgManager || 'apt';
    const driverSource =
      family === 'debian'
        ? 'Ubuntu kernel / linux-firmware / ubuntu-drivers (apt)'
        : `${family} kernel / ${pkgManager}`;

    await logAudit({ tool: name, tier: 1, status: 'executed' });
    return [
      `Kernel: ${os.release()} | Driver source: ${driverSource}`,
      `Hardware & active kernel drivers:`,
      ...(devices.length ? devices : ['(Unable to read lspci -k)']),
      `Bluetooth USB kernel module (btusb): ${hasBtModule ? 'loaded' : 'not loaded'}`,
      `DKMS third-party modules: ${dkms.stdout || 'None (using mainline kernel drivers)'}`,
      `Unclaimed devices (missing driver): ${missing.length}`
    ].join('\n');
  }

  if (name === 'check_service_logs') {
    const service = sanitizeToken(args.service, 'service name');
    const [state, logs] = await Promise.all([
      execSafe('systemctl', ['show', service, '-p', 'ActiveState,SubState,Result']),
      execSafe('journalctl', ['-u', service, '-n', '8', '--no-pager', '--output=cat'])
    ]);

    const compactLogs = (logs.stdout || logs.stderr || 'No recent log entries.')
      .split('\n')
      .map((l) => l.slice(0, 140))
      .join('\n');

    await logAudit({ tool: name, tier: 1, service, status: 'executed' });
    return `Service: ${service}\n${state.stdout}\nRecent logs:\n${compactLogs}`;
  }

  if (name === 'check_network_wifi') {
    const [dev, wifi, errs] = await Promise.all([
      execSafe('nmcli', ['-t', '-f', 'DEVICE,TYPE,STATE,CONNECTION', 'device', 'status']),
      execSafe('nmcli', ['-t', '-f', 'IN-USE,SSID,SIGNAL,SECURITY', 'device', 'wifi', 'list']),
      execSafe('journalctl', ['-u', 'NetworkManager', '-p', 'warning..emerg', '-n', '5', '--no-pager', '--output=cat'])
    ]);

    const devices = (dev.stdout || '')
      .split('\n')
      .filter((l) => l && !l.startsWith('lo:') && !l.includes(':unmanaged:'))
      .slice(0, 5)
      .join('\n');

    const activeWifi = (wifi.stdout || '')
      .split('\n')
      .filter((l) => l.startsWith('*:'))
      .map((l) => {
        const [, ssid, signal, sec] = l.split(':');
        return `Connected SSID: ${ssid} | Signal: ${signal}% | Security: ${sec}`;
      })
      .join('\n');

    const recentErrs = (errs.stdout || '')
      .split('\n')
      .filter(Boolean)
      .map((l) => l.slice(0, 140))
      .join('\n');

    await logAudit({ tool: name, tier: 1, status: 'executed' });
    return [
      `Devices:\n${devices || 'None active'}`,
      activeWifi || 'Wi-Fi: Not connected',
      `Recent NetworkManager warnings/errors:\n${recentErrs || 'None'}`
    ].join('\n');
  }

  if (name === 'search_packages') {
    const query = sanitizeToken(args.query, 'package query');
    const [cmd, cmdArgs] = getPackageCommands(profile?.adapter, query).search;
    const res = await execSafe(cmd, cmdArgs);
    const lines = (res.stdout || res.stderr).split('\n').slice(0, 8).join('\n');

    await logAudit({ tool: name, tier: 1, command: `${cmd} ${cmdArgs.join(' ')}`, status: 'executed' });
    return lines || 'No matching packages found.';
  }

  if (name === 'flush_dns_cache') {
    announce('[Tier 2 - Safe Fix] Flushing local DNS cache via resolvectl flush-caches...');
    const res = await execSafe('resolvectl', ['flush-caches']);
    await logAudit({ tool: name, tier: 2, command: 'resolvectl flush-caches', status: res.ok ? 'executed' : 'failed' });
    return res.ok ? 'Local DNS cache flushed successfully.' : `Failed to flush DNS cache: ${res.stderr}`;
  }

  if (name === 'restart_service') {
    const service = sanitizeToken(args.service, 'service name');
    const cmdArgs = ['systemctl', 'restart', service];
    const displayCmd = `pkexec ${cmdArgs.join(' ')}`;

    const approved = await askApproval({
      tier: 3,
      tool: name,
      command: displayCmd,
      reason: `Restart system service "${service}"`
    });

    if (!approved) {
      await logAudit({ tool: name, tier: 3, command: displayCmd, status: 'denied_by_user' });
      return `Action cancelled by user. Did NOT run: ${displayCmd}`;
    }

    const res = await execSafe('pkexec', cmdArgs, 60000);
    await logAudit({
      tool: name,
      tier: 3,
      command: displayCmd,
      status: res.ok ? 'executed' : 'failed',
      error: res.ok ? undefined : res.stderr
    });

    return res.ok
      ? `Successfully restarted ${service} via Polkit.`
      : `Failed to restart ${service}: ${res.stderr || 'Authentication cancelled or error occurred.'}`;
  }

  if (name === 'install_package') {
    const pkg = sanitizeToken(args.package_name, 'package name');
    const [pkgCmd, pkgArgs] = getPackageCommands(profile?.adapter, pkg).install;
    const cmdArgs = [pkgCmd, ...pkgArgs];
    const displayCmd = `pkexec ${cmdArgs.join(' ')}`;

    const approved = await askApproval({
      tier: 3,
      tool: name,
      command: displayCmd,
      reason: `Install package "${pkg}" using ${profile?.adapter?.pkgManager || 'apt'}`
    });

    if (!approved) {
      await logAudit({ tool: name, tier: 3, command: displayCmd, status: 'denied_by_user' });
      return `Action cancelled by user. Did NOT run: ${displayCmd}`;
    }

    const res = await execSafe('pkexec', cmdArgs, 120000);
    await logAudit({
      tool: name,
      tier: 3,
      command: displayCmd,
      status: res.ok ? 'executed' : 'failed',
      error: res.ok ? undefined : res.stderr
    });

    return res.ok
      ? `Successfully installed ${pkg}.`
      : `Failed to install ${pkg}: ${res.stderr}`;
  }

  if (name === 'take_screenshot') {
    const interactive = Boolean(args.interactive);
    const helperArgs = interactive ? [SCREENSHOT_HELPER, '--interactive'] : [SCREENSHOT_HELPER];
    announce(interactive
      ? '[Tier 2 - Portal] Opening Ubuntu Wayland screenshot picker...'
      : '[Tier 2 - Portal] Requesting screen capture via XDG Desktop Portal...');

    const res = await execSafe('/usr/bin/python3', helperArgs, 35000);
    let parsed = null;
    try { parsed = JSON.parse(res.stdout); } catch {}

    if (parsed && parsed.ok) {
      await logAudit({ tool: name, tier: 2, command: 'xdg-desktop-portal Screenshot', status: 'executed' });
      return `Screenshot saved via XDG Desktop Portal (Wayland):\n${parsed.path}`;
    }

    const errMsg = parsed?.error || res.stderr || 'Unknown screenshot portal error';
    await logAudit({ tool: name, tier: 2, command: 'xdg-desktop-portal Screenshot', status: 'failed', error: errMsg });
    return `Screenshot not captured: ${errMsg}`;
  }

  throw new Error(`Unknown tool requested: ${name}`);
}
