'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSession, unionMs, normalizeModelId } = require('../src/core/sessionParser');
const { estimateTokens } = require('../src/core/estimate');

let clock = Date.parse('2026-11-25T10:00:00.000Z');
/** @param {object} payload @param {string} [id] */
const rec = (payload, id) => {
  const t = (clock += 1000);
  return JSON.stringify({ id: id || String(t), timestamp: new Date(t).toISOString(), payload });
};
const split = (main, aux = 0, delegated = 0) => rec({ type: 'session_metadata', key: 'creditSplit', value: { main, delegated, auxiliary: aux }, executionId: '' });
const ctx = (turnId, pct, extra = {}) => rec({ type: 'session_metadata', key: 'contextUsage', value: { usagePercentage: pct, ...extra }, executionId: turnId });

function fixture() {
  clock = Date.parse('2026-11-25T10:00:00.000Z');
  return [
    rec({ type: 'agent_note', content: 'x' }),
    rec({ type: 'user', content: 'hello', images: [] }),
    rec({ type: 'turn_start', turnId: 't1', executionId: 't1' }),
    split(0, 0.01),
    rec({ type: 'assistant', content: 'abcdefgh', turnId: 't1', reasoningModelId: 'qdev::claude-opus-5.5' }),
    rec({ type: 'tool_call', toolCallId: 'c1', toolName: 'read', args: { p: 1 }, turnId: 't1' }),
    split(0.5, 0.01),
    ctx('t1', 1.5),
    rec({ type: 'tool_result', toolCallId: 'c1', content: 'file', turnId: 't1' }),
    rec({ type: 'assistant', content: '完成了', turnId: 't1' }),
    split(0.8, 0.02),
    ctx('t1', 2.25),
    rec({ type: 'usage_summary', promptTurnSummaries: [{ usage: 0.8 }], elapsedTime: 9000, status: 'success', turnId: 't1', requestIds: ['r1', 'r2'] }),
    rec({ type: 'turn_end', stopReason: 'end_turn', turnId: 't1' }),
    // Second turn: cancelled after one metered request.
    rec({ type: 'user', content: 'more' }),
    rec({ type: 'turn_start', turnId: 't2', executionId: 't2' }),
    rec({ type: 'assistant', content: 'abcd', turnId: 't2' }),
    split(1.0, 0.02, 0.3),
    ctx('t2', 3),
    rec({ type: 'assistant', content: 'partial answer', turnId: 't2' }),
    rec({ type: 'usage_summary', elapsedTime: 4000, status: 'aborted', turnId: 't2', requestIds: ['r3', 'r4'] }),
    rec({ type: 'turn_end', stopReason: 'cancelled', turnId: 't2' }),
    // Third turn still running: no usage_summary yet.
    rec({ type: 'turn_start', turnId: 't3', executionId: 't3' }),
    rec({ type: 'assistant', content: 'x', turnId: 't3' }),
    split(1.25, 0.02, 0.3),
    ctx('t3', 3.5),
    '{"id":"broken","timestamp":"2026-11-25T10:00:00Z","payload":{"type":"assistant","content":"cut',
  ].join('\n');
}

const meta = {
  id: 'sess_a',
  title: 'Demo',
  workspacePaths: ['d:\\proj'],
  modelId: 'claude-opus-5.5',
  agentMode: 'vibe',
  createdAt: '2026-11-25T09:59:00.000Z',
  lastModifiedAt: '2026-11-25T10:00:10.000Z',
  status: 'in_progress',
};

test('pairs metered requests with requestIds in order', () => {
  const { session, rows } = parseSession(meta, fixture());
  const main = rows.filter((r) => r.kind === 'main');
  assert.deepEqual(
    main.map((r) => [r.turnId, r.requestId, r.contextPct, r.status]),
    [
      ['t1', 'r1', 1.5, 'ok'],
      ['t1', 'r2', 2.25, 'ok'],
      ['t2', 'r3', 3, 'ok'],
      ['t2', 'r4', null, 'cancelled'],
      ['t3', null, 3.5, 'ok'],
    ],
  );
  assert.deepEqual(main.map((r) => Number(r.credits.toFixed(4))), [0.5, 0.3, 0.2, 0, 0.25]);
  assert.equal(main[0].modelId, 'claude-opus-5.5');
  assert.equal(main[0].estOutputTokens, estimateTokens('abcdefgh' + 'read{"p":1}'));
  assert.equal(main[1].estOutputTokens, 3); // three CJK characters
  assert.equal(main[3].estOutputTokens, estimateTokens('partial answer'));

  assert.equal(session.turns, 3);
  assert.equal(session.userMessages, 2);
  assert.equal(session.toolCalls, 1);
  assert.equal(session.contextPct, 3.5);
  assert.equal(session.creditsMain, 1.25);
  assert.equal(session.creditsDelegated, 0.3);
  assert.equal(session.creditsAux, 0.02);
  assert.equal(session.turnTimeMs, 13000);
  assert.equal(session.toolTimeMs, 3000);
  assert.deepEqual(session.workspaces, ['d:\\proj']);
  assert.equal(session.toolStats.length, 1);
  assert.equal(session.toolStats[0].name, 'read');
  assert.equal(session.toolStats[0].count, 1);
});

test('auxiliary and delegated credits become credit-only rows that sum to the totals', () => {
  const { session, rows } = parseSession(meta, fixture());
  const sum = (kind) => rows.filter((r) => r.kind === kind).reduce((s, r) => s + (r.credits || 0), 0);
  assert.ok(Math.abs(sum('main') - session.creditsMain) < 1e-9);
  assert.ok(Math.abs(sum('aux') - session.creditsAux) < 1e-9);
  assert.ok(Math.abs(sum('delegated') - session.creditsDelegated) < 1e-9);
});

test('tracks context breakdown, compaction tombstones, subagents, MCP tools and auto-approvals', () => {
  clock = Date.parse('2026-11-26T08:00:00.000Z');
  const hugeImg = 'A'.repeat(70_000);
  const jsonl = [
    rec({
      type: 'session_start',
      agentType: 'vibe',
      content: 'init',
      composition: { schema: 1, contentChars: 100, learningsChars: 400, fileTreeChars: 800, steeringFiles: [{ kind: 'kiro', chars: 1200, name: 'rules.md' }] },
      forcedRole: false,
      messageId: 'm0',
    }),
    rec({ type: 'steering_inclusion', documents: [{ id: 's2', displayName: 'style.md', content: 'x'.repeat(400) }] }),
    rec({ type: 'user', content: 'old question '.repeat(40), contextItems: [{ name: 'a.ts', content: 'y'.repeat(800) }], images: [{ data: hugeImg, mimeType: 'image/png' }] }, 'msg-old'),
    rec({ type: 'turn_start', turnId: 't1', executionId: 't1' }),
    rec({ type: 'tool_call', toolCallId: 'tc1', toolName: 'execute_pwsh', args: { cmd: 'ls' }, turnId: 't1', _meta: { kiro: { classifierApproved: true } } }, 'msg-tc1'),
    rec({ type: 'tool_result', toolCallId: 'tc1', content: 'z'.repeat(2000), success: true, durationMs: 450, turnId: 't1' }, 'msg-tr1'),
    split(0.4, 0.02, 0.5),
    ctx('t1', 12.0),
    rec({ type: 'sub_agent_start', parentExecutionId: 't1', subSessionId: 'sess_sub1', subAgentName: 'Code Researcher', prompt: 'find', explanation: 'research' }),
    rec({ type: 'sub_agent_complete', parentExecutionId: 't1', subSessionId: 'sess_sub1', response: 'found', status: 'success' }),
    rec({ type: 'usage_summary', promptTurnSummaries: [], elapsedTime: 3000, status: 'success', turnId: 't1', requestIds: ['req-1'], throughput: { firstChunkAt: 1, lastChunkAt: 2000, streamingMs: 1800, activeStreamingMs: 1600, chunks: 10, chars: 400, estimatedTokens: 100, buckets: [], sayStreams: 1 } }),
    rec({ type: 'turn_end', stopReason: 'end_turn', turnId: 't1' }),
    // Summarization tombstone evicts messages before msg-keep:
    rec({ type: 'assistant', content: 'Compacted summary of turn 1', operationType: 'Summary', turnId: 't1' }, 'msg-keep'),
    rec({ type: 'tombstone', kind: 'summarization', effectiveFromMessageId: 'msg-keep' }),
    rec({ type: 'user', content: 'new prompt after compaction' }, 'msg-new'),
    rec({ type: 'turn_start', turnId: 't2', executionId: 't2' }),
    rec({ type: 'tool_call', toolCallId: 'mcp1', toolName: 'docs___search', args: { q: 'api' }, turnId: 't2', _meta: { kiro: { serverName: 'docs' } } }, 'msg-mcp1'),
    rec({ type: 'tool_result', toolCallId: 'mcp1', content: 'doc result', success: false, durationMs: 200, turnId: 't2' }, 'msg-mcpr1'),
    rec({ type: 'assistant', content: 'Final answer', turnId: 't2' }, 'msg-ans'),
    split(0.7, 0.03, 0.5),
    ctx('t2', 4.2),
    rec({ type: 'usage_summary', promptTurnSummaries: [], elapsedTime: 2500, status: 'success', turnId: 't2', requestIds: ['req-2'] }),
    rec({ type: 'turn_end', stopReason: 'end_turn', turnId: 't2' }),
  ].join('\n');

  const { session, rows } = parseSession({ ...meta, parentSessionId: 'sess_root', createdReason: 'subagent' }, jsonl);
  assert.equal(session.parentSessionId, 'sess_root');
  assert.equal(session.createdReason, 'subagent');
  assert.equal(session.env, 'local');

  const { session: cloudSess } = parseSession({ ...meta, executionTarget: { kind: 'cloud-sandbox' } }, '');
  assert.equal(cloudSess.env, 'cloud');
  assert.equal(cloudSess.envLabel, 'Cloud');

  const { session: sshSess } = parseSession({ ...meta, workspacePaths: ['vscode-remote://ssh-remote+devbox/home/me/app'] }, '');
  assert.equal(sshSess.env, 'ssh');
  assert.equal(sshSess.envLabel, 'SSH: devbox');
  assert.equal(session.compactions, 1);
  assert.equal(session.autoApprovals, 1);
  assert.deepEqual(session.subagentRefs, [{ id: 'sess_sub1', name: 'Code Researcher', status: 'success' }]);

  const main = rows.filter((r) => r.kind === 'main');
  assert.equal(main.length, 2);
  assert.equal(main[0].compacted, false);
  assert.equal(main[0].durationMs, 1600); // fallback from usage_summary.throughput
  assert.equal(main[1].compacted, true);

  // Old 2000-char tool_result before msg-keep was pruned by summarization tombstone; steering & post-compaction MCP remain.
  const cb = session.contextBreakdown;
  assert.ok(cb);
  assert.equal(cb.source, 'estimated');
  assert.equal(cb.steering, 400); // 1200/4 + 400/4
  assert.equal(cb.toolIO, 0); // tc1/tr1 were before msg-keep!
  assert.ok(cb.mcpTools > 0);
  assert.ok(cb.summary > 0);
  assert.equal(session.toolStats.find((x) => x.name === 'docs___search').errors, 1);
});

test('parses native usage_summary.contextBreakdown when provided by Kiro', () => {
  clock = Date.parse('2026-11-26T09:00:00.000Z');
  const nativeCb = {
    schema: 1,
    modelCalls: 1,
    totalChars: 80000,
    window: { usagePercentage: 25, sizeTokens: 200000 },
    compacted: true,
    categories: {
      kiroInstructions: { chars: 4000, percent: 1.0 },
      toolSpecs: { chars: 8000, percent: 2.0 },
      mcpTools: { chars: 2000, percent: 0.5 },
      agentsIndex: { chars: 400, percent: 0.1, count: 2 },
      skillsIndex: { chars: 800, percent: 0.2, count: 3 },
      powersIndex: { chars: 0, percent: 0, count: 0 },
      steering: { chars: 4000, percent: 1.0 },
      skills: { chars: 1200, percent: 0.3 },
      toolIO: { chars: 32000, percent: 8.0, inputChars: 2000, outputChars: 30000 },
      history: { chars: 40000, percent: 10.0, userChars: 8000, assistantChars: 24000, thinkingChars: 4000, compactionSummaryChars: 4000 },
      workspace: { chars: 4000, percent: 1.0, fileTreeChars: 2000, openFilesChars: 2000, environmentChars: 0, repositoriesChars: 0 },
      memory: { chars: 1600, percent: 0.4, learningsChars: 1600, knowledgeChars: 0 },
      attachedFiles: { chars: 2000, percent: 0.5 },
      other: { chars: 0, percent: 0 },
    },
    media: { images: 0, imageBytes: 0, documents: 0, documentBytes: 0 },
  };
  const jsonl = [
    rec({ type: 'turn_start', turnId: 't1', executionId: 't1' }),
    rec({ type: 'assistant', content: 'hi', turnId: 't1' }),
    ctx('t1', 25),
    rec({ type: 'usage_summary', promptTurnSummaries: [], elapsedTime: 1000, status: 'success', turnId: 't1', requestIds: ['r1'], contextBreakdown: nativeCb }),
    rec({ type: 'turn_end', stopReason: 'end_turn', turnId: 't1' }),
  ].join('\n');
  const { session } = parseSession(meta, jsonl);
  assert.equal(session.contextWindow, 200000);
  assert.equal(session.compactions, 1);
  assert.equal(session.contextBreakdown.source, 'native');
  assert.equal(session.contextBreakdown.messages, 20000); // 10% of 200k
  assert.equal(session.contextBreakdown.toolIO, 16000); // 8% of 200k
  assert.equal(session.contextBreakdown.steering, 2000);
});

test('works without session.json', () => {
  const { session, rows } = parseSession(null, fixture(), { sessionId: 'sess_b', mtimeMs: 1 });
  assert.equal(session.id, 'sess_b');
  assert.equal(session.modelId, 'claude-opus-5.5');
  assert.ok(session.createdAt);
  assert.equal(rows.filter((r) => r.kind === 'main').length, 5);
});

test('helpers', () => {
  assert.equal(unionMs([[0, 10], [5, 15], [20, 25]]), 20);
  assert.equal(unionMs([]), 0);
  assert.equal(normalizeModelId('qdev::claude-opus-5.5'), 'claude-opus-5.5');
  assert.equal(normalizeModelId('auto'), 'auto');
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('中文ab'), 3);
});
