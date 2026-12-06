'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const a = require('../src/core/analytics');
const f = require('../src/format');

const settings = { contextWindowTokens: 1_000_000, modelContextWindows: { small: 200_000 } };
const T0 = new Date(2026, 10, 25, 10, 0, 0).getTime();

test('reconcile attaches log timing to running-turn rows and keeps log-only errors', () => {
  const sessionRows = [
    { sessionId: 's1', kind: 'main', requestId: 'r1', ts: T0, outcome: 'ok', durationMs: 1000 },
    { sessionId: 's1', kind: 'main', requestId: null, ts: T0 + 10_000 },
    { sessionId: 's1', kind: 'main', requestId: null, ts: T0 + 20_000 },
  ];
  const logRows = [
    { sessionId: 's1', requestId: 'x-old', ts: T0 + 1000, outcome: 'ok', durationMs: 5 },
    { sessionId: 's1', requestId: 'r2', ts: T0 + 9_000, outcome: 'ok', durationMs: 2000, firstEventMs: 500 },
    { sessionId: 's1', requestId: 'r3', ts: T0 + 19_000, outcome: 'ok', durationMs: 3000, firstEventMs: 600 },
    { sessionId: 's1', requestId: 'e1', ts: T0 + 15_000, outcome: 'error', errorType: 'Boom' },
  ];
  const rows = a.reconcile(sessionRows, logRows);
  assert.equal(rows[1].requestId, 'r2');
  assert.equal(rows[2].requestId, 'r3');
  assert.equal(rows[2].firstEventMs, 600);
  const extra = rows.slice(3).map((r) => r.requestId).sort();
  assert.deepEqual(extra, ['e1', 'x-old']);
  assert.ok(rows.slice(3).every((r) => r.logOnly && r.kind === 'main'));
});

test('enrichRows converts context percentage with per-model windows and guards buffered tail flushes', () => {
  const rows = a.enrichRows(
    [
      { kind: 'main', modelId: 'big', contextPct: 10, credits: 1, estOutputTokens: 100, durationMs: 2500, firstEventMs: 500, status: 'ok' },
      { kind: 'main', modelId: 'small', contextPct: 10, credits: null, estOutputTokens: 0, status: 'cancelled' },
      { kind: 'main', modelId: 'old', estInputTokens: 42, estOutputTokens: 7, source: 'legacy', durationMs: 9000, status: 'ok' },
      // Buffered tail flush: 600 tokens emitted in last 600ms of a 10,000ms call -> uses 10s (60 tok/s) instead of 1000 tok/s.
      { kind: 'main', modelId: 'big', contextPct: 5, credits: 0.5, estOutputTokens: 600, durationMs: 10_000, firstEventMs: 9400, status: 'ok' },
      // Short reply: 39 tokens streamed in 300ms after a 4.7s TTFT -> computes speed instead of returning null.
      { kind: 'main', modelId: 'big', contextPct: 0.8, credits: 0.1, estOutputTokens: 39, durationMs: 5000, firstEventMs: 4700, status: 'ok' },
    ],
    settings,
  );
  assert.equal(rows[0].inputTokens, 100_000);
  assert.equal(rows[0].speed, 50); // 100 tokens over 2 s of generation
  assert.equal(rows[1].inputTokens, 20_000);
  assert.equal(rows[1].credits, 0);
  assert.equal(rows[1].creditsKnown, false);
  assert.equal(rows[1].outcome, 'cancelled');
  assert.equal(rows[2].inputTokens, 42);
  assert.equal(rows[2].speed, null);
  assert.equal(rows[3].speed, 60);
  assert.equal(rows[4].speed, 130);
  assert.equal(a.robustPeakSpeed([80, 85, 90, 95, 900]), 95);
});

test('overview totals, heatmap, model speed, and top tools', () => {
  const range = { key: '24h', label: '', from: T0 - 3_600_000, to: T0 + 3_600_000 };
  const rows = a.enrichRows(
    [
      { kind: 'main', sessionId: 's', modelId: 'm1', ts: T0, contextPct: 1, credits: 0.5, estOutputTokens: 100, durationMs: 2000, outcome: 'ok', firstEventMs: 1000, compacted: true },
      { kind: 'main', sessionId: 's', modelId: 'm1', ts: T0 + 60_000, contextPct: 2, credits: 0.25, estOutputTokens: 20, outcome: 'error', firstEventMs: 3000 },
      { kind: 'main', sessionId: 's', modelId: 'm2', ts: T0 + 120_000, credits: 0, outcome: 'cancelled' },
      { kind: 'aux', sessionId: 's', ts: T0 + 130_000, credits: 0.05 },
    ],
    settings,
  );
  const sessions = [{ id: 's', updatedAt: T0 + 60_000, toolStats: [{ name: 'read_file', count: 4, durationMs: 800, tokens: 3000, errors: 0 }] }];
  const o = a.buildOverview(rows, { range, price: 0.04, sessions });
  assert.equal(o.totals.requests, 3);
  assert.equal(o.totals.ok, 1);
  assert.equal(o.totals.errors, 1);
  assert.equal(o.totals.cancelled, 1);
  assert.equal(o.totals.compactions, 1);
  assert.equal(o.totals.inputTokens, 30_000);
  assert.equal(o.totals.outputTokens, 120);
  assert.ok(Math.abs(o.totals.credits - 0.8) < 1e-9);
  assert.ok(Math.abs(o.totals.avgCredits - 0.375) < 1e-9);
  assert.equal(o.totals.avgTtftMs, 2000);
  assert.equal(o.totals.avgSpeed, 100);
  assert.equal(o.heatmap.unit, 5 * 60_000); // a 2-hour range is drawn as a whole day of 5-minute cells
  const busy = o.heatmap.cells.flat().filter((c) => c && c.requests > 0);
  assert.equal(busy.length, 1); // everything happened within 10:00–10:05
  assert.equal(busy[0].requests, 3);
  assert.equal(busy[0].t0, T0);
  assert.ok(Math.abs(busy[0].credits - 0.8) < 1e-9);
  assert.equal(o.health.overall, 0.5);
  assert.deepEqual(o.health.models.map((m) => [m.model, m.rate, m.avgSpeed]), [['m1', 0.5, 100], ['m2', null, null]]);
  assert.equal(o.distribution.credits.find((x) => x.label === '@aux').value, 0.05);
  assert.equal(o.topTools.length, 1);
  assert.equal(o.topTools[0].name, 'read_file');
});

test('heatmap picks a cell size that fills 7 rows and up to 53 columns for every range', () => {
  const MIN = 60_000;
  const H = 60 * MIN;
  const D = 24 * H;
  const now = new Date(2026, 10, 25, 9, 30).getTime(); // Wednesday morning
  const cases = [
    // [range, expected cell size]
    [{ from: a.startOfDay(now), to: now + 1 }, 5 * MIN], // today: whole day
    [a.resolveRange('yesterday', { now }), 5 * MIN], // yesterday: closed 24h day
    [{ from: now - D, to: now + 1 }, 5 * MIN],
    [{ from: now - 7 * D, to: now + 1 }, 30 * MIN],
    [{ from: now - 30 * D, to: now + 1 }, 2 * H], // the billing-cycle case from the screenshot
    [{ from: now - 90 * D, to: now + 1 }, 6 * H],
    [{ from: now - 400 * D, to: now + 1 }, D],
  ];
  for (const [r, unit] of cases) {
    const h = a.buildHeatmap([], { key: 'x', label: '', ...r });
    const label = `${Math.round((r.to - r.from) / H)}h range`;
    assert.equal(h.unit, unit, label);
    assert.ok(h.cols <= 53, `${label}: ${h.cols} columns`);
    assert.ok(h.cols >= 27, `${label}: only ${h.cols} columns`);
    assert.equal(h.cells.length, h.cols);
    assert.ok(h.cells.every((col) => col.length === 7));
    assert.equal(h.colStarts.length, h.cols);
    const cells = h.cells.flat().filter(Boolean);
    for (let i = 1; i < cells.length; i++) assert.equal(cells[i].t0, cells[i - 1].t1, `${label}: gap at ${i}`);
    assert.ok(cells.at(-1).t1 >= r.to - 1, `${label}: reaches end`);
    if (unit < D) assert.ok(cells[0].t0 <= r.from, `${label}: covers the start`);
    if (unit < D) assert.ok(cells.every((c) => (new Date(c.t0).getHours() * 60 + new Date(c.t0).getMinutes()) % (unit / MIN) === 0), `${label}: aligned`);
  }
  const today = a.buildHeatmap([], { key: 'today', label: '', from: a.startOfDay(now), to: now + 1 });
  assert.equal(today.end - today.start, D);
  assert.ok(today.cells.flat().filter(Boolean).every((c) => c.t0 <= now));
  const year = a.buildHeatmap([], { key: 'all', label: '', from: now - 400 * D, to: now + 1 });
  assert.equal(new Date(year.start).getDay(), 1);
  assert.equal(year.cols, 53);
});

test('heatmap puts each request in the cell that contains it', () => {
  const now = new Date(2026, 10, 25, 9, 30).getTime();
  const from = now - 30 * 86_400_000;
  const t = new Date(2026, 10, 24, 13, 59).getTime(); // falls in the 12:00–14:00 cell
  const rows = a.enrichRows([{ kind: 'main', ts: t, contextPct: 1, credits: 2, estOutputTokens: 0, status: 'ok' }], settings);
  const h = a.buildHeatmap(rows, { key: '30d', label: '', from, to: now + 1 });
  const hit = h.cells.flat().filter((c) => c && c.requests);
  assert.equal(hit.length, 1);
  assert.equal(hit[0].t0, new Date(2026, 10, 24, 12, 0).getTime());
  assert.equal(hit[0].credits, 2);
  assert.equal(hit[0].tokens, 10_000);
});

test('resolveRange supports cycle, today, yesterday, week, month and fallback', () => {
  const now = Date.parse('2026-11-26T06:00:00Z');
  const r = a.resolveRange('cycle', { now, quota: { resetAt: '2026-12-01T00:00:00.000Z' } });
  assert.equal(r.from, Date.parse('2026-11-01T00:00:00Z'));
  assert.equal(r.label, 'range.cycle');
  assert.equal(r.utc, true);
  const fallback = a.resolveRange('cycle', { now, quota: null });
  assert.equal(fallback.from, now - 30 * 86_400_000);
  assert.equal(fallback.label, 'range.cycleFallback');
  assert.equal(a.resolveRange('today', { now }).from, a.startOfDay(now));
  const yest = a.resolveRange('yesterday', { now });
  assert.equal(yest.to, a.startOfDay(now));
  assert.equal(yest.ended, true);
  assert.equal(a.resolveRange('week', { now }).from, a.startOfWeek(now));
  assert.equal(a.resolveRange('month', { now }).from, a.startOfMonth(now));
});

test('session stats normalize context breakdown, recent 14 throughput, and subagent de-duplication', () => {
  const session = {
    id: 's',
    source: 'v1',
    title: 't',
    workspaces: ['d:\\p'],
    modelId: 'm',
    creditsMain: 2,
    creditsDelegated: 0.5,
    creditsAux: 0.1,
    contextPct: 5,
    turns: 2,
    toolCalls: 3,
    turnTimeMs: 10_000,
    toolTimeMs: 4_000,
    contextBreakdown: {
      source: 'estimated',
      firstPct: 1.2,
      firstVisibleTokens: 2000,
      messages: 15000,
      user: 5000,
      assistant: 10000,
      summary: 0,
      toolIO: 20000,
      steering: 1500,
      skills: 0,
      mcpTools: 500,
      memory: 0,
      attached: 1000,
      system: 0,
      other: 0,
    },
  };
  const rawRequests = Array.from({ length: 16 }, (_, i) => ({
    kind: 'main',
    sessionId: 's',
    modelId: 'm',
    ts: T0 + i * 5000,
    contextPct: 5,
    credits: 2 / 16,
    estOutputTokens: 100 + i * 10,
    durationMs: 2000,
    firstEventMs: 400 + i * 20,
    status: 'ok',
  }));
  const rows = a.enrichRows(rawRequests, settings);
  const childSession = { id: 'c1', parentSessionId: 's', source: 'v1', title: 'Worker', creditsMain: 0.45, creditsDelegated: 0, creditsAux: 0.05, contextPct: 2, turns: 1, toolCalls: 2, turnTimeMs: 2000, toolTimeMs: 500 };
  const childRows = a.enrichRows([{ kind: 'main', sessionId: 'c1', modelId: 'm', ts: T0 + 1000, contextPct: 2, credits: 0.45, estOutputTokens: 80, durationMs: 1800, firstEventMs: 300, status: 'ok' }], settings);
  const childStats = [a.buildSessionStats(childSession, childRows, { price: 0.04, settings })];
  const s = a.buildSessionStats(session, rows, { price: 0.04, settings, childStats, classifierCalls: 3 });

  assert.ok(Math.abs(s.credits.total - 2.6) < 1e-9);
  assert.ok(Math.abs(s.credits.usd - 0.104) < 1e-9);
  assert.equal(s.context.tokens, 50_000);
  assert.equal(s.context.freeTokens, 950_000);
  const catSum = s.context.breakdown.categories.reduce((acc, c) => acc + c.tokens, 0);
  assert.equal(catSum, 50_000); // categories sum exactly to used context tokens
  assert.equal(s.speed.recent.length, 14); // capped to latest 14 requests
  assert.ok(s.timing.p95TtftMs > s.timing.avgTtftMs);
  assert.equal(s.autoApprovals, 3);
  assert.equal(s.subagents.count, 1);
  // Child credits (0.50) match parent delegated (0.50), so combinedCredits is 2.60 (not 3.10!).
  assert.ok(Math.abs(s.subagents.totals.combinedCredits - 2.6) < 1e-9);

  // Cross-session deduplication removes parent's delegated row when child session rows cover it.
  const deduped = a.dedupeDelegatedRows(
    [
      { sessionId: 's', kind: 'main', credits: 2 },
      { sessionId: 's', kind: 'delegated', credits: 0.5 },
      { sessionId: 'c1', kind: 'main', credits: 0.45 },
      { sessionId: 'c1', kind: 'aux', credits: 0.05 },
    ],
    [session, childSession],
  );
  assert.ok(Math.abs(deduped.reduce((acc, r) => acc + r.credits, 0) - 2.5) < 1e-9);
});

test('formatters support sub-cent USD precision and Chinese token units offline', () => {
  assert.equal(f.usd(1.5), '$1.50');
  assert.equal(f.usd(0.0044), '$0.004');
  assert.equal(f.usd(0.0005), '$0.0005');
  assert.equal(f.usd(0), '$0.00');
  assert.equal(f.unitPrice(0.04), '$0.04');
  assert.equal(f.compact(25_000, 1, 'zh'), '2.5万');
  assert.equal(f.compact(250_000_000, 2, 'zh'), '2.50亿');
  assert.equal(f.compact(25_000, 1, 'compact'), '25.0K');
});

test('billing dates and daily credits follow UTC calendar days', () => {
  assert.equal(f.billingDay('2026-12-01T00:00:00.000Z'), '12/1');
  assert.equal(f.billingDay(null), '—');
  const cycle = { key: 'cycle', label: '', from: Date.parse('2026-11-01T00:00:00Z'), to: Date.parse('2026-11-03T12:00:00Z'), utc: true };
  const rows = [
    { kind: 'main', ts: Date.parse('2026-11-01T00:30:00Z'), credits: 1 },
    { kind: 'main', ts: Date.parse('2026-11-01T23:59:00Z'), credits: 2 },
    { kind: 'aux', ts: Date.parse('2026-11-02T00:01:00Z'), credits: 0.5 },
  ];
  const days = a.buildDaily(rows, cycle, { utc: true });
  assert.deepEqual(days.map((d) => new Date(d.day).toISOString().slice(0, 10)), ['2026-11-01', '2026-11-02', '2026-11-03']);
  assert.deepEqual(days.map((d) => d.credits), [3, 0.5, 0]);
  assert.deepEqual(days.map((d) => d.requests), [2, 0, 0]);
});

test('buildQuotaForecast estimates daily pace and end-of-cycle usage', () => {
  const now = Date.parse('2026-11-11T00:00:00Z'); // 10 days into a 30-day cycle
  const cycle = a.resolveRange('cycle', { now, quota: { resetAt: '2026-12-01T00:00:00.000Z' } });
  const under = a.buildQuotaForecast({ used: 200, limit: 1000, resetAt: '2026-12-01T00:00:00.000Z' }, cycle, now);
  assert.equal(under.dailyAvg, 20);
  assert.equal(under.projected, 600);
  assert.equal(under.runsOutBeforeReset, false);

  const over = a.buildQuotaForecast({ used: 500, limit: 1000, resetAt: '2026-12-01T00:00:00.000Z' }, cycle, now);
  assert.equal(over.dailyAvg, 50);
  assert.equal(over.projected, 1500);
  assert.equal(over.daysUntilLimit, 10);
  assert.equal(over.runsOutBeforeReset, true);

  const maxed = a.buildQuotaForecast({ used: 1000, limit: 1000, resetAt: '2026-12-01T00:00:00.000Z' }, cycle, now);
  assert.equal(maxed.remainingCredits, 0);
  assert.equal(maxed.runsOutBeforeReset, false);
  assert.equal(a.buildQuotaForecast(null, cycle, now), null);

  // Daily and per-session credit alert thresholds trigger warn at >=80% and over at >=100%.
  assert.equal(a.evaluateBudget({ sessionCredits: 15, todayCredits: 30, sessionLimit: 0, dailyLimit: 0 }).level, 'ok');
  const warnRes = a.evaluateBudget({ sessionCredits: 16.5, todayCredits: 10, sessionLimit: 20, dailyLimit: 50 });
  assert.equal(warnRes.level, 'warn');
  assert.equal(warnRes.session.state, 'warn');
  assert.equal(warnRes.daily.state, 'ok');
  const overRes = a.evaluateBudget({ sessionCredits: 12, todayCredits: 50, sessionLimit: 20, dailyLimit: 50 });
  assert.equal(overRes.level, 'over');
  assert.equal(overRes.daily.state, 'over');
});
