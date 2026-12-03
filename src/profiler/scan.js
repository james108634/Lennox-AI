import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const CONFIG_DIR = path.join(ROOT_DIR, 'config');
const LENNOX_CONFIG_PATH = path.join(CONFIG_DIR, 'lennox.json');

async function run(cmd, args = [], timeout = 5000) {
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout });
    return stdout.trim();
  } catch {
    return null;
  }
}

async function readExistingConfig() {
  try {
    const raw = await fs.readFile(LENNOX_CONFIG_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function parseOsRelease() {
  try {
    const raw = await fs.readFile('/etc/os-release', 'utf8');
    const info = {};
    for (const line of raw.split('\n')) {
      const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (match) {
        info[match[1]] = match[2].replace(/^"|"$/g, '');
      }
    }
    return {
      id: info.ID || 'unknown',
      idLike: (info.ID_LIKE || '').split(/\s+/).filter(Boolean),
      name: info.NAME || 'Linux',
      prettyName: info.PRETTY_NAME || 'Linux',
      version: info.VERSION_ID || 'unknown',
      codename: info.VERSION_CODENAME || ''
    };
  } catch {
    return {
      id: 'unknown',
      idLike: [],
      name: 'Linux',
      prettyName: os.type(),
      version: os.release(),
      codename: ''
    };
  }
}

function resolveDistroAdapter(osInfo) {
  const tags = [osInfo.id, ...osInfo.idLike].map((t) => t.toLowerCase());

  if (tags.some((t) => ['debian', 'ubuntu', 'linuxmint', 'pop'].includes(t))) {
    return {
      family: 'debian',
      pkgManager: 'apt',
      pkgQuery: 'dpkg',
      firewall: 'ufw',
      serviceManager: 'systemd'
    };
  }
  if (tags.some((t) => ['fedora', 'rhel', 'centos', 'rocky', 'almalinux'].includes(t))) {
    return {
      family: 'redhat',
      pkgManager: 'dnf',
      pkgQuery: 'rpm',
      firewall: 'firewalld',
      serviceManager: 'systemd'
    };
  }
  if (tags.some((t) => ['arch', 'manjaro', 'endeavouros'].includes(t))) {
    return {
      family: 'arch',
      pkgManager: 'pacman',
      pkgQuery: 'pacman',
      firewall: 'ufw',
      serviceManager: 'systemd'
    };
  }
  if (tags.some((t) => ['suse', 'opensuse', 'opensuse-tumbleweed', 'opensuse-leap'].includes(t))) {
    return {
      family: 'suse',
      pkgManager: 'zypper',
      pkgQuery: 'rpm',
      firewall: 'firewalld',
      serviceManager: 'systemd'
    };
  }

  return {
    family: 'generic-linux',
    pkgManager: 'unknown',
    pkgQuery: 'unknown',
    firewall: 'unknown',
    serviceManager: 'systemd'
  };
}

async function getHardware() {
  const cpus = os.cpus();
  const totalRamGB = Number((os.totalmem() / 1024 ** 3).toFixed(2));
  const freeRamGB = Number((os.freemem() / 1024 ** 3).toFixed(2));

  const lspciOut = (await run('lspci')) || '';
  const lspciLines = lspciOut.split('\n').filter(Boolean);

  const gpus = lspciLines
    .filter((l) => /VGA|3D|Display/i.test(l))
    .map((l) => l.replace(/^[0-9a-f:.]+\s+/, ''));

  const networkControllers = lspciLines
    .filter((l) => /Network|Wireless|Ethernet/i.test(l))
    .map((l) => l.replace(/^[0-9a-f:.]+\s+/, ''));

  const dfOut = await run('df', [
    '-h',
    '--output=source,size,used,avail,pcent,target',
    '-x', 'tmpfs',
    '-x', 'devtmpfs',
    '-x', 'squashfs'
  ]);

  const disks = dfOut
    ? dfOut
        .split('\n')
        .slice(1)
        .map((line) => {
          const [source, size, used, avail, usePercent, mount] = line.trim().split(/\s+/);
          return { source, size, used, avail, usePercent, mount };
        })
        .filter((d) => d.mount)
    : [];

  return {
    arch: os.arch(),
    kernel: os.release(),
    cpuModel: cpus[0]?.model?.trim() || 'Unknown CPU',
    cpuCores: cpus.length,
    totalRamGB,
    freeRamGB,
    gpus,
    networkControllers,
    disks
  };
}

async function getEnvironmentStatus() {
  const desktop = process.env.XDG_CURRENT_DESKTOP || 'headless/unknown';
  const sessionType = process.env.XDG_SESSION_TYPE || 'unknown';

  const pwPath = await run('which', ['pw-record']);
  const audioServer = pwPath ? 'PipeWire' : 'ALSA/PulseAudio';

  const nmOut = await run('nmcli', ['-t', '-f', 'DEVICE,TYPE,STATE,CONNECTION', 'device']);
  const networkDevices = nmOut
    ? nmOut.split('\n').filter(Boolean).map((line) => {
        const [device, type, state, connection] = line.split(':');
        return { device, type, state, connection: connection || null };
      })
    : [];

  const failedSys = await run('systemctl', ['--failed', '--no-legend', '--plain']);
  const failedUnits = failedSys
    ? failedSys.split('\n').filter(Boolean).map((l) => l.trim().split(/\s+/)[0])
    : [];

  const pkexecPath = await run('which', ['pkexec']);

  return {
    desktop,
    sessionType,
    audioServer,
    polkitAvailable: Boolean(pkexecPath),
    networkDevices,
    failedSystemdUnits: failedUnits
  };
}

async function probeOllama(baseUrl = 'http://127.0.0.1:11434') {
  try {
    const res = await fetch(`${baseUrl}/api/tags`, {
      signal: AbortSignal.timeout(3000)
    });
    if (!res.ok) return { running: false, baseUrl, models: [] };
    const data = await res.json();
    return {
      running: true,
      baseUrl,
      models: (data.models || []).map((m) => ({
        name: m.name,
        sizeGB: Number(((m.size || 0) / 1024 ** 3).toFixed(2))
      }))
    };
  } catch {
    return { running: false, baseUrl, models: [] };
  }
}

async function ensureDefaultConfig(ollamaInfo) {
  try {
    await fs.access(LENNOX_CONFIG_PATH);
    return;
  } catch {
    const modelNames = ollamaInfo.models.map((m) => m.name);
    const preferredChat =
      modelNames.find((n) => n.startsWith('qwen2.5:')) ||
      modelNames.find((n) => n.startsWith('qwen')) ||
      modelNames[0] ||
      'qwen2.5:1.5b';

    const preferredCode =
      modelNames.find((n) => n.includes('coder')) || 'qwen2.5-coder:7b';

    const defaults = {
      name: 'Lennox',
      domain: 'thefortress.tech',
      ollamaUrl: ollamaInfo.baseUrl || 'http://127.0.0.1:11434',
      models: {
        chat: preferredChat,
        code: preferredCode
      },
      cloudFallback: false,
      auditLogPath: 'logs/audit.jsonl'
    };

    await fs.writeFile(LENNOX_CONFIG_PATH, JSON.stringify(defaults, null, 2) + '\n');
  }
}

export async function runSystemScan() {
  const existingConfig = await readExistingConfig();
  const ollamaBaseUrl = existingConfig?.ollamaUrl || 'http://127.0.0.1:11434';

  const [osInfo, hardware, environment, ollama] = await Promise.all([
    parseOsRelease(),
    getHardware(),
    getEnvironmentStatus(),
    probeOllama(ollamaBaseUrl)
  ]);

  const adapter = resolveDistroAdapter(osInfo);

  const profile = {
    scannedAt: new Date().toISOString(),
    hostname: os.hostname(),
    user: os.userInfo().username,
    domain: existingConfig?.domain || 'thefortress.tech',
    os: osInfo,
    adapter,
    hardware,
    environment,
    ollama
  };

  await fs.mkdir(CONFIG_DIR, { recursive: true });
  const profilePath = path.join(CONFIG_DIR, 'system-profile.json');
  await fs.writeFile(profilePath, JSON.stringify(profile, null, 2) + '\n');
  await ensureDefaultConfig(ollama);

  return profile;
}

if (process.argv[1] === __filename) {
  const profile = await runSystemScan();
  console.log('\n=== LENNOX PRE-FLIGHT SYSTEM PROFILE ===');
  console.log(`OS:         ${profile.os.prettyName} (Kernel ${profile.hardware.kernel})`);
  console.log(`Adapter:    ${profile.adapter.family} | pkg=${profile.adapter.pkgManager} | fw=${profile.adapter.firewall}`);
  console.log(`Desktop:    ${profile.environment.desktop} (${profile.environment.sessionType}) | Audio: ${profile.environment.audioServer}`);
  console.log(`Hardware:   ${profile.hardware.cpuModel} (${profile.hardware.cpuCores} cores) | ${profile.hardware.totalRamGB} GB RAM`);
  console.log(`GPU(s):     ${profile.hardware.gpus.join(' ; ') || 'None detected'}`);
  console.log(`Polkit:     ${profile.environment.polkitAvailable ? 'Ready (/usr/bin/pkexec)' : 'Missing'}`);
  console.log(`Failed Svc: ${profile.environment.failedSystemdUnits.length ? profile.environment.failedSystemdUnits.join(', ') : 'None (healthy)'}`);
  console.log(`Ollama:     ${profile.ollama.running ? `Online (${profile.ollama.models.map((m) => m.name).join(', ') || 'no models'})` : 'Offline'}`);
  console.log(`\nSaved to:   config/system-profile.json\n`);
}
