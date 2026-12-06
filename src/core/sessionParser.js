// @ts-check
'use strict';

const { estimateTokens } = require('./estimate');
const { parseRemoteWorkspace } = require('./paths');

/** Bump when parsing rules change so stored sessions get re-parsed. */
const PARSER_VERSION = 4;

const EPS = 1e-9;
const TYPE_RE = /"payload":\{"type":"([a-zA-Z_]+)"/;
const BASE64_DATA_RE = /"data"\s*:\s*"[^"]*"/g;
const IMAGE_TOKENS = 1200;
const DOC_TOKENS = 800;
const TOP_TOOLS_LIMIT = 12;

const INTERESTING = new Set([
  'user',
  'session_start',
  'steering_inclusion',
  'tombstone',
  'sub_agent_start',
  'sub_agent_complete',
  'turn_start',
  'turn_end',
  'assistant',
  'tool_call',
  'tool_result',
  'session_metadata',
  'usage_summary',
]);

/**
 * @typedef {object} ToolStatItem
 * @property {string} name
 * @property {number} count
 * @property {number} durationMs
 * @property {number} tokens
 * @property {number} errors
 */

/**
 * @typedef {object} SubagentRef
 * @property {string} id
 * @property {string} name
 * @property {string | null} status
 */

/**
 * @typedef {object} RawContextBreakdown
 * @property {'native' | 'estimated'} source
 * @property {number | null} [windowTokens]
 * @property {number | null} [firstPct]
 * @property {number} [firstVisibleTokens]
 * @property {number} messages
 * @property {number} user
 * @property {number} assistant
 * @property {number} summary
 * @property {number} toolIO
 * @property {number} steering
 * @property {number} skills
 * @property {number} mcpTools
 * @property {number} memory
 * @property {number} attached
 * @property {number} system
 * @property {number} other
 */

/**
 * @typedef {object} SessionRecord
 * @property {string} id
 * @property {'v1' | 'legacy'} source
 * @property {'local' | 'wsl' | 'ssh' | 'container' | 'cloud'} [env]
 * @property {string | null} [envLabel]
 * @property {string} title
 * @property {string[]} workspaces
 * @property {string | null} modelId
 * @property {string | null} agentMode
 * @property {string | null} parentSessionId
 * @property {string | null} createdReason
 * @property {number | null} createdAt
 * @property {number | null} updatedAt
 * @property {string | null} status
 * @property {number} creditsMain
 * @property {number} creditsDelegated
 * @property {number} creditsAux
 * @property {number | null} contextPct
 * @property {number | null} contextWindow
 * @property {number} compactions
 * @property {number} autoApprovals
 * @property {number} turns
 * @property {number} userMessages
 * @property {number} toolCalls
 * @property {number} toolTimeMs
 * @property {number} turnTimeMs
 * @property {RawContextBreakdown | null} contextBreakdown
 * @property {ToolStatItem[]} toolStats
 * @property {SubagentRef[]} subagentRefs
 */

/**
 * One row per model request (`kind: 'main'`), plus credit-only rows for
 * auxiliary (classifier, titles) and delegated (sub-agent) credits.
 * @typedef {object} RequestRow
 * @property {'main' | 'aux' | 'delegated'} kind
 * @property {string | null} turnId
 * @property {string | null} requestId
 * @property {number | null} ts
 * @property {string | null} modelId
 * @property {number | null} contextPct
 * @property {number | null} credits
 * @property {number | null} estInputTokens
 * @property {number | null} estOutputTokens
 * @property {number | null} durationMs
 * @property {string | null} status   'ok' | 'cancelled' | 'unknown'
 * @property {boolean} [compacted]
 */

/** @param {unknown} v */
function toMs(v) {
  if (v == null || v === '') return null;
  const t = typeof v === 'number' ? v : Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

/** @param {unknown} v */
function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * "qdev::claude-opus-5.5" -> "claude-opus-5.5"
 * @param {unknown} id
 */
function normalizeModelId(id) {
  if (typeof id !== 'string' || !id) return null;
  const i = id.lastIndexOf('::');
  return i >= 0 ? id.slice(i + 2) : id;
}

/** @param {unknown} v */
function safeJson(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return '';
  }
}

/** @param {number} chars */
function charsToTokens(chars) {
  return chars > 0 ? Math.ceil(chars / 4) : 0;
}

/**
 * Total length of the union of [start, end] intervals (parallel tool calls overlap).
 * @param {Array<[number, number]>} intervals
 */
function unionMs(intervals) {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [s, e] = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const [a, b] = sorted[i];
    if (a > e) {
      total += e - s;
      s = a;
      e = b;
    } else if (b > e) {
      e = b;
    }
  }
  return total + (e - s);
}

/**
 * @param {string} id
 * @param {'v1' | 'legacy'} source
 * @returns {SessionRecord}
 */
function emptySession(id, source) {
  return {
    id,
    source,
    env: 'local',
    envLabel: null,
    title: '',
    workspaces: [],
    modelId: null,
    agentMode: null,
    parentSessionId: null,
    createdReason: null,
    createdAt: null,
    updatedAt: null,
    status: null,
    creditsMain: 0,
    creditsDelegated: 0,
    creditsAux: 0,
    contextPct: null,
    contextWindow: null,
    compactions: 0,
    autoApprovals: 0,
    turns: 0,
    userMessages: 0,
    toolCalls: 0,
    toolTimeMs: 0,
    turnTimeMs: 0,
    contextBreakdown: null,
    toolStats: [],
    subagentRefs: [],
  };
}

/** @param {unknown} v */
function stringArray(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
}

/**
 * Convert Kiro's optional native `usage_summary.contextBreakdown` (`Xup` schema)
 * into our compact numeric breakdown structure.
 * @param {any} cb
 * @returns {RawContextBreakdown | null}
 */
function parseNativeContextBreakdown(cb) {
  if (!cb || typeof cb !== 'object' || !cb.categories || typeof cb.categories !== 'object') return null;
  const c = cb.categories;
  const winTokens = typeof cb.window?.sizeTokens === 'number' && cb.window.sizeTokens > 0 ? Math.round(cb.window.sizeTokens) : null;
  /** @param {any} cat */
  const tokOf = (cat) => {
    if (!cat || typeof cat !== 'object') return 0;
    if (winTokens && typeof cat.percent === 'number' && Number.isFinite(cat.percent) && cat.percent > 0) {
      return Math.round((cat.percent / 100) * winTokens);
    }
    return charsToTokens(num(cat.chars));
  };
  const history = c.history && typeof c.history === 'object' ? c.history : {};
  const user = charsToTokens(num(history.userChars) + num(history.inboundMessageChars));
  const assistant = charsToTokens(num(history.assistantChars) + num(history.thinkingChars));
  const summary = charsToTokens(num(history.compactionSummaryChars));
  const messages = Math.max(tokOf(c.history), user + assistant + summary);
  return {
    source: 'native',
    windowTokens: winTokens,
    messages,
    user,
    assistant,
    summary,
    toolIO: tokOf(c.toolIO),
    steering: tokOf(c.steering),
    skills: tokOf(c.skills) + tokOf(c.skillsIndex),
    mcpTools: tokOf(c.mcpTools),
    memory: tokOf(c.memory),
    attached: tokOf(c.attachedFiles) + tokOf(c.workspace),
    system: tokOf(c.kiroInstructions) + tokOf(c.toolSpecs) + tokOf(c.agentsIndex) + tokOf(c.powersIndex),
    other: tokOf(c.other),
  };
}

/** @param {any} p */
function isMcpToolPayload(p) {
  const kiro = p?._meta?.kiro;
  if (kiro && typeof kiro === 'object' && (typeof kiro.serverName === 'string' || p.toolOrigin === 'acp')) return true;
  if (p?.toolOrigin === 'acp') return true;
  return typeof p?.toolName === 'string' && (p.toolName.includes('___') || p.toolName.startsWith('mcp_'));
}

/**
 * Parse one Kiro 1.x session (session.json + messages.jsonl).
 * @param {any} meta parsed session.json, or null
 * @param {string} jsonl messages.jsonl content
 * @param {{ sessionId?: string, mtimeMs?: number, envHint?: { env: 'wsl' | 'ssh' | 'container' | 'cloud', label?: string | null } | null }} [opts]
 * @returns {{ session: SessionRecord, rows: RequestRow[] }}
 */
function parseSession(meta, jsonl, opts = {}) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const session = emptySession(String(m.id || opts.sessionId || ''), 'v1');
  session.title = typeof m.title === 'string' ? m.title : '';
  const ws = stringArray(m.workspacePaths);
  session.workspaces = ws.length ? ws : stringArray(m.rootPaths);
  if (m.executionTarget && typeof m.executionTarget === 'object' && m.executionTarget.kind === 'cloud-sandbox') {
    session.env = 'cloud';
    session.envLabel = 'Cloud';
  } else if (opts.envHint && opts.envHint.env) {
    session.env = opts.envHint.env;
    session.envLabel = opts.envHint.label || null;
  } else {
    for (const w of session.workspaces) {
      const rem = parseRemoteWorkspace(w);
      if (rem) {
        session.env = rem.env;
        session.envLabel = rem.envLabel;
        break;
      }
    }
  }
  session.modelId = normalizeModelId(m.modelId);
  session.agentMode = typeof m.agentMode === 'string' ? m.agentMode : null;
  session.parentSessionId = typeof m.parentSessionId === 'string' && m.parentSessionId ? m.parentSessionId : null;
  session.createdReason = typeof m.createdReason === 'string' && m.createdReason ? m.createdReason : null;
  session.createdAt = toMs(m.createdAt);
  session.updatedAt = toMs(m.lastModifiedAt);
  session.status = typeof m.status === 'string' ? m.status : null;

  /** @type {RequestRow[]} */
  const rows = [];
  /** @type {Map<string, { id: string, startedAt: number | null, endedAt: number | null, elapsedMs: number | null, requests: RequestRow[] }>} */
  const turns = new Map();
  /** @type {{ id: string, startedAt: number | null, endedAt: number | null, elapsedMs: number | null, requests: RequestRow[] } | null} */
  let turn = null;
  let model = session.modelId;
  let text = '';
  let credits = 0;
  const last = { main: 0, delegated: 0, auxiliary: 0 };
  let aux = 0;
  /** @type {number | null} */
  let auxTs = null;
  let del = 0;
  /** @type {number | null} */
  let delTs = null;
  /** @type {Map<string, { name: string, startTs: number | null, isMcp: boolean }>} */
  const toolStart = new Map();
  /** @type {Set<string>} */
  const seenTools = new Set();
  /** @type {Map<string, ToolStatItem>} */
  const toolAgg = new Map();
  /** @type {Map<string, SubagentRef>} */
  const subagents = new Map();
  /** @type {Array<[number, number]>} */
  const intervals = [];
  /** @type {number | null} */
  let firstTs = null;
  /** @type {number | null} */
  let lastTs = null;

  // Active context tracking (pruned when Kiro writes a summarization tombstone).
  /** @type {Array<{ id: string, cat: 'messages' | 'toolIO' | 'skills' | 'mcpTools' | 'memory' | 'attached', sub?: 'user' | 'assistant' | 'summary', tokens: number }>} */
  const activeEntries = [];
  /** @type {Set<string>} */
  const seenSteering = new Set();
  let fixedSteeringTokens = 0;
  let fixedMemoryTokens = 0;
  let fixedAttachedTokens = 0;
  /** @type {{ pct: number, visible: number } | null} */
  let firstContextSnap = null;
  /** @type {RawContextBreakdown | null} */
  let latestNativeBreakdown = null;
  let pendingCompacted = false;

  const visibleActiveTokens = () => {
    let sum = fixedSteeringTokens + fixedMemoryTokens + fixedAttachedTokens;
    for (const e of activeEntries) sum += e.tokens;
    return sum;
  };

  /** @param {string} name */
  const toolBucket = (name) => {
    const key = name || 'unknown';
    let b = toolAgg.get(key);
    if (!b) {
      b = { name: key, count: 0, durationMs: 0, tokens: 0, errors: 0 };
      toolAgg.set(key, b);
    }
    return b;
  };

  /** @param {unknown} id @param {number | null} ts */
  const turnFor = (id, ts) => {
    if (typeof id !== 'string' || !id) return turn;
    let t = turns.get(id);
    if (!t) {
      t = { id, startedAt: ts, endedAt: null, elapsedMs: null, requests: [] };
      turns.set(id, t);
    }
    return t;
  };

  /** @param {'aux' | 'delegated'} kind @param {number} value @param {number | null} ts @returns {RequestRow} */
  const sideRow = (kind, value, ts) => ({
    kind,
    turnId: turn ? turn.id : null,
    requestId: null,
    ts,
    modelId: null,
    contextPct: null,
    credits: value,
    estInputTokens: null,
    estOutputTokens: null,
    durationMs: null,
    status: 'ok',
    compacted: false,
  });

  const flushSide = () => {
    if (aux > EPS) rows.push(sideRow('aux', aux, auxTs));
    if (del > EPS) rows.push(sideRow('delegated', del, delTs));
    aux = 0;
    del = 0;
    auxTs = null;
    delTs = null;
  };

  /**
   * @param {typeof turn} t
   * @param {number | null} ts
   * @param {number | null} pct
   * @param {string} status
   * @param {string | null} requestId
   */
  const pushMain = (t, ts, pct, status, requestId) => {
    /** @type {RequestRow} */
    const r = {
      kind: 'main',
      turnId: t ? t.id : null,
      requestId,
      ts,
      modelId: model,
      contextPct: pct,
      credits,
      estInputTokens: null,
      estOutputTokens: estimateTokens(text),
      durationMs: null,
      status,
      compacted: pendingCompacted,
    };
    pendingCompacted = false;
    rows.push(r);
    if (t) t.requests.push(r);
    text = '';
    credits = 0;
  };

  for (const line of jsonl.split('\n')) {
    if (line.length < 2) continue;
    const head = TYPE_RE.exec(line.length > 400 ? line.slice(0, 400) : line);
    if (!head) continue;
    const type = head[1];
    if (!INTERESTING.has(type)) continue;
    if (type === 'user') session.userMessages++;

    // Large user/tool lines can hold multi-MB base64 media; strip base64 blobs before JSON.parse.
    const rawLine = line.length > 65536 ? line.replace(BASE64_DATA_RE, '"data":""') : line;
    let rec;
    try {
      rec = JSON.parse(rawLine);
    } catch {
      continue; // partial line while Kiro is writing
    }
    const p = rec && rec.payload;
    if (!p) continue;
    const recId = typeof rec.id === 'string' ? rec.id : '';
    const ts = toMs(rec.timestamp);
    if (ts != null && type !== 'user') {
      if (firstTs == null) firstTs = ts;
      lastTs = ts;
    } else if (ts != null && firstTs == null) {
      firstTs = ts;
    }

    if (p._meta?.kiro?.classifierApproved === true) {
      session.autoApprovals++;
    }

    switch (type) {
      case 'user': {
        const uTok = estimateTokens(typeof p.content === 'string' ? p.content : '');
        if (uTok > 0) activeEntries.push({ id: recId, cat: 'messages', sub: 'user', tokens: uTok });
        let attTok = 0;
        if (Array.isArray(p.contextItems)) {
          for (const ci of p.contextItems) {
            if (ci && typeof ci.content === 'string') attTok += estimateTokens(ci.content);
          }
        }
        if (typeof p.environmentContext === 'string') attTok += estimateTokens(p.environmentContext);
        if (Array.isArray(p.images)) attTok += p.images.length * IMAGE_TOKENS;
        if (Array.isArray(p.documents)) attTok += p.documents.length * DOC_TOKENS;
        if (attTok > 0) activeEntries.push({ id: recId, cat: 'attached', tokens: attTok });
        break;
      }
      case 'session_start': {
        const comp = p.composition;
        if (comp && typeof comp === 'object') {
          fixedMemoryTokens += charsToTokens(num(comp.learningsChars) + num(comp.knowledgeChars));
          fixedAttachedTokens += charsToTokens(num(comp.fileTreeChars) + num(comp.openFilesChars) + num(comp.repositoriesChars));
          if (Array.isArray(comp.steeringFiles)) {
            for (const sf of comp.steeringFiles) {
              if (!sf || typeof sf !== 'object') continue;
              const key = String(sf.uri || sf.name || '');
              if (key && seenSteering.has(key)) continue;
              if (key) seenSteering.add(key);
              fixedSteeringTokens += charsToTokens(num(sf.chars));
            }
          }
        }
        if (Array.isArray(p.steeringDocuments)) {
          for (const sd of p.steeringDocuments) {
            if (!sd || typeof sd !== 'object') continue;
            const key = String(sd.id || sd.displayName || '');
            if (key && seenSteering.has(key)) continue;
            if (key) seenSteering.add(key);
            fixedSteeringTokens += estimateTokens(typeof sd.content === 'string' ? sd.content : '');
          }
        }
        break;
      }
      case 'steering_inclusion': {
        if (Array.isArray(p.documents)) {
          for (const sd of p.documents) {
            if (!sd || typeof sd !== 'object') continue;
            const key = String(sd.id || sd.displayName || '');
            if (key && seenSteering.has(key)) continue;
            if (key) seenSteering.add(key);
            fixedSteeringTokens += estimateTokens(typeof sd.content === 'string' ? sd.content : '');
          }
        }
        break;
      }
      case 'tombstone': {
        const effId = typeof p.effectiveFromMessageId === 'string' ? p.effectiveFromMessageId : '';
        if (p.kind === 'summarization') {
          session.compactions++;
          pendingCompacted = true;
        }
        if (effId) {
          const idx = activeEntries.findIndex((e) => e.id === effId);
          if (idx > 0) activeEntries.splice(0, idx);
          else if (idx < 0 && p.kind === 'summarization') activeEntries.length = 0;
        } else if (p.kind === 'summarization') {
          activeEntries.length = 0;
        }
        break;
      }
      case 'sub_agent_start': {
        const subId = typeof p.subSessionId === 'string' ? p.subSessionId : '';
        if (subId) {
          const name = typeof p.subAgentName === 'string' && p.subAgentName ? p.subAgentName : subId;
          subagents.set(subId, { id: subId, name, status: 'running' });
        }
        break;
      }
      case 'sub_agent_complete': {
        const subId = typeof p.subSessionId === 'string' ? p.subSessionId : '';
        if (subId) {
          const prev = subagents.get(subId);
          const status = typeof p.status === 'string' ? p.status : 'success';
          subagents.set(subId, { id: subId, name: prev ? prev.name : subId, status });
        }
        break;
      }
      case 'turn_start': {
        flushSide();
        turn = turnFor(p.turnId || p.executionId, ts);
        session.turns++;
        break;
      }
      case 'assistant': {
        const content = typeof p.content === 'string' ? p.content : '';
        if (content) {
          text += content;
          const aTok = estimateTokens(content);
          const isSummary = p.operationType === 'Summary' || typeof p.summaryKind === 'string';
          activeEntries.push({ id: recId, cat: 'messages', sub: isSummary ? 'summary' : 'assistant', tokens: aTok });
        }
        const mid = normalizeModelId(p.reasoningModelId);
        if (mid) model = mid;
        break;
      }
      case 'tool_call': {
        const id = typeof p.toolCallId === 'string' ? p.toolCallId : null;
        if (id && seenTools.has(id)) break;
        if (id) seenTools.add(id);
        session.toolCalls++;
        const toolName = typeof p.toolName === 'string' && p.toolName ? p.toolName : 'unknown';
        const callStr = (typeof p.toolName === 'string' ? p.toolName : '') + safeJson(p.args);
        text += callStr;
        const cTok = estimateTokens(callStr);
        const isMcp = isMcpToolPayload(p);
        const cat = isMcp ? 'mcpTools' : toolName === 'memory' ? 'memory' : 'toolIO';
        if (cTok > 0) activeEntries.push({ id: recId, cat, tokens: cTok });
        const b = toolBucket(toolName);
        b.count++;
        b.tokens += cTok;
        if (id) toolStart.set(id, { name: toolName, startTs: ts, isMcp });
        break;
      }
      case 'tool_result': {
        const info = toolStart.get(p.toolCallId);
        let dur = typeof p.durationMs === 'number' && p.durationMs >= 0 ? p.durationMs : 0;
        if (info) {
          if (info.startTs != null && ts != null && ts >= info.startTs) {
            intervals.push([info.startTs, ts]);
            if (!dur) dur = ts - info.startTs;
          }
          toolStart.delete(p.toolCallId);
        }
        const disclosed = p._meta?.kiro?.disclosedContext;
        const rTok = estimateTokens(typeof p.content === 'string' ? p.content : '') + (Array.isArray(p.images) ? p.images.length * IMAGE_TOKENS : 0);
        if (disclosed && disclosed.type === 'steering') {
          const key = String(disclosed.uri || disclosed.displayName || recId);
          if (!seenSteering.has(key)) {
            seenSteering.add(key);
            fixedSteeringTokens += rTok;
          }
        } else if (disclosed && disclosed.type === 'skill') {
          if (rTok > 0) activeEntries.push({ id: recId, cat: 'skills', tokens: rTok });
        } else if (rTok > 0) {
          const cat = info?.isMcp ? 'mcpTools' : info?.name === 'memory' ? 'memory' : 'toolIO';
          activeEntries.push({ id: recId, cat, tokens: rTok });
        }
        if (info) {
          const b = toolBucket(info.name);
          b.durationMs += dur;
          b.tokens += rTok;
          if (p.success === false || p.status === 'failed') b.errors++;
        }
        break;
      }
      case 'session_metadata': {
        const v = p.value;
        if (!v || typeof v !== 'object') break;
        if (p.key === 'creditSplit') {
          const main = num(v.main);
          const d = num(v.delegated);
          const a = num(v.auxiliary);
          if (main > last.main + EPS) {
            credits += main - last.main;
            last.main = main;
          }
          if (d > last.delegated + EPS) {
            del += d - last.delegated;
            delTs = ts;
            last.delegated = d;
          }
          if (a > last.auxiliary + EPS) {
            aux += a - last.auxiliary;
            auxTs = ts;
            last.auxiliary = a;
          }
        } else if (p.key === 'contextUsage') {
          const pct = typeof v.usagePercentage === 'number' && Number.isFinite(v.usagePercentage) ? v.usagePercentage : null;
          if (pct != null && v.estimated === true) {
            if (session.contextPct != null && pct < session.contextPct * 0.75 && !pendingCompacted) {
              session.compactions++;
              pendingCompacted = true;
            }
          } else {
            if (pct != null && pct > 0 && firstContextSnap == null && session.compactions === 0) {
              firstContextSnap = { pct, visible: visibleActiveTokens() };
            }
            pushMain(turnFor(p.executionId, ts), ts, pct, 'ok', null);
          }
          if (pct != null) session.contextPct = pct;
        }
        break;
      }
      case 'usage_summary': {
        const t = turnFor(p.turnId || p.executionId, ts);
        if (p.contextBreakdown) {
          const parsedCb = parseNativeContextBreakdown(p.contextBreakdown);
          if (parsedCb) {
            latestNativeBreakdown = parsedCb;
            if (parsedCb.windowTokens) session.contextWindow = parsedCb.windowTokens;
          }
          if (p.contextBreakdown.compacted === true && session.compactions === 0) {
            session.compactions = 1;
          }
        }
        if (!t) break;
        if (typeof p.elapsedTime === 'number' && Number.isFinite(p.elapsedTime)) t.elapsedMs = p.elapsedTime;
        const ids = stringArray(p.requestIds);
        for (let i = 0; i < ids.length; i++) {
          if (i < t.requests.length) {
            t.requests[i].requestId = ids[i];
          } else {
            // Request that never reported metering (e.g. cancelled mid-stream).
            pushMain(t, ts, null, p.status === 'aborted' ? 'cancelled' : 'unknown', ids[i]);
          }
        }
        if (p.throughput && typeof p.throughput === 'object' && t.requests.length === 1 && t.requests[0].durationMs == null) {
          const streamMs = num(p.throughput.activeStreamingMs) || num(p.throughput.streamingMs);
          if (streamMs > 0) t.requests[0].durationMs = Math.round(streamMs);
        }
        break;
      }
      case 'turn_end': {
        const t = turnFor(p.turnId || p.executionId, ts);
        if (t) t.endedAt = ts;
        break;
      }
      default:
        break;
    }
  }
  flushSide();

  session.creditsMain = last.main;
  session.creditsDelegated = last.delegated;
  session.creditsAux = last.auxiliary;
  session.toolTimeMs = unionMs(intervals);
  for (const t of turns.values()) {
    if (t.elapsedMs != null) session.turnTimeMs += t.elapsedMs;
    else if (t.startedAt != null && t.endedAt != null && t.endedAt >= t.startedAt) session.turnTimeMs += t.endedAt - t.startedAt;
  }
  if (session.createdAt == null) session.createdAt = firstTs;
  const candidates = [session.updatedAt, lastTs, opts.mtimeMs ?? null].filter((x) => typeof x === 'number');
  session.updatedAt = candidates.length ? Math.max(...candidates) : null;
  if (!session.modelId) session.modelId = model;

  if (latestNativeBreakdown) {
    session.contextBreakdown = latestNativeBreakdown;
  } else {
    let user = 0;
    let assistant = 0;
    let summary = 0;
    let toolIO = 0;
    let skills = 0;
    let mcpTools = 0;
    let memory = fixedMemoryTokens;
    let attached = fixedAttachedTokens;
    for (const e of activeEntries) {
      if (e.cat === 'messages') {
        if (e.sub === 'user') user += e.tokens;
        else if (e.sub === 'summary') summary += e.tokens;
        else assistant += e.tokens;
      } else if (e.cat === 'toolIO') toolIO += e.tokens;
      else if (e.cat === 'skills') skills += e.tokens;
      else if (e.cat === 'mcpTools') mcpTools += e.tokens;
      else if (e.cat === 'memory') memory += e.tokens;
      else if (e.cat === 'attached') attached += e.tokens;
    }
    session.contextBreakdown = {
      source: 'estimated',
      windowTokens: session.contextWindow,
      firstPct: firstContextSnap ? firstContextSnap.pct : null,
      firstVisibleTokens: firstContextSnap ? firstContextSnap.visible : 0,
      messages: user + assistant + summary,
      user,
      assistant,
      summary,
      toolIO,
      steering: fixedSteeringTokens,
      skills,
      mcpTools,
      memory,
      attached,
      system: 0,
      other: 0,
    };
  }

  session.toolStats = [...toolAgg.values()]
    .sort((a, b) => b.count - a.count || b.tokens - a.tokens || b.durationMs - a.durationMs)
    .slice(0, TOP_TOOLS_LIMIT)
    .map((x) => ({ ...x, durationMs: Math.round(x.durationMs) }));

  session.subagentRefs = [...subagents.values()];

  return { session, rows };
}

module.exports = { PARSER_VERSION, parseSession, emptySession, normalizeModelId, toMs, unionMs, parseNativeContextBreakdown };
