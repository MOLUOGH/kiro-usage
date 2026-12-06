'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { ChatOverlayManager, syncArgvDebugPort, parseJsoncSafe } = require('../src/chatOverlay');

function makeComposerDom() {
  const listeners = new Map();
  const children = new Map();
  const makeEl = (tag, cls = '') => {
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      type: '',
      className: cls,
      textContent: '',
      innerHTML: '',
      style: {},
      classList: {
        _set: new Set(cls ? cls.split(/\s+/) : []),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        contains(c) { return this._set.has(c); },
      },
      parentNode: null,
      appendChild(child) {
        child.parentNode = el;
        const arr = children.get(el) || [];
        arr.push(child);
        children.set(el, arr);
        return child;
      },
      remove() {
        if (!el.parentNode) return;
        const arr = children.get(el.parentNode) || [];
        const i = arr.indexOf(el);
        if (i >= 0) arr.splice(i, 1);
        el.parentNode = null;
      },
      addEventListener(ev, fn) {
        const list = listeners.get(el) || {};
        list[ev] = fn;
        listeners.set(el, list);
      },
      trigger(ev, eventObj) {
        const list = listeners.get(el);
        if (list && list[ev]) list[ev](eventObj);
      },
      getBoundingClientRect: () => ({ left: 120, top: 400, width: 24, height: 22 }),
      querySelector(sel) {
        return findIn(el, sel);
      },
    };
    return el;
  };

  function matches(el, sel) {
    if (sel.startsWith('#')) return el.id === sel.slice(1);
    if (sel.startsWith('.')) {
      const c = sel.slice(1);
      return (el.className || '').split(/\s+/).includes(c) || el.classList.contains(c);
    }
    return false;
  }

  function findIn(root, sel) {
    for (const ch of children.get(root) || []) {
      if (matches(ch, sel)) return ch;
      const hit = findIn(ch, sel);
      if (hit) return hit;
    }
    return null;
  }

  const head = makeEl('head');
  const body = makeEl('body');
  const row = makeEl('div', 'chat-input-bottom-row-left');
  const ctxWrap = makeEl('div', 'context-usage-indicator-wrapper');
  row.appendChild(ctxWrap);
  body.appendChild(row);

  const doc = {
    head,
    body,
    documentElement: { clientWidth: 500, appendChild: (c) => head.appendChild(c) },
    defaultView: null,
    createElement: (tag) => makeEl(tag),
    getElementById(id) {
      return findIn(head, `#${id}`) || findIn(body, `#${id}`);
    },
    querySelector(sel) {
      return findIn(head, sel) || findIn(body, sel);
    },
    querySelectorAll() {
      return [];
    },
  };
  const win = {
    document: doc,
    innerWidth: 500,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout,
    clearTimeout,
  };
  doc.defaultView = win;
  return { win, doc, row, ctxWrap };
}

test('syncArgvDebugPort preserves JSONC comments and URLs and cleans up on disable', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ku-argv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'argv.json');
  fs.writeFileSync(
    file,
    [
      '// Runtime configuration with comments and https://kiro.dev URL',
      '{',
      '\t"enable-crash-reporter": true, // keep this comment',
      '\t"crash-reporter-id": "https://local//id"',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  const onRes = syncArgvDebugPort(dir, true);
  assert.equal(onRes.changed, true);
  assert.equal(onRes.portValue, '0');
  const textOn = fs.readFileSync(file, 'utf8');
  assert.match(textOn, /\/\/ keep this comment/);
  const parsedOn = parseJsoncSafe(textOn);
  assert.equal(parsedOn['remote-debugging-port'], '0');
  assert.equal(parsedOn['crash-reporter-id'], 'https://local//id');

  // Idempotent when already enabled.
  assert.equal(syncArgvDebugPort(dir, true).changed, false);

  // Disabling removes our "0" switch and restores valid JSONC without trailing comma errors.
  const offRes = syncArgvDebugPort(dir, false);
  assert.equal(offRes.changed, true);
  const parsedOff = parseJsoncSafe(fs.readFileSync(file, 'utf8'));
  assert.equal(parsedOff['remote-debugging-port'], undefined);
  assert.equal(parsedOff['enable-crash-reporter'], true);

  // Respects user-configured custom port (e.g. "9222") on disable.
  fs.writeFileSync(file, '{\n\t"remote-debugging-port": "9222"\n}\n', 'utf8');
  assert.equal(syncArgvDebugPort(dir, false).changed, false);
  assert.equal(parseJsoncSafe(fs.readFileSync(file, 'utf8'))['remote-debugging-port'], '9222');
});

test('ChatOverlayManager injects into Kiro chat composer over simulated CDP and tears down cleanly', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ku-cdp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paths = { userDataDir: path.join(dir, 'Kiro'), kiroHome: path.join(dir, '.kiro') };
  fs.mkdirSync(paths.userDataDir, { recursive: true });

  const dom = makeComposerDom();
  const sandbox = vm.createContext(dom.win);
  const attachedTargets = [];
  const runtimeEnabled = new Set();

  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.handlers = {};
      setImmediate(() => this.emit('open', {}));
    }
    addEventListener(ev, fn) {
      this.handlers[ev] = fn;
    }
    emit(ev, data) {
      if (this.handlers[ev]) this.handlers[ev](data);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      let result = {};
      if (msg.method === 'Target.getTargets') {
        result = {
          targetInfos: [
            { targetId: 't-own', url: 'vscode-webview://123/index.html?id=toysForKiro.dashboard&extensionId=moluogh.toys-for-kiro' },
            { targetId: 't-other', url: 'vscode-webview://789/index.html?id=abc&extensionId=someone.other-ext' },
            { targetId: 't-chat', url: 'vscode-webview://456/index.html?id=kiroAgent.chatView&extensionId=kiro.kiro-agent' },
          ],
        };
      } else if (msg.method === 'Target.attachToTarget') {
        attachedTargets.push(msg.params.targetId);
        result = { sessionId: `sess-${msg.params.targetId}` };
      } else if (msg.method === 'Runtime.enable') {
        runtimeEnabled.add(msg.sessionId);
        result = {};
      } else if (msg.method === 'Runtime.addBinding') {
        const bName = msg.params.name;
        const sid = msg.sessionId;
        sandbox[bName] = (payload) => {
          // Real Chromium only emits Runtime.bindingCalled when Runtime.enable was called on this session!
          if (!runtimeEnabled.has(sid)) return;
          this.emit('message', {
            data: JSON.stringify({ method: 'Runtime.bindingCalled', sessionId: sid, params: { name: bName, payload } }),
          });
        };
        result = {};
      } else if (msg.method === 'Runtime.evaluate') {
        const val = vm.runInContext(msg.params.expression, sandbox);
        result = { result: { value: val } };
      }
      setImmediate(() => this.emit('message', { data: JSON.stringify({ id: msg.id, result }) }));
    }
    close() {
      this.readyState = 3;
    }
  }

  const sampleData = {
    price: 0.04,
    tokenUnit: 'compact',
    budget: {
      level: 'warn',
      session: { used: 17.5, limit: 20, pct: 87.5, state: 'warn' },
      daily: null,
    },
    stats: {
      id: 'sess_main_1',
      title: 'Main Session',
      env: 'wsl',
      envLabel: 'WSL: Ubuntu',
      turns: 2,
      requests: 3,
      toolCalls: 4,
      compactions: 1,
      credits: { main: 0.8, delegated: 0.2, aux: 0.02, total: 1.02, usd: 0.0408 },
      tokens: { input: 45000, output: 1200, total: 46200 },
      context: {
        pct: 4.5,
        tokens: 45000,
        window: 1000000,
        breakdown: {
          categories: [
            { key: 'messages', tokens: 25000, pct: 2.5 },
            { key: 'toolIO', tokens: 15000, pct: 1.5 },
            { key: 'steering', tokens: 5000, pct: 0.5 },
          ],
          freeTokens: 955000,
          freePct: 95.5,
        },
      },
      timing: { avgTtftMs: 900, p95TtftMs: 1400, modelTimeMs: 4200, modelTimeEstimated: false, toolTimeMs: 1100 },
      speed: { avg: 96.4, peak: 128.0, latest: 104.2, recentAvg: 96.4, recent: [{ speed: 88.5 }, { speed: 104.2 }] },
      subagents: { count: 1, items: [{ name: 'Explorer', modelId: 'claude-opus-5.5', contextPct: 1.8, contextTokens: 18000, window: 1000000, tokensTotal: 22000, avgSpeed: 91.2, credits: 0.2 }] },
    },
  };

  const actions = [];
  const mgr = new ChatOverlayManager({ paths, WebSocket: FakeWebSocket, onAction: (a) => actions.push(a) });
  assert.equal(mgr.getStatus(), 'disabled');

  // Without DevToolsActivePort -> writes argv.json and reports restart_required.
  const st1 = await mgr.setEnabled(true, sampleData, 'zh');
  assert.equal(st1, 'restart_required');
  assert.equal(parseJsoncSafe(fs.readFileSync(path.join(paths.kiroHome, 'argv.json'), 'utf8'))['remote-debugging-port'], '0');

  // Once DevToolsActivePort exists -> connects, injects speed pill & hover popovers into chat composer.
  fs.writeFileSync(path.join(paths.userDataDir, 'DevToolsActivePort'), '54321\n/devtools/browser/test-guid\n', 'utf8');
  await mgr.push(sampleData, 'zh');
  assert.equal(mgr.getStatus(), 'connected');
  assert.deepEqual(attachedTargets, ['t-chat'], 'only Kiro chat webviews are attached, never other extensions');

  const pill = dom.doc.querySelector('.ku-composer-pill');
  assert.ok(pill, 'speed pill mounted inside .chat-input-bottom-row-left');
  assert.match(pill.innerHTML, /104 tok\/s/);
  assert.equal(pill.classList.contains('warn'), true, 'budget warning tints composer pill');

  // Hovering context ring renders Context Breakdown popover with budget banner & WSL badge.
  dom.ctxWrap.trigger('mouseenter');
  const pop = dom.doc.getElementById('ku-composer-pop');
  assert.ok(pop && pop.classList.contains('open'));
  assert.match(pop.innerHTML, /上下文结构/);
  assert.match(pop.innerHTML, /WSL: Ubuntu/);
  assert.match(pop.innerHTML, /单会话消耗/);
  assert.match(pop.innerHTML, /Steering 规则/);
  assert.match(pop.innerHTML, /Explorer/);

  pill.trigger('mouseenter');
  assert.match(pop.innerHTML, /最近吞吐趋势/);
  assert.match(pop.innerHTML, /<svg/);

  // Clicking the composer pill or the popover "open session" button emits openSession over CDP Runtime.bindingCalled.
  pill.trigger('click');
  assert.deepEqual(actions.at(-1), { type: 'openSession', sessionId: 'sess_main_1' });

  pill.trigger('mouseenter');
  const openBtn = { classList: { contains: (c) => c === 'ku-pop-open' } };
  pop.trigger('click', { target: openBtn });
  assert.equal(actions.length, 2);
  assert.deepEqual(actions.at(-1), { type: 'openSession', sessionId: 'sess_main_1' });
  assert.equal(pop.classList.contains('open'), false);

  // Disabling tears down injected DOM elements and cleans argv.json.
  await mgr.setEnabled(false);
  assert.equal(mgr.getStatus(), 'disabled');
  assert.equal(dom.doc.querySelector('.ku-composer-pill'), null);
  assert.equal(dom.doc.getElementById('ku-composer-pop'), null);
  assert.equal(dom.doc.getElementById('ku-composer-overlay-style'), null);
  mgr.dispose();
});
