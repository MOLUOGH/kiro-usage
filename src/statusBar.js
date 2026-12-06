// @ts-check
'use strict';

const vscode = require('vscode');
const f = require('./format');
const i18n = require('../media/i18n');

/** Escape text for a MarkdownString (titles come from user prompts). @param {string} s */
function md(s) {
  return String(s ?? '').replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, '\\$&').replace(/\r?\n/g, ' ');
}

/** Escape text for XML/SVG attributes and text nodes. @param {string} s */
function xml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => /** @type {Record<string, string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** @param {string} svg */
function svgDataUri(svg) {
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

/** @type {Record<string, string>} */
const CAT_COLORS = {
  messages: '#3b82f6',
  toolIO: '#06b6d4',
  steering: '#a855f7',
  attached: '#10b981',
  skills: '#eab308',
  mcpTools: '#6366f1',
  memory: '#ec4899',
  system: '#f97316',
  other: '#64748b',
  free: '#808080',
};

const dotCache = new Map();
/** Small colored square badge for Markdown tables. @param {string} key */
function colorDot(key) {
  const hex = CAT_COLORS[key] || '#64748b';
  let uri = dotCache.get(hex);
  if (!uri) {
    const isFree = key === 'free';
    const svg = isFree
      ? `<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9" viewBox="0 0 9 9"><rect x="0.75" y="0.75" width="7.5" height="7.5" rx="2" fill="#808080" fill-opacity="0.2" stroke="#808080" stroke-opacity="0.55" stroke-width="1"/></svg>`
      : `<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9" viewBox="0 0 9 9"><rect width="9" height="9" rx="2.5" fill="${hex}"/></svg>`;
    uri = svgDataUri(svg);
    dotCache.set(hex, uri);
  }
  return `![](${uri})`;
}

/**
 * Multi-segment context window progress bar SVG (296 x 10).
 * @param {Array<{ key: string, tokens: number, pct: number }>} categories
 * @param {number} windowTokens
 */
function buildContextBarSvg(categories, windowTokens) {
  const W = 296;
  const H = 10;
  let x = 0;
  /** @type {string[]} */
  const rects = [];
  if (windowTokens > 0 && Array.isArray(categories)) {
    for (const c of categories) {
      if (!(c.tokens > 0)) continue;
      const rawW = (c.tokens / windowTokens) * W;
      const w = Math.min(W - x, Math.max(1.8, rawW));
      if (w <= 0) continue;
      rects.push(`<rect x="${x.toFixed(2)}" y="0" width="${w.toFixed(2)}" height="${H}" fill="${CAT_COLORS[c.key] || '#64748b'}"/>`);
      x += w;
      if (x >= W) break;
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><defs><clipPath id="kuc"><rect width="${W}" height="${H}" rx="5"/></clipPath></defs><rect width="${W}" height="${H}" rx="5" fill="#808080" fill-opacity="0.22"/><g clip-path="url(#kuc)">${rects.join('')}</g></svg>`;
  return svgDataUri(svg);
}

/**
 * Smooth Catmull-Rom spline path through [x, y] points.
 * @param {Array<[number, number]>} pts
 */
function smoothPath(pts) {
  if (!pts.length) return '';
  if (pts.length === 1) return `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  if (pts.length === 2) return `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)} L${pts[1][0].toFixed(1)} ${pts[1][1].toFixed(1)}`;
  let d = `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    d += ` C${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
  }
  return d;
}

/**
 * Recent throughput sparkline card SVG (296 x 76) with smooth curve, dashed mean line, and endpoint glow.
 * @param {Array<{ speed: number }>} recent
 * @param {number | null} recentAvg
 * @param {string} leftTitle
 * @param {string} rightTitle
 */
function buildThroughputSvg(recent, recentAvg, leftTitle, rightTitle) {
  const W = 296;
  const H = 76;
  const X0 = 12;
  const X1 = W - 12;
  const Y0 = 26;
  const Y1 = H - 10;
  const vals = recent.map((r) => r.speed).filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const max = Math.max(1, ...vals);
  const min = Math.min(...vals, recentAvg ?? max) * 0.75;
  const span = Math.max(1, max - min);
  const yOf = (/** @type {number} */ v) => Math.max(Y0, Math.min(Y1, Y1 - ((v - min) / span) * (Y1 - Y0)));

  /** @type {Array<[number, number]>} */
  const pts =
    vals.length === 1
      ? [
          [X0, yOf(vals[0])],
          [X1, yOf(vals[0])],
        ]
      : vals.map((v, i) => [X0 + (i / (vals.length - 1)) * (X1 - X0), yOf(v)]);
  const line = smoothPath(pts);
  const last = pts[pts.length - 1] || [X1, (Y0 + Y1) / 2];
  const area = pts.length ? `${line} L${last[0].toFixed(1)} ${Y1} L${pts[0][0].toFixed(1)} ${Y1} Z` : '';
  const avgY = recentAvg != null && Number.isFinite(recentAvg) ? yOf(recentAvg).toFixed(1) : null;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs><linearGradient id="kutp" x1="0" y1="${Y0}" x2="0" y2="${Y1}" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#3b82f6" stop-opacity="0.30"/><stop offset="100%" stop-color="#3b82f6" stop-opacity="0.0"/></linearGradient></defs>
<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="7.5" fill="#808080" fill-opacity="0.10" stroke="#808080" stroke-opacity="0.25"/>
<text x="${X0}" y="16" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-size="10.5" fill="#8b949e">${xml(leftTitle)}</text>
<text x="${X1}" y="16" text-anchor="end" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-size="10.5" fill="#8b949e">${xml(rightTitle)}</text>
${avgY ? `<line x1="${X0}" y1="${avgY}" x2="${X1}" y2="${avgY}" stroke="#8b949e" stroke-opacity="0.45" stroke-width="1" stroke-dasharray="3 3"/>` : ''}
${area ? `<path d="${area}" fill="url(#kutp)"/>` : ''}
${line ? `<path d="${line}" fill="none" stroke="#3b82f6" stroke-width="1.8" stroke-linecap="round"/>` : ''}
<circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="5" fill="#3b82f6" fill-opacity="0.24"/>
<circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2.5" fill="#60a5fa"/>
</svg>`;
  return svgDataUri(svg);
}

const ENABLED_COMMANDS = ['toysForKiro.openDashboard', 'toysForKiro.exportData', 'toysForKiro.openSettings'];

class SessionStatusBar {
  constructor() {
    this.item = vscode.window.createStatusBarItem('toysForKiro.session', vscode.StatusBarAlignment.Right, 101);
    this.item.name = 'Kiro Usage (Context)';
    this.speedItem = vscode.window.createStatusBarItem('toysForKiro.speed', vscode.StatusBarAlignment.Right, 100);
    this.speedItem.name = 'Kiro Usage (Speed & Credits)';
  }

  /**
   * @param {{ stats: ReturnType<typeof import('./core/analytics').buildSessionStats> | null, today?: { credits: number, requests: number }, cycleCredits?: number, quota: any, budget?: any, price: number, tokenUnit?: 'compact' | 'zh', storage?: string } | null} data
   * @param {'zh' | 'en'} [lang]
   * @param {'session' | 'today' | 'cycle'} [mode]
   * @param {'split' | 'compact'} [layout]
   */
  update(data, lang = 'zh', mode = 'session', layout = 'split') {
    const t = (/** @type {string} */ key, /** @type {Record<string, unknown>} */ params) => i18n.t(lang, key, params);
    const item = this.item;
    const speedItem = this.speedItem;
    const actions = `[$(pie-chart) ${t('status.actDashboard')}](command:toysForKiro.openDashboard) | [$(export) ${t('status.actExport')}](command:toysForKiro.exportData) | [$(gear) ${t('status.actSettings')}](command:toysForKiro.openSettings)`;

    if (!data) {
      item.text = '$(pie-chart) Kiro Usage';
      const idleTip = new vscode.MarkdownString();
      idleTip.supportThemeIcons = true;
      idleTip.isTrusted = { enabledCommands: ENABLED_COMMANDS };
      idleTip.appendMarkdown(`**Kiro Usage**\n\n${md(t('status.none'))}\n\n---\n\n${actions}`);
      item.tooltip = idleTip;
      item.command = 'toysForKiro.openDashboard';
      item.backgroundColor = undefined;
      item.show();
      speedItem.hide();
      return;
    }

    const s = data.stats ?? null;
    const { quota, price } = data;
    const tokenUnit = data.tokenUnit || 'compact';
    const tok = (/** @type {number | null | undefined} */ n, /** @type {number} */ d = 2) => f.compact(n, d, tokenUnit);
    const money = (/** @type {number | null | undefined} */ n) => f.usd(n);
    const priceStr = f.unitPrice(price);

    const ctxSeverity =
      s && typeof s.context.pct === 'number' && s.context.pct >= 90
        ? 2
        : s && typeof s.context.pct === 'number' && s.context.pct >= 75
          ? 1
          : 0;
    const budgetLevel = data.budget?.level || 'ok';
    const budgetSeverity = budgetLevel === 'over' ? 2 : budgetLevel === 'warn' ? 1 : 0;
    /** @param {number} sev */
    const bgFor = (sev) =>
      sev >= 2
        ? new vscode.ThemeColor('statusBarItem.errorBackground')
        : sev >= 1
          ? new vscode.ThemeColor('statusBarItem.warningBackground')
          : undefined;
    const warnBg = bgFor(ctxSeverity);
    const budgetBg = bgFor(budgetSeverity);
    const combinedBg = bgFor(Math.max(ctxSeverity, budgetSeverity));

    /** @returns {{ text: string, command: any }} */
    const resolveUsagePart = () => {
      if (mode === 'today') {
        const todayCr = f.credits(data.today?.credits ?? 0);
        return {
          text: t('status.todayShort', { c: todayCr }),
          command: { command: 'toysForKiro.openDashboard', title: t('status.open'), arguments: [{ view: 'overview', range: 'today' }] },
        };
      }
      if (mode === 'cycle') {
        const cyclePart =
          quota && quota.percent != null
            ? t('status.cycleShort', { p: f.pct(quota.percent) })
            : t('status.cycleLocalShort', { c: f.credits(data.cycleCredits ?? 0) });
        return {
          text: cyclePart,
          command: { command: 'toysForKiro.openDashboard', title: t('status.open'), arguments: [{ view: 'quota' }] },
        };
      }
      if (s) {
        return {
          text: `${f.credits(s.credits?.total)} cr`,
          command: { command: 'toysForKiro.openDashboard', title: t('status.open'), arguments: [{ view: 'sessions', sessionId: s.id }] },
        };
      }
      return { text: 'Kiro Usage', command: 'toysForKiro.openDashboard' };
    };

    const usagePart = resolveUsagePart();
    const footer = t('status.footer', { p: priceStr, storage: data.storage === 'memory' ? t('status.memory') : '' });

    const summaryLines = [];
    if (data.budget?.session) {
      const bs = data.budget.session;
      const prefix = bs.state === 'over' ? '⚠ ' : bs.state === 'warn' ? '△ ' : '';
      summaryLines.push(md(`${prefix}${t('budget.sessionStatus', { u: f.credits(bs.used), l: f.credits(bs.limit), p: f.pct(bs.pct, 0) })}`));
    }
    if (data.budget?.daily) {
      const bd = data.budget.daily;
      const prefix = bd.state === 'over' ? '⚠ ' : bd.state === 'warn' ? '△ ' : '';
      summaryLines.push(md(`${prefix}${t('budget.dailyStatus', { u: f.credits(bd.used), l: f.credits(bd.limit), p: f.pct(bd.pct, 0) })}`));
    }
    if (data.today && (s || mode === 'today' || data.today.requests > 0 || data.today.credits > 0)) {
      summaryLines.push(md(t('status.todayLine', { c: f.credits(data.today.credits), r: data.today.requests })));
    }
    if (quota && quota.used != null) {
      summaryLines.push(md(t('status.cycle', { u: f.credits(quota.used), l: f.credits(quota.limit), p: f.pct(quota.percent), d: f.billingDay(quota.resetAt) })));
    }

    const envSuffix = s && s.env && s.env !== 'local' ? ` [${md(s.envLabel || s.env.toUpperCase())}]` : '';

    /** Append Context Window Breakdown section to `tip`. @param {vscode.MarkdownString} tip */
    const appendContextSection = (tip) => {
      if (!s) return;
      const pctStr = f.pct(s.context.pct);
      const winStr = `${tok(s.context.tokens)} / ${tok(s.context.window, 0)}`;
      const compactNote = s.compactions > 0 ? ` (${md(t('context.compactedCount', { n: s.compactions }))})` : '';
      tip.appendMarkdown(`**${md(t('context.title'))}** — **${md(t('context.usedPct', { p: pctStr }))}**  \`≈ ${winStr}\`${compactNote}\n\n`);
      tip.appendMarkdown(`${md(s.title || s.id)}${envSuffix}\n\n`);
      const bd = s.context.breakdown;
      if (bd && bd.categories.length) {
        const barUri = buildContextBarSvg(bd.categories, s.context.window);
        tip.appendMarkdown(`![context](${barUri})\n\n`);
        tip.appendMarkdown(`| ${md(t('context.category'))} | ${md(t('col.tokens'))} | % |\n|:--|--:|--:|\n`);
        for (const c of bd.categories) {
          tip.appendMarkdown(`| ${colorDot(c.key)} ${md(t('context.cat.' + c.key))} | ${md(tok(c.tokens))} | ${md(f.pct(c.pct))} |\n`);
        }
        if (bd.freeTokens != null) {
          tip.appendMarkdown(`| ${colorDot('free')} ${md(t('context.cat.free'))} | ${md(tok(bd.freeTokens))} | ${md(f.pct(bd.freePct))} |\n`);
        }
      } else {
        tip.appendMarkdown(`${md(t('status.context'))}: ${md(pctStr)} ≈ ${md(winStr)}\n\n`);
      }
      if (s.subagents && s.subagents.count > 0) {
        tip.appendMarkdown(`\n**${md(t('subagents.title'))} (${s.subagents.count})**\n\n`);
        for (const sub of s.subagents.items.slice(0, 5)) {
          const subLine = `${sub.name} (${sub.modelId || 'auto'}) — ${f.pct(sub.contextPct)} | ${tok(sub.tokensTotal)}${sub.avgSpeed != null ? ` | ${f.speed(sub.avgSpeed)}` : ''}${sub.credits != null ? ` | ${f.credits(sub.credits)} cr` : ''}`;
          tip.appendMarkdown(`- ${md(subLine)}\n`);
        }
      }
    };

    /** Append Speed & Session Statistics section to `tip`. @param {vscode.MarkdownString} tip @param {boolean} withTitle */
    const appendSpeedStatsSection = (tip, withTitle) => {
      if (!s) {
        tip.appendMarkdown(`**Kiro Usage**\n\n${md(t('status.none'))}\n\n`);
        return;
      }
      if (withTitle) {
        tip.appendMarkdown(`**${md(t('status.statsTitle'))}**\n\n${md(s.title || s.id)}${s.modelId ? ` (${md(s.modelId)})` : ''}${envSuffix}\n\n`);
      } else {
        tip.appendMarkdown(`\n---\n\n**${md(t('status.statsTitle'))}**\n\n`);
      }
      const c = s.credits;
      /** @type {Array<[string, string]>} */
      const rows = [
        [t('status.turns'), `${s.turns} / ${s.requests} / ${s.toolCalls}`],
        [t('status.tokens'), t('status.tokensValue', { t: tok(s.tokens.total), i: tok(s.tokens.input), o: tok(s.tokens.output) })],
        [t('status.credits'), c ? t('status.creditsValue', { c: f.credits(c.total), usd: money(c.usd) }) : '—'],
        [t('speed.avg'), f.speed(s.speed.avg)],
        [t('speed.peak'), f.speed(s.speed.peak)],
        [t('speed.latest'), f.speed(s.speed.latest)],
      ];
      if (c && (c.delegated > 0 || c.aux > 0)) rows.splice(3, 0, [t('status.split'), `${f.credits(c.delegated)} / ${f.credits(c.aux)}`]);
      if (s.autoApprovals > 0) rows.splice(c && (c.delegated > 0 || c.aux > 0) ? 4 : 3, 0, [t('session.autoApprovals'), String(s.autoApprovals)]);
      tip.appendMarkdown(`| ${md(t('status.metric'))} | ${md(t('status.value'))} |\n|:--|--:|\n`);
      for (const [k, v] of rows) tip.appendMarkdown(`| ${md(k)} | ${md(v)} |\n`);

      if (s.speed.recent && s.speed.recent.length > 0) {
        const chartUri = buildThroughputSvg(
          s.speed.recent,
          s.speed.recentAvg,
          t('speed.recentTitle'),
          t('speed.recentAvg', { n: s.speed.recent.length, v: f.speed(s.speed.recentAvg) }),
        );
        tip.appendMarkdown(`\n![throughput](${chartUri})\n\n`);
      }

      const ttftVal =
        s.timing.p95TtftMs != null && s.timing.p95TtftMs !== s.timing.avgTtftMs
          ? `${f.duration(s.timing.avgTtftMs)} (P95 ${f.duration(s.timing.p95TtftMs)})`
          : f.duration(s.timing.avgTtftMs);
      /** @type {Array<[string, string]>} */
      const moreRows = [
        [t('status.times'), `${f.duration(s.timing.modelTimeMs)}${s.timing.modelTimeEstimated && s.timing.modelTimeMs != null ? '≈' : ''} / ${f.duration(s.timing.toolTimeMs)}`],
        [t('status.ttft'), ttftVal],
      ];
      if (s.outcomes.error || s.outcomes.cancelled) moreRows.push([t('status.errors'), `${s.outcomes.error} / ${s.outcomes.cancelled}`]);
      tip.appendMarkdown(`| ${md(t('speed.moreStats'))} |  |\n|:--|--:|\n`);
      for (const [k, v] of moreRows) tip.appendMarkdown(`| ${md(k)} | ${md(v)} |\n`);

      if (s.subagents && s.subagents.count > 0) {
        const st = s.subagents.totals;
        tip.appendMarkdown(`\n**${md(t('subagents.title'))} (${s.subagents.count})**\n\n`);
        tip.appendMarkdown(`| ${md(t('status.metric'))} | ${md(t('status.value'))} |\n|:--|--:|\n`);
        tip.appendMarkdown(`| ${md(t('subagents.tokens'))} | ${md(tok(st.tokens))} |\n`);
        tip.appendMarkdown(`| ${md(t('subagents.combinedTokens'))} | ${md(tok(st.combinedTokens))} |\n`);
        tip.appendMarkdown(`| ${md(t('subagents.reqTools'))} | ${st.requests} / ${st.toolCalls} |\n`);
        tip.appendMarkdown(`| ${md(t('subagents.credits'))} | ${md(`${f.credits(st.credits)} (${money(st.usd)})`)} |\n`);
        tip.appendMarkdown(`| ${md(t('subagents.combinedCredits'))} | ${md(`${f.credits(st.combinedCredits)} (${money(st.combinedUsd)})`)} |\n`);
      }
    };

    /** @param {vscode.MarkdownString} tip */
    const appendFooter = (tip) => {
      if (summaryLines.length) {
        tip.appendMarkdown(`\n---\n\n${summaryLines.join('\n\n')}\n\n`);
      }
      tip.appendMarkdown(`\n---\n\n${actions}\n\n*${md(footer)}*`);
    };

    // Zero-session state or explicit compact single-item mode:
    if (!s || layout === 'compact') {
      const ctxPart = s && typeof s.context.pct === 'number' ? `${f.pct(s.context.pct)} | ` : '';
      const spdVal = s ? (s.speed.latest ?? s.speed.avg) : null;
      const spdPart = spdVal != null ? `${f.speed(spdVal)} | ` : '';
      item.text = s ? `$(pie-chart) ${ctxPart}${spdPart}${usagePart.text}` : `$(pie-chart) ${usagePart.text}`;
      item.command = usagePart.command;
      item.backgroundColor = combinedBg;

      const tip = new vscode.MarkdownString();
      tip.supportThemeIcons = true;
      tip.isTrusted = { enabledCommands: ENABLED_COMMANDS };
      if (s) {
        appendContextSection(tip);
        appendSpeedStatsSection(tip, false);
      } else {
        appendSpeedStatsSection(tip, true);
      }
      appendFooter(tip);
      item.tooltip = tip;
      item.show();
      speedItem.hide();
      return;
    }

    // Split two-item layout (default):
    // 1) Context item (left) -> Context Window Breakdown SVG popover
    item.text = typeof s.context.pct === 'number' ? `$(pie-chart) ${f.pct(s.context.pct)}` : '$(pie-chart) —';
    item.command = { command: 'toysForKiro.openDashboard', title: t('status.open'), arguments: [{ view: 'sessions', sessionId: s.id }] };
    item.backgroundColor = warnBg;
    const ctxTip = new vscode.MarkdownString();
    ctxTip.supportThemeIcons = true;
    ctxTip.isTrusted = { enabledCommands: ENABLED_COMMANDS };
    appendContextSection(ctxTip);
    appendFooter(ctxTip);
    item.tooltip = ctxTip;
    item.show();

    // 2) Speed & Usage item (right) -> Throughput curve & Session Statistics SVG popover
    const spdVal = s.speed.latest ?? s.speed.avg;
    speedItem.text = spdVal != null ? `$(dashboard) ${f.speed(spdVal)} | ${usagePart.text}` : `$(dashboard) ${usagePart.text}`;
    speedItem.command = usagePart.command;
    speedItem.backgroundColor = budgetBg;
    const spdTip = new vscode.MarkdownString();
    spdTip.supportThemeIcons = true;
    spdTip.isTrusted = { enabledCommands: ENABLED_COMMANDS };
    appendSpeedStatsSection(spdTip, true);
    appendFooter(spdTip);
    speedItem.tooltip = spdTip;
    speedItem.show();
  }

  hide() {
    this.item.hide();
    this.speedItem.hide();
  }

  dispose() {
    this.item.dispose();
    this.speedItem.dispose();
  }
}

module.exports = { SessionStatusBar, buildContextBarSvg, buildThroughputSvg };
