const WRITING_STARTERS = /^\s*(draft|write|rewrite|summarize|summarise|compose|explain|what is|who is|tell me about)\b/i;
const CODING_HINTS = /\b(javascript|node\.?js|python|bash|powershell|sql|regex|function|class|component|bug|stack trace|error|code|git|docker|nginx|soroban|stellar)\b/i;
const IGNORE_TARGETS = new Set([
  'my', 'the', 'a', 'an', 'this', 'that', 'it', 'our', 'all', 'of',
  'computer', 'machine', 'system', 'laptop', 'pc', 'ubuntu', 'linux'
]);

const SERVICE_ALIASES = {
  bluetooth: 'bluetooth',
  networkmanager: 'NetworkManager',
  wifi: 'NetworkManager',
  network: 'NetworkManager',
  internet: 'NetworkManager',
  nginx: 'nginx',
  docker: 'docker',
  ollama: 'ollama',
  ssh: 'ssh',
  printer: 'cups',
  printing: 'cups',
  cups: 'cups',
  firewall: 'ufw'
};

function normalizeSpokenLinux(text) {
  return String(text || '')
    .trim()
    .replace(/\bblue\s+tooth\b/gi, 'bluetooth')
    .replace(/\bnetwork\s+manager\b/gi, 'NetworkManager')
    .replace(/\bwi[\s-]+fi\b/gi, 'wifi')
    .replace(/\bengine\s*x\b/gi, 'nginx')
    .replace(/\bsystem\s+d\b/gi, 'systemd')
    .replace(/\bpipe\s+wire\b/gi, 'pipewire')
    .replace(/\bo\s*llama\b/gi, 'ollama');
}

function resolveServiceName(raw) {
  const key = raw.toLowerCase();
  return SERVICE_ALIASES[key] || raw;
}

export function planActions(text) {
  const clean = normalizeSpokenLinux(text);
  const actions = [];

  // Tier 2: Open website or web search in default browser
  const urlSearchMatch = clean.match(/\b(?:search(?: google)? for|google)\s+(.+)$/i);
  if (urlSearchMatch && !/\b(status|driver|wifi|wi-fi|bluetooth|screenshot|service|log|package|packages)\b/i.test(clean)) {
    const query = urlSearchMatch[1].replace(/[.?!]+$/, '').trim();
    if (query) {
      actions.push({
        name: 'open_url',
        args: { url: `https://www.google.com/search?q=${encodeURIComponent(query)}` }
      });
    }
  }

  const openMatch = clean.match(/\b(?:open|launch|go to|visit)\s+(?:the\s+)?([a-z0-9.-]+(?:\.[a-z]{2,})?(?:\/\S*)?)\b/i);
  if (openMatch && actions.length === 0) {
    const rawSite = openMatch[1].toLowerCase().replace(/[.?!]+$/, '');
    const shortcuts = {
      google: 'https://www.google.com',
      youtube: 'https://www.youtube.com',
      github: 'https://github.com',
      gmail: 'https://mail.google.com',
      ubuntu: 'https://ubuntu.com',
      canonical: 'https://canonical.com'
    };
    if (shortcuts[rawSite]) {
      actions.push({ name: 'open_url', args: { url: shortcuts[rawSite] } });
    } else if (/^[a-z0-9-]+\.[a-z]{2,}(?:\/\S*)?$/i.test(rawSite)) {
      actions.push({ name: 'open_url', args: { url: `https://${rawSite}` } });
    }
  }

  const looksLikeWriting = WRITING_STARTERS.test(clean);
  const explicitLocalCheck = /\b(check|diagnose|inspect|restart|restore|reset|reload|flush|system status|my wifi|my network|my drivers|my hardware|my status|screenshot|screen shot)\b/i.test(clean);
  if (looksLikeWriting && !explicitLocalCheck && actions.length === 0) {
    return { route: CODING_HINTS.test(clean) ? 'coding' : 'general', actions: [] };
  }

  // Tier 3: Restart / restore / reset a systemd service
  const restartMatch = clean.match(
    /\b(?:restart|restore|reset|reload)\s+(?:the\s+|my\s+)?([a-zA-Z0-9@._-]+?)(?:\s+service|\s+daemon|\s+connection)?(?:[.!?,\s]|$)/i
  );
  if (restartMatch) {
    const svc = restartMatch[1].toLowerCase();
    if (!IGNORE_TARGETS.has(svc)) {
      actions.push({ name: 'restart_service', args: { service: resolveServiceName(restartMatch[1]) } });
    }
  }

  // Tier 3: Install a package
  const installMatch = clean.match(
    /\binstall\s+(?:the\s+|my\s+)?(?:package\s+)?([a-zA-Z0-9._+-]+)(?:[.!?,\s]|$)/i
  );
  if (installMatch && !/\b(?:restart|restore|reset|reload)\b/i.test(clean)) {
    const pkg = installMatch[1].toLowerCase();
    if (!IGNORE_TARGETS.has(pkg)) {
      actions.push({ name: 'install_package', args: { package_name: installMatch[1] } });
    }
  }

  // Tier 2: Flush local DNS cache
  if (/\bflush\b.*\bdns\b|\bdns\b.*\bflush\b/i.test(clean)) {
    actions.push({ name: 'flush_dns_cache', args: {} });
  }

  // Tier 2: Native Wayland screenshot via XDG Desktop Portal
  if (/\b(screenshot|screen\s*shot|screen\s*cap|capture\s+(?:this|the|my)\s+(?:window|screen|desktop))\b/i.test(clean)) {
    const interactive = /\b(window|area|selection|region|choose|pick)\b/i.test(clean);
    actions.push({ name: 'take_screenshot', args: { interactive } });
  }

  // Tier 1: Hardware & Drivers check
  if (/\b(drivers?|hardware|gpu|graphics card|kernel modules?|device drivers?|pci|specs)\b/i.test(clean)) {
    actions.push({ name: 'check_drivers_hardware', args: {} });
  }

  // Tier 1: Search packages
  const searchMatch = clean.match(
    /\bsearch\s+(?:for\s+)?(?:packages?\s+)?([a-zA-Z0-9._+-]+)(?:[.!?,\s]|$)/i
  );
  if (searchMatch && /\b(package|packages|apt|dnf|pacman|software)\b/i.test(clean)) {
    const query = searchMatch[1].toLowerCase();
    if (!IGNORE_TARGETS.has(query)) {
      actions.push({ name: 'search_packages', args: { query: searchMatch[1] } });
    }
  }

  // Tier 1: Inspect specific service logs
  const logMatch =
    clean.match(/\b(?:logs?|status)\s+(?:for|of)\s+(?:the\s+|my\s+)?([a-zA-Z0-9@._-]+?)(?:\s+service|\s+daemon)?(?:[.!?,\s]|$)/i) ||
    clean.match(/\bwhy\s+(?:did|is)\s+(?:the\s+|my\s+)?([a-zA-Z0-9@._-]+?)\s+(?:fail|failing|crash|crashing|down|stopped)\b/i);
  if (logMatch) {
    const svc = logMatch[1].toLowerCase();
    if (!IGNORE_TARGETS.has(svc)) {
      actions.push({ name: 'check_service_logs', args: { service: resolveServiceName(logMatch[1]) } });
    }
  }

  // Tier 1: System health / status
  if (/\b(system status|system health|my status|check (?:my )?status|health check|system check|how(?:'s| is) my (?:system|computer|laptop|pc|ubuntu)|disk|storage|memory|ram|uptime|failed units|failed services|check my system)\b/i.test(clean)) {
    actions.push({ name: 'get_system_status', args: {} });
  }

  // Tier 1: Wi-Fi / Network diagnostics
  const isRestartingNet = actions.some((a) => a.name === 'restart_service' && a.args.service === 'NetworkManager');
  if (!isRestartingNet && /\b(wifi|network|internet|ethernet|connection|dropping)\b/i.test(clean)) {
    actions.push({ name: 'check_network_wifi', args: {} });
  }

  if (actions.length > 0) {
    return { route: 'system', actions };
  }

  return {
    route: CODING_HINTS.test(clean) ? 'coding' : 'general',
    actions: []
  };
}
