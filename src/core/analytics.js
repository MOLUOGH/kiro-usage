// @ts-check
'use strict';

// Pure aggregation over joined request rows. No vscode / fs dependencies.

const { inputTokensFromPct, contextWindowFor } = require('./estimate');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SPARK_BUCKETS = 40;
const HEALTH_BUCKETS = 36;
const RECENT_SPEED_LIMIT = 14;
// Heatmap: always 7 rows, at most 53 columns. Each cell covers the smallest of
// these steps that fits the range; past 12 h the cells become days.
const HM_ROWS = 7;
const HM_MAX_COLS = 53;
const HM_MAX_CELLS = HM_ROWS * HM_MAX_COLS;
const MINUTE = 60_000;
const HM_UNITS = [5, 10, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720].map((m) => m * MINUTE);

/** Range keys; the UI translates them (key 'range.<key>', or 'range.cycleFallback'). */
const RANGE_KEYS = /** @type {const} */ (['cycle', 'today', 'yesterday', '24h', 'week', '7d', 'month', '30d', 'all']);

/** Canonical display order and palette keys for context window breakdown categories. */
const CONTEXT_CATEGORY_ORDER = /** @type {const} */ ([
  'messages',
  'toolIO',
  'steering',
  'attached',
  'skills',
  'mcpTools',
  'memory',
  'system',
  'other',
]);

/** @param {number} t */
function startOfDay(t) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** DST-safe day arithmetic in local time. @param {number} t @param {number} n */
function addDays(t, n) {
  const d = new Date(t);
  d.setDate(d.getDate() + n);
  return d.getTime();
}

/** Monday 00:00 of the week containing t. @param {number} t */
function startOfWeek(t) {
  const d = new Date(startOfDay(t));
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

/** 1st of the local calendar month at 00:00. @param {number} t */
function startOfMonth(t) {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

/**
 * Linear-interpolated percentile on an ascending numeric array.
 * @param {number[]} sorted
 * @param {number} p 0..1
 */
function percentileSorted(sorted, p) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/**
 * Peak request speed with Tukey upper-fence filtering so isolated buffered
 * tail-flush spikes do not distort the reported peak when enough samples exist.
 * @param {number[]} speeds
 */
function robustPeakSpeed(speeds) {
  if (!speeds.length) return null;
  if (speeds.length < 4) return Math.max(...speeds);
  const sorted = [...speeds].sort((a, b) => a - b);
  const q1 = percentileSorted(sorted, 0.25) ?? sorted[0];
  const q3 = percentileSorted(sorted, 0.75) ?? sorted[sorted.length - 1];
  const iqr = q3 - q1;
  if (!(iqr > 0)) return sorted[sorted.length - 1];
  const fence = q3 + 1.5 * iqr;
  const inliers = sorted.filter((x) => x <= fence);
  return inliers.length ? inliers[inliers.length - 1] : sorted[sorted.length - 1];
}

/**
 * @typedef {{ key: string, label: string, from: number, to: number, resetAt?: string | null, utc?: boolean, ended?: boolean }} Range
 */

/**
 * @param {string | null | undefined} key
 * @param {{ now: number, quota?: { resetAt?: string | null } | null, earliest?: number | null }} ctx
 * @returns {Range}
 */
function resolveRange(key, { now, quota, earliest }) {
  const to = now + 1;
  switch (key) {
    case 'today':
      return { key, label: 'range.today', from: startOfDay(now), to };
    case 'yesterday': {
      const today0 = startOfDay(now);
      return { key, label: 'range.yesterday', from: addDays(today0, -1), to: today0, ended: true };
    }
    case '24h':
      return { key, label: 'range.24h', from: now - DAY, to };
    case 'week':
      return { key, label: 'range.week', from: startOfWeek(now), to };
    case '7d':
      return { key, label: 'range.7d', from: now - 7 * DAY, to };
    case 'month':
      return { key, label: 'range.month', from: startOfMonth(now), to };
    case '30d':
      return { key, label: 'range.30d', from: now - 30 * DAY, to };
    case 'all':
      return { key, label: 'range.all', from: Math.min(earliest ?? now - 30 * DAY, now - HOUR), to };
    default: {
      const reset = quota?.resetAt ? Date.parse(quota.resetAt) : NaN;
      if (Number.isFinite(reset)) {
        const r = new Date(reset);
        const from = Date.UTC(r.getUTCFullYear(), r.getUTCMonth() - 1, r.getUTCDate(), r.getUTCHours(), r.getUTCMinutes());
        // Billing dates are shown as UTC calendar dates, like Kiro does.
        if (from < now) return { key: 'cycle', label: 'range.cycle', from, to, resetAt: quota?.resetAt ?? null, utc: true };
      }
      return { key: 'cycle', label: 'range.cycleFallback', from: now - 30 * DAY, to, resetAt: null };
    }
  }
}

/**
 * Build parent <-> subagent relationships across stored sessions.
 * @param {any[]} sessions
 */
function buildSubagentIndex(sessions) {
  /** @type {Map<string, any>} */
  const byId = new Map();
  for (const s of sessions) if (s && s.id) byId.set(s.id, s);
  /** @type {Map<string, string>} */
  const parentOf = new Map();
  /** @type {Map<string, string>} */
  const subNameOf = new Map();
  for (const s of sessions) {
    if (s.parentSessionId && s.parentSessionId !== s.id) {
      parentOf.set(s.id, s.parentSessionId);
    }
    if (Array.isArray(s.subagentRefs)) {
      for (const ref of s.subagentRefs) {
        if (!ref || !ref.id || ref.id === s.id) continue;
        if (ref.name) subNameOf.set(ref.id, ref.name);
        if (!parentOf.has(ref.id)) parentOf.set(ref.id, s.id);
      }
    }
  }
  /** @type {Map<string, any[]>} */
  const childrenOf = new Map();
  for (const [childId, parentId] of parentOf) {
    const child = byId.get(childId);
    if (!child) continue;
    const list = childrenOf.get(parentId) || [];
    list.push(child);
    childrenOf.set(parentId, list);
  }
  return { byId, parentOf, childrenOf, subNameOf };
}

/**
 * Prevent double-counting credits when both a parent session's `delegated` rows
 * and its child subagent sessions' own `main`/`aux` rows exist locally.
 * @param {any[]} rows
 * @param {any[]} sessions
 */
function dedupeDelegatedRows(rows, sessions) {
  if (!sessions || !sessions.length) return rows;
  const { byId, childrenOf } = buildSubagentIndex(sessions);
  if (!childrenOf.size) return rows;
  /** @type {Map<string, number>} */
  const scaleByParent = new Map();
  for (const [parentId, children] of childrenOf) {
    const parent = byId.get(parentId);
    if (!parent || !(parent.creditsDelegated > 0)) continue;
    let childCredits = 0;
    for (const c of children) {
      if (c.source !== 'legacy') childCredits += (c.creditsMain || 0) + (c.creditsAux || 0);
    }
    if (childCredits > 0) {
      const rem = Math.max(0, parent.creditsDelegated - childCredits);
      scaleByParent.set(parentId, rem / parent.creditsDelegated);
    }
  }
  if (!scaleByParent.size) return rows;
  /** @type {any[]} */
  const out = [];
  for (const r of rows) {
    if (r.kind === 'delegated' && scaleByParent.has(r.sessionId)) {
      const factor = /** @type {number} */ (scaleByParent.get(r.sessionId));
      if (factor <= 1e-9) continue;
      out.push({ ...r, credits: (r.credits || 0) * factor });
    } else {
      out.push(r);
    }
  }
  return out;
}

/**
 * Attach log timing to rows of turns that are still running (their requestIds are
 * only written at turn end), and keep log-only attempts such as errors.
 * @param {any[]} sessionRows
 * @param {any[]} logRows
 */
function reconcile(sessionRows, logRows) {
  const rows = sessionRows.map((r) => ({ ...r }));
  /** @type {Map<string, any[]>} */
  const pending = new Map();
  for (const r of rows) {
    if (r.kind !== 'main' || r.requestId || r.source === 'legacy') continue;
    const list = pending.get(r.sessionId) || [];
    list.push(r);
    pending.set(r.sessionId, list);
  }
  /** @type {Map<string, any[]>} */
  const logsBySession = new Map();
  for (const l of logRows) {
    const list = logsBySession.get(l.sessionId) || [];
    list.push(l);
    logsBySession.set(l.sessionId, list);
  }
  for (const [sid, logs] of logsBySession) {
    logs.sort((a, b) => a.ts - b.ts);
    const waiting = (pending.get(sid) || []).sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
    const oks = logs.filter((l) => l.outcome === 'ok');
    const used = new Set();
    for (let i = oks.length - 1, j = waiting.length - 1; i >= 0 && j >= 0; i--, j--) {
      const l = oks[i];
      Object.assign(waiting[j], {
        requestId: l.requestId,
        modelId: l.modelId ?? waiting[j].modelId,
        durationMs: l.durationMs,
        firstEventMs: l.firstEventMs,
        firstVisibleMs: l.firstVisibleMs,
        outcome: l.outcome,
        isRetry: l.isRetry,
        isFallback: l.isFallback,
      });
      used.add(l);
    }
    for (const l of logs) {
      if (used.has(l)) continue;
      rows.push({
        ...l,
        kind: 'main',
        seq: null,
        turnId: null,
        contextPct: null,
        credits: null,
        estInputTokens: null,
        estOutputTokens: null,
        status: null,
        compacted: 0,
        logOnly: true,
      });
    }
  }
  return rows;
}

/**
 * Resolve effective context window for a model, preferring explicit per-model user
 * overrides, then Kiro's native reported session window, then default window.
 * @param {string | null | undefined} modelId
 * @param {import('./estimate').WindowSettings} settings
 * @param {number | null | undefined} [nativeWindow]
 */
function effectiveWindowFor(modelId, settings, nativeWindow) {
  const map = settings?.modelContextWindows || {};
  if (modelId && typeof map[modelId] === 'number' && map[modelId] > 0) return map[modelId];
  if (typeof nativeWindow === 'number' && nativeWindow > 0) return nativeWindow;
  return contextWindowFor(modelId, settings);
}

/**
 * @param {any[]} rows
 * @param {import('./estimate').WindowSettings} settings
 */
function enrichRows(rows, settings) {
  for (const r of rows) {
    r.kind = r.kind || 'main';
    r.creditsKnown = typeof r.credits === 'number';
    r.credits = r.creditsKnown ? r.credits : 0;
    const win = effectiveWindowFor(r.modelId, settings, r.sessionWindow);
    r.inputTokens =
      typeof r.estInputTokens === 'number'
        ? r.estInputTokens
        : typeof r.contextPct === 'number' && Number.isFinite(r.contextPct)
          ? Math.round((r.contextPct / 100) * win)
          : inputTokensFromPct(r.contextPct, r.modelId, settings) ?? 0;
    r.outputTokens = typeof r.estOutputTokens === 'number' ? r.estOutputTokens : 0;
    if (!r.outcome) r.outcome = r.status === 'ok' || r.status === 'cancelled' ? r.status : 'unknown';
    const ttft = r.firstEventMs ?? r.firstVisibleMs ?? 0;
    const gen = typeof r.durationMs === 'number' ? r.durationMs - ttft : null;
    if (r.source === 'legacy' || !(r.outputTokens > 0) || typeof r.durationMs !== 'number' || r.durationMs <= 0) {
      r.speed = null;
    } else if (gen != null && gen >= 500) {
      if (gen < 1500 && r.durationMs >= 5000 && gen / r.durationMs < 0.08 && r.outputTokens >= 300) {
        // Buffered large tool-call tail flush: fall back to end-to-end request duration.
        r.speed = r.outputTokens / (r.durationMs / 1000);
      } else {
        r.speed = r.outputTokens / (gen / 1000);
      }
    } else if (gen != null && gen >= 80 && r.outputTokens <= 200) {
      // Short reply that finished streaming in 80-499ms after first token.
      const raw = r.outputTokens / (gen / 1000);
      r.speed = raw <= 260 ? raw : r.outputTokens / (r.durationMs / 1000);
    } else if (r.durationMs >= 200) {
      // Single-chunk short response where firstEventMs ~= durationMs.
      r.speed = r.outputTokens / (r.durationMs / 1000);
    } else {
      r.speed = null;
    }
  }
  return rows;
}

/** @param {number} from @param {number} to @param {number} n @param {number} t */
function bucketOf(from, to, n, t) {
  const i = Math.floor(((t - from) / (to - from)) * n);
  return i < 0 || i >= n ? -1 : i;
}

/**
 * Cell boundaries on the local wall clock (12:00, 14:00, ...), so they stay on
 * round hours across daylight-saving changes. Returns null if more than `max`
 * cells would be needed.
 * @param {number} from @param {number} to @param {number} stepMin @param {number} max
 */
function localBounds(from, to, stepMin, max) {
  const d = new Date(from);
  const y = d.getFullYear();
  const mo = d.getMonth();
  const day = d.getDate();
  const first = Math.floor((d.getHours() * 60 + d.getMinutes()) / stepMin) * stepMin;
  /** @type {number[]} */
  const out = [];
  for (let i = 0; out.length <= max; i++) {
    const t = new Date(y, mo, day, 0, first + i * stepMin).getTime();
    // Times inside a skipped DST hour normalize forward; keep boundaries increasing.
    if (out.length && t <= out[out.length - 1]) continue;
    out.push(t);
    if (t >= to) return out;
  }
  return null;
}

/** @param {any[]} rows @param {Range} range */
function buildHeatmap(rows, range) {
  const blank = () => ({ requests: 0, tokens: 0, credits: 0 });
  /** @param {any} c @param {any} r */
  const add = (c, r) => {
    if (r.kind === 'main') {
      c.requests++;
      c.tokens += r.inputTokens + r.outputTokens;
    }
    c.credits += r.credits;
  };
  // Window to draw. Ranges shorter than a day show the whole day, so "today"
  // keeps its shape in the morning. Closed historical ranges like "yesterday" keep their bounds.
  let from = range.from;
  let to = range.to;
  if (to - from < DAY && !range.ended) {
    from = startOfDay(from);
    to = Math.max(to, addDays(from, 1));
  }

  /** @type {number[]} bucket boundaries, length = buckets + 1 */
  let bounds = [];
  let unit = DAY;
  for (const u of HM_UNITS) {
    const b = localBounds(from, to, u / MINUTE, HM_MAX_CELLS);
    if (b) {
      bounds = b;
      unit = u;
      break;
    }
  }
  if (!bounds.length) {
    // Daily cells, Monday on top, last 53 weeks at most (GitHub layout).
    const s = Math.max(startOfWeek(from), addDays(startOfWeek(to - 1), -7 * (HM_MAX_COLS - 1)));
    for (let d = s; d < to; d = addDays(d, 1)) bounds.push(d);
    bounds.push(addDays(bounds[bounds.length - 1], 1));
  }

  const n = bounds.length - 1;
  const cols = Math.ceil(n / HM_ROWS);
  /** @type {Array<Array<(ReturnType<typeof blank> & { t0: number, t1: number }) | null>>} */
  const cells = Array.from({ length: cols }, (_, c) =>
    Array.from({ length: HM_ROWS }, (_, r) => {
      const i = c * HM_ROWS + r;
      if (i >= n) return null;
      const t0 = bounds[i];
      const t1 = bounds[i + 1];
      // Padding before the range and time that has not happened yet stay blank.
      return t1 <= range.from || t0 >= range.to ? null : { t0, t1, ...blank() };
    }),
  );
  for (const r of rows) {
    if (r.ts == null || r.ts < bounds[0] || r.ts >= bounds[n]) continue;
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bounds[mid] <= r.ts) lo = mid;
      else hi = mid - 1;
    }
    const c = cells[Math.floor(lo / HM_ROWS)][lo % HM_ROWS];
    if (c) add(c, r);
  }
  return {
    unit,
    rows: HM_ROWS,
    cols,
    start: bounds[0],
    end: bounds[n],
    colStarts: Array.from({ length: cols }, (_, c) => bounds[c * HM_ROWS]),
    cells,
  };
}

/** @param {any[]} main @param {Range} range */
function buildHealth(main, range) {
  /** @type {Map<string, { model: string, ok: number, error: number, cancelled: number, total: number, ttftSum: number, ttftN: number, speedTok: number, speedMs: number, speeds: number[], buckets: Array<{ ok: number, error: number, cancelled: number, total: number }> }>} */
  const by = new Map();
  for (const r of main) {
    if (!r.modelId || r.ts == null) continue;
    let m = by.get(r.modelId);
    if (!m) {
      m = {
        model: r.modelId,
        ok: 0,
        error: 0,
        cancelled: 0,
        total: 0,
        ttftSum: 0,
        ttftN: 0,
        speedTok: 0,
        speedMs: 0,
        speeds: [],
        buckets: Array.from({ length: HEALTH_BUCKETS }, () => ({ ok: 0, error: 0, cancelled: 0, total: 0 })),
      };
      by.set(r.modelId, m);
    }
    const key = r.outcome === 'ok' ? 'ok' : r.outcome === 'error' ? 'error' : r.outcome === 'cancelled' ? 'cancelled' : null;
    m.total++;
    if (key) m[key]++;
    if (typeof r.firstEventMs === 'number') {
      m.ttftSum += r.firstEventMs;
      m.ttftN++;
    }
    if (r.speed != null && r.speed > 0) {
      m.speedTok += r.outputTokens;
      m.speedMs += (r.outputTokens / r.speed) * 1000;
      m.speeds.push(r.speed);
    }
    const i = bucketOf(range.from, range.to, HEALTH_BUCKETS, r.ts);
    if (i >= 0) {
      m.buckets[i].total++;
      if (key) m.buckets[i][key]++;
    }
  }
  let ok = 0;
  let error = 0;
  const models = [...by.values()]
    .sort((a, b) => b.total - a.total)
    .map((m) => {
      ok += m.ok;
      error += m.error;
      const { ttftSum, ttftN, speedTok, speedMs, speeds, ...rest } = m;
      return {
        ...rest,
        rate: m.ok + m.error > 0 ? m.ok / (m.ok + m.error) : null,
        avgTtftMs: ttftN > 0 ? ttftSum / ttftN : null,
        avgSpeed: speedMs > 0 ? speedTok / (speedMs / 1000) : null,
        peakSpeed: robustPeakSpeed(speeds),
      };
    });
  return { overall: ok + error > 0 ? ok / (ok + error) : null, models, bucketMs: (range.to - range.from) / HEALTH_BUCKETS, from: range.from };
}

/** @param {Map<string, number>} map @param {number} top */
function topItems(map, top) {
  const sorted = [...map.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const items = sorted.slice(0, top).map(([label, value]) => ({ label, value }));
  const rest = sorted.slice(top).reduce((s, [, v]) => s + v, 0);
  if (rest > 0) items.push({ label: '@other', value: rest });
  return items;
}

/** @param {any[]} rows */
function buildDistribution(rows) {
  /** @type {Map<string, number>} */
  const tokens = new Map();
  /** @type {Map<string, number>} */
  const credits = new Map();
  for (const r of rows) {
    if (r.kind === 'main') {
      const m = r.modelId || '@unknown';
      tokens.set(m, (tokens.get(m) || 0) + r.inputTokens + r.outputTokens);
      credits.set(m, (credits.get(m) || 0) + r.credits);
    } else {
      const label = r.kind === 'aux' ? '@aux' : '@delegated';
      credits.set(label, (credits.get(label) || 0) + r.credits);
    }
  }
  return { tokens: topItems(tokens, 5), credits: topItems(credits, 5) };
}

/**
 * Aggregate top tools across sessions active within `range`.
 * @param {any[] | undefined} sessions
 * @param {Range} range
 * @param {number} [top]
 */
function buildTopTools(sessions, range, top = 8) {
  if (!Array.isArray(sessions) || !sessions.length) return [];
  /** @type {Map<string, { name: string, count: number, durationMs: number, tokens: number, errors: number }>} */
  const byName = new Map();
  for (const s of sessions) {
    if ((s.updatedAt ?? 0) < range.from || !Array.isArray(s.toolStats)) continue;
    for (const t of s.toolStats) {
      if (!t || !t.name) continue;
      let cur = byName.get(t.name);
      if (!cur) {
        cur = { name: t.name, count: 0, durationMs: 0, tokens: 0, errors: 0 };
        byName.set(t.name, cur);
      }
      cur.count += t.count || 0;
      cur.durationMs += t.durationMs || 0;
      cur.tokens += t.tokens || 0;
      cur.errors += t.errors || 0;
    }
  }
  return [...byName.values()]
    .filter((t) => t.count > 0)
    .sort((a, b) => b.count - a.count || b.tokens - a.tokens || b.durationMs - a.durationMs)
    .slice(0, top);
}

/**
 * @param {any[]} rows enriched rows within range
 * @param {{ range: Range, price: number, sessions?: any[] }} ctx
 */
function buildOverview(rows, { range, price, sessions }) {
  const main = rows.filter((r) => r.kind === 'main');
  const totals = {
    requests: main.length,
    ok: 0,
    errors: 0,
    cancelled: 0,
    inputTokens: 0,
    outputTokens: 0,
    credits: 0,
    usd: 0,
    avgCredits: /** @type {number | null} */ (null),
    avgTtftMs: /** @type {number | null} */ (null),
    p95TtftMs: /** @type {number | null} */ (null),
    avgSpeed: /** @type {number | null} */ (null),
    peakSpeed: /** @type {number | null} */ (null),
    compactions: 0,
    legacyRequests: 0,
  };
  let mainCredits = 0;
  let metered = 0;
  let ttft = 0;
  /** @type {number[]} */
  const ttfts = [];
  let speedTok = 0;
  let speedMs = 0;
  /** @type {number[]} */
  const speeds = [];
  for (const r of main) {
    if (r.outcome === 'ok') totals.ok++;
    else if (r.outcome === 'error') totals.errors++;
    else if (r.outcome === 'cancelled') totals.cancelled++;
    if (r.source === 'legacy') totals.legacyRequests++;
    if (r.compacted) totals.compactions++;
    totals.inputTokens += r.inputTokens;
    totals.outputTokens += r.outputTokens;
    if (r.credits > 0) {
      mainCredits += r.credits;
      metered++;
    }
    if (typeof r.firstEventMs === 'number') {
      ttft += r.firstEventMs;
      ttfts.push(r.firstEventMs);
    }
    if (r.speed != null && r.speed > 0) {
      speedTok += r.outputTokens;
      speedMs += (r.outputTokens / r.speed) * 1000;
      speeds.push(r.speed);
    }
  }
  for (const r of rows) totals.credits += r.credits;
  totals.usd = totals.credits * price;
  totals.avgCredits = metered ? mainCredits / metered : null;
  totals.avgTtftMs = ttfts.length ? ttft / ttfts.length : null;
  if (ttfts.length) {
    ttfts.sort((a, b) => a - b);
    totals.p95TtftMs = percentileSorted(ttfts, 0.95);
  }
  totals.avgSpeed = speedMs > 0 ? speedTok / (speedMs / 1000) : null;
  totals.peakSpeed = robustPeakSpeed(speeds);

  const spark = {
    requests: new Array(SPARK_BUCKETS).fill(0),
    tokens: new Array(SPARK_BUCKETS).fill(0),
    credits: new Array(SPARK_BUCKETS).fill(0),
  };
  for (const r of rows) {
    if (r.ts == null) continue;
    const i = bucketOf(range.from, range.to, SPARK_BUCKETS, r.ts);
    if (i < 0) continue;
    if (r.kind === 'main') {
      spark.requests[i]++;
      spark.tokens[i] += r.inputTokens + r.outputTokens;
    }
    spark.credits[i] += r.credits;
  }
  return {
    totals,
    spark,
    heatmap: buildHeatmap(rows, range),
    health: buildHealth(main, range),
    distribution: buildDistribution(rows),
    topTools: buildTopTools(sessions, range),
  };
}

/**
 * @param {any[]} rows
 * @param {{ model?: string, session?: string, outcome?: string }} [filters]
 * @param {number} [limit]
 */
function buildRequestList(rows, filters = {}, limit = 500) {
  const main = rows.filter((r) => r.kind === 'main');
  const models = [...new Set(main.map((r) => r.modelId).filter(Boolean))].sort();
  /** @type {Map<string, { id: string, title: string, last: number }>} */
  const sessions = new Map();
  for (const r of main) {
    const s = sessions.get(r.sessionId);
    if (!s || (r.ts ?? 0) > s.last) sessions.set(r.sessionId, { id: r.sessionId, title: r.sessionTitle || r.sessionId, last: r.ts ?? 0 });
  }
  const list = main
    .filter((r) => (!filters.model || r.modelId === filters.model) && (!filters.session || r.sessionId === filters.session) && (!filters.outcome || r.outcome === filters.outcome))
    .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
  return {
    total: list.length,
    truncated: list.length > limit,
    models,
    sessions: [...sessions.values()].sort((a, b) => b.last - a.last).map(({ id, title }) => ({ id, title })),
    rows: list.slice(0, limit).map((r) => ({
      ts: r.ts,
      sessionId: r.sessionId,
      sessionTitle: r.sessionTitle,
      source: r.source,
      modelId: r.modelId,
      outcome: r.outcome,
      errorType: r.errorType ?? null,
      isRetry: !!r.isRetry,
      isFallback: !!r.isFallback,
      compacted: !!r.compacted,
      contextPct: r.contextPct ?? null,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      credits: r.creditsKnown ? r.credits : null,
      ttftMs: r.firstEventMs ?? null,
      durationMs: r.durationMs ?? null,
      speed: r.speed,
    })),
  };
}

/**
 * Normalize raw session context breakdown against the resolved context window and
 * server-reported usage percentage so categories sum cleanly to usedTokens.
 * @param {any} session
 * @param {number} windowTokens
 * @param {number | null} usedTokens
 */
function buildContextBreakdown(session, windowTokens, usedTokens) {
  const cb = session?.contextBreakdown;
  if (!cb || typeof cb !== 'object' || session.source === 'legacy' || !(windowTokens > 0)) return null;

  /** @type {Record<string, number>} */
  const raw = {
    messages: Math.max(0, Math.round(cb.messages || 0)),
    toolIO: Math.max(0, Math.round(cb.toolIO || 0)),
    steering: Math.max(0, Math.round(cb.steering || 0)),
    attached: Math.max(0, Math.round(cb.attached || 0)),
    skills: Math.max(0, Math.round(cb.skills || 0)),
    mcpTools: Math.max(0, Math.round(cb.mcpTools || 0)),
    memory: Math.max(0, Math.round(cb.memory || 0)),
    system: Math.max(0, Math.round(cb.system || 0)),
    other: Math.max(0, Math.round(cb.other || 0)),
  };

  if (cb.source === 'estimated' && usedTokens != null && usedTokens >= 0) {
    const visibleKeys = ['messages', 'toolIO', 'steering', 'attached', 'skills', 'mcpTools', 'memory'];
    const visibleSum = visibleKeys.reduce((s, k) => s + raw[k], 0);
    let inferredSys = 0;
    if (typeof cb.firstPct === 'number' && cb.firstPct > 0) {
      const firstTotal = Math.round((cb.firstPct / 100) * windowTokens);
      inferredSys = Math.max(0, firstTotal - Math.max(0, Math.round(cb.firstVisibleTokens || 0)));
    }
    if (visibleSum <= usedTokens) {
      raw.system = Math.min(inferredSys, usedTokens - visibleSum);
      raw.other = Math.max(0, usedTokens - visibleSum - raw.system);
    } else if (visibleSum > 0) {
      // Scale visible categories down proportionally when truncated or custom window is smaller.
      const scale = usedTokens / visibleSum;
      let acc = 0;
      for (const k of visibleKeys) {
        raw[k] = Math.floor(raw[k] * scale);
        acc += raw[k];
      }
      raw.messages += Math.max(0, usedTokens - acc);
      raw.system = 0;
      raw.other = 0;
    }
  } else if (cb.source === 'native' && usedTokens != null && usedTokens > 0) {
    const sum = CONTEXT_CATEGORY_ORDER.reduce((s, k) => s + raw[k], 0);
    if (sum < usedTokens) raw.other += usedTokens - sum;
  }

  const alwaysShow = new Set(['messages', 'toolIO', 'steering', 'mcpTools']);
  const categories = CONTEXT_CATEGORY_ORDER.filter((k) => raw[k] > 0 || alwaysShow.has(k)).map((key) => ({
    key,
    tokens: raw[key],
    pct: (raw[key] / windowTokens) * 100,
  }));

  const freeTokens = usedTokens != null ? Math.max(0, windowTokens - usedTokens) : null;
  const freePct = freeTokens != null ? (freeTokens / windowTokens) * 100 : null;
  return {
    source: cb.source || 'estimated',
    userTokens: Math.max(0, Math.round(cb.user || 0)),
    assistantTokens: Math.max(0, Math.round(cb.assistant || 0)),
    summaryTokens: Math.max(0, Math.round(cb.summary || 0)),
    categories,
    freeTokens,
    freePct,
  };
}

/**
 * Per-session statistics (the status bar tooltip and the session detail card).
 * @param {any} session
 * @param {any[]} rows enriched rows of this session
 * @param {{ price: number, settings: import('./estimate').WindowSettings, childStats?: any[], classifierCalls?: number }} ctx
 */
function buildSessionStats(session, rows, { price, settings, childStats = [], classifierCalls = 0 }) {
  const main = rows.filter((r) => r.kind === 'main').sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  let input = 0;
  let output = 0;
  let duration = 0;
  let durationN = 0;
  let ttft = 0;
  /** @type {number[]} */
  const ttfts = [];
  /** @type {number | null} */
  let latestTtftMs = null;
  let speedTokens = 0;
  let speedMs = 0;
  /** @type {number[]} */
  const speeds = [];
  let latest = null;
  /** @type {Array<{ ts: number | null, modelId: string | null, speed: number, outputTokens: number, ttftMs: number | null, durationMs: number | null }>} */
  const speedPoints = [];
  const outcomes = { ok: 0, error: 0, cancelled: 0, unknown: 0 };
  for (const r of main) {
    input += r.inputTokens;
    output += r.outputTokens;
    if (r.outcome in outcomes) outcomes[/** @type {keyof typeof outcomes} */ (r.outcome)]++;
    if (r.source !== 'legacy' && typeof r.durationMs === 'number') {
      duration += r.durationMs;
      durationN++;
    }
    if (typeof r.firstEventMs === 'number') {
      ttft += r.firstEventMs;
      ttfts.push(r.firstEventMs);
      latestTtftMs = r.firstEventMs;
    }
    if (r.speed != null && r.speed > 0) {
      speedTokens += r.outputTokens;
      speedMs += (r.outputTokens / r.speed) * 1000;
      speeds.push(r.speed);
      latest = r.speed;
      speedPoints.push({
        ts: r.ts ?? null,
        modelId: r.modelId ?? null,
        speed: r.speed,
        outputTokens: r.outputTokens,
        ttftMs: r.firstEventMs ?? null,
        durationMs: r.durationMs ?? null,
      });
    }
  }
  const legacy = session.source === 'legacy';
  const lastModel = main.length ? main[main.length - 1].modelId : session.modelId;
  const window = effectiveWindowFor(lastModel, settings, session.contextWindow);
  const ctxPct = typeof session.contextPct === 'number' && Number.isFinite(session.contextPct) ? session.contextPct : null;
  const ctxTokens = ctxPct != null ? Math.round((ctxPct / 100) * window) : null;
  const creditsTotal = legacy ? null : session.creditsMain + session.creditsDelegated + session.creditsAux;
  const modelTimeEstimated = durationN === 0;
  const sortedTtfts = [...ttfts].sort((a, b) => a - b);
  const recent = speedPoints.slice(-RECENT_SPEED_LIMIT);
  const recentAvg = recent.length ? recent.reduce((s, p) => s + p.speed, 0) / recent.length : null;
  const breakdown = buildContextBreakdown(session, window, ctxTokens);

  let subagents = null;
  if (childStats.length > 0) {
    let subTok = 0;
    let subReq = 0;
    let subTools = 0;
    let subChildCredits = 0;
    for (const cs of childStats) {
      subTok += cs.tokens?.total || 0;
      subReq += cs.requests || 0;
      subTools += cs.toolCalls || 0;
      subChildCredits += cs.credits?.total || 0;
    }
    const subCredits = Math.max(session.creditsDelegated || 0, subChildCredits);
    const ownNonDel = legacy ? 0 : (session.creditsMain || 0) + (session.creditsAux || 0);
    const combinedCredits = legacy ? subCredits : ownNonDel + subCredits;
    subagents = {
      count: childStats.length,
      items: childStats.map((cs) => ({
        id: cs.id,
        name: cs.subagentName || cs.title || cs.id,
        title: cs.title || cs.subagentName || cs.id,
        modelId: cs.modelId,
        contextPct: cs.context?.pct ?? null,
        contextTokens: cs.context?.tokens ?? null,
        window: cs.context?.window ?? window,
        tokensTotal: cs.tokens?.total || 0,
        credits: cs.credits?.total ?? null,
        usd: cs.credits?.usd ?? null,
        avgSpeed: cs.speed?.avg ?? null,
        requests: cs.requests || 0,
        toolCalls: cs.toolCalls || 0,
        updatedAt: cs.updatedAt ?? null,
      })),
      totals: {
        tokens: subTok,
        combinedTokens: input + output + subTok,
        requests: subReq,
        combinedRequests: main.length + subReq,
        toolCalls: subTools,
        combinedToolCalls: (session.toolCalls || 0) + subTools,
        credits: subCredits,
        combinedCredits,
        usd: subCredits * price,
        combinedUsd: combinedCredits * price,
      },
    };
  }

  return {
    id: session.id,
    title: session.title,
    source: session.source,
    env: session.env || 'local',
    envLabel: session.envLabel || null,
    workspace: session.workspaces?.[0] ?? null,
    modelId: lastModel,
    parentSessionId: session.parentSessionId || null,
    isSubagent: Boolean(session.parentSessionId || session.createdReason === 'subagent'),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    turns: session.turns,
    requests: main.length,
    toolCalls: session.toolCalls,
    compactions: session.compactions || 0,
    autoApprovals: Math.max(session.autoApprovals || 0, classifierCalls || 0),
    credits: legacy
      ? null
      : { main: session.creditsMain, delegated: session.creditsDelegated, aux: session.creditsAux, total: creditsTotal, usd: (creditsTotal ?? 0) * price },
    tokens: { input, output, total: input + output },
    context: {
      pct: ctxPct,
      tokens: ctxTokens,
      window,
      freeTokens: breakdown ? breakdown.freeTokens : ctxTokens != null ? Math.max(0, window - ctxTokens) : null,
      freePct: breakdown ? breakdown.freePct : ctxPct != null ? Math.max(0, 100 - ctxPct) : null,
      compactions: session.compactions || 0,
      breakdown,
    },
    timing: {
      avgTtftMs: ttfts.length ? ttft / ttfts.length : null,
      p95TtftMs: percentileSorted(sortedTtfts, 0.95),
      latestTtftMs,
      modelTimeMs: modelTimeEstimated ? (session.turnTimeMs > 0 ? Math.max(0, session.turnTimeMs - session.toolTimeMs) : null) : duration,
      modelTimeEstimated,
      toolTimeMs: session.toolTimeMs || null,
    },
    speed: {
      avg: speedMs > 0 ? speedTokens / (speedMs / 1000) : null,
      peak: robustPeakSpeed(speeds),
      latest,
      recentAvg,
      recent,
    },
    tools: Array.isArray(session.toolStats) ? session.toolStats : [],
    subagents,
    outcomes,
  };
}

/**
 * @param {any[]} sessions
 * @param {any[]} rows enriched rows (all time)
 * @param {Range} range
 */
function buildSessionList(sessions, rows, range) {
  /** @type {Map<string, { requests: number, tokens: number }>} */
  const agg = new Map();
  for (const r of rows) {
    if (r.kind !== 'main') continue;
    const a = agg.get(r.sessionId) || { requests: 0, tokens: 0 };
    a.requests++;
    a.tokens += r.inputTokens + r.outputTokens;
    agg.set(r.sessionId, a);
  }
  const { parentOf, childrenOf } = buildSubagentIndex(sessions);
  return sessions
    .filter((s) => (s.updatedAt ?? 0) >= range.from)
    .map((s) => ({
      id: s.id,
      title: s.title,
      source: s.source,
      env: s.env || 'local',
      envLabel: s.envLabel || null,
      workspace: s.workspaces?.[0] ?? null,
      modelId: s.modelId,
      parentSessionId: parentOf.get(s.id) || s.parentSessionId || null,
      isSubagent: Boolean(parentOf.get(s.id) || s.parentSessionId || s.createdReason === 'subagent'),
      subagentCount: (childrenOf.get(s.id) || []).length || (Array.isArray(s.subagentRefs) ? s.subagentRefs.length : 0),
      compactions: s.compactions || 0,
      updatedAt: s.updatedAt,
      turns: s.turns,
      requests: agg.get(s.id)?.requests ?? 0,
      tokens: agg.get(s.id)?.tokens ?? 0,
      credits: s.source === 'legacy' ? null : s.creditsMain + s.creditsDelegated + s.creditsAux,
      contextPct: s.contextPct,
    }));
}

/**
 * Credits per day. With `utc`, days are UTC calendar days, which is how Kiro
 * bills (the cycle resets at 00:00 UTC on the 1st); `day` is then a UTC midnight.
 * @param {any[]} rows @param {Range} range @param {{ utc?: boolean }} [opts]
 */
function buildDaily(rows, range, opts = {}) {
  const dayOf = opts.utc ? (/** @type {number} */ t) => Math.floor(t / DAY) * DAY : startOfDay;
  const next = opts.utc ? (/** @type {number} */ t) => t + DAY : (/** @type {number} */ t) => addDays(t, 1);
  /** @type {Array<{ day: number, credits: number, requests: number }>} */
  const days = [];
  for (let d = dayOf(range.from); d < range.to; d = next(d)) days.push({ day: d, credits: 0, requests: 0 });
  const index = new Map(days.map((d, i) => [d.day, i]));
  for (const r of rows) {
    if (r.ts == null) continue;
    const i = index.get(dayOf(r.ts));
    if (i == null) continue;
    days[i].credits += r.credits;
    if (r.kind === 'main') days[i].requests++;
  }
  return days;
}

/**
 * Daily burn rate and end-of-cycle projection from the current billing cycle.
 * Elapsed time is floored at 1 day so the first hours of a new cycle do not
 * extrapolate a noisy spike.
 * @param {{ used?: number | null, limit?: number | null, resetAt?: string | null } | null | undefined} quota
 * @param {Range} cycle
 * @param {number} now
 */
function buildQuotaForecast(quota, cycle, now) {
  if (!quota || typeof quota.used !== 'number' || typeof quota.limit !== 'number' || quota.limit <= 0) return null;
  const resetAt = quota.resetAt ? Date.parse(quota.resetAt) : NaN;
  if (!Number.isFinite(resetAt) || resetAt <= cycle.from) return null;
  const elapsedDays = Math.max(1, (now - cycle.from) / DAY);
  const remainingDays = Math.max(0, (resetAt - now) / DAY);
  const dailyAvg = quota.used / elapsedDays;
  const projected = quota.used + dailyAvg * remainingDays;
  const remainingCredits = Math.max(0, quota.limit - quota.used);
  const daysUntilLimit = remainingCredits <= 0 ? 0 : dailyAvg > 0 ? remainingCredits / dailyAvg : null;
  const runsOutBeforeReset = daysUntilLimit != null && daysUntilLimit > 0 && daysUntilLimit < remainingDays;
  return { dailyAvg, projected, remainingDays, remainingCredits, daysUntilLimit, runsOutBeforeReset };
}

/**
 * Evaluate optional daily and single-session credit warning thresholds.
 * `warn` triggers at >= 80% of a configured threshold; `over` triggers at >= 100%.
 * @param {{ sessionCredits?: number | null, todayCredits?: number | null, sessionLimit?: number, dailyLimit?: number }} opts
 */
function evaluateBudget({ sessionCredits = 0, todayCredits = 0, sessionLimit = 0, dailyLimit = 0 } = {}) {
  const rank = { ok: 0, warn: 1, over: 2 };
  /** @param {number} used @param {number} limit */
  const check = (used, limit) => {
    if (!(typeof limit === 'number' && limit > 0)) return null;
    const u = typeof used === 'number' && Number.isFinite(used) ? Math.max(0, used) : 0;
    const pct = (u / limit) * 100;
    const state = u >= limit - 1e-9 ? /** @type {const} */ ('over') : pct >= 80 - 1e-9 ? /** @type {const} */ ('warn') : /** @type {const} */ ('ok');
    return { used: u, limit, pct, state };
  };
  const session = check(sessionCredits ?? 0, sessionLimit);
  const daily = check(todayCredits ?? 0, dailyLimit);
  /** @type {'ok' | 'warn' | 'over'} */
  let level = 'ok';
  if (session && rank[session.state] > rank[level]) level = session.state;
  if (daily && rank[daily.state] > rank[level]) level = daily.state;
  return { level, session, daily };
}

module.exports = {
  RANGE_KEYS,
  CONTEXT_CATEGORY_ORDER,
  RECENT_SPEED_LIMIT,
  resolveRange,
  reconcile,
  dedupeDelegatedRows,
  buildSubagentIndex,
  enrichRows,
  effectiveWindowFor,
  robustPeakSpeed,
  percentileSorted,
  buildContextBreakdown,
  buildTopTools,
  buildOverview,
  buildHeatmap,
  buildHealth,
  buildRequestList,
  buildSessionStats,
  buildSessionList,
  buildDaily,
  buildQuotaForecast,
  evaluateBudget,
  startOfDay,
  startOfWeek,
  startOfMonth,
};
