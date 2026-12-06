// @ts-check
'use strict';

const fsp = require('fs/promises');
const path = require('path');
const { parseSession, PARSER_VERSION } = require('./sessionParser');
const { findLogFiles, readNewLines, parseAttemptLine, parseUsageLimitsLine, readdirSafe } = require('./logParser');
const { parseLegacy, legacySignature } = require('./legacyParser');
const { readUsageState, readRecentWslDistros, fromUsageState, fromUsageLimitsOutput, mergeQuota } = require('./quota');
const { extractWslDistro } = require('./paths');

const LOG_LIST_TTL_MS = 60_000;
const WSL_DISCOVERY_TTL_MS = 120_000;
const WSL_SCAN_INTERVAL_MS = 15_000;
const WSL_IO_TIMEOUT_MS = 800;
const pause = () => new Promise((r) => setImmediate(r));

/** @param {string} p */
async function statSafe(p) {
  try {
    return await fsp.stat(p);
  } catch {
    return null;
  }
}

/** @param {string} p */
async function readSafe(p) {
  try {
    return await fsp.readFile(p, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Guard potentially slow UNC directory reads with a short timeout so an inactive
 * WSL instance never stalls background scanning.
 * @template T
 * @param {Promise<T>} p
 * @param {T} fallback
 * @param {number} [ms]
 * @returns {Promise<T>}
 */
function withTimeout(p, fallback, ms = WSL_IO_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        resolve(fallback);
      }
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    p.then(
      (v) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(v);
        }
      },
      () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      },
    );
  });
}

/**
 * Incrementally copies Kiro's local and WSL data into the Store. All file IO is async
 * and the loop yields between files, because the extension host is shared with Kiro's agent.
 */
class Ingestor {
  /**
   * @param {{ store: import('./store').Store, paths: ReturnType<typeof import('./paths').resolveKiroPaths> & { wslUncRoots?: string[] }, log?: (msg: string) => void }} deps
   */
  constructor({ store, paths, log }) {
    this.store = store;
    this.paths = paths;
    this.log = log || (() => {});
    /** @type {Array<{ path: string, kind: 'agent' | 'client' }> | null} */
    this.logFiles = null;
    this.logFilesAt = 0;
    /** @type {Array<{ distro: string, sessionsDir: string, logsDirs: string[] }> | null} */
    this.wslTargets = null;
    this.wslTargetsAt = 0;
    /** @type {Set<string>} */
    this.extraWslDistros = new Set();
    this.lastWslScanAt = 0;
  }

  /**
   * Register workspace folder strings (e.g. `vscode-remote://wsl+Ubuntu/...`) so any
   * referenced WSL distro is discovered immediately without waiting for `state.vscdb`.
   * @param {string[]} folders
   */
  hintWorkspaces(folders) {
    if (!Array.isArray(folders)) return;
    let added = false;
    for (const f of folders) {
      const d = extractWslDistro(f);
      if (d && !this.extraWslDistros.has(d)) {
        this.extraWslDistros.add(d);
        added = true;
      }
    }
    if (added) {
      this.wslTargets = null;
      this.logFiles = null;
    }
  }

  checkParserVersion() {
    if (this.store.getKv('parserVersion') !== PARSER_VERSION) {
      this.store.resetDerived();
      this.store.setKv('parserVersion', PARSER_VERSION);
    }
  }

  async resolveWslTargets() {
    const now = Date.now();
    if (this.wslTargets && now - this.wslTargetsAt <= WSL_DISCOVERY_TTL_MS) return this.wslTargets;
    this.wslTargetsAt = now;

    const uncRoots = Array.isArray(this.paths.wslUncRoots)
      ? this.paths.wslUncRoots
      : process.platform === 'win32'
        ? ['\\\\wsl.localhost', '\\\\wsl$']
        : [];
    if (!uncRoots.length) {
      this.wslTargets = [];
      return this.wslTargets;
    }

    /** @type {Set<string>} */
    const distros = new Set(this.extraWslDistros);
    const saved = this.store.getKv('knownWslDistros');
    if (Array.isArray(saved)) {
      for (const d of saved) if (typeof d === 'string' && d) distros.add(d);
    }
    for (const d of readRecentWslDistros(this.paths.globalStateDb)) distros.add(d);

    if (!distros.size) {
      this.wslTargets = [];
      return this.wslTargets;
    }
    const known = [...distros].slice(0, 16);
    if (JSON.stringify(saved) !== JSON.stringify(known)) {
      this.store.setKv('knownWslDistros', known);
    }

    // Touching `\\wsl.localhost\<distro>\...` boots a stopped WSL VM. Listing the
    // share root only lists running distros, so scan known distros that are already
    // running, plus distros the current window is attached to (running by definition).
    /** @type {Map<string, string>} lower-case name -> actual share name */
    const running = new Map();
    let listed = false;
    for (const unc of uncRoots) {
      const entries = await withTimeout(readdirSafe(unc), null);
      if (entries === null) continue;
      listed = true;
      for (const e of entries) running.set(e.name.toLowerCase(), e.name);
    }
    if (!listed && !this.extraWslDistros.size) {
      this.wslTargets = [];
      return this.wslTargets;
    }
    const attached = new Set([...this.extraWslDistros].map((d) => d.toLowerCase()));
    /** @type {string[]} */
    const nextKnown = [];
    for (const d of known) {
      const key = d.toLowerCase();
      if (running.has(key)) nextKnown.push(/** @type {string} */ (running.get(key)));
      else if (attached.has(key)) nextKnown.push(d);
    }

    /** @type {Array<{ distro: string, sessionsDir: string, logsDirs: string[] }>} */
    const found = [];
    /** @type {Set<string>} */
    const seenSessions = new Set();

    for (const distro of nextKnown) {
      for (const unc of uncRoots) {
        const distroRoot = path.join(unc, distro);
        const homeRoot = path.join(distroRoot, 'home');
        const users = await withTimeout(readdirSafe(homeRoot), []);
        /** @type {string[]} */
        const userHomes = users.filter((u) => u.isDirectory()).map((u) => path.join(homeRoot, u.name));
        userHomes.push(path.join(distroRoot, 'root'));

        let matchedRoot = false;
        for (const uh of userHomes) {
          const sDir = path.join(uh, '.kiro', 'sessions');
          const st = await withTimeout(statSafe(sDir), null);
          if (!st || !st.isDirectory()) continue;
          const key = sDir.toLowerCase();
          if (seenSessions.has(key)) continue;
          seenSessions.add(key);
          matchedRoot = true;
          found.push({
            distro,
            sessionsDir: sDir,
            logsDirs: [path.join(uh, '.kiro-server', 'data', 'logs'), path.join(uh, '.vscode-server', 'data', 'logs')],
          });
        }
        if (matchedRoot) break; // do not duplicate `\\wsl.localhost` and `\\wsl$` for the same distro
      }
    }

    this.wslTargets = found;
    return found;
  }

  /**
   * @param {string} sessionsDir
   * @param {{ env: 'wsl', label: string } | null} envHint
   */
  async scanSessionDir(sessionsDir, envHint = null) {
    const { store } = this;
    let changed = 0;
    const groups = envHint ? await withTimeout(readdirSafe(sessionsDir), []) : await readdirSafe(sessionsDir);
    for (const group of groups) {
      if (!group.isDirectory()) continue;
      const groupDir = path.join(sessionsDir, group.name);
      const entries = envHint ? await withTimeout(readdirSafe(groupDir), []) : await readdirSafe(groupDir);
      for (const e of entries) {
        if (!e.isDirectory() || !e.name.startsWith('sess_')) continue;
        const dir = path.join(groupDir, e.name);
        const msgPath = path.join(dir, 'messages.jsonl');
        const metaPath = path.join(dir, 'session.json');
        const statPair = Promise.all([statSafe(msgPath), statSafe(metaPath)]);
        const [ms, mt] = envHint ? await withTimeout(statPair, [null, null]) : await statPair;
        if (!ms && !mt) continue;
        const sig = `${PARSER_VERSION}:${envHint?.label || ''}:${ms?.size ?? -1}:${ms?.mtimeMs ?? 0}:${mt?.size ?? -1}:${mt?.mtimeMs ?? 0}`;
        if (store.getFile(dir)?.sig === sig) continue;

        const [metaText, jsonl] = await Promise.all([readSafe(metaPath), readSafe(msgPath)]);
        let meta = null;
        let metaOk = true;
        if (metaText) {
          try {
            meta = JSON.parse(metaText);
          } catch {
            metaOk = false; // being rewritten; retry next scan
          }
        }
        const parsed = parseSession(meta, jsonl || '', { sessionId: e.name, mtimeMs: ms?.mtimeMs, envHint });
        store.replaceSession(parsed.session, parsed.rows);
        if (metaOk) store.setFile(dir, 'session', sig, 0);
        changed++;
        await pause();
      }
    }
    return changed;
  }

  /** @param {boolean} [force] */
  async scanSessions(force = false) {
    let changed = await this.scanSessionDir(this.paths.sessionsDir, null);
    const now = Date.now();
    if (!force && now - this.lastWslScanAt < WSL_SCAN_INTERVAL_MS) return changed;
    this.lastWslScanAt = now;
    const wslTargets = await this.resolveWslTargets();
    for (const t of wslTargets) {
      changed += await this.scanSessionDir(t.sessionsDir, { env: 'wsl', label: `WSL: ${t.distro}` });
    }
    return changed;
  }

  async scanLogs() {
    const { store } = this;
    const now = Date.now();
    if (!this.logFiles || now - this.logFilesAt > LOG_LIST_TTL_MS) {
      const files = await findLogFiles(this.paths.logsDir);
      const wslTargets = await this.resolveWslTargets();
      for (const t of wslTargets) {
        for (const lDir of t.logsDirs) {
          const extra = await withTimeout(findLogFiles(lDir), []);
          files.push(...extra);
        }
      }
      this.logFiles = files;
      this.logFilesAt = now;
    }
    let requests = 0;
    /** @type {import('./quota').QuotaSnapshot | null} */
    let latestClient = null;
    for (const f of this.logFiles) {
      const prevPos = store.getFile(f.path)?.pos ?? 0;
      const reading = readNewLines(f.path, prevPos);
      const res = f.path.startsWith('\\\\') ? await withTimeout(reading, null, 3000) : await reading;
      if (!res || res.pos === prevPos) continue;
      /** @type {import('./logParser').LogRequest[]} */
      const rows = [];
      for (const line of res.lines) {
        if (f.kind === 'agent') {
          const r = parseAttemptLine(line);
          if (r) rows.push(r);
        } else {
          const q = parseUsageLimitsLine(line);
          const snap = q && fromUsageLimitsOutput(q.output, q.ts);
          if (snap && (!latestClient || (snap.updatedAt ?? 0) >= (latestClient.updatedAt ?? 0))) latestClient = snap;
        }
      }
      store.upsertLogRequests(rows);
      store.setFile(f.path, 'log', null, res.pos);
      requests += rows.length;
      await pause();
    }
    if (latestClient) {
      const prev = store.getKv('clientQuota');
      if (!prev || (latestClient.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) store.setKv('clientQuota', latestClient);
    }
    return { requests, quota: !!latestClient };
  }

  async scanLegacy() {
    const sig = await legacySignature(this.paths.legacyDir);
    if (!sig || this.store.getKv('legacySignature') === sig) return 0;
    const sessions = await parseLegacy(this.paths.legacyDir);
    for (const s of sessions) {
      this.store.replaceSession(s.session, s.rows);
      await pause();
    }
    this.store.setKv('legacySignature', sig);
    return sessions.length;
  }

  /**
   * Drop log-derived rows older than `days` (0 = keep forever). Data from Kiro's
   * session files is not affected: Kiro keeps those itself.
   * @param {number} days
   * @param {number} [now]
   */
  prune(days, now = Date.now()) {
    if (!(days > 0)) return 0;
    return this.store.pruneLogRequests(now - days * 86_400_000);
  }

  scanQuota() {
    const state = fromUsageState(readUsageState(this.paths.globalStateDb));
    const q = mergeQuota(state, this.store.getKv('clientQuota'));
    if (!q) return false;
    const prev = this.store.getKv('quota');
    if (JSON.stringify(prev) === JSON.stringify(q)) return false;
    this.store.setKv('quota', q);
    return true;
  }

  /**
   * @param {{ legacy?: boolean, quota?: boolean, force?: boolean }} [opts]
   */
  async run(opts = {}) {
    const result = { sessions: 0, requests: 0, legacy: 0, quota: false, changed: false };
    this.checkParserVersion();
    /** @param {string} name @param {() => Promise<void> | void} fn */
    const step = async (name, fn) => {
      try {
        await fn();
      } catch (e) {
        this.log(`${name} failed: ${e instanceof Error ? e.stack || e.message : String(e)}`);
      }
    };
    await step('sessions', async () => {
      result.sessions = await this.scanSessions(!!opts.force);
    });
    await step('logs', async () => {
      const r = await this.scanLogs();
      result.requests = r.requests;
      result.quota = r.quota;
    });
    if (opts.legacy) {
      await step('legacy', async () => {
        result.legacy = await this.scanLegacy();
      });
    }
    if (opts.quota || result.quota) {
      await step('quota', () => {
        result.quota = this.scanQuota() || result.quota;
      });
    }
    result.changed = result.sessions > 0 || result.requests > 0 || result.legacy > 0 || result.quota;
    return result;
  }
}

module.exports = { Ingestor };
