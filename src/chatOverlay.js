// @ts-check
'use strict';

// Experimental overlay (enabled by default, toggleable in Settings) that injects
// a live tok/s speed pill and Agy-Powertools-style Context & Throughput popovers
// directly into Kiro's chat composer via local 127.0.0.1 CDP (`~/.kiro/argv.json`
// + DevToolsActivePort). Zero external dependencies; completely inert when disabled.

const fs = require('fs');
const http = require('http');
const path = require('path');
const f = require('./format');
const i18n = require('../media/i18n');

/**
 * Strip `//` and `/* ... *\/` comments and trailing commas from JSONC text while
 * preserving comment-like substrings inside string literals.
 * @param {string} raw
 */
function stripJsonc(raw) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      if (i < raw.length) out += '\n';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
    } else {
      out += ch;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/** @param {string} raw */
function parseJsoncSafe(raw) {
  try {
    const v = JSON.parse(stripJsonc(raw));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Ensure `"remote-debugging-port": "0"` is present in (or removed from) `~/.kiro/argv.json`
 * while preserving user comments and other switches.
 * @param {string} kiroHome
 * @param {boolean} enable
 * @returns {{ portValue: string | null, changed: boolean }}
 */
function syncArgvDebugPort(kiroHome, enable) {
  const file = path.join(kiroHome, 'argv.json');
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    raw = '';
  }

  if (enable) {
    if (!raw.trim()) {
      fs.mkdirSync(kiroHome, { recursive: true });
      fs.writeFileSync(file, '{\n\t"remote-debugging-port": "0"\n}\n', 'utf8');
      return { portValue: '0', changed: true };
    }
    const parsed = parseJsoncSafe(raw);
    if (parsed && typeof parsed['remote-debugging-port'] === 'string' && parsed['remote-debugging-port'].trim()) {
      return { portValue: parsed['remote-debugging-port'].trim(), changed: false };
    }
    const closeIdx = raw.lastIndexOf('}');
    if (closeIdx < 0) return { portValue: null, changed: false };
    const before = raw.slice(0, closeIdx);
    const after = raw.slice(closeIdx);
    const hasProps = parsed ? Object.keys(parsed).length > 0 : /"[^"]+"\s*:/.test(stripJsonc(raw));
    let updatedBefore = before;
    if (hasProps) {
      // Insert a trailing comma right after the last non-comment token before `}` if missing.
      const strippedBefore = stripJsonc(before).trimEnd();
      if (!strippedBefore.endsWith(',') && !strippedBefore.endsWith('{')) {
        const lines = before.split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
          const codePart = stripJsonc(lines[i]).trimEnd();
          if (codePart && codePart !== '{') {
            const commentStart = (() => {
              let s = false;
              let e = false;
              for (let j = 0; j < lines[i].length; j++) {
                const c = lines[i][j];
                if (s) {
                  if (e) e = false;
                  else if (c === '\\') e = true;
                  else if (c === '"') s = false;
                } else if (c === '"') s = true;
                else if (c === '/' && (lines[i][j + 1] === '/' || lines[i][j + 1] === '*')) return j;
              }
              return -1;
            })();
            if (commentStart >= 0) {
              const left = lines[i].slice(0, commentStart).trimEnd();
              const right = lines[i].slice(commentStart);
              const gap = lines[i].slice(left.length, commentStart);
              lines[i] = `${left},${gap}${right}`;
            } else {
              lines[i] = `${lines[i].trimEnd()},`;
            }
            break;
          }
        }
        updatedBefore = lines.join('\n');
      }
    }
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const sep = updatedBefore.endsWith('\n') ? '' : eol;
    const candidate = `${updatedBefore}${sep}\t"remote-debugging-port": "0"${eol}${after}`;
    if (parseJsoncSafe(candidate)) {
      fs.writeFileSync(file, candidate, 'utf8');
      return { portValue: '0', changed: true };
    }
    return { portValue: null, changed: false };
  }

  // Disable: only remove `"remote-debugging-port": "0"` (keep custom ports set by the user).
  if (!raw.trim()) return { portValue: null, changed: false };
  const parsed = parseJsoncSafe(raw);
  if (!parsed || parsed['remote-debugging-port'] !== '0') {
    return { portValue: parsed && typeof parsed['remote-debugging-port'] === 'string' ? parsed['remote-debugging-port'] : null, changed: false };
  }
  const cleaned = raw
    .replace(/^[ \t]*"remote-debugging-port"\s*:\s*"0"\s*,?[ \t]*\r?\n?/gm, '')
    .replace(/,(\s*\r?\n\s*\})/g, '$1');
  if (parseJsoncSafe(cleaned)) {
    fs.writeFileSync(file, cleaned, 'utf8');
    return { portValue: null, changed: true };
  }
  return { portValue: '0', changed: false };
}

/**
 * Discover local 127.0.0.1 browser CDP WebSocket URL from DevToolsActivePort or an explicit port.
 * @param {{ userDataDir: string, kiroHome: string }} paths
 * @returns {Promise<string | null>}
 */
async function discoverCdpWsUrl(paths) {
  const activeFile = path.join(paths.userDataDir, 'DevToolsActivePort');
  try {
    const lines = fs.readFileSync(activeFile, 'utf8').trim().split(/\r?\n/);
    const port = Number(lines[0]);
    const wsPath = (lines[1] || '').trim();
    if (Number.isInteger(port) && port > 0 && port <= 65535 && wsPath.startsWith('/devtools/')) {
      return `ws://127.0.0.1:${port}${wsPath}`;
    }
  } catch {
    /* not present */
  }
  try {
    const argv = parseJsoncSafe(fs.readFileSync(path.join(paths.kiroHome, 'argv.json'), 'utf8'));
    const port = Number(argv && argv['remote-debugging-port']);
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return await new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout: 700 }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c) => (body += c));
          res.on('end', () => {
            try {
              const j = JSON.parse(body);
              resolve(typeof j.webSocketDebuggerUrl === 'string' ? j.webSocketDebuggerUrl : null);
            } catch {
              resolve(null);
            }
          });
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => {
          req.destroy();
          resolve(null);
        });
      });
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Format status data into a compact pre-formatted view-model for the injected composer UI.
 * @param {any} data
 * @param {'zh' | 'en'} lang
 */
function buildOverlayViewModel(data, lang = 'zh') {
  const t = (/** @type {string} */ k, /** @type {Record<string, unknown>} */ p) => i18n.t(lang, k, p);
  const s = data?.stats ?? null;
  if (!s) return null;
  const unit = data?.tokenUnit || 'compact';
  const tok = (/** @type {number | null | undefined} */ n, /** @type {number} */ d = 2) => f.compact(n, d, unit);
  const money = (/** @type {number | null | undefined} */ n) => f.usd(n);
  const spdVal = s.speed.latest ?? s.speed.avg;
  const pillText = spdVal != null ? f.speed(spdVal) : s.credits ? `${f.credits(s.credits.total)} cr` : f.pct(s.context.pct);
  const bd = s.context.breakdown;
  const categories = bd
    ? bd.categories.map((/** @type {any} */ c) => ({
        key: c.key,
        label: t('context.cat.' + c.key),
        tokens: tok(c.tokens),
        pct: f.pct(c.pct),
        rawTokens: c.tokens,
        sharePct: s.context.window > 0 ? (c.tokens / s.context.window) * 100 : 0,
      }))
    : [];
  const ttftStr =
    s.timing.avgTtftMs != null && s.timing.p95TtftMs != null && Math.round(s.timing.p95TtftMs) !== Math.round(s.timing.avgTtftMs)
      ? `${f.duration(s.timing.avgTtftMs)} (P95 ${f.duration(s.timing.p95TtftMs)})`
      : f.duration(s.timing.avgTtftMs);
  return {
    pillText,
    context: {
      title: t('context.title'),
      usedLabel: t('context.usedPct', { p: f.pct(s.context.pct) }),
      winLabel: `${tok(s.context.tokens)} / ${tok(s.context.window, 0)}`,
      compactedLabel: s.compactions > 0 ? t('context.compactedCount', { n: s.compactions }) : '',
      categories,
      free: bd && bd.freeTokens != null ? { label: t('context.cat.free'), tokens: tok(bd.freeTokens), pct: f.pct(bd.freePct) } : null,
    },
    speed: {
      title: t('status.statsTitle'),
      rows: [
        [t('status.turns'), `${s.turns} / ${s.requests} / ${s.toolCalls}`],
        [t('status.tokens'), tok(s.tokens.total)],
        [t('status.credits'), s.credits ? `${f.credits(s.credits.total)} (${money(s.credits.usd)})` : '—'],
        [t('speed.avg'), f.speed(s.speed.avg)],
        [t('speed.peak'), f.speed(s.speed.peak)],
        [t('speed.latest'), f.speed(s.speed.latest)],
      ],
      recentTitle: t('speed.recentTitle'),
      recentAvgLabel: s.speed.recent?.length ? t('speed.recentAvg', { n: s.speed.recent.length, v: f.speed(s.speed.recentAvg) }) : '',
      recentValues: Array.isArray(s.speed.recent) ? s.speed.recent.map((/** @type {any} */ r) => r.speed) : [],
      recentAvg: s.speed.recentAvg ?? null,
      moreTitle: t('speed.moreStats'),
      moreRows: [
        [t('status.times'), `${f.duration(s.timing.modelTimeMs)}${s.timing.modelTimeEstimated && s.timing.modelTimeMs != null ? '≈' : ''} / ${f.duration(s.timing.toolTimeMs)}`],
        [t('status.ttft'), ttftStr],
      ],
    },
    subagents:
      s.subagents && s.subagents.count > 0
        ? {
            title: t('subagents.title'),
            count: s.subagents.count,
            items: s.subagents.items.slice(0, 4).map((/** @type {any} */ it) => ({
              name: it.name,
              model: it.modelId || 'auto',
              pct: f.pct(it.contextPct),
              pctNum: typeof it.contextPct === 'number' ? Math.min(100, Math.max(0, it.contextPct)) : 0,
              win: it.contextTokens != null ? `${tok(it.contextTokens)} / ${tok(it.window, 0)}` : '',
              meta: [`Total ${tok(it.tokensTotal)}`, it.avgSpeed != null ? f.speed(it.avgSpeed) : '', it.credits != null ? `${f.credits(it.credits)} cr` : ''].filter(Boolean).join(' | '),
            })),
          }
        : null,
  };
}

/**
 * Self-contained browser-side script injected into candidate webview targets.
 * Only activates inside documents (or same-origin #active-frame iframes) that
 * contain Kiro's `.chat-input-bottom-row-left` or `.context-usage-indicator-wrapper`.
 * @param {any} vm
 */
function buildInjectScript(vm) {
  return `(function(vm) {
  const COLORS = {
    messages: '#3b82f6', toolIO: '#06b6d4', steering: '#a855f7', attached: '#10b981',
    skills: '#eab308', mcpTools: '#6366f1', memory: '#ec4899', system: '#f97316', other: '#64748b'
  };
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function smooth(pts) {
    if (!pts.length) return '';
    if (pts.length === 1) return 'M' + pts[0][0].toFixed(1) + ' ' + pts[0][1].toFixed(1);
    if (pts.length === 2) return 'M' + pts[0][0].toFixed(1) + ' ' + pts[0][1].toFixed(1) + ' L' + pts[1][0].toFixed(1) + ' ' + pts[1][1].toFixed(1);
    let d = 'M' + pts[0][0].toFixed(1) + ' ' + pts[0][1].toFixed(1);
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
      const c1x = p1[0] + (p2[0] - p0[0]) / 6, c1y = p1[1] + (p2[1] - p0[1]) / 6;
      const c2x = p2[0] - (p3[0] - p1[0]) / 6, c2y = p2[1] - (p3[1] - p1[1]) / 6;
      d += ' C' + c1x.toFixed(1) + ' ' + c1y.toFixed(1) + ', ' + c2x.toFixed(1) + ' ' + c2y.toFixed(1) + ', ' + p2[0].toFixed(1) + ' ' + p2[1].toFixed(1);
    }
    return d;
  }
  function candidateDocs() {
    const list = [document];
    const iframes = document.querySelectorAll ? document.querySelectorAll('iframe') : [];
    for (let i = 0; i < iframes.length; i++) {
      try { if (iframes[i].contentDocument) list.push(iframes[i].contentDocument); } catch (e) {}
    }
    return list;
  }
  let mounted = 0;
  const docs = candidateDocs();
  for (let di = 0; di < docs.length; di++) {
    const doc = docs[di];
    const row = doc.querySelector && doc.querySelector('.chat-input-bottom-row-left');
    const ctxWrap = doc.querySelector && doc.querySelector('.context-usage-indicator-wrapper');
    if (!row && !ctxWrap) continue;
    mounted++;
    const win = doc.defaultView || window;
    let st = win.__kuOverlayState;
    if (!st) {
      st = { vm: vm, timer: null, activeKind: '', anchor: null, obs: null };
      win.__kuOverlayState = st;
      let style = doc.getElementById('ku-composer-overlay-style');
      if (!style) {
        style = doc.createElement('style');
        style.id = 'ku-composer-overlay-style';
        style.textContent = [
          '.kiro-context-popover { display: none !important; }',
          '.ku-composer-pill { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 7px; margin-left: 2px; border: 1px solid transparent; border-radius: 999px; background: transparent; color: var(--vscode-descriptionForeground, #9d9d9d); font-family: inherit; font-size: 11.5px; font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer; opacity: 0.88; transition: opacity 0.12s, background 0.12s, border-color 0.12s; }',
          '.ku-composer-pill:hover { opacity: 1; color: var(--vscode-foreground, #e5e5e5); background: rgba(128,128,128,0.14); border-color: rgba(128,128,128,0.22); }',
          '.ku-composer-pill svg { width: 12px; height: 12px; flex-shrink: 0; }',
          '#ku-composer-pop { position: fixed; z-index: 2147483000; width: 284px; max-height: 78vh; overflow-y: auto; padding: 11px 13px; border-radius: 10px; background: var(--vscode-dropdown-background, #1c1c1f); color: var(--vscode-dropdown-foreground, #e4e4e7); border: 1px solid var(--vscode-dropdown-border, rgba(128,128,128,0.28)); box-shadow: 0 -4px 20px rgba(0,0,0,0.38); font-size: 12px; line-height: 1.45; font-variant-numeric: tabular-nums; display: none; }',
          '#ku-composer-pop.open { display: block; }',
          '.ku-pop-title { font-size: 11.5px; color: var(--vscode-descriptionForeground, #9d9d9d); margin-bottom: 4px; display: flex; justify-content: space-between; align-items: center; }',
          '.ku-pop-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 7px; font-weight: 600; font-size: 12.5px; }',
          '.ku-pop-head span:last-child { font-weight: 400; color: var(--vscode-descriptionForeground, #9d9d9d); font-size: 11.5px; }',
          '.ku-pop-bar { display: flex; height: 7px; border-radius: 999px; background: rgba(128,128,128,0.22); overflow: hidden; margin-bottom: 8px; }',
          '.ku-pop-row { display: grid; grid-template-columns: 9px minmax(0,1fr) auto 44px; gap: 7px; align-items: center; padding: 2px 0; }',
          '.ku-pop-row.free { margin-top: 4px; padding-top: 5px; border-top: 1px solid rgba(128,128,128,0.22); }',
          '.ku-pop-dot { width: 8px; height: 8px; border-radius: 2.5px; }',
          '.ku-pop-dot.free { border: 1px solid rgba(128,128,128,0.6); }',
          '.ku-pop-tok { color: var(--vscode-descriptionForeground, #9d9d9d); text-align: right; }',
          '.ku-pop-pct { font-weight: 600; text-align: right; }',
          '.ku-pop-kv { display: flex; justify-content: space-between; gap: 8px; padding: 2px 0; }',
          '.ku-pop-kv span:first-child { color: var(--vscode-descriptionForeground, #9d9d9d); }',
          '.ku-pop-kv span:last-child { font-weight: 600; text-align: right; }',
          '.ku-pop-sep { height: 1px; background: rgba(128,128,128,0.22); margin: 7px 0; }',
          '.ku-pop-tp { margin: 7px 0; padding: 7px 8px 5px; border-radius: 7px; border: 1px solid rgba(128,128,128,0.22); background: rgba(128,128,128,0.08); }',
          '.ku-pop-tp-h { display: flex; justify-content: space-between; font-size: 10.5px; color: var(--vscode-descriptionForeground, #9d9d9d); margin-bottom: 3px; }',
          '.ku-pop-tag { padding: 0 5px; border-radius: 4px; font-size: 10.5px; border: 1px solid rgba(128,128,128,0.3); color: var(--vscode-descriptionForeground, #9d9d9d); }',
          '.ku-pop-sub { margin-top: 6px; padding-top: 6px; border-top: 1px solid rgba(128,128,128,0.22); }',
          '.ku-pop-sub-item { margin-top: 5px; }',
          '.ku-pop-sub-top { display: flex; align-items: center; gap: 5px; font-size: 11.5px; }',
          '.ku-pop-sub-meta { font-size: 10.5px; color: var(--vscode-descriptionForeground, #9d9d9d); }'
        ].join('\\n');
        (doc.head || doc.documentElement).appendChild(style);
      }
      st.renderPop = function(kind) {
        const d = st.vm;
        let pop = doc.getElementById('ku-composer-pop');
        if (!pop) {
          pop = doc.createElement('div');
          pop.id = 'ku-composer-pop';
          pop.addEventListener('mouseenter', function() { if (st.timer) { clearTimeout(st.timer); st.timer = null; } });
          pop.addEventListener('mouseleave', function() { st.scheduleHide(); });
          doc.body.appendChild(pop);
        }
        if (!d) { pop.classList.remove('open'); return; }
        let html = '';
        if (kind === 'context') {
          const c = d.context;
          const bar = c.categories.filter(function(x) { return x.rawTokens > 0; }).map(function(x) {
            return '<span style="width:' + Math.max(0.8, x.sharePct).toFixed(2) + '%;background:' + (COLORS[x.key] || '#64748b') + '"></span>';
          }).join('');
          const rows = c.categories.map(function(x) {
            return '<div class="ku-pop-row"><span class="ku-pop-dot" style="background:' + (COLORS[x.key] || '#64748b') + '"></span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(x.label) + '</span><span class="ku-pop-tok">' + esc(x.tokens) + '</span><span class="ku-pop-pct">' + esc(x.pct) + '</span></div>';
          }).join('');
          const free = c.free ? '<div class="ku-pop-row free"><span class="ku-pop-dot free"></span><span>' + esc(c.free.label) + '</span><span class="ku-pop-tok">' + esc(c.free.tokens) + '</span><span class="ku-pop-pct">' + esc(c.free.pct) + '</span></div>' : '';
          html = '<div class="ku-pop-title"><span>' + esc(c.title) + '</span>' + (c.compactedLabel ? '<span class="ku-pop-tag">' + esc(c.compactedLabel) + '</span>' : '') + '</div>' +
                 '<div class="ku-pop-head"><span>' + esc(c.usedLabel) + '</span><span>' + esc(c.winLabel) + '</span></div>' +
                 '<div class="ku-pop-bar">' + bar + '</div>' + rows + free;
        } else {
          const sp = d.speed;
          const kvs = sp.rows.map(function(r) { return '<div class="ku-pop-kv"><span>' + esc(r[0]) + '</span><span>' + esc(r[1]) + '</span></div>'; }).join('');
          let tp = '';
          if (sp.recentValues && sp.recentValues.length > 0) {
            const W = 240, H = 44, X0 = 4, X1 = 236, Y0 = 5, Y1 = 39;
            const vals = sp.recentValues;
            const max = Math.max.apply(null, [1].concat(vals));
            const min = Math.min.apply(null, vals.concat([sp.recentAvg || max])) * 0.75;
            const span = Math.max(1, max - min);
            const yOf = function(v) { return Math.max(Y0, Math.min(Y1, Y1 - ((v - min) / span) * (Y1 - Y0))); };
            const pts = vals.length === 1 ? [[X0, yOf(vals[0])], [X1, yOf(vals[0])]] : vals.map(function(v, i) { return [X0 + (i / (vals.length - 1)) * (X1 - X0), yOf(v)]; });
            const line = smooth(pts);
            const last = pts[pts.length - 1];
            const area = line + ' L' + last[0].toFixed(1) + ' ' + Y1 + ' L' + pts[0][0].toFixed(1) + ' ' + Y1 + ' Z';
            const avgY = sp.recentAvg != null ? yOf(sp.recentAvg).toFixed(1) : null;
            tp = '<div class="ku-pop-tp"><div class="ku-pop-tp-h"><span>' + esc(sp.recentTitle) + '</span><span>' + esc(sp.recentAvgLabel) + '</span></div>' +
                 '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:44px;display:block">' +
                 (avgY ? '<line x1="' + X0 + '" y1="' + avgY + '" x2="' + X1 + '" y2="' + avgY + '" stroke="#8b949e" stroke-opacity="0.45" stroke-dasharray="3 3"/>' : '') +
                 '<path d="' + area + '" fill="#3b82f6" fill-opacity="0.2"/><path d="' + line + '" fill="none" stroke="#3b82f6" stroke-width="1.7"/>' +
                 '<circle cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="2.6" fill="#60a5fa"/></svg></div>';
          }
          const more = sp.moreRows.map(function(r) { return '<div class="ku-pop-kv"><span>' + esc(r[0]) + '</span><span>' + esc(r[1]) + '</span></div>'; }).join('');
          html = '<div class="ku-pop-title"><span>' + esc(sp.title) + '</span></div>' + kvs + tp + '<div class="ku-pop-sep"></div>' + more;
        }
        if (d.subagents && d.subagents.count > 0) {
          const subs = d.subagents.items.map(function(it) {
            return '<div class="ku-pop-sub-item"><div class="ku-pop-sub-top"><span style="width:6px;height:6px;border-radius:50%;background:#34d399"></span><span style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:135px">' + esc(it.name) + '</span><span class="ku-pop-tag">' + esc(it.model) + '</span><span style="flex:1"></span><b>' + esc(it.pct) + '</b></div><div class="ku-pop-sub-meta">' + esc(it.meta) + '</div></div>';
          }).join('');
          html += '<div class="ku-pop-sub"><div class="ku-pop-title"><span>' + esc(d.subagents.title) + ' (' + d.subagents.count + ')</span></div>' + subs + '</div>';
        }
        pop.innerHTML = html;
        pop.classList.add('open');
        if (st.anchor && st.anchor.getBoundingClientRect) {
          const rect = st.anchor.getBoundingClientRect();
          const pw = pop.offsetWidth || 284;
          const ph = pop.offsetHeight || 220;
          const vw = doc.documentElement.clientWidth || win.innerWidth || 400;
          const left = Math.max(8, Math.min(vw - pw - 8, rect.left + rect.width / 2 - pw / 2));
          const top = Math.max(8, rect.top - ph - 8);
          pop.style.left = Math.round(left) + 'px';
          pop.style.top = Math.round(top) + 'px';
        }
      };
      st.show = function(kind, anchor) {
        if (st.timer) { clearTimeout(st.timer); st.timer = null; }
        st.activeKind = kind;
        st.anchor = anchor;
        st.renderPop(kind);
      };
      st.scheduleHide = function() {
        if (st.timer) clearTimeout(st.timer);
        st.timer = setTimeout(function() {
          const pop = doc.getElementById('ku-composer-pop');
          if (pop) pop.classList.remove('open');
          st.activeKind = '';
        }, 140);
      };
      st.syncDom = function() {
        const curRow = doc.querySelector('.chat-input-bottom-row-left');
        const curCtx = doc.querySelector('.context-usage-indicator-wrapper');
        if (curCtx && !curCtx.__kuBound) {
          curCtx.__kuBound = true;
          curCtx.addEventListener('mouseenter', function() { st.show('context', curCtx); });
          curCtx.addEventListener('mouseleave', function() { st.scheduleHide(); });
        }
        if (curRow) {
          let pill = curRow.querySelector('.ku-composer-pill');
          if (!st.vm) {
            if (pill) pill.remove();
            return;
          }
          if (!pill) {
            pill = doc.createElement('button');
            pill.type = 'button';
            pill.className = 'ku-composer-pill';
            pill.addEventListener('mouseenter', function() { st.show('speed', pill); });
            pill.addEventListener('mouseleave', function() { st.scheduleHide(); });
            curRow.appendChild(pill);
          }
          const icon = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 1.5L3.5 9h4l-.5 5.5L12.5 7h-4L9 1.5z"/></svg>';
          const nextHtml = icon + '<span>' + esc(st.vm.pillText) + '</span>';
          if (pill.innerHTML !== nextHtml) pill.innerHTML = nextHtml;
        }
        const pop = doc.getElementById('ku-composer-pop');
        if (pop && pop.classList.contains('open') && st.activeKind) st.renderPop(st.activeKind);
      };
      let raf = false;
      st.obs = new win.MutationObserver(function() {
        if (raf) return;
        raf = true;
        (win.requestAnimationFrame || setTimeout)(function() { raf = false; if (win.__kuOverlayState) st.syncDom(); }, 60);
      });
      st.obs.observe(doc.body, { childList: true, subtree: true });
      win.__kuOverlayDestroy = function() {
        if (st.obs) st.obs.disconnect();
        if (st.timer) clearTimeout(st.timer);
        const pill = doc.querySelector('.ku-composer-pill');
        if (pill) pill.remove();
        const pop = doc.getElementById('ku-composer-pop');
        if (pop) pop.remove();
        const styleEl = doc.getElementById('ku-composer-overlay-style');
        if (styleEl) styleEl.remove();
        delete win.__kuOverlayState;
        delete win.__kuOverlayDestroy;
      };
    } else {
      st.vm = vm;
    }
    st.syncDom();
  }
  return { mounted: mounted };
})(${JSON.stringify(vm)})`;
}

const TEARDOWN_SCRIPT = `(function() {
  const docs = [document];
  const iframes = document.querySelectorAll ? document.querySelectorAll('iframe') : [];
  for (let i = 0; i < iframes.length; i++) {
    try { if (iframes[i].contentDocument) docs.push(iframes[i].contentDocument); } catch (e) {}
  }
  for (let i = 0; i < docs.length; i++) {
    const w = docs[i].defaultView || window;
    if (typeof w.__kuOverlayDestroy === 'function') w.__kuOverlayDestroy();
  }
  return true;
})()`;

class ChatOverlayManager {
  /**
   * @param {{ paths: { userDataDir: string, kiroHome: string }, log?: (msg: string) => void, WebSocket?: any }} opts
   */
  constructor(opts) {
    this.paths = opts.paths;
    this.log = opts.log || (() => {});
    this.WS = opts.WebSocket || globalThis.WebSocket;
    this.enabled = false;
    /** @type {'disabled' | 'connected' | 'waiting' | 'restart_required' | 'unsupported'} */
    this.status = 'disabled';
    /** @type {any} */
    this.ws = null;
    this.wsUrl = '';
    this.failedUrl = '';
    this.nextId = 1;
    /** @type {Map<number, { resolve: (v: any) => void, reject: (e: any) => void }>} */
    this.pending = new Map();
    /** @type {Map<string, string>} targetId -> sessionId */
    this.sessions = new Map();
    /** @type {any} */
    this.lastData = null;
    /** @type {'zh' | 'en'} */
    this.lastLang = 'zh';
    this.disposed = false;
  }

  /** @returns {'disabled' | 'connected' | 'waiting' | 'restart_required' | 'unsupported'} */
  getStatus() {
    return this.enabled ? this.status : 'disabled';
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {string} [sessionId]
   */
  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1) {
        reject(new Error('CDP socket not open'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout: ${method}`));
      }, 2500);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      this.ws.send(JSON.stringify(payload));
    });
  }

  closeSocket() {
    for (const [, p] of this.pending) p.reject(new Error('closed'));
    this.pending.clear();
    this.sessions.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    this.wsUrl = '';
  }

  async ensureConnected() {
    if (typeof this.WS !== 'function') {
      this.status = 'unsupported';
      return false;
    }
    const url = await discoverCdpWsUrl(this.paths);
    if (!url) {
      this.closeSocket();
      this.failedUrl = '';
      this.status = 'restart_required';
      return false;
    }
    if (this.ws && this.ws.readyState === 1 && this.wsUrl === url) return true;
    if (this.failedUrl === url) {
      this.status = 'restart_required';
      return false;
    }
    this.closeSocket();
    const ok = await new Promise((resolve) => {
      let settled = false;
      const done = (/** @type {boolean} */ v) => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      let sock;
      try {
        sock = new this.WS(url);
      } catch {
        done(false);
        return;
      }
      const timer = setTimeout(() => {
        try {
          sock.close();
        } catch {}
        done(false);
      }, 1500);
      sock.addEventListener('open', () => {
        clearTimeout(timer);
        this.ws = sock;
        this.wsUrl = url;
        done(true);
      });
      sock.addEventListener('message', (/** @type {any} */ ev) => {
        try {
          const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
          if (msg.id && this.pending.has(msg.id)) {
            const entry = /** @type {any} */ (this.pending.get(msg.id));
            this.pending.delete(msg.id);
            if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
            else entry.resolve(msg.result);
          } else if (msg.method === 'Target.detachedFromTarget' && msg.params?.sessionId) {
            for (const [tid, sid] of this.sessions) {
              if (sid === msg.params.sessionId) this.sessions.delete(tid);
            }
          }
        } catch {
          /* ignore */
        }
      });
      sock.addEventListener('close', () => {
        if (this.ws === sock) this.closeSocket();
        done(false);
      });
      sock.addEventListener('error', () => {
        clearTimeout(timer);
        done(false);
      });
    });
    if (!ok) {
      this.failedUrl = url;
      this.status = 'restart_required';
    } else {
      this.failedUrl = '';
    }
    return ok;
  }

  /**
   * Enable or disable experimental chat overlay and sync `~/.kiro/argv.json`.
   * @param {boolean} enabled
   * @param {any} [data]
   * @param {'zh' | 'en'} [lang]
   */
  async setEnabled(enabled, data = this.lastData, lang = this.lastLang) {
    this.lastData = data;
    this.lastLang = lang;
    this.failedUrl = '';
    const prev = this.enabled;
    this.enabled = !!enabled;
    if (!this.enabled) {
      if (prev) {
        try {
          syncArgvDebugPort(this.paths.kiroHome, false);
        } catch (e) {
          this.log(`argv cleanup failed: ${e instanceof Error ? e.message : e}`);
        }
        await this.teardownRemote();
      }
      this.closeSocket();
      this.status = 'disabled';
      return this.status;
    }

    try {
      syncArgvDebugPort(this.paths.kiroHome, true);
    } catch (e) {
      this.log(`argv setup failed: ${e instanceof Error ? e.message : e}`);
    }
    await this.push(data, lang);
    return this.status;
  }

  async teardownRemote() {
    if (!this.ws || this.ws.readyState !== 1) return;
    for (const [, sid] of this.sessions) {
      await this.send('Runtime.evaluate', { expression: TEARDOWN_SCRIPT, returnByValue: true }, sid).catch(() => {});
    }
  }

  /**
   * Push latest session telemetry into Kiro's chat composer webview(s).
   * @param {any} data
   * @param {'zh' | 'en'} [lang]
   */
  async push(data, lang = 'zh') {
    this.lastData = data;
    this.lastLang = lang;
    if (!this.enabled || this.disposed) return;
    if (!(await this.ensureConnected())) return;

    let targets = [];
    try {
      const res = await this.send('Target.getTargets');
      targets = Array.isArray(res?.targetInfos) ? res.targetInfos : [];
    } catch {
      this.closeSocket();
      this.status = 'restart_required';
      return;
    }

    const candidates = targets.filter((/** @type {any} */ t) => {
      const u = String(t.url || '');
      return u.startsWith('vscode-webview://') && !u.includes('toys-for-kiro') && !u.includes('toysForKiro');
    });

    const vm = buildOverlayViewModel(data, lang);
    const expr = buildInjectScript(vm);
    let mountedTotal = 0;

    for (const t of candidates) {
      let sid = this.sessions.get(t.targetId);
      if (!sid) {
        try {
          const att = await this.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
          sid = att?.sessionId;
          if (sid) this.sessions.set(t.targetId, sid);
        } catch {
          continue;
        }
      }
      if (!sid) continue;
      try {
        const ev = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sid);
        const m = ev?.result?.value?.mounted;
        if (typeof m === 'number' && m > 0) mountedTotal += m;
      } catch {
        this.sessions.delete(t.targetId);
      }
    }

    this.status = mountedTotal > 0 ? 'connected' : 'waiting';
  }

  dispose() {
    this.disposed = true;
    void this.teardownRemote().finally(() => this.closeSocket());
  }
}

module.exports = {
  ChatOverlayManager,
  syncArgvDebugPort,
  stripJsonc,
  parseJsoncSafe,
  discoverCdpWsUrl,
  buildOverlayViewModel,
  buildInjectScript,
};
