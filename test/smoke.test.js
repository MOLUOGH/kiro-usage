'use strict';

// End-to-end: build a fake Kiro data tree, activate the extension against a
// stubbed vscode API, check the dual/compact status bar and SVG tooltips, then
// render every dashboard view with the real webview script in a minimal fake DOM.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { createStub, installStub, loadExtension } = require('./helpers/vscodeStub');

const WORKSPACE = 'd:\\proj\\demo';

function writeFixture(root) {
  const home = path.join(root, 'home');
  const userData = path.join(root, 'Kiro');
  const sess = path.join(home, '.kiro', 'sessions', 'abc123', 'sess_demo');
  const subSess = path.join(home, '.kiro', 'sessions', 'abc123', 'sess_sub');
  fs.mkdirSync(sess, { recursive: true });
  fs.mkdirSync(subSess, { recursive: true });
  const now = Date.now();
  const iso = (dt) => new Date(now - 60_000 + dt).toISOString();
  fs.writeFileSync(
    path.join(sess, 'session.json'),
    JSON.stringify({ id: 'sess_demo', title: '演示 <会话> | test', workspacePaths: [WORKSPACE], modelId: 'claude-opus-5.5', createdAt: iso(0), lastModifiedAt: iso(9000), status: 'idle' }),
  );
  const rec = (dt, payload, id) => JSON.stringify({ id: id || String(dt), timestamp: iso(dt), payload });
  fs.writeFileSync(
    path.join(sess, 'messages.jsonl'),
    [
      rec(0, { type: 'steering_inclusion', documents: [{ id: 'st1', displayName: 'coding.md', content: 'rule '.repeat(80) }] }),
      rec(50, { type: 'user', content: 'hi' }),
      rec(100, { type: 'turn_start', turnId: 't1', executionId: 't1' }),
      rec(1000, { type: 'assistant', content: 'Let me look into this carefully. 我来详细看看这个问题并检查实现细节', turnId: 't1', reasoningModelId: 'qdev::claude-opus-5.5' }),
      rec(1100, { type: 'tool_call', toolCallId: 'c1', toolName: 'read_file', args: { path: 'a.js' }, turnId: 't1', _meta: { kiro: { classifierApproved: true } } }),
      rec(1200, { type: 'session_metadata', key: 'creditSplit', value: { main: 0.4, delegated: 0.2, auxiliary: 0.01 }, executionId: '' }),
      rec(1300, { type: 'session_metadata', key: 'contextUsage', value: { usagePercentage: 2.5 }, executionId: 't1' }),
      rec(1400, { type: 'sub_agent_start', parentExecutionId: 't1', subSessionId: 'sess_sub', subAgentName: 'Code Explorer', prompt: 'scan', explanation: 'explore' }),
      rec(3200, { type: 'sub_agent_complete', parentExecutionId: 't1', subSessionId: 'sess_sub', response: 'ok', status: 'success' }),
      rec(3300, { type: 'tool_result', toolCallId: 'c1', content: 'export const x = 1;', success: true, turnId: 't1' }),
      rec(4000, { type: 'assistant', content: 'Summary note', operationType: 'Summary', turnId: 't1' }, 'msg-sum'),
      rec(4100, { type: 'tombstone', kind: 'summarization', effectiveFromMessageId: 'msg-sum' }),
      rec(5000, { type: 'assistant', content: 'Done with the full analysis and verified all edge cases.', turnId: 't1' }),
      rec(5100, { type: 'session_metadata', key: 'creditSplit', value: { main: 0.7, delegated: 0.2, auxiliary: 0.01 }, executionId: '' }),
      rec(5200, { type: 'session_metadata', key: 'contextUsage', value: { usagePercentage: 3.1 }, executionId: 't1' }),
      rec(5300, { type: 'usage_summary', elapsedTime: 5200, status: 'success', turnId: 't1', requestIds: ['req-1', 'req-2'] }),
      rec(5400, { type: 'turn_end', stopReason: 'end_turn', turnId: 't1' }),
    ].join('\n') + '\n',
  );

  // Child subagent session (its 0.20 main credit matches parent's 0.20 delegated credit).
  fs.writeFileSync(
    path.join(subSess, 'session.json'),
    JSON.stringify({ id: 'sess_sub', parentSessionId: 'sess_demo', createdReason: 'subagent', title: 'Explore codebase', workspacePaths: [WORKSPACE], modelId: 'claude-opus-5.5', createdAt: iso(1400), lastModifiedAt: iso(3200), status: 'completed' }),
  );
  fs.writeFileSync(
    path.join(subSess, 'messages.jsonl'),
    [
      rec(1450, { type: 'user', content: 'scan files' }),
      rec(1500, { type: 'turn_start', turnId: 'st1', executionId: 'st1' }),
      rec(2500, { type: 'assistant', content: 'Scanned all modules and found entrypoints.', turnId: 'st1', reasoningModelId: 'qdev::claude-opus-5.5' }),
      rec(2600, { type: 'session_metadata', key: 'creditSplit', value: { main: 0.2, delegated: 0, auxiliary: 0 }, executionId: '' }),
      rec(2700, { type: 'session_metadata', key: 'contextUsage', value: { usagePercentage: 1.2 }, executionId: 'st1' }),
      rec(3100, { type: 'usage_summary', elapsedTime: 1600, status: 'success', turnId: 'st1', requestIds: ['req-sub-1'] }),
      rec(3150, { type: 'turn_end', stopReason: 'end_turn', turnId: 'st1' }),
    ].join('\n') + '\n',
  );

  const logDir = path.join(userData, 'logs', '20261125T100000', 'window1', 'exthost', 'kiro.kiroAgent');
  fs.mkdirSync(logDir, { recursive: true });
  const pad = (n) => String(n).padStart(2, '0');
  const local = (t) => {
    const d = new Date(t);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
  };
  const attempt = (dt, id, conv, outcome, durMs = 1500, extra = {}) =>
    `${local(now - 60_000 + dt)} [info] q.converse.model_call_attempt ${JSON.stringify({ requestId: id, conversationId: conv, modelId: 'claude-opus-5.5', firstEventMs: 600, firstVisibleMs: 700, durationMs: durMs, outcome, ...extra })}`;
  fs.writeFileSync(
    path.join(logDir, 'Kiro Logs.log'),
    [
      attempt(1300, 'req-1', 'sess_demo', 'ok', 1600),
      attempt(2700, 'req-sub-1', 'sess_sub', 'ok', 1400),
      attempt(5200, 'req-2', 'sess_demo', 'ok', 1800),
      attempt(5250, 'req-err', 'sess_demo', 'error', 1200, { errorType: 'ServerConnectionResetError' }),
      `${local(now)} [info] q.converse.model_call_attempt ${JSON.stringify({ requestId: 'cls', conversationId: 'sess_demo', modelId: 'permission-classifier', outcome: 'ok' })}`,
    ].join('\n') + '\n',
  );
  fs.writeFileSync(
    path.join(logDir, 'q-client.log'),
    `${local(now - 120_000)} [info] ${JSON.stringify({
      commandName: 'GetUsageLimitsCommand',
      output: {
        usageBreakdownList: [{ resourceType: 'CREDIT', currentUsageWithPrecision: 10.5, usageLimitWithPrecision: 1000, overageRate: 0.04, nextDateReset: new Date(now + 5 * 86_400_000).toISOString(), bonuses: [] }],
        subscriptionInfo: { subscriptionTitle: 'Example Plan' },
        overageConfiguration: { overageStatus: 'DISABLED' },
      },
    })}\n`,
  );

  const gs = path.join(userData, 'User', 'globalStorage');
  fs.mkdirSync(gs, { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(gs, 'state.vscdb'));
  db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
  db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
    'kiro.kiroAgent',
    JSON.stringify({
      'kiro.resourceNotifications.usageState': {
        usageBreakdowns: [{ type: 'CREDIT', currentUsage: 11.2, usageLimit: 1000, overageRate: 0.04, resetDate: new Date(now + 5 * 86_400_000).toISOString(), bonuses: [{ displayName: 'Bonus credits', currentUsage: 0, usageLimit: 100, expiryDate: '2027-01-01T00:00:00Z', status: 'ACTIVE' }] }],
        timestamp: now - 30_000,
      },
    }),
  );
  db.close();

  const legacy = path.join(gs, 'kiro.kiroagent');
  const wsDir = path.join(legacy, 'workspace-sessions', 'ZDpccHJvalxvbGQ_');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'sessions.json'), JSON.stringify([{ sessionId: 'old1', title: 'Old chat', dateCreated: String(now - 10 * 86_400_000), workspaceDirectory: 'd:\\proj\\old' }]));
  fs.writeFileSync(path.join(wsDir, 'old1.json'), JSON.stringify({ sessionId: 'old1', title: 'Old chat', selectedModel: 'claude-opus-4.5', contextUsagePercentage: 12, history: [{ message: { role: 'user', content: 'q' }, executionId: 'exec-1' }, { message: { role: 'assistant', content: 'a' } }] }));
  const hashDir = path.join(legacy, '0123456789abcdef0123456789abcdef');
  fs.mkdirSync(hashDir, { recursive: true });
  fs.writeFileSync(
    path.join(hashDir, 'aa.chat'),
    JSON.stringify({ executionId: 'exec-1', metadata: { modelId: 'claude-opus-4.5', startTime: now - 10 * 86_400_000, endTime: now - 10 * 86_400_000 + 9000 }, chat: [{ role: 'human', content: 'x'.repeat(400) }, { role: 'bot', content: 'y'.repeat(40) }, { role: 'tool', content: 'z' }] }),
  );
  return { home, userData, globalStorage: path.join(gs, 'moluogh.toys-for-kiro') };
}

function fakeDom() {
  const root = { innerHTML: '' };
  const handlers = {};
  const posted = [];
  let state = null;
  const sandbox = {
    document: { getElementById: () => root, addEventListener: (t, fn) => (handlers[`doc:${t}`] = fn) },
    window: { addEventListener: (t, fn) => (handlers[`win:${t}`] = fn) },
    acquireVsCodeApi: () => ({ postMessage: (m) => posted.push(m), getState: () => state, setState: (s) => (state = s) }),
    Element: class {},
    console,
  };
  return { sandbox, root, handlers, posted };
}

/**
 * Run media/i18n.js + media/dashboard.js in a fake DOM and wire them to the real
 * panel controller. Returns after the overview has rendered.
 */
async function bootDashboard(panel) {
  const dom = fakeDom();
  const ctx = vm.createContext(dom.sandbox);
  for (const f of ['i18n.js', 'dashboard.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'media', f), 'utf8'), ctx);
  assert.equal(dom.posted.at(-1).type, 'ready');
  const deliver = (m) => dom.handlers['win:message']({ data: m });
  panel.deliver = deliver;
  const pump = async () => {
    const msg = dom.posted.at(-1);
    panel.posted.length = 0;
    await panel.send(msg);
    for (const m of panel.posted) deliver(m);
  };
  const click = (attrs) =>
    dom.handlers['doc:click']({ target: Object.assign(new dom.sandbox.Element(), { closest: () => ({ dataset: attrs }) }) });
  await pump(); // ready -> init -> load(overview)
  await pump(); // load -> data
  return { dom, pump, click };
}

/** Fixture + stubbed vscode + activated extension, torn down after the test. */
async function activateWith(t, config = {}) {
  const realNow = Date.now;
  const rawNow = realNow();
  const sameLocalDay = (t1, t2) => {
    const d1 = new Date(t1);
    const d2 = new Date(t2);
    return d1.getFullYear() === d2.getFullYear() && d1.getMonth() === d2.getMonth() && d1.getDate() === d2.getDate();
  };
  const clockOffset = sameLocalDay(rawNow - 60_000, rawNow + 15_000) ? 0 : 120_000;
  if (clockOffset) Date.now = () => realNow() + clockOffset;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'toys-for-kiro-smoke-'));
  const fx = writeFixture(tmp);
  const realHome = os.homedir;
  os.homedir = () => fx.home;
  const stub = createStub();
  Object.assign(stub.config, config);
  stub.vscode.workspace.workspaceFolders = [{ uri: stub.vscode.Uri.file(WORKSPACE) }];
  const uninstall = installStub(stub);
  const subscriptions = [];
  t.after(() => {
    for (const d of subscriptions) d.dispose();
    uninstall();
    Date.now = realNow;
    os.homedir = realHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const ext = loadExtension();
  const context = {
    subscriptions,
    globalStorageUri: stub.vscode.Uri.file(fx.globalStorage),
    extensionUri: stub.vscode.Uri.file(path.join(__dirname, '..')),
  };
  const api = ext.activate(context);
  assert.ok(api, 'activate returned an API');
  await api.ready;
  return { api, stub, fx, dbFile: path.join(fx.globalStorage, 'toys-for-kiro.db') };
}

test('extension activates with dual SVG status bar, subagent deduplication, and full dashboard views', async (t) => {
  const { api, stub, dbFile } = await activateWith(t);
  assert.ok(fs.existsSync(dbFile), 'disk mode is the default');

  // Dual status bar items (Context item + Speed & Credits item).
  const ctxItem = stub.statusItems[0];
  const spdItem = stub.statusItems[1];
  assert.equal(ctxItem.visible, true);
  assert.equal(spdItem.visible, true);
  assert.equal(ctxItem.text, '$(pie-chart) 3.1%');
  assert.match(spdItem.text, /^\$\(dashboard\) [\d.]+ tok\/s \| 0\.91 cr$/);
  assert.doesNotMatch(ctxItem.text + spdItem.text, /\u00b7/, 'no middle-dot separator');

  // Context hover tooltip has inline SVG stacked bar, categories, compaction count, and subagent list.
  const ctxTip = ctxItem.tooltip.value;
  assert.match(ctxTip, /!\[context\]\(data:image\/svg\+xml;base64,/);
  assert.match(ctxTip, /已压缩 1 次/);
  assert.match(ctxTip, /Steering 规则/);
  assert.match(ctxTip, /Code Explorer/);
  assert.doesNotMatch(ctxTip, /\u00b7/);

  // Speed hover tooltip has inline SVG throughput chart, peak/avg/latest speed, auto-approvals, and subagent totals.
  const spdTip = spdItem.tooltip.value;
  assert.match(spdTip, /演示 \\<会话\\> \\\| test/);
  assert.match(spdTip, /!\[throughput\]\(data:image\/svg\+xml;base64,/);
  assert.match(spdTip, /峰值请求速率/);
  assert.match(spdTip, /自动审批次数/);
  assert.match(spdTip, /主从合并总消耗/);
  assert.match(spdTip, /command:toysForKiro\.openSettings/);
  assert.deepEqual(ctxItem.command.arguments[0], { view: 'sessions', sessionId: 'sess_demo' });

  // Payloads: parent 0.70 main + 0.01 aux + child 0.20 main = 0.91 total (parent's 0.20 delegated is NOT double-counted!).
  const overview = api.app.buildPayload({ view: 'overview', range: 'all' });
  assert.equal(overview.totals.requests, 5); // 2 parent + 1 subagent + 1 log error + 1 legacy
  assert.equal(overview.totals.errors, 1);
  assert.equal(overview.totals.compactions, 1);
  assert.ok(Math.abs(overview.totals.credits - 0.91) < 1e-9);
  assert.equal(overview.topTools[0].name, 'read_file');

  const sessions = api.app.buildPayload({ view: 'sessions', range: 'all', sessionId: 'sess_demo' });
  assert.equal(sessions.rows.length, 3); // parent + subagent + legacy
  assert.equal(sessions.selected.subagents.count, 1);
  assert.ok(Math.abs(sessions.selected.subagents.totals.combinedCredits - 0.91) < 1e-9);
  assert.equal(sessions.selected.context.tokens, 31_000);

  // Dashboard panel + real webview script.
  await stub.vscode.commands.executeCommand('toysForKiro.openDashboard', {});
  const panel = stub.panels[0];
  assert.match(panel.iconPath.fsPath, /media[\\/]icon\.svg$/);
  assert.match(panel.webview.html, /Content-Security-Policy/);

  const { dom, pump, click } = await bootDashboard(panel);
  assert.match(dom.root.innerHTML, /<div class="brand"><svg class="brand-icon"[\s\S]*?<ellipse[\s\S]*?<span>Kiro Usage<\/span><\/div>/);
  assert.match(dom.root.innerHTML, /高频工具调用/);
  assert.match(dom.root.innerHTML, /模型健康与速率/);
  // Extended ranges exist in selector.
  assert.match(dom.root.innerHTML, /<option value="yesterday">/);
  assert.match(dom.root.innerHTML, /<option value="week">/);
  assert.match(dom.root.innerHTML, /<option value="month">/);

  // Requests view: compacted badge & one-click diagnostic copy.
  click({ action: 'view', view: 'requests' });
  await pump();
  assert.match(dom.root.innerHTML, /ServerConnectionResetError/);
  assert.match(dom.root.innerHTML, /compact-tag/);
  const diagMatch = dom.root.innerHTML.match(/data-diag="([^"]+)"/);
  assert.ok(diagMatch);
  click({ action: 'copy-diag', key: 'k1', diag: '2026-11-25 | model=claude-opus-5.5 | status=error | error=ServerConnectionResetError' });
  await pump();
  assert.match(stub.copied, /ServerConnectionResetError/);

  // Sessions view: context breakdown box, throughput curve, subagent card, and tools table.
  click({ action: 'session', id: 'sess_demo' });
  await pump();
  assert.match(dom.root.innerHTML, /上下文结构/);
  assert.match(dom.root.innerHTML, /最近吞吐趋势/);
  assert.match(dom.root.innerHTML, /Code Explorer/);
  assert.doesNotMatch(dom.root.innerHTML, /<会话>/, 'titles are HTML-escaped');

  // Built-in Settings view: grouped categories, search filter, switches, and About card.
  click({ action: 'settings' });
  await pump();
  assert.match(dom.root.innerHTML, /常规与显示/);
  assert.match(dom.root.innerHTML, /状态栏与聊天框/);
  assert.match(dom.root.innerHTML, /存储与维护/);
  assert.match(dom.root.innerHTML, /v0\.5\.3/);
  click({ action: 'settings-cat', cat: 'status' });
  assert.match(dom.root.innerHTML, /实验性：聊天输入框内嵌指标/);
  assert.match(dom.root.innerHTML, /aria-checked="true"/);
  assert.match(dom.root.innerHTML, /完全退出并重开 Kiro 后生效/);
  assert.match(fs.readFileSync(path.join(api.app.paths.kiroHome, 'argv.json'), 'utf8'), /"remote-debugging-port":\s*"0"/);
  dom.handlers['doc:input']({ target: { dataset: { input: 'settings-query' }, value: '保留天数' } });
  assert.match(dom.root.innerHTML, /请求日志保留天数/);
  dom.handlers['doc:input']({ target: { dataset: { input: 'settings-query' }, value: '' } });
  // Native settings fallback button inside About opens VS Code's @ext: filter.
  stub.executed.length = 0;
  click({ action: 'native-settings' });
  await pump();
  assert.deepEqual(stub.executed.at(-1), { id: 'workbench.action.openSettings', args: ['@ext:moluogh.toys-for-kiro'] });

  // Switch back to Sessions and flip token unit to Chinese 万/亿 and custom USD price live.
  click({ action: 'view', view: 'sessions' });
  await pump();
  stub.config.creditPriceUsd = 0.05;
  stub.config.tokenUnit = 'zh';
  panel.posted.length = 0;
  await api.app.onSettingsChanged();
  for (const m of panel.posted) panel.deliver(m);
  await pump();
  assert.match(dom.root.innerHTML, /\$0\.046|\$0\.05/);
  assert.match(dom.root.innerHTML, /万/);
  assert.match(spdItem.tooltip.value, /\$0\\\.05\/credit/);

  // Switching focused Kiro chat editor tabs (`kiro-session:/1/...`) updates the status bar immediately,
  // and budget alert thresholds tint the speed/credits item without modal popups.
  const tabSub = { input: { uri: 'kiro-session:/1/sess_sub' } };
  const tabMain = { input: { uri: 'kiro-session:/1/sess_demo' } };
  stub.tabGroups.all = [{ activeTab: tabSub, tabs: [tabMain, tabSub] }];
  stub.tabGroups.activeTabGroup = stub.tabGroups.all[0];
  await stub.fireTabsChanged();
  assert.equal(ctxItem.text, '$(pie-chart) 1.2%');
  assert.match(spdItem.text, /0\.20 cr$/);
  // Clicking over to Kiro Usage in another editor group keeps tracking `sess_sub`.
  stub.tabGroups.activeTabGroup = { activeTab: { input: {} }, tabs: [] };
  await stub.fireTabsChanged();
  assert.equal(ctxItem.text, '$(pie-chart) 1.2%');
  // Switching back to `sess_demo` and setting a per-session budget threshold highlights `speedItem`.
  stub.tabGroups.all = [{ activeTab: tabMain, tabs: [tabMain, tabSub] }];
  stub.tabGroups.activeTabGroup = stub.tabGroups.all[0];
  await stub.fireTabsChanged();
  assert.equal(ctxItem.text, '$(pie-chart) 3.1%');
  stub.config['budget.sessionCredits'] = 0.8;
  stub.config['budget.dailyCredits'] = 1.0;
  await api.app.onSettingsChanged();
  assert.equal(spdItem.backgroundColor.id, 'statusBarItem.errorBackground');
  assert.match(spdItem.tooltip.value, /单会话消耗/);
  stub.config['budget.sessionCredits'] = 0;
  stub.config['budget.dailyCredits'] = 0;
  await api.app.onSettingsChanged();
  assert.equal(spdItem.backgroundColor, undefined);

  // Compact single-item status bar layout hides the second status bar item.
  stub.config['statusBar.layout'] = 'compact';
  await api.app.onSettingsChanged();
  assert.equal(ctxItem.visible, true);
  assert.equal(spdItem.visible, false);
  assert.match(ctxItem.text, /^\$\(pie-chart\) 3\.1% \| [\d.]+ tok\/s \| 0\.91 cr$/);

  // Status bar modes ('today' and 'cycle') in split layout.
  stub.config['statusBar.layout'] = 'split';
  stub.config['statusBar.mode'] = 'today';
  await api.app.onSettingsChanged();
  assert.equal(ctxItem.text, '$(pie-chart) 3.1%');
  assert.match(spdItem.text, /今日 0\.91 cr$/);
  assert.deepEqual(spdItem.command.arguments[0], { view: 'overview', range: 'today' });

  stub.config['statusBar.mode'] = 'cycle';
  await api.app.onSettingsChanged();
  assert.match(spdItem.text, /额度 1\.1%$/);
  assert.deepEqual(spdItem.command.arguments[0], { view: 'quota' });

  // Warning and error background highlights on context item.
  const baseStats = api.app.buildPayload({ view: 'sessions', range: 'all', sessionId: 'sess_demo' }).selected;
  api.app.statusBar.update({ stats: { ...baseStats, context: { ...baseStats.context, pct: 78 } }, quota: null, price: 0.04 }, 'zh');
  assert.equal(ctxItem.backgroundColor.id, 'statusBarItem.warningBackground');
  api.app.statusBar.update({ stats: { ...baseStats, context: { ...baseStats.context, pct: 92 } }, quota: null, price: 0.04 }, 'zh');
  assert.equal(ctxItem.backgroundColor.id, 'statusBarItem.errorBackground');
  api.app.statusBar.update(null, 'zh');
  assert.equal(ctxItem.backgroundColor, undefined);
  assert.equal(ctxItem.text, '$(pie-chart) Kiro Usage');
  assert.equal(spdItem.visible, false);

  // Changing defaultRange in Settings updates the open Dashboard live.
  click({ action: 'view', view: 'overview' });
  await pump();
  stub.config.defaultRange = 'week';
  panel.posted.length = 0;
  await api.app.onSettingsChanged();
  for (const m of panel.posted) panel.deliver(m);
  await pump();
  assert.match(dom.root.innerHTML, /<option value="week" selected>/);

  // Export CSV and JSON report.
  const jsonOut = path.join(path.dirname(dbFile), 'export-report.json');
  stub.answers.push(jsonOut);
  const savedJson = await stub.vscode.commands.executeCommand('toysForKiro.exportData', { target: 'report-json', range: 'all' });
  assert.equal(savedJson, jsonOut);
  const report = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
  assert.equal(report.priceUsdPerCredit, 0.05);
  assert.equal('currency' in report, false);
  assert.equal(report.summary.requests, 5);
  assert.ok(Array.isArray(report.topTools) && report.topTools.length > 0);
});

test('memory mode writes nothing; switching, clearing and retention work', async (t) => {
  const { api, stub, dbFile } = await activateWith(t, { 'storage.mode': 'memory' });
  const hasLogRows = () => api.app.store.db.prepare('SELECT COUNT(*) AS n FROM log_requests').get().n;

  assert.equal(fs.existsSync(dbFile), false);
  assert.equal(api.app.store.inMemory, true);
  assert.equal(stub.statusItems[0].text, '$(pie-chart) 3.1%');
  assert.match(stub.statusItems[0].tooltip.value, /内存模式/);
  assert.equal(api.app.buildPayload({ view: 'overview', range: 'all' }).meta.storage, 'memory');
  assert.equal(await stub.vscode.commands.executeCommand('toysForKiro.clearData'), 'none');

  stub.config['storage.mode'] = 'disk';
  await api.app.onSettingsChanged();
  assert.equal(api.app.store.inMemory, false);
  assert.ok(fs.existsSync(dbFile));
  assert.ok(hasLogRows() > 0);

  stub.answers.push(undefined);
  assert.equal(await stub.vscode.commands.executeCommand('toysForKiro.clearData'), undefined);
  assert.ok(hasLogRows() > 0);

  stub.answers.push('删除');
  assert.equal(await stub.vscode.commands.executeCommand('toysForKiro.clearData'), 'deleted');
  assert.ok(fs.existsSync(dbFile));
  assert.match(stub.messages.at(-1).text, /已删除本地索引/);

  api.app.store.upsertLogRequests([{ requestId: 'ancient', ts: Date.now() - 40 * 86_400_000, conversationId: 'sess_demo', modelId: 'm', outcome: 'ok', errorType: null, firstEventMs: 1, firstVisibleMs: 1, durationMs: 1, isRetry: 0, isFallback: 0, attempt: 1 }]);
  stub.config['storage.retentionDays'] = 30;
  await api.app.onSettingsChanged();
  const ids = api.app.store.db.prepare('SELECT request_id AS id FROM log_requests').all().map((r) => r.id);
  assert.ok(!ids.includes('ancient'));
  assert.ok(ids.includes('req-1'));

  stub.answers.push('删除');
  stub.config['storage.mode'] = 'memory';
  await api.app.onSettingsChanged();
  assert.equal(api.app.store.inMemory, true);
  assert.equal(fs.existsSync(dbFile), false);
});

test('English UI: status bar, every dashboard view, and switching language live', async (t) => {
  const { api, stub } = await activateWith(t, { language: 'en' });
  const ctxTip = stub.statusItems[0].tooltip.value.replace('演示 \\<会话\\> \\| test', '');
  const spdTip = stub.statusItems[1].tooltip.value.replace('演示 \\<会话\\> \\| test', '');
  assert.match(ctxTip, /Context breakdown/);
  assert.match(spdTip, /Session statistics/);
  assert.doesNotMatch(ctxTip + spdTip, /[\u4e00-\u9fff]/, 'no Chinese except the session title');

  await stub.vscode.commands.executeCommand('toysForKiro.openDashboard', {});
  const panel = stub.panels[0];
  assert.match(panel.webview.html, /<html lang="en">/);
  const { dom, pump, click } = await bootDashboard(panel);
  const visible = () => dom.root.innerHTML.replace(/演示 &lt;会话&gt; \| test/g, '');
  assert.match(dom.root.innerHTML, /Usage heatmap/);
  assert.match(dom.root.innerHTML, /Model health &amp; speed/);
  for (const view of ['overview', 'requests', 'sessions', 'quota', 'settings']) {
    click({ action: 'view', view });
    await pump();
    if (view === 'settings') {
      const stripIntentionalExemplars = (/** @type {string} */ s) => s.replace(/简体中文|万 \/ 亿/g, '');
      assert.doesNotMatch(stripIntentionalExemplars(visible()), /[\u4e00-\u9fff]/, 'settings general view has untranslated text');
      for (const cat of ['status', 'storage', 'general']) {
        click({ action: 'settings-cat', cat });
        assert.doesNotMatch(stripIntentionalExemplars(visible()), /[\u4e00-\u9fff]/, `settings ${cat} view has untranslated text`);
      }
    } else {
      assert.doesNotMatch(visible(), /[\u4e00-\u9fff]/, `view ${view} has untranslated text`);
    }
  }
  click({ action: 'session', id: 'sess_demo' });
  await pump();
  assert.match(dom.root.innerHTML, /Context breakdown/);
  assert.match(dom.root.innerHTML, /Recent throughput/);
  assert.doesNotMatch(visible(), /[\u4e00-\u9fff]/, 'session card has untranslated text');

  stub.config.language = 'zh-CN';
  panel.posted.length = 0;
  await api.app.onSettingsChanged();
  assert.deepEqual({ ...panel.posted.find((m) => m.type === 'lang') }, { type: 'lang', lang: 'zh' });
  for (const m of panel.posted) panel.deliver(m);
  assert.match(dom.root.innerHTML, /上下文结构/);
  assert.match(stub.statusItems[1].tooltip.value, /会话统计/);
});

test('both languages define the same keys and avoid middle-dot separators', () => {
  const { messages, resolveLang } = require('../media/i18n');
  assert.deepEqual(Object.keys(messages.en).sort(), Object.keys(messages.zh).sort());
  for (const [k, v] of Object.entries(messages.en)) assert.doesNotMatch(v, /\u00b7/, `en ${k} contains middle dot`);
  for (const [k, v] of Object.entries(messages.zh)) assert.doesNotMatch(v, /\u00b7/, `zh ${k} contains middle dot`);
  const nlsEn = Object.keys(require('../package.nls.json')).sort();
  const nlsZh = Object.keys(require('../package.nls.zh-cn.json')).sort();
  assert.deepEqual(nlsEn, nlsZh);
  const manifest = fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8');
  for (const m of manifest.matchAll(/"%([\w.]+)%"/g)) assert.ok(nlsEn.includes(m[1]), `package.nls.json is missing ${m[1]}`);
  assert.equal(resolveLang('auto', 'zh-cn'), 'zh');
  assert.equal(resolveLang('auto', 'zh-tw'), 'zh');
  assert.equal(resolveLang('auto', 'en'), 'en');
  assert.equal(resolveLang('auto', 'ja'), 'en');
  assert.equal(resolveLang('en', 'zh-cn'), 'en');
  assert.equal(resolveLang('zh-CN', 'en'), 'zh');
});

test('manifest metadata, command registrations, zero-session status bar modes, and export cancel paths', async (t) => {
  const pkg = require('../package.json');
  assert.equal(pkg.name, 'toys-for-kiro', 'extension ID must stay stable for Open VSX upgrades');
  assert.equal(pkg.publisher, 'moluogh');
  assert.equal(pkg.displayName, 'Kiro Usage');
  assert.equal(pkg.version, '0.5.3');
  assert.ok(pkg.description.length > 0 && pkg.description.length <= 200);
  assert.ok(pkg.description.startsWith('Credits, quota & context usage stats.'), 'sidebar ~38-char preview leads with core metrics');
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.length >= 10 && pkg.keywords.length <= 30);

  const { api, stub, fx } = await activateWith(t);
  for (const cmd of pkg.contributes.commands) {
    assert.ok(stub.commands.has(cmd.command), `command ${cmd.command} must be registered on activate`);
    assert.equal(cmd.category, 'Kiro Usage');
  }
  await stub.vscode.commands.executeCommand('toysForKiro.openDashboard', stub.vscode.Uri.file(fx.userData));
  stub.answers.push(undefined);
  assert.equal(await stub.vscode.commands.executeCommand('toysForKiro.exportData', stub.vscode.Uri.file(fx.userData)), undefined);

  // Zero-session edge cases collapse cleanly into a single item in both split and compact layouts.
  const ctxItem = stub.statusItems[0];
  const spdItem = stub.statusItems[1];
  const emptyData = {
    stats: null,
    today: { credits: 0, requests: 0 },
    cycleCredits: 0,
    quota: { used: 5, limit: 100, percent: 5, resetAt: '2026-12-01T00:00:00Z' },
    price: 0.04,
    storage: 'memory',
  };
  api.app.statusBar.update(emptyData, 'en', 'session', 'split');
  assert.equal(ctxItem.text, '$(pie-chart) Kiro Usage');
  assert.equal(spdItem.visible, false);
  assert.match(ctxItem.tooltip.value, /5\\\.00 \/ 100\\\.0 credits/);
  assert.match(ctxItem.tooltip.value, /Memory mode/);
  assert.doesNotMatch(ctxItem.tooltip.value, /[\u4e00-\u9fff]/);

  api.app.statusBar.update({ ...emptyData, quota: null, storage: 'disk' }, 'en', 'today', 'split');
  assert.equal(ctxItem.text, '$(pie-chart) Today 0.00 cr');
  assert.equal(spdItem.visible, false);

  api.app.statusBar.update({ ...emptyData, quota: null, storage: 'disk' }, 'zh', 'cycle', 'split');
  assert.equal(ctxItem.text, '$(pie-chart) 本周期 0.00 cr');
  assert.equal(spdItem.visible, false);

  // Export cancel paths and write-error handling.
  stub.answers.push(undefined);
  assert.equal(await stub.vscode.commands.executeCommand('toysForKiro.exportData', {}), undefined);
  stub.allowErrors = true;
  stub.answers.push(fx.userData);
  assert.equal(await stub.vscode.commands.executeCommand('toysForKiro.exportData', { target: 'requests-csv' }), undefined);
  stub.allowErrors = false;
  assert.equal(stub.messages.at(-1).kind, 'error');
});

test('bilingual CHANGELOG, default-English README + README.zh-CN.md, packaging manifest, and Kiro icon geometry', () => {
  const root = path.join(__dirname, '..');
  const pkg = require('../package.json');

  const readmeEn = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const readmeZh = fs.readFileSync(path.join(root, 'README.zh-CN.md'), 'utf8');
  assert.equal(fs.existsSync(path.join(root, 'README.en.md')), false, 'stale README.en.md is removed');
  assert.match(readmeEn, /\*\*English\*\*\s*\|\s*\[简体中文\]\(https:\/\/github\.com\/MOLUOGH\/toys-for-kiro\/blob\/main\/README\.zh-CN\.md\)/);
  assert.match(readmeZh, /\[English\]\(https:\/\/github\.com\/MOLUOGH\/toys-for-kiro\/blob\/main\/README\.md\)\s*\|\s*\*\*简体中文\*\*/);

  for (const settingKey of Object.keys(pkg.contributes.configuration.properties)) {
    assert.ok(readmeEn.includes(`\`${settingKey}\``), `README.md documents ${settingKey}`);
    assert.ok(readmeZh.includes(`\`${settingKey}\``), `README.zh-CN.md documents ${settingKey}`);
  }

  const changelogLines = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8').split(/\r?\n/);
  const versionHeader = `## ${pkg.version}`;
  const start = changelogLines.indexOf(versionHeader);
  assert.ok(start >= 0, `CHANGELOG.md has exact '${versionHeader}' heading`);
  let end = start + 1;
  while (end < changelogLines.length && !changelogLines[end].startsWith('## ')) end++;
  const releaseNotes = changelogLines.slice(start + 1, end).join('\n');
  assert.match(releaseNotes, /^### English$/m);
  assert.match(releaseNotes, /^### 简体中文$/m);
  assert.ok(releaseNotes.trim().length > 20, 'current version release notes are non-empty');

  const versionSections = [];
  for (let i = 0; i < changelogLines.length; i++) {
    if (changelogLines[i].startsWith('## ')) versionSections.push(i);
  }
  assert.ok(versionSections.length >= 10, 'all historical version sections are preserved');
  for (let s = 0; s < versionSections.length; s++) {
    const secStart = versionSections[s];
    const secEnd = s + 1 < versionSections.length ? versionSections[s + 1] : changelogLines.length;
    const secBody = changelogLines.slice(secStart + 1, secEnd).join('\n');
    assert.match(secBody, /^### English$/m, `${changelogLines[secStart]} has English section`);
    assert.match(secBody, /^### 简体中文$/m, `${changelogLines[secStart]} has Chinese section`);
  }

  const pkgScript = fs.readFileSync(path.join(root, 'scripts', 'package.ps1'), 'utf8');
  assert.match(pkgScript, /'README\.md',\s*'README\.zh-CN\.md'/);
  assert.match(pkgScript, /<Property Id="Microsoft\.VisualStudio\.Code\.LocalizedLanguages" Value="" \/>/);

  const checkKiroIconSvg = (svg, label, minGhostX, expectedBars) => {
    const eyes = [...svg.matchAll(/<ellipse\s+cx="([\d.]+)"\s+cy="([\d.]+)"\s+rx="([\d.]+)"\s+ry="([\d.]+)"/g)].map((m) => ({
      cx: Number(m[1]),
      cy: Number(m[2]),
      rx: Number(m[3]),
      ry: Number(m[4]),
    }));
    assert.equal(eyes.length, 2, `${label} has exactly two Kiro ghost pill eyes`);
    for (const eye of eyes) assert.ok(eye.ry > eye.rx * 1.8, `${label} eye is vertical pill-shaped`);
    const [left, right] = eyes.sort((a, b) => a.cx - b.cx);
    assert.equal(right.cx - left.cx, 2, `${label} eyes use 2px center spacing`);
    const ghostPath = svg.match(/<path\s+d="([^"]+)"\s+fill="#FFFFFF"/)?.[1] || '';
    const nums = [...ghostPath.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
    const xs = nums.filter((_, i) => i % 2 === 0);
    assert.ok(Math.min(...xs) >= minGhostX, `${label} ghost clears left gauge arc`);
    const bars = [...svg.matchAll(/<rect\s+x="([\d.]+)"\s+y="([\d.]+)"\s+width="([\d.]+)"\s+height="([\d.]+)"\s+rx="([\d.]+)"\s+fill="#/g)].map((m) => ({
      x: Number(m[1]),
      w: Number(m[3]),
    }));
    assert.equal(bars.length, expectedBars, `${label} has ${expectedBars} crisp usage bars`);
  };
  checkKiroIconSvg(fs.readFileSync(path.join(root, 'media', 'icon.svg'), 'utf8'), 'media/icon.svg', 3.8, 2);
  const dashJs = fs.readFileSync(path.join(root, 'media', 'dashboard.js'), 'utf8');
  const brandSvg = dashJs.match(/const BRAND_ICON =\s*'([^']+)'/)?.[1] || '';
  checkKiroIconSvg(brandSvg, 'BRAND_ICON', 5.5, 3);
});
