'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  resolveKiroPaths,
  normalizeWorkspacePath,
  parseRemoteWorkspace,
  workspaceMatchKeys,
  parseKiroSessionTabUri,
  resolveActiveTabSession,
  userDataDirFromGlobalStorage,
} = require('../src/core/paths');
const exp = require('../src/core/export');
const a = require('../src/core/analytics');

test('resolveKiroPaths resolves standard locations on Windows, macOS and Linux', () => {
  const win = resolveKiroPaths({ platform: 'win32', homedir: 'C:\\Users\\alice', env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' } });
  assert.equal(win.userDataDir, 'C:\\Users\\alice\\AppData\\Roaming\\Kiro');
  assert.equal(win.sessionsDir, 'C:\\Users\\alice\\.kiro\\sessions');
  assert.equal(win.globalStateDb, 'C:\\Users\\alice\\AppData\\Roaming\\Kiro\\User\\globalStorage\\state.vscdb');

  const mac = resolveKiroPaths({ platform: 'darwin', homedir: '/Users/alice', env: {} });
  assert.equal(mac.userDataDir, '/Users/alice/Library/Application Support/Kiro');
  assert.equal(mac.sessionsDir, '/Users/alice/.kiro/sessions');
  assert.equal(mac.logsDir, '/Users/alice/Library/Application Support/Kiro/logs');

  const linux = resolveKiroPaths({ platform: 'linux', homedir: '/home/alice', env: {} });
  assert.equal(linux.userDataDir, '/home/alice/.config/Kiro');
  assert.equal(linux.sessionsDir, '/home/alice/.kiro/sessions');

  const xdg = resolveKiroPaths({ platform: 'linux', homedir: '/home/alice', env: { XDG_CONFIG_HOME: '/custom/cfg' } });
  assert.equal(xdg.userDataDir, '/custom/cfg/Kiro');

  // Relative XDG_CONFIG_HOME is ignored per XDG Base Directory Specification.
  const relXdg = resolveKiroPaths({ platform: 'linux', homedir: '/home/alice', env: { XDG_CONFIG_HOME: 'relative/cfg' } });
  assert.equal(relXdg.userDataDir, '/home/alice/.config/Kiro');

  // Portable / custom --user-data-dir resolves three levels up from globalStorage on any OS.
  assert.equal(userDataDirFromGlobalStorage('/opt/kiro-data/User/globalStorage/moluogh.toys-for-kiro', 'linux'), '/opt/kiro-data');
  assert.equal(userDataDirFromGlobalStorage('D:\\KiroData\\User\\globalStorage\\moluogh.toys-for-kiro', 'win32'), 'D:\\KiroData');
});

test('normalizeWorkspacePath handles case sensitivity by OS and file:// URIs', () => {
  assert.equal(normalizeWorkspacePath('D:/Proj/Demo/', 'win32'), 'd:\\proj\\demo');
  assert.equal(normalizeWorkspacePath('file:///D:/Proj/Demo/', 'win32'), 'd:\\proj\\demo');
  assert.equal(normalizeWorkspacePath('file:///c%3A/Users/my%20name/proj/', 'win32'), 'c:\\users\\my name\\proj');
  assert.equal(normalizeWorkspacePath('file://server/share/dir/', 'win32'), '\\\\server\\share\\dir');
  assert.equal(normalizeWorkspacePath('C:\\', 'win32'), 'c:\\');
  assert.equal(normalizeWorkspacePath('/Users/Alice/Code/App/', 'darwin'), '/users/alice/code/app');
  assert.equal(normalizeWorkspacePath('file:///Users/Alice/Code/App', 'darwin'), '/users/alice/code/app');
  // Linux keeps case distinct and malformed %-escapes do not throw URIError.
  assert.notEqual(normalizeWorkspacePath('/home/alice/App', 'linux'), normalizeWorkspacePath('/home/alice/app', 'linux'));
  assert.equal(normalizeWorkspacePath('/home/alice/App/', 'linux'), '/home/alice/App');
  assert.equal(normalizeWorkspacePath('file:///home/alice/bad%ZZpath/', 'linux'), '/home/alice/bad%ZZpath');

  // Remote & WSL workspace URIs normalize across vscode-remote://, \\wsl.localhost\, and inner POSIX paths.
  assert.equal(normalizeWorkspacePath('vscode-remote://wsl+Ubuntu/home/alice/proj/', 'win32'), 'wsl://ubuntu/home/alice/proj');
  assert.equal(normalizeWorkspacePath('\\\\wsl.localhost\\Ubuntu\\home\\alice\\proj\\', 'win32'), 'wsl://ubuntu/home/alice/proj');
  assert.equal(normalizeWorkspacePath('\\\\wsl$\\Ubuntu\\home\\alice\\proj', 'win32'), 'wsl://ubuntu/home/alice/proj');
  assert.deepEqual(workspaceMatchKeys('/home/alice/proj', 'win32', 'WSL: Ubuntu'), ['wsl://ubuntu/home/alice/proj', '/home/alice/proj']);
  assert.equal(parseRemoteWorkspace('vscode-remote://ssh-remote+prod-box/srv/api')?.envLabel, 'SSH: prod-box');
  assert.equal(parseRemoteWorkspace('vscode-remote://dev-container+7b22/workspaces/app')?.env, 'container');
});

test('parseKiroSessionTabUri and resolveActiveTabSession track focused and split chat tabs', () => {
  assert.deepEqual(parseKiroSessionTabUri('kiro-session:/1/sess_abc-123'), { sessionId: 'sess_abc-123', location: 'local' });
  assert.deepEqual(parseKiroSessionTabUri('kiro-session:/remote/sess_cloud_9'), { sessionId: 'sess_cloud_9', location: 'remote' });
  assert.equal(parseKiroSessionTabUri('file:///d:/proj/a.js'), null);

  const mkTab = (uri) => ({ input: { uri } });
  const gChat = { activeTab: mkTab('kiro-session:/1/sess_two'), tabs: [mkTab('kiro-session:/1/sess_one'), mkTab('kiro-session:/1/sess_two')] };
  const gChatB = { activeTab: mkTab('kiro-session:/1/sess_three'), tabs: [mkTab('kiro-session:/1/sess_three')] };
  const gCode = { activeTab: mkTab('file:///d:/proj/index.js'), tabs: [mkTab('file:///d:/proj/index.js')] };

  // When the chat group is active, picks its active chat tab; visible tabs come first in openIds.
  const r1 = resolveActiveTabSession({ activeTabGroup: gChat, all: [gCode, gChat] }, null);
  assert.equal(r1.sessionId, 'sess_two');
  assert.deepEqual(r1.openIds, ['sess_two', 'sess_one']);

  // Clicking over to a code group keeps the previously focused chat tab while it stays visible in a split.
  const r2 = resolveActiveTabSession({ activeTabGroup: gCode, all: [gCode, gChat, gChatB] }, 'sess_three');
  assert.equal(r2.sessionId, 'sess_three');

  // If the previously focused chat tab was closed, falls back to the remaining visible chat tab.
  const r3 = resolveActiveTabSession({ activeTabGroup: gCode, all: [gCode, gChat] }, 'sess_closed');
  assert.equal(r3.sessionId, 'sess_two');

  // A chat tab hidden behind a code tab in the same group never steals focus from the sidebar chat.
  const gMixed = { activeTab: mkTab('file:///d:/proj/index.js'), tabs: [mkTab('kiro-session:/1/sess_old'), mkTab('file:///d:/proj/index.js')] };
  const r4 = resolveActiveTabSession({ activeTabGroup: gMixed, all: [gMixed] }, 'sess_old');
  assert.equal(r4.sessionId, null);
  assert.deepEqual(r4.openIds, ['sess_old']);
});

test('CSV and export builders escape special characters and preserve totals', () => {
  const csv = exp.toCsv(['title', 'notes', 'n'], [['a, "b"', 'line1\nline2', 42], [null, false, NaN]]);
  assert.ok(csv.startsWith('\uFEFFtitle,notes,n\r\n'));
  assert.ok(csv.includes('"a, ""b""","line1\nline2",42\r\n'));
  assert.ok(csv.endsWith(',false,\r\n'));

  const settings = { contextWindowTokens: 1_000_000, modelContextWindows: {} };
  const rows = a.enrichRows(
    [
      { sessionId: 's1', sessionTitle: 'Fix "bug", fast', kind: 'main', ts: Date.parse('2026-11-10T12:00:00Z'), modelId: 'claude-opus-5.5', outcome: 'ok', contextPct: 5, credits: 1.25, estOutputTokens: 100, firstEventMs: 500, durationMs: 2500, compacted: true },
      { sessionId: 's1', sessionTitle: 'Fix "bug", fast', kind: 'aux', ts: Date.parse('2026-11-10T12:00:05Z'), credits: 0.05 },
    ],
    settings,
  );
  const reqItems = exp.buildExportRequests(rows, { price: 0.04, sessionWorkspaces: new Map([['s1', '/work/app']]) });
  assert.equal(reqItems.length, 2);
  assert.equal(reqItems[1].credits, 1.25);
  assert.equal(reqItems[1].usd, 0.05);
  assert.equal('cny' in reqItems[1], false);
  assert.equal(reqItems[1].compacted, true);
  assert.equal(reqItems[0].kind, 'aux');
  const reqCsv = exp.requestsToCsv(reqItems);
  assert.match(reqCsv, /"Fix ""bug"", fast"/);
  assert.match(reqCsv, /,credits,usd,ttftMs,/);

  // When a model/outcome filter is active, credit-only aux rows are excluded.
  const filteredReqs = exp.buildExportRequests(rows, { price: 0.04, filters: { outcome: 'ok' } });
  assert.equal(filteredReqs.length, 1);

  const sessions = [
    { id: 's1', source: 'v1', title: 'Fix "bug", fast', workspaces: ['/work/app'], modelId: 'claude-opus-5.5', createdAt: 1000, updatedAt: Date.parse('2026-11-10T12:00:05Z'), creditsMain: 1.25, creditsDelegated: 0, creditsAux: 0.05, contextPct: 5, compactions: 1, autoApprovals: 2, turns: 1, toolCalls: 2, toolTimeMs: 300, turnTimeMs: 3000 },
  ];
  const sessItems = exp.buildExportSessions(sessions, rows, {
    range: { key: 'all', label: 'range.all', from: 0, to: Date.now() + 1 },
    price: 0.04,
    settings,
  });
  assert.equal(sessItems.length, 1);
  assert.equal(sessItems[0].creditsTotal, 1.3);
  assert.equal(sessItems[0].usd, 0.052);
  assert.equal('cny' in sessItems[0], false);
  assert.equal(sessItems[0].compactions, 1);
  assert.equal(sessItems[0].autoApprovals, 2);
  assert.match(exp.sessionsToCsv(sessItems), /claude-opus-5\.5/);

  // legacy:unlinked uses the localized fallback title for both filtering and export.
  const unlinked = [
    { id: 'legacy:unlinked', source: 'legacy', title: '', workspaces: [], modelId: 'claude-opus-4.5', createdAt: 1000, updatedAt: 2000, creditsMain: 0, creditsDelegated: 0, creditsAux: 0, contextPct: null, turns: 1, toolCalls: 0, toolTimeMs: 0, turnTimeMs: 1000 },
  ];
  const unlinkedOut = exp.buildExportSessions(unlinked, [], {
    range: { key: 'all', label: 'range.all', from: 0, to: Date.now() + 1 },
    price: 0.04,
    settings,
    query: '旧版执行',
    unlinkedTitle: '旧版执行（未匹配到会话）',
  });
  assert.equal(unlinkedOut.length, 1);
  assert.equal(unlinkedOut[0].title, '旧版执行（未匹配到会话）');

  const dailyItems = exp.buildExportDaily([{ day: Date.parse('2026-11-10T00:00:00Z'), credits: 1.3, requests: 1 }], { price: 0.04, utc: true });
  assert.deepEqual(dailyItems[0], { date: '2026-11-10', timezone: 'UTC', requests: 1, credits: 1.3, usd: 0.052 });
  assert.match(exp.dailyToCsv(dailyItems), /2026-11-10,UTC,1,1\.3,0\.052/);
});
