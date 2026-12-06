// @ts-check
'use strict';

const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');

const KIRO_SESSION_URI_RE = /^kiro-session:\/(remote|-?\d+)\/([^/?#]+)$/i;
const REMOTE_URI_RE = /^vscode-remote:\/\/([^/?#]+)(\/.*)?$/i;
const WSL_UNC_RE = /^(?:\\\\|\/\/)wsl(?:\.localhost|\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i;

/** @param {string} s */
function decodeSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** @param {string} p */
function cleanPosix(p) {
  const s = ('/' + String(p || '').replace(/\\/g, '/')).replace(/\/+/g, '/').replace(/\/+$/, '');
  return s || '/';
}

/**
 * Parse remote or WSL workspace URIs/paths into structured environment metadata.
 * Supports `vscode-remote://wsl+<distro>/...`, `\\wsl.localhost\<distro>\...`,
 * `\\wsl$\<distro>\...`, `vscode-remote://ssh-remote+<host>/...`, and
 * `vscode-remote://dev-container+<id>/...`.
 * @param {string} raw
 * @returns {{ env: 'wsl' | 'ssh' | 'container', envLabel: string, distro?: string, canonical: string, remotePath: string } | null}
 */
function parseRemoteWorkspace(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;

  const unc = WSL_UNC_RE.exec(s);
  if (unc) {
    const distro = decodeSafe(unc[1]).trim();
    if (!distro) return null;
    const rel = cleanPosix(unc[2] || '');
    return {
      env: 'wsl',
      envLabel: `WSL: ${distro}`,
      distro,
      canonical: `wsl://${distro.toLowerCase()}${rel}`,
      remotePath: rel,
    };
  }

  const rem = REMOTE_URI_RE.exec(s);
  if (rem) {
    const authority = decodeSafe(rem[1]);
    const remotePath = cleanPosix(decodeSafe(rem[2] || '/'));
    const plus = authority.indexOf('+');
    const kind = (plus >= 0 ? authority.slice(0, plus) : authority).toLowerCase();
    const target = (plus >= 0 ? authority.slice(plus + 1) : '').trim();

    if (kind === 'wsl' && target) {
      return {
        env: 'wsl',
        envLabel: `WSL: ${target}`,
        distro: target,
        canonical: `wsl://${target.toLowerCase()}${remotePath}`,
        remotePath,
      };
    }
    if (kind === 'ssh-remote' || kind === 'ssh' || kind === 'tunnel' || kind === 'codespaces') {
      const host = target || kind;
      return {
        env: 'ssh',
        envLabel: kind === 'ssh-remote' || kind === 'ssh' ? `SSH: ${host}` : host,
        canonical: `${kind}://${host.toLowerCase()}${remotePath}`,
        remotePath,
      };
    }
    if (kind === 'dev-container' || kind === 'attached-container' || kind === 'k8s-container') {
      return {
        env: 'container',
        envLabel: 'Container',
        canonical: `container://${(target || kind).toLowerCase()}${remotePath}`,
        remotePath,
      };
    }
    return {
      env: 'ssh',
      envLabel: kind || 'Remote',
      canonical: `${kind}://${target.toLowerCase()}${remotePath}`,
      remotePath,
    };
  }

  return null;
}

/**
 * Extract a WSL distro name from a workspace URI or UNC path, if present.
 * @param {string} raw
 * @returns {string | null}
 */
function extractWslDistro(raw) {
  const r = parseRemoteWorkspace(raw);
  return r && r.env === 'wsl' && r.distro ? r.distro : null;
}

/**
 * Default Electron user-data directory for Kiro on each OS:
 * - Windows: %APPDATA%\Kiro  (fallback ~\AppData\Roaming\Kiro)
 * - macOS:   ~/Library/Application Support/Kiro
 * - Linux:   $XDG_CONFIG_HOME/Kiro  (fallback ~/.config/Kiro)
 * @param {{ platform?: string, homedir?: string, env?: NodeJS.ProcessEnv }} [ctx]
 */
function defaultUserDataDir(ctx = {}) {
  const platform = ctx.platform || process.platform;
  const home = ctx.homedir || os.homedir();
  const env = ctx.env || process.env;
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') {
    const appData = env.APPDATA || p.join(home, 'AppData', 'Roaming');
    return p.join(appData, 'Kiro');
  }
  if (platform === 'darwin') {
    return p.join(home, 'Library', 'Application Support', 'Kiro');
  }
  const xdg = env.XDG_CONFIG_HOME && p.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : p.join(home, '.config');
  return p.join(xdg, 'Kiro');
}

/**
 * Locations of Kiro's local data. `userDataDir` is Kiro's Electron user-data
 * folder; `kiroHome` is ~/.kiro.
 * @param {{ userDataDir?: string, kiroHome?: string, platform?: string, homedir?: string, env?: NodeJS.ProcessEnv }} [overrides]
 */
function resolveKiroPaths(overrides = {}) {
  const platform = overrides.platform || process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const home = overrides.homedir || os.homedir();
  const userDataDir = overrides.userDataDir || defaultUserDataDir({ platform, homedir: home, env: overrides.env });
  const kiroHome = overrides.kiroHome || p.join(home, '.kiro');
  return {
    userDataDir,
    kiroHome,
    sessionsDir: p.join(kiroHome, 'sessions'),
    logsDir: p.join(userDataDir, 'logs'),
    globalStateDb: p.join(userDataDir, 'User', 'globalStorage', 'state.vscdb'),
    legacyDir: p.join(userDataDir, 'User', 'globalStorage', 'kiro.kiroagent'),
  };
}

/**
 * Normalize a workspace folder path, `file://` URI, `vscode-remote://` URI, or WSL UNC path.
 * Windows and macOS (default APFS) compare local paths case-insensitively; Linux and remote POSIX paths preserve case.
 * @param {string} raw
 * @param {string} [platform]
 */
function normalizeWorkspacePath(raw, platform = process.platform) {
  let s = String(raw || '').trim();
  if (!s) return '';
  const rem = parseRemoteWorkspace(s);
  if (rem) return rem.canonical;
  if (/^file:\/\//i.test(s)) {
    try {
      s = fileURLToPath(s, { windows: platform === 'win32' });
    } catch {
      const stripped = s.replace(/^file:\/\/\/?/i, platform === 'win32' ? '' : '/');
      s = decodeSafe(stripped);
      if (platform === 'win32') s = s.replace(/^\/+([a-zA-Z]:)/, '$1');
    }
  }
  if (platform === 'win32') {
    // Preserve POSIX paths recorded inside Linux/WSL/Container sessions (`/home/...` or `/workspaces/...`).
    if (s.startsWith('/') && !/^\/+[a-zA-Z]:/.test(s)) return cleanPosix(s);
    s = s.replace(/^\/+([a-zA-Z]:)/, '$1').replace(/\//g, '\\').replace(/\\+$/, '');
    if (/^[a-zA-Z]:$/.test(s)) s += '\\';
    return (s || '\\').toLowerCase();
  }
  s = s.replace(/\/+$/, '') || '/';
  return platform === 'darwin' ? s.toLowerCase() : s;
}

/**
 * Produce all comparable workspace keys for a session or open folder so that
 * `vscode-remote://wsl+Ubuntu/home/me/app`, `\\wsl.localhost\Ubuntu\home\me\app`,
 * and `/home/me/app` (from inside `WSL: Ubuntu` or SSH/Container) match reliably.
 * @param {string} raw
 * @param {string} [platform]
 * @param {string | null} [envLabel] e.g. 'WSL: Ubuntu'
 * @returns {string[]}
 */
function workspaceMatchKeys(raw, platform = process.platform, envHintLabel = null) {
  const rem = parseRemoteWorkspace(raw);
  if (rem) {
    const out = [rem.canonical];
    if (rem.remotePath && rem.remotePath !== '/') out.push(rem.remotePath);
    return out;
  }
  const norm = normalizeWorkspacePath(raw, platform);
  if (!norm) return [];
  const out = [norm];
  if (norm.startsWith('/') && typeof envHintLabel === 'string' && envHintLabel.startsWith('WSL: ')) {
    const distro = envHintLabel.slice(5).trim().toLowerCase();
    if (distro) out.unshift(`wsl://${distro}${norm}`);
  }
  return out;
}

/**
 * Extract workspace folder identifiers from `vscode.workspace.workspaceFolders`,
 * preserving remote URI schemes (`vscode-remote://...`) instead of losing them to `fsPath`.
 * @param {readonly any[] | undefined | null} workspaceFolders
 * @returns {string[]}
 */
function extractWorkspaceFolders(workspaceFolders) {
  if (!Array.isArray(workspaceFolders)) return [];
  /** @type {string[]} */
  const out = [];
  for (const f of workspaceFolders) {
    const u = f && f.uri;
    if (!u) continue;
    if (typeof u.scheme === 'string' && u.scheme && u.scheme !== 'file' && typeof u.toString === 'function') {
      const str = String(u.toString());
      if (str && !str.startsWith('[object')) {
        out.push(str);
        continue;
      }
    }
    if (typeof u.fsPath === 'string' && u.fsPath) out.push(u.fsPath);
    else if (typeof u === 'string') out.push(u);
  }
  return out;
}

/**
 * Parse Kiro's chat editor tab URI (`kiro-session:/1/<sessionId>` or `kiro-session:/remote/<sessionId>`).
 * @param {unknown} raw
 * @returns {{ sessionId: string, location: 'local' | 'remote' } | null}
 */
function parseKiroSessionTabUri(raw) {
  if (!raw) return null;
  const s = typeof raw === 'string' ? raw.trim() : typeof (/** @type {any} */ (raw).toString) === 'function' ? String((/** @type {any} */ (raw)).toString()).trim() : '';
  const m = KIRO_SESSION_URI_RE.exec(s);
  if (!m) return null;
  const id = decodeSafe(m[2]).trim();
  if (!id || id.length > 256) return null;
  return { sessionId: id, location: m[1].toLowerCase() === 'remote' ? 'remote' : 'local' };
}

/** @param {any} tab */
function tabSessionOf(tab) {
  const input = tab && tab.input;
  if (!input || typeof input !== 'object') return null;
  if ('uri' in input && input.uri) return parseKiroSessionTabUri(input.uri);
  return null;
}

/**
 * Inspect `vscode.window.tabGroups` to determine which Kiro chat session tab is
 * currently visible. Only chat tabs that are the active tab of some editor group
 * count: a chat tab hidden in the background must not steal focus from a session
 * the user is driving from the sidebar chat view.
 * @param {any} tabGroups
 * @param {string | null} [prevSessionId]
 * @returns {{ sessionId: string | null, openIds: string[] }} openIds lists visible chat tabs first
 */
function resolveActiveTabSession(tabGroups, prevSessionId = null) {
  if (!tabGroups || typeof tabGroups !== 'object') return { sessionId: null, openIds: [] };
  const activeHit = tabSessionOf(tabGroups.activeTabGroup && tabGroups.activeTabGroup.activeTab);
  const groups = Array.isArray(tabGroups.all) ? tabGroups.all : [];
  /** @type {string[]} */
  const visibleIds = [];
  /** @type {string[]} */
  const hiddenIds = [];
  for (const g of groups) {
    const gActive = tabSessionOf(g && g.activeTab);
    if (gActive && !visibleIds.includes(gActive.sessionId)) visibleIds.push(gActive.sessionId);
    const tabs = Array.isArray(g && g.tabs) ? g.tabs : [];
    for (const t of tabs) {
      const hit = tabSessionOf(t);
      if (hit && !hiddenIds.includes(hit.sessionId)) hiddenIds.push(hit.sessionId);
    }
  }
  if (activeHit && !visibleIds.includes(activeHit.sessionId)) visibleIds.unshift(activeHit.sessionId);
  const openIds = [...visibleIds, ...hiddenIds.filter((id) => !visibleIds.includes(id))];
  if (activeHit) return { sessionId: activeHit.sessionId, openIds };
  if (prevSessionId && visibleIds.includes(prevSessionId)) return { sessionId: prevSessionId, openIds };
  return { sessionId: visibleIds[0] || null, openIds };
}

/**
 * The extension's globalStorage is <userData>/User/globalStorage/<extension-id>,
 * so Kiro's user-data dir is three levels up. This keeps portable installs and
 * --user-data-dir working across Windows, macOS and Linux.
 * @param {string} globalStoragePath
 * @param {string} [platform]
 */
function userDataDirFromGlobalStorage(globalStoragePath, platform) {
  const isWin = platform ? platform === 'win32' : process.platform === 'win32' && !String(globalStoragePath).startsWith('/');
  return (isWin ? path.win32 : path.posix).resolve(globalStoragePath, '..', '..', '..');
}

module.exports = {
  resolveKiroPaths,
  defaultUserDataDir,
  parseRemoteWorkspace,
  extractWslDistro,
  normalizeWorkspacePath,
  workspaceMatchKeys,
  extractWorkspaceFolders,
  parseKiroSessionTabUri,
  resolveActiveTabSession,
  userDataDirFromGlobalStorage,
};
