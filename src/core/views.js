// @ts-check
'use strict';

// Builds the data the dashboard and status bar render, from the Store.

const a = require('./analytics');
const exp = require('./export');
const { contextWindowFor } = require('./estimate');
const { workspaceMatchKeys } = require('./paths');

const DEFAULT_PRICE = 0.04;

/**
 * @typedef {object} Settings
 * @property {number} contextWindowTokens
 * @property {Record<string, number>} modelContextWindows
 * @property {number} creditPriceUsd  0 = use the overage rate from the quota API
 * @property {number} [dailyBudgetCredits]  0 = disabled
 * @property {number} [sessionBudgetCredits]  0 = disabled
 * @property {'compact' | 'zh'} [tokenUnit]
 * @property {boolean} importLegacySessions
 * @property {string} defaultRange
 * @property {'disk' | 'memory'} [storageMode]
 */

/** @param {Settings} settings @param {any} quota */
function creditPrice(settings, quota) {
  if (settings.creditPriceUsd > 0) return settings.creditPriceUsd;
  return typeof quota?.overageRate === 'number' && quota.overageRate > 0 ? quota.overageRate : DEFAULT_PRICE;
}

/** @param {Settings} settings */
function displayFormat(settings) {
  return {
    tokenUnit: settings.tokenUnit === 'zh' ? /** @type {const} */ ('zh') : /** @type {const} */ ('compact'),
  };
}

/**
 * Build a set of normalized workspace keys for open workspace folders (local, WSL, SSH, Dev Container).
 * @param {string[]} workspaceFolders
 * @param {string} [platform]
 */
function buildFolderKeySet(workspaceFolders, platform = process.platform) {
  /** @type {Set<string>} */
  const set = new Set();
  for (const w of workspaceFolders || []) {
    for (const k of workspaceMatchKeys(w, platform)) set.add(k);
  }
  return set;
}

/**
 * @param {any} session
 * @param {Set<string>} folderKeys
 * @param {string} [platform]
 */
function sessionInWorkspace(session, folderKeys, platform = process.platform) {
  if (!folderKeys.size) return false;
  return (session.workspaces || []).some((/** @type {string} */ w) =>
    workspaceMatchKeys(w, platform, session.envLabel || null).some((k) => folderKeys.has(k)),
  );
}

/**
 * @param {import('./store').Store} store
 * @param {Settings} settings
 * @param {{ from: number, to: number, sessionId?: string | null }} q
 * @param {any[]} [sessions]
 */
function loadRows(store, settings, q, sessions) {
  const { sessionRows, logRows } = store.queryRows(q);
  let rows = a.reconcile(sessionRows, logRows);
  if (!settings.importLegacySessions) rows = rows.filter((r) => r.source !== 'legacy');
  if (!q.sessionId && sessions) rows = a.dedupeDelegatedRows(rows, sessions);
  return a.enrichRows(rows, settings);
}

/**
 * Build full per-session stats including any linked child subagent sessions.
 * @param {import('./store').Store} store
 * @param {Settings} settings
 * @param {any} session
 * @param {any[]} allSessions
 * @param {number} price
 * @param {number} now
 * @param {any[]} [preloadedAllRows]
 */
function buildFullSessionStats(store, settings, session, allSessions, price, now, preloadedAllRows) {
  const { childrenOf, subNameOf } = a.buildSubagentIndex(allSessions);
  const children = (childrenOf.get(session.id) || []).sort((x, y) => (y.updatedAt ?? 0) - (x.updatedAt ?? 0));
  const rowsFor = (/** @type {string} */ sid) =>
    preloadedAllRows ? preloadedAllRows.filter((r) => r.sessionId === sid) : loadRows(store, settings, { from: 0, to: now + 1, sessionId: sid });
  const childStats = children.map((c) => {
    const cs = a.buildSessionStats(c, rowsFor(c.id), {
      price,
      settings,
      classifierCalls: store.countClassifierCalls(c.id),
    });
    return { ...cs, subagentName: subNameOf.get(c.id) || c.title || c.id };
  });
  return a.buildSessionStats(session, rowsFor(session.id), {
    price,
    settings,
    childStats,
    classifierCalls: store.countClassifierCalls(session.id),
  });
}

/** @param {any} stats */
function effectiveSessionCredits(stats) {
  if (!stats) return 0;
  return Math.max(stats.credits?.total ?? 0, stats.subagents?.totals?.combinedCredits ?? 0);
}

/**
 * @param {{ view: string, range?: string | null, filters?: any, sessionId?: string | null }} msg
 * @param {{ store: import('./store').Store, settings: any, version?: string, overlayStatus?: string, now?: number, workspaceFolders?: string[], platform?: string }} deps
 */
function buildPayload(msg, { store, settings, version = '0.5.3', overlayStatus = 'disabled', now = Date.now(), workspaceFolders = [], platform = process.platform }) {
  const quota = store.getKv('quota');
  const price = creditPrice(settings, quota);
  const fmt = displayFormat(settings);
  let sessions = store.listSessions();
  if (!settings.importLegacySessions) sessions = sessions.filter((s) => s.source !== 'legacy');
  const range = a.resolveRange(msg.range || settings.defaultRange, { now, quota, earliest: store.earliestTs() });
  const dailyBudget = Number(settings.dailyBudgetCredits) > 0 ? Number(settings.dailyBudgetCredits) : 0;
  const sessionBudget = Number(settings.sessionBudgetCredits) > 0 ? Number(settings.sessionBudgetCredits) : 0;
  const todayRange = a.resolveRange('today', { now, quota });
  const todayCredits = loadRows(store, settings, todayRange, sessions).reduce((s, r) => s + r.credits, 0);

  const meta = {
    price,
    tokenUnit: fmt.tokenUnit,
    window: settings.contextWindowTokens,
    dailyBudgetCredits: dailyBudget,
    sessionBudgetCredits: sessionBudget,
    todayCredits,
    now,
    storage: settings.storageMode || 'disk',
  };

  switch (msg.view) {
    case 'settings':
      return {
        range,
        meta,
        version,
        overlayStatus,
        config: {
          language: settings.rawLanguage || 'auto',
          defaultRange: settings.defaultRange || 'cycle',
          tokenUnit: fmt.tokenUnit,
          creditPriceUsd: settings.creditPriceUsd || 0,
          dailyBudgetCredits: dailyBudget,
          sessionBudgetCredits: sessionBudget,
          statusBarEnabled: settings.statusBarEnabled !== false,
          statusBarLayout: settings.statusBarLayout || 'split',
          statusBarMode: settings.statusBarMode || 'session',
          contextWindowTokens: settings.contextWindowTokens || 1_000_000,
          refreshIntervalSeconds: settings.refreshIntervalSeconds !== undefined ? settings.refreshIntervalSeconds : 5,
          chatOverlay: settings.chatOverlay !== false,
          storageMode: settings.storageMode || 'disk',
          retentionDays: settings.retentionDays || 0,
          importLegacySessions: settings.importLegacySessions !== false,
        },
      };
    case 'requests':
      return { range, meta, ...a.buildRequestList(loadRows(store, settings, range, sessions), msg.filters || {}) };
    case 'sessions': {
      const { sessionRows, logRows } = store.queryRows({ from: 0, to: now + 1 });
      let rawAll = a.reconcile(sessionRows, logRows);
      if (!settings.importLegacySessions) rawAll = rawAll.filter((r) => r.source !== 'legacy');
      const all = a.enrichRows(rawAll, settings);
      const selectedSession = msg.sessionId ? sessions.find((s) => s.id === msg.sessionId) : null;
      const rawSelected = selectedSession ? buildFullSessionStats(store, settings, selectedSession, sessions, price, now, all) : null;
      const selected = rawSelected
        ? {
            ...rawSelected,
            budget: a.evaluateBudget({
              sessionCredits: effectiveSessionCredits(rawSelected),
              todayCredits,
              sessionLimit: sessionBudget,
              dailyLimit: 0,
            }),
          }
        : null;
      const folderKeys = buildFolderKeySet(workspaceFolders, platform);
      const wsById = new Map(sessions.map((s) => [s.id, sessionInWorkspace(s, folderKeys, platform)]));
      const rows = a.buildSessionList(sessions, all, range).map((r) => {
        const sState =
          sessionBudget > 0 && typeof r.credits === 'number'
            ? a.evaluateBudget({ sessionCredits: r.credits, sessionLimit: sessionBudget }).level
            : 'ok';
        return { ...r, inWorkspace: !!wsById.get(r.id), budgetLevel: sState };
      });
      return { range, meta, hasWorkspace: folderKeys.size > 0, rows, selected };
    }
    case 'quota': {
      const cycle = a.resolveRange('cycle', { now, quota });
      const rows = loadRows(store, settings, cycle, sessions);
      const local = rows.reduce((s, r) => s + r.credits, 0);
      const forecast = a.buildQuotaForecast(quota, cycle, now);
      const budget = a.evaluateBudget({ todayCredits, dailyLimit: dailyBudget });
      return { range: cycle, meta, quota, budget, cycle: { ...cycle, localCredits: local, daily: a.buildDaily(rows, cycle, { utc: !!cycle.utc }), forecast } };
    }
    case 'overview':
    default: {
      const budget = a.evaluateBudget({ todayCredits, dailyLimit: dailyBudget });
      return { range, meta, budget, ...a.buildOverview(loadRows(store, settings, range, sessions), { range, price, sessions }) };
    }
  }
}

/**
 * Session the user is currently viewing:
 * 1) Exact match for `preferredSessionId` when a Kiro chat editor tab (`kiro-session:/...`) is focused/open.
 * 2) Otherwise the most recently active top-level Kiro 1.x session in the open workspace folders, else any v1 session.
 * @param {import('./store').Store} store
 * @param {string[]} workspaceFolders
 * @param {string} [platform]
 * @param {any[]} [preloadedSessions]
 * @param {string | null} [preferredSessionId]
 */
function findActiveSession(store, workspaceFolders, platform = process.platform, preloadedSessions, preferredSessionId = null) {
  const sessions = (preloadedSessions || store.listSessions()).filter((s) => s.source === 'v1');
  if (preferredSessionId) {
    const rawId = String(preferredSessionId).trim();
    if (rawId) {
      const altId = rawId.startsWith('sess_') ? rawId.slice(5) : `sess_${rawId}`;
      const hit = sessions.find((s) => s.id === rawId || s.id === altId);
      if (hit) return hit;
    }
  }
  const folderKeys = buildFolderKeySet(workspaceFolders, platform);
  const { parentOf } = a.buildSubagentIndex(sessions);
  const inWorkspace = sessions.filter((s) => sessionInWorkspace(s, folderKeys, platform));
  const basePool = inWorkspace.length ? inWorkspace : sessions;
  const topLevel = basePool.filter((s) => !parentOf.has(s.id) && s.createdReason !== 'subagent');
  const pool = topLevel.length ? topLevel : basePool;
  return pool.reduce((best, s) => (!best || (s.updatedAt ?? 0) > (best.updatedAt ?? 0) ? s : best), null);
}

/**
 * @param {import('./store').Store} store
 * @param {Settings} settings
 * @param {any} session
 * @param {number} [now]
 */
function sessionStats(store, settings, session, now = Date.now()) {
  const quota = store.getKv('quota');
  const price = creditPrice(settings, quota);
  const allSessions = store.listSessions();
  return { stats: buildFullSessionStats(store, settings, session, allSessions, price, now), quota, price };
}

/**
 * Assemble data for the status bar and chat composer overlay across all display modes.
 * @param {import('./store').Store} store
 * @param {Settings} settings
 * @param {string[]} workspaceFolders
 * @param {number} [now]
 * @param {string} [platform]
 * @param {{ activeSessionId?: string | null, openSessionIds?: string[] }} [focus]
 */
function buildStatusData(store, settings, workspaceFolders, now = Date.now(), platform = process.platform, focus = {}) {
  const quota = store.getKv('quota');
  const price = creditPrice(settings, quota);
  const fmt = displayFormat(settings);
  const dailyLimit = Number(settings.dailyBudgetCredits) > 0 ? Number(settings.dailyBudgetCredits) : 0;
  const sessionLimit = Number(settings.sessionBudgetCredits) > 0 ? Number(settings.sessionBudgetCredits) : 0;
  let sessions = store.listSessions();
  if (!settings.importLegacySessions) sessions = sessions.filter((s) => s.source !== 'legacy');
  const session = findActiveSession(store, workspaceFolders, platform, sessions, focus.activeSessionId || null);
  const stats = session ? buildFullSessionStats(store, settings, session, sessions, price, now) : null;
  const todayRange = a.resolveRange('today', { now, quota });
  const todayRows = loadRows(store, settings, todayRange, sessions);
  const today = {
    credits: todayRows.reduce((s, r) => s + r.credits, 0),
    requests: todayRows.filter((r) => r.kind === 'main').length,
  };
  const cycleRange = a.resolveRange('cycle', { now, quota });
  const cycleCredits = loadRows(store, settings, cycleRange, sessions).reduce((s, r) => s + r.credits, 0);
  const budget = a.evaluateBudget({
    sessionCredits: effectiveSessionCredits(stats),
    todayCredits: today.credits,
    sessionLimit,
    dailyLimit,
  });

  /** @type {Record<string, { stats: any, budget: any }>} */
  const openSessions = {};
  if (stats) openSessions[stats.id] = { stats, budget };
  if (Array.isArray(focus.openSessionIds)) {
    for (const rawId of focus.openSessionIds.slice(0, 6)) {
      const altId = rawId.startsWith('sess_') ? rawId.slice(5) : `sess_${rawId}`;
      const os = sessions.find((s) => s.id === rawId || s.id === altId);
      if (!os || openSessions[os.id]) continue;
      const oStats = buildFullSessionStats(store, settings, os, sessions, price, now);
      const oBudget = a.evaluateBudget({
        sessionCredits: effectiveSessionCredits(oStats),
        todayCredits: today.credits,
        sessionLimit,
        dailyLimit,
      });
      openSessions[os.id] = { stats: oStats, budget: oBudget };
    }
  }

  return {
    stats,
    today,
    cycleCredits,
    quota,
    price,
    budget,
    openSessions,
    tokenUnit: fmt.tokenUnit,
    storage: settings.storageMode || 'disk',
  };
}

/**
 * Build serialized CSV or JSON export content for the chosen target.
 * @param {{ target: 'requests-csv' | 'sessions-csv' | 'daily-csv' | 'report-json', range?: string | null, filters?: any, sessionQuery?: string, sessionWorkspaceOnly?: boolean, unlinkedTitle?: string }} req
 * @param {{ store: import('./store').Store, settings: Settings, now?: number, workspaceFolders?: string[], platform?: string }} deps
 */
function buildExportContent(req, { store, settings, now = Date.now(), workspaceFolders = [], platform = process.platform }) {
  const quota = store.getKv('quota');
  const price = creditPrice(settings, quota);
  const rangeKey = req.target === 'daily-csv' ? 'cycle' : req.range || settings.defaultRange;
  const range = a.resolveRange(rangeKey, { now, quota, earliest: store.earliestTs() });
  let sessions = store.listSessions();
  if (!settings.importLegacySessions) sessions = sessions.filter((s) => s.source !== 'legacy');
  const sessionWorkspaces = new Map(sessions.map((s) => [s.id, s.workspaces?.[0] ?? null]));
  const folderKeys = buildFolderKeySet(workspaceFolders, platform);
  const inWorkspace = new Set(sessions.filter((s) => sessionInWorkspace(s, folderKeys, platform)).map((s) => s.id));

  if (req.target === 'requests-csv') {
    const items = exp.buildExportRequests(loadRows(store, settings, range, sessions), {
      price,
      filters: req.filters || {},
      sessionWorkspaces,
    });
    return { ext: 'csv', count: items.length, content: exp.requestsToCsv(items) };
  }
  if (req.target === 'sessions-csv') {
    const { sessionRows, logRows } = store.queryRows({ from: 0, to: now + 1 });
    let rawAll = a.reconcile(sessionRows, logRows);
    if (!settings.importLegacySessions) rawAll = rawAll.filter((r) => r.source !== 'legacy');
    const allRows = a.enrichRows(rawAll, settings);
    const items = exp.buildExportSessions(sessions, allRows, {
      range,
      price,
      settings,
      query: req.sessionQuery || '',
      workspaceOnly: !!(req.sessionWorkspaceOnly && folderKeys.size > 0),
      inWorkspace,
      unlinkedTitle: req.unlinkedTitle,
    });
    return { ext: 'csv', count: items.length, content: exp.sessionsToCsv(items) };
  }
  if (req.target === 'daily-csv') {
    const rows = loadRows(store, settings, range, sessions);
    const daily = a.buildDaily(rows, range, { utc: !!range.utc });
    const items = exp.buildExportDaily(daily, { price, utc: !!range.utc });
    return { ext: 'csv', count: items.length, content: exp.dailyToCsv(items) };
  }

  // Full JSON report for the selected range.
  const rangeRows = loadRows(store, settings, range, sessions);
  const { sessionRows, logRows } = store.queryRows({ from: 0, to: now + 1 });
  let rawAll = a.reconcile(sessionRows, logRows);
  if (!settings.importLegacySessions) rawAll = rawAll.filter((r) => r.source !== 'legacy');
  const allRows = a.enrichRows(rawAll, settings);
  const overview = a.buildOverview(rangeRows, { range, price, sessions });
  const daily = exp.buildExportDaily(a.buildDaily(rangeRows, range, { utc: !!range.utc }), {
    price,
    utc: !!range.utc,
  });
  const sessionItems = exp.buildExportSessions(sessions, allRows, {
    range,
    price,
    settings,
    unlinkedTitle: req.unlinkedTitle,
  });
  const requestItems = exp.buildExportRequests(rangeRows, {
    price,
    sessionWorkspaces,
  });
  const cycle = a.resolveRange('cycle', { now, quota });
  const forecast = a.buildQuotaForecast(quota, cycle, now);
  const report = {
    exportedAt: new Date(now).toISOString(),
    range: { key: range.key, fromUtc: new Date(range.from).toISOString(), toUtc: new Date(range.to - 1).toISOString(), resetAt: range.resetAt ?? null },
    priceUsdPerCredit: price,
    contextWindowTokens: settings.contextWindowTokens,
    summary: overview.totals,
    topTools: overview.topTools,
    quota: quota ? { ...quota, forecast } : null,
    daily,
    sessions: sessionItems,
    requests: requestItems,
  };
  return { ext: 'json', count: requestItems.length, content: JSON.stringify(report, null, 2) + '\n' };
}

module.exports = { buildPayload, findActiveSession, sessionStats, buildStatusData, buildExportContent, creditPrice, displayFormat, contextWindowFor };
