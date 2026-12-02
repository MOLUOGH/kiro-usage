'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store, MEMORY } = require('../src/core/store');

/** @param {number} ts @param {string} id */
const logRow = (id, ts) => ({ requestId: id, ts, conversationId: 's', modelId: 'm', outcome: 'ok', errorType: null, firstEventMs: 1, firstVisibleMs: 2, durationMs: 3, isRetry: 0, isFallback: 0, attempt: 1 });

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('memory store never touches the disk', (t) => {
  const dir = tmpDir(t);
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const s = new Store(MEMORY);
    s.upsertLogRequests([logRow('a', 1)]);
    s.setKv('k', { v: 1 });
    assert.equal(s.inMemory, true);
    assert.deepEqual(s.getKv('k'), { v: 1 });
    s.close();
    s.close(); // idempotent
  } finally {
    process.chdir(cwd);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('migrates pre-0.5.2 SQLite schema in place while preserving log_requests', (t) => {
  const file = path.join(tmpDir(t), 'legacy-schema.db');
  const { DatabaseSync } = require('node:sqlite');
  const oldDb = new DatabaseSync(file);
  oldDb.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT, workspaces TEXT,
      model_id TEXT, agent_mode TEXT, created_at INTEGER, updated_at INTEGER, status TEXT,
      credits_main REAL NOT NULL DEFAULT 0, credits_delegated REAL NOT NULL DEFAULT 0, credits_aux REAL NOT NULL DEFAULT 0,
      context_pct REAL, turns INTEGER NOT NULL DEFAULT 0, user_messages INTEGER NOT NULL DEFAULT 0,
      tool_calls INTEGER NOT NULL DEFAULT 0, tool_time_ms INTEGER NOT NULL DEFAULT 0, turn_time_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE session_requests (
      session_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, turn_id TEXT, request_id TEXT,
      ts INTEGER, model_id TEXT, context_pct REAL, credits REAL, est_input_tokens INTEGER, est_output_tokens INTEGER,
      duration_ms INTEGER, status TEXT, PRIMARY KEY (session_id, seq)
    );
    CREATE TABLE log_requests (
      request_id TEXT PRIMARY KEY, ts INTEGER, conversation_id TEXT, model_id TEXT, outcome TEXT,
      error_type TEXT, first_event_ms INTEGER, first_visible_ms INTEGER, duration_ms INTEGER,
      is_retry INTEGER, is_fallback INTEGER, attempt INTEGER
    );
  `);
  oldDb.prepare('INSERT INTO log_requests (request_id, ts, conversation_id, model_id, outcome) VALUES (?, ?, ?, ?, ?)').run('keep-me', 100, 's1', 'claude-opus-5.5', 'ok');
  oldDb.close();

  const upgraded = new Store(file);
  assert.equal(upgraded.db.prepare('SELECT COUNT(*) AS n FROM log_requests').get().n, 1);
  upgraded.replaceSession(
    {
      id: 's1',
      source: 'v1',
      title: 'Upgraded',
      workspaces: [],
      modelId: 'claude-opus-5.5',
      agentMode: 'vibe',
      parentSessionId: null,
      createdReason: 'human',
      createdAt: 50,
      updatedAt: 150,
      status: 'idle',
      creditsMain: 1,
      creditsDelegated: 0,
      creditsAux: 0,
      contextPct: 10,
      contextWindow: 200000,
      compactions: 2,
      autoApprovals: 1,
      turns: 1,
      userMessages: 1,
      toolCalls: 1,
      toolTimeMs: 100,
      turnTimeMs: 500,
      contextBreakdown: null,
      toolStats: [{ name: 'read_file', count: 1, durationMs: 100, tokens: 50, errors: 0 }],
      subagentRefs: [],
    },
    [{ kind: 'main', turnId: 't1', requestId: 'keep-me', ts: 100, modelId: 'claude-opus-5.5', contextPct: 10, credits: 1, estInputTokens: null, estOutputTokens: 20, durationMs: 400, status: 'ok', compacted: true }],
  );
  const loaded = upgraded.getSession('s1');
  assert.equal(loaded.compactions, 2);
  assert.equal(loaded.contextWindow, 200000);
  assert.equal(loaded.toolStats[0].name, 'read_file');
  const qr = upgraded.queryRows({ from: 0, to: 1000 });
  assert.equal(qr.sessionRows[0].compacted, 1);
  upgraded.close();
});

test('pruneLogRequests deletes only rows older than the cutoff', () => {
  const s = new Store(MEMORY);
  s.upsertLogRequests([logRow('old', 1000), logRow('edge', 2000), logRow('new', 3000)]);
  assert.equal(s.pruneLogRequests(2000), 1);
  const ids = s.db.prepare('SELECT request_id AS id FROM log_requests ORDER BY ts').all().map((r) => r.id);
  assert.deepEqual(ids, ['edge', 'new']);
  assert.equal(s.pruneLogRequests(0), 0);
  s.close();
});

test('wipe deletes a closed index file and its WAL files', (t) => {
  const file = path.join(tmpDir(t), 'i.db');
  assert.equal(Store.wipe(file), 'none');
  const s = new Store(file);
  s.upsertLogRequests([logRow('a', 1)]);
  s.close();
  assert.equal(Store.exists(file), true);
  assert.equal(Store.wipe(file), 'deleted');
  assert.equal(Store.exists(file), false);
});

test('wipe empties the file in place when another connection holds it open', (t) => {
  const file = path.join(tmpDir(t), 'i.db');
  const other = new Store(file); // e.g. a second Kiro window
  other.upsertLogRequests([logRow('secret-request', 1)]);
  other.setKv('quota', { used: 1 });
  t.after(() => other.close());
  const result = Store.wipe(file);
  if (process.platform === 'win32') {
    assert.equal(result, 'cleared');
    const fresh = new Store(file);
    assert.equal(fresh.db.prepare('SELECT COUNT(*) AS n FROM log_requests').get().n, 0);
    assert.equal(fresh.getKv('quota'), null);
    fresh.close();
    other.close();
    assert.ok(!fs.readFileSync(file).includes('secret-request'), 'deleted rows are not left in the file');
  } else {
    assert.equal(result, 'deleted'); // POSIX allows unlinking open files
  }
});
