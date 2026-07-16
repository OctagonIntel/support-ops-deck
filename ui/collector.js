#!/usr/bin/env node
'use strict';
// ═══════════════════════════════════════════════════════════════════════════
// METRICS COLLECTOR — pulls support-ops data into ui/metrics.json.
//
// Sources (each independent — one failing never blocks the others):
//   automations — ui/history.json (the run ledger)
//   intercom    — REST, bearer token
//   jira        — REST, basic/bearer auth
//   slack       — REST bot token, OR an MCP-written ui/slack-metrics.json
//
// Credentials live in ui/.metrics-auth.json (gitignored) or env vars:
//   { "intercomToken": "...", "jiraEmail": "...", "jiraToken": "...", "slackToken": "xoxb-..." }
//
// Run standalone:  node collector.js --once [--verbose]
// From server.js:  require('./collector').collect()
//
// Every formula here is documented in ui/METRICS.md — keep them in sync.
// ═══════════════════════════════════════════════════════════════════════════

const fs = require('fs');
const path = require('path');
// ── Instance config — everything workspace-specific comes from config.json.
//    See config.example.json at the repo root; nothing identifying is hardcoded.
let CFG = {};
try { CFG = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')); } catch {}

const INTERCOM_APP_ID   = CFG.intercomAppId || '';          // workspace, for deep links
const INTERCOM_HOSTS    = ['https://api.intercom.io', 'https://api.eu.intercom.io'];
const INTERCOM_VERSION  = '2.11';
const JIRA_HOST         = CFG.jiraHost || 'https://your-org.atlassian.net';
const JIRA_PROJECTS     = CFG.jiraProjects || ['SUP'];
const SLACK_SUPPORT_CH  = CFG.slackChannelId || '';         // the escalation channel
const SLACK_WORKSPACE   = CFG.slackWorkspace || 'your-workspace.slack.com';
const BACKFILL_DAYS     = 90;
const WEEKS             = 12;                               // trend window
const UNANSWERED_GRACE_H = 4;                               // thread with no reply older than this = unanswered
const ATTENTION_LIMIT   = 6;                                // items per attention list

// Teammates excluded from the Team card (e.g. CS folks sharing the workspace
// when the dashboard tracks Technical Support only). Case-insensitive names,
// configured in config.json → teamExclude.
const TEAM_EXCLUDE = (CFG.teamExclude || []).map(n => String(n).toLowerCase()).concat([
  'unassigned', // shown as a count on the Open-now card instead of a team row
]);

// Workflow states — mapped from Intercom tag names. If a state shows 0 on the
// dashboard but the tag exists under a different name, widen its regex here.
const WORKFLOW_STATES = [
  { key: 'resolved',   label: 'Resolved',                 re: /resolv/i },
  { key: 'inprogress', label: 'In progress',              re: /in.?progress|investigat|working/i },
  { key: 'waitcust',   label: 'Waiting on customer',      re: /wait(ing)?[^a-z]*(on[^a-z]*)?(customer|client)|(customer|client)[^a-z]*wait/i },
  { key: 'esccore',    label: 'Escalated · Core',         re: /escalat.*(core|\bco\b)|(core|\bco\b).*escalat/i },
  { key: 'escint',     label: 'Escalated · Integrations', re: /escalat.*(integration|data|\bin\b)|(integration|data).*escalat/i },
  { key: 'waitdev',    label: 'Waiting on developers',    re: /wait(ing)?[^a-z]*(on[^a-z]*)?(dev|r.?&.?d|engineer)|(dev|r.?&.?d)[^a-z]*wait/i },
  { key: 'escother',   label: 'Escalated · other',        re: /escalat/i, fallback: true },
];

const UI_DIR        = __dirname;
const HISTORY_FILE  = path.join(UI_DIR, 'history.json');
const METRICS_FILE  = path.join(UI_DIR, 'metrics.json');
const SNAPSHOT_FILE = path.join(UI_DIR, 'metrics-history.jsonl');
const OVERRIDE_FILE = path.join(UI_DIR, '.metrics-auth.json');

const VERBOSE = process.argv.includes('--verbose');
const log = (...a) => { if (VERBOSE) console.log('[collector]', ...a); };

// ── Auth loading ─────────────────────────────────────────────────────────────
function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function loadAuth() {
  const override = readJsonSafe(OVERRIDE_FILE) || {};
  return {
    intercomToken: override.intercomToken || process.env.INTERCOM_TOKEN || null,
    jiraEmail:     override.jiraEmail     || process.env.JIRA_EMAIL     || null,
    jiraToken:     override.jiraToken     || process.env.JIRA_TOKEN     || null,
    slackToken:    override.slackToken    || process.env.SLACK_BOT_TOKEN || null,
  };
}

// ── Small helpers ────────────────────────────────────────────────────────────
const DAY = 86400000;
const now = () => Date.now();

function weekStart(ts) { // Monday 00:00 UTC of the week containing ts
  const d = new Date(ts);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime() - day * DAY;
}

function weekBuckets() {
  const buckets = [];
  let w = weekStart(now());
  for (let i = 0; i < WEEKS; i++) { buckets.unshift(w); w -= 7 * DAY; }
  return buckets;
}

function bucketize(items, tsOf) {
  const starts = weekBuckets();
  const counts = new Array(starts.length).fill(0);
  for (const it of items) {
    const ts = tsOf(it);
    if (ts == null) continue;
    const ws = weekStart(ts);
    const idx = starts.indexOf(ws);
    if (idx !== -1) counts[idx]++;
  }
  return starts.map((s, i) => ({ weekStart: new Date(s).toISOString().slice(0, 10), count: counts[i] }));
}

function median(nums) {
  const a = nums.filter(n => Number.isFinite(n)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
}

// Business hours — reply metrics only count time inside these. Configure your
// team's clock in config.json → workHours.
const WORK = CFG.workHours || { utcOffset: 0, startH: 9, endH: 17, days: [1, 2, 3, 4, 5] };
function bizMinsBetween(t0, t1) { // unix seconds → minutes of working-hours overlap
  if (!(t1 > t0)) return 0;
  let mins = 0, cur = t0;
  for (let i = 0; i < 92 && cur < t1; i++) {
    const local = new Date((cur + WORK.utcOffset * 3600) * 1000);
    const dayStart = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) / 1000 - WORK.utcOffset * 3600;
    if (WORK.days.includes(local.getUTCDay())) {
      const s = Math.max(cur, dayStart + WORK.startH * 3600);
      const e = Math.min(t1, dayStart + WORK.endH * 3600);
      if (e > s) mins += (e - s) / 60;
    }
    cur = dayStart + 86400;
  }
  return mins;
}

function ageLabel(ts) {
  const h = Math.floor((now() - ts) / 3600000);
  if (h < 24) return h + 'h';
  return Math.floor(h / 24) + 'd';
}

async function apiFetch(url, opts = {}, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { ok: res.ok, status: res.status, json, text };
  } finally { clearTimeout(t); }
}

// ── Source: automations (history.json) ───────────────────────────────────────
function collectAutomations() {
  const history = readJsonSafe(HISTORY_FILE) || [];
  const byCmd = new Map();
  for (const h of history) {
    if (!byCmd.has(h.command)) byCmd.set(h.command, []);
    byCmd.get(h.command).push(h);
  }
  const cutoff7 = now() - 7 * DAY, cutoff30 = now() - 30 * DAY;
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);

  const commands = [...byCmd.entries()].map(([id, runs]) => {
    const finished = runs.filter(r => r.status === 'done' || r.status === 'error');
    const done = finished.filter(r => r.status === 'done');
    const last = runs[0]; // history is unshift-ordered, newest first
    return {
      id,
      total: runs.length,
      runs7d: runs.filter(r => Date.parse(r.timestamp) > cutoff7).length,
      runs30d: runs.filter(r => Date.parse(r.timestamp) > cutoff30).length,
      successRate: finished.length ? Math.round(100 * done.length / finished.length) : null,
      medianMs: median(finished.map(r => r.duration)),
      lastRun: last ? { ts: last.timestamp, status: last.status, runBy: last.runBy || null } : null,
    };
  }).sort((a, b) => b.runs30d - a.runs30d);

  const today = history.filter(h => Date.parse(h.timestamp) >= startOfToday.getTime());
  return {
    status: 'ok',
    commands,
    today: { runs: today.length, done: today.filter(h => h.status === 'done').length, error: today.filter(h => h.status === 'error').length },
    weekly: bucketize(history, h => Date.parse(h.timestamp)),
    ledgerSize: history.length,
  };
}

// ── Source: Intercom ─────────────────────────────────────────────────────────
async function intercomSearch(host, token, query, maxPages = 12) {
  const items = [];
  let startingAfter = null;
  for (let p = 0; p < maxPages; p++) {
    const body = { query, pagination: { per_page: 150, ...(startingAfter ? { starting_after: startingAfter } : {}) } };
    const r = await apiFetch(host + '/conversations/search', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', 'Intercom-Version': INTERCOM_VERSION },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw Object.assign(new Error(`Intercom ${r.status}: ${(r.json && (r.json.errors?.[0]?.message || r.json.message)) || r.text.slice(0, 120)}`), { httpStatus: r.status });
    items.push(...(r.json.conversations || []));
    startingAfter = r.json.pages && r.json.pages.next && r.json.pages.next.starting_after;
    if (!startingAfter) break;
  }
  return items;
}

async function collectIntercom(token) {
  if (!token) return { status: 'missing-auth', detail: 'No Intercom token found (~/.claude/.intercom-auth.json). Set intercomToken in ui/.metrics-auth.json if needed.' };
  const since = Math.floor((now() - BACKFILL_DAYS * DAY) / 1000);

  let host = null, convos = null, lastErr = null;
  for (const h of INTERCOM_HOSTS) {
    try {
      convos = await intercomSearch(h, token, {
        operator: 'AND',
        value: [{ field: 'created_at', operator: '>', value: since }],
      });
      host = h;
      break;
    } catch (e) {
      lastErr = e;
      if (e.httpStatus && e.httpStatus !== 401 && e.httpStatus !== 404) break; // real error, don't host-hop
    }
  }
  if (!convos) return { status: 'error', detail: String(lastErr && lastErr.message || lastErr) };
  log(`intercom: ${convos.length} conversations since ${BACKFILL_DAYS}d (host ${host})`);

  const open = convos.filter(c => c.state === 'open');
  const closed90 = convos.filter(c => c.state === 'closed');

  // First-response minutes from Intercom's own statistics (see METRICS.md).
  const frMins = convos
    .map(c => c.statistics && c.statistics.first_admin_reply_at && c.created_at
      ? (c.statistics.first_admin_reply_at - c.created_at) / 60 : null)
    .filter(v => v != null && v >= 0);
  const cutoff7s = (now() - 7 * DAY) / 1000;
  const frMins7 = convos
    .filter(c => c.created_at > cutoff7s)
    .map(c => c.statistics && c.statistics.first_admin_reply_at
      ? (c.statistics.first_admin_reply_at - c.created_at) / 60 : null)
    .filter(v => v != null && v >= 0);

  // Per-teammate breakdown — assignee = who owns it (admin_assignee_id).
  let adminNames = {};
  try {
    const r = await apiFetch(host + '/admins', {
      headers: { 'Authorization': 'Bearer ' + token, 'Intercom-Version': INTERCOM_VERSION },
    });
    if (r.ok && r.json && r.json.admins) {
      for (const a of r.json.admins) adminNames[String(a.id)] = a.name;
    }
  } catch { /* names fall back to ids */ }

  const teamMap = new Map();
  const teamOf = id => {
    const key = id == null ? 'unassigned' : String(id);
    if (!teamMap.has(key)) teamMap.set(key, {
      name: id == null ? 'Unassigned' : (adminNames[String(id)] || 'Admin ' + id),
      open: 0, opened7d: 0, closed7d: 0, frMins7d: [],
    });
    return teamMap.get(key);
  };
  for (const c of convos) {
    const t = teamOf(c.admin_assignee_id);
    if (c.state === 'open') t.open++;
    if (c.created_at > cutoff7s) {
      t.opened7d++;
      if (c.statistics && c.statistics.first_admin_reply_at) {
        const v = (c.statistics.first_admin_reply_at - c.created_at) / 60;
        if (v >= 0) t.frMins7d.push(v);
      }
    }
    if (c.statistics && c.statistics.last_close_at > cutoff7s) t.closed7d++;
  }
  const teammates = [...teamMap.values()]
    .map(t => ({ name: t.name, open: t.open, opened7d: t.opened7d, closed7d: t.closed7d, medianFirstReplyMins7d: median(t.frMins7d) }))
    .filter(t => (t.open || t.opened7d || t.closed7d) && !TEAM_EXCLUDE.includes(t.name.toLowerCase()))
    .sort((a, b) => b.open - a.open);

  // ── Period aggregates — 7/14/30/90d, each with prior-period deltas ──
  // (90d has no prior window inside the backfill, so its deltas are null.)
  const nowS = now() / 1000;
  // Reply time in BUSINESS HOURS (SAST Mon–Fri 08–17): a Friday-night ticket
  // answered Monday 08:30 reads as ~30m, not 58h.
  const frOf = c => c.statistics && c.statistics.first_admin_reply_at && (c.statistics.first_admin_reply_at - c.created_at) >= 0
    ? bizMinsBetween(c.created_at, c.statistics.first_admin_reply_at) : null;
  // Close time only counts conversations a human actually replied to —
  // auto-closes/merges (no admin reply) produced absurd "2m to close" medians.
  const ttcOf = c => c.statistics && c.statistics.last_close_at && c.statistics.first_admin_reply_at
    && (c.statistics.last_close_at - c.created_at) >= 0
    ? (c.statistics.last_close_at - c.created_at) / 60 : null;
  const openNowByName = {}; // filled after the true state=open query below

  // ── TEAM SCOPE — only conversations sitting in Tech Support members' inboxes.
  //    Unassigned and CS teammates are out of every stat below (unassigned stays
  //    as a footnote count). Trend charts remain workspace-wide.
  const nameOf = id => id == null ? null : (adminNames[String(id)] || 'Admin ' + id);
  const isExcludedName = n => TEAM_EXCLUDE.includes(String(n).toLowerCase());
  const teamConvos = convos.filter(c => {
    const n = nameOf(c.admin_assignee_id);
    return n && !isExcludedName(n);
  });

  // TRUE open counts — a dedicated state=open query with NO age limit, so a
  // 6-month-old conversation in someone's inbox still counts. The 90d search
  // above is for flow/time metrics only.
  let openAll;
  try {
    openAll = await intercomSearch(host, token, {
      operator: 'AND', value: [{ field: 'state', operator: '=', value: 'open' }],
    }, 12);
  } catch (e) { log('state=open search failed, falling back to 90d window:', e.message); openAll = open; }
  const openT = openAll.filter(c => {
    const n = nameOf(c.admin_assignee_id);
    return n && !isExcludedName(n);
  });

  for (const c of openT) {
    const n = nameOf(c.admin_assignee_id);
    openNowByName[n] = (openNowByName[n] || 0) + 1;
  }

  // Day-by-day for the last 7 calendar days (rotates daily; server-local time)
  const byDay = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i);
    const s = d.getTime() / 1000, e = s + 86400;
    byDay.push({
      label: d.toLocaleDateString('en', { weekday: 'short' }) + ' ' + d.getDate(),
      count: teamConvos.filter(c => c.created_at >= s && c.created_at < e).length,
    });
  }

  // ── Reply attribution, Intercom-style: read conversation parts to find WHO
  //    actually sent the first admin reply. Fixes the "inherited queue time"
  //    problem where handovers blame the final assignee. Last 14d only (7d/14d
  //    views get exact attribution; 30/90d keep the assignee approximation).
  const partReplies = new Map(); // convoId -> { adminId, ts }
  const enrichSet = teamConvos.filter(c => c.created_at > nowS - 14 * 86400).slice(0, 150);
  for (let i = 0; i < enrichSet.length; i += 8) {
    await Promise.all(enrichSet.slice(i, i + 8).map(async c => {
      try {
        const r = await apiFetch(`${host}/conversations/${c.id}`, {
          headers: { 'Authorization': 'Bearer ' + token, 'Intercom-Version': INTERCOM_VERSION },
        });
        if (!r.ok) return;
        const parts = (r.json.conversation_parts && r.json.conversation_parts.conversation_parts) || [];
        const first = parts.find(p => p.part_type === 'comment' && p.author && p.author.type === 'admin');
        if (first) partReplies.set(String(c.id), { adminId: String(first.author.id), ts: first.created_at });
      } catch { /* skip this conversation */ }
    }));
  }
  log(`intercom parts: attributed first replies for ${partReplies.size}/${enrichSet.length} recent conversations`);

  const periods = {};
  for (const p of [7, 14, 30, 90]) {
    const cut = nowS - p * 86400, prevCut = nowS - 2 * p * 86400;
    const openedIn = teamConvos.filter(c => c.created_at > cut);
    const closedIn = teamConvos.filter(c => c.statistics && c.statistics.last_close_at > cut);
    // Duration medians use FRESH-FLOW closes only (created AND closed inside the
    // period) — otherwise one bulk-close of ancient backlog reads as "71d to close".
    const closedFresh = closedIn.filter(c => c.created_at > cut);
    const frArr = openedIn.map(frOf).filter(v => v != null);
    const ttcArr = closedFresh.map(ttcOf).filter(v => v != null);
    // Handling time = first admin reply → close (active window, excludes pickup lag)
    const htOf = c => c.statistics && c.statistics.first_admin_reply_at && c.statistics.last_close_at
      && (c.statistics.last_close_at - c.statistics.first_admin_reply_at) >= 0
      ? (c.statistics.last_close_at - c.statistics.first_admin_reply_at) / 60 : null;
    const htArr = closedFresh.map(htOf).filter(v => v != null);

    const tm = new Map();
    const T = id => {
      const key = id == null ? 'unassigned' : String(id);
      if (!tm.has(key)) tm.set(key, {
        name: id == null ? 'Unassigned' : (adminNames[String(id)] || 'Admin ' + id),
        opened: 0, closed: 0, fr: [], ttc: [], ht: [],
      });
      return tm.get(key);
    };
    for (const c of openedIn) { const t = T(c.admin_assignee_id); t.opened++; const v = frOf(c); if (v != null) t.fr.push(v); }
    for (const c of closedIn) {
      const t = T(c.admin_assignee_id); t.closed++;
      if (c.created_at > cut) { // fresh-flow only for duration medians
        const v = ttcOf(c); if (v != null) t.ttc.push(v);
        const h = htOf(c); if (h != null) t.ht.push(h);
      }
    }

    // Exact reply attribution for windows the parts enrichment covers (≤14d):
    // reply medians credit the admin who ACTUALLY replied, not the assignee.
    let replyExact = false;
    if (p <= 14 && partReplies.size) {
      const frAll = [];
      for (const t of tm.values()) t.fr = [];
      for (const c of openedIn) {
        const pr = partReplies.get(String(c.id));
        if (!pr) continue;
        const v = bizMinsBetween(c.created_at, pr.ts);
        frAll.push(v);
        const t = tm.get(pr.adminId);           // credit the replier if they're a team member
        if (t) t.fr.push(v);
      }
      if (frAll.length) { replyExact = true; var frAllMedian = median(frAll); }
    }

    // Channel + weekday distribution and quality signals for the detail card
    const bySource = {};
    for (const c of openedIn) {
      const k = (c.source && c.source.type) || 'unknown';
      bySource[k] = (bySource[k] || 0) + 1;
    }
    const byWeekday = [0, 0, 0, 0, 0, 0, 0]; // Mon..Sun (UTC)
    for (const c of openedIn) byWeekday[(new Date(c.created_at * 1000).getUTCDay() + 6) % 7]++;
    const reopened = closedIn.filter(c => c.statistics && c.statistics.count_reopens > 0).length;

    periods[p] = {
      bySource,
      byWeekday,
      reopenRatePct: closedIn.length ? Math.round(100 * reopened / closedIn.length) : null,
      priorityCount: openedIn.filter(c => c.priority === 'priority').length,
      // Fin AI involvement — Intercom's own fields, straight from the payload
      finPct: openedIn.length ? Math.round(100 * openedIn.filter(c => c.ai_agent_participated).length / openedIn.length) : null,
      finRouted: openedIn.filter(c => c.custom_attributes && /routed to team/i.test(c.custom_attributes['Fin AI Agent resolution state'] || '')).length,
      opened: openedIn.length,
      closed: closedIn.length,
      openedPrev: p === 90 ? null : teamConvos.filter(c => c.created_at > prevCut && c.created_at <= cut).length,
      closedPrev: p === 90 ? null : teamConvos.filter(c => c.statistics && c.statistics.last_close_at > prevCut && c.statistics.last_close_at <= cut).length,
      csat: (() => {
        const rated = closedIn.concat(openedIn).filter(c => c.conversation_rating && c.conversation_rating.rating != null);
        const seen = new Set(); const uniq = rated.filter(c => !seen.has(c.id) && seen.add(c.id));
        return uniq.length
          ? { pct: Math.round(100 * uniq.filter(c => c.conversation_rating.rating >= 4).length / uniq.length), n: uniq.length }
          : { pct: null, n: 0 };
      })(),
      medianFirstReplyMins: replyExact ? frAllMedian : median(frArr),
      replyExact, // true = attributed to the actual replier via conversation parts
      medianCloseMins: median(ttcArr),
      medianHandleMins: median(htArr),
      closedWithin24hPct: ttcArr.length ? Math.round(100 * ttcArr.filter(v => v <= 1440).length / ttcArr.length) : null, // fresh-flow base
      teammates: [...tm.values()]
        .map(t => ({ name: t.name, open: openNowByName[t.name] || 0, opened: t.opened, closed: t.closed,
          medianFirstReplyMins: median(t.fr), medianCloseMins: median(t.ttc), medianHandleMins: median(t.ht) }))
        .filter(t => (t.open || t.opened || t.closed) && !TEAM_EXCLUDE.includes(t.name.toLowerCase()))
        .sort((a, b) => b.open - a.open || b.opened - a.opened),
    };
  }

  // ── Open backlog by age — the "what's rotting" report ──
  const backlogAges = { h24: 0, d3: 0, d7: 0, d30: 0, d30p: 0 };
  for (const c of openT) {
    const ageD = (nowS - c.created_at) / 86400;
    if (ageD < 1) backlogAges.h24++;
    else if (ageD < 3) backlogAges.d3++;
    else if (ageD < 7) backlogAges.d7++;
    else if (ageD < 30) backlogAges.d30++;
    else backlogAges.d30p++;
  }
  const snoozed = convos.filter(c => c.state === 'snoozed').length;

  // Open conversations by Intercom's Urgency attribute
  const urgencyOpen = { High: 0, Medium: 0, Low: 0, unset: 0 };
  for (const c of openT) {
    const u = (c.custom_attributes && c.custom_attributes.Urgency) || 'unset';
    if (urgencyOpen[u] == null) urgencyOpen.unset++; else urgencyOpen[u]++;
  }

  // ── Tags — the team's real workflow states (Escalated, Waiting, Resolved…) ──
  const tagTally = new Map();
  for (const c of teamConvos) {
    const tags = (c.tags && c.tags.tags) || [];
    for (const t of tags) {
      const k = (t.name || String(t.id)).trim();
      if (!k) continue;
      if (!tagTally.has(k)) tagTally.set(k, { name: k, open: 0, total: 0 });
      const e = tagTally.get(k);
      e.total++;                       // tagged conversations, 90d window
      if (c.state === 'open') e.open++;
    }
  }
  const topTags = [...tagTally.values()]
    .sort((a, b) => b.open - a.open || b.total - a.total)
    .slice(0, 10);

  // ── Workflow states — one count per conversation per matching state ──
  const workflowStates = WORKFLOW_STATES.map(s => ({ key: s.key, label: s.label, open: 0, total: 0 }));
  for (const c of convos) {
    const names = ((c.tags && c.tags.tags) || []).map(t => t.name || '');
    if (!names.length) continue;
    let matchedSpecific = false;
    WORKFLOW_STATES.forEach((st, i) => {
      if (st.fallback) return;
      if (names.some(n => st.re.test(n))) {
        matchedSpecific = matchedSpecific || /escalat/i.test(st.label);
        workflowStates[i].total++;
        if (c.state === 'open') workflowStates[i].open++;
      }
    });
    // "Escalated · other": escalated-tagged but neither Core nor Integrations matched
    const fbIdx = WORKFLOW_STATES.findIndex(s => s.fallback);
    if (fbIdx !== -1 && !matchedSpecific && names.some(n => WORKFLOW_STATES[fbIdx].re.test(n))) {
      workflowStates[fbIdx].total++;
      if (c.state === 'open') workflowStates[fbIdx].open++;
    }
  }

  // ── Ticket states — Intercom TICKETS carry the real workflow states
  //    (In progress / Waiting on customer / Resolved / custom like Escalated).
  let ticketStates = null, ticketsInfo = null;
  try {
    const tickets = [];
    let after = null;
    for (let p = 0; p < 15; p++) {
      // NB: tickets/search wants the simple query shape and a smaller page size
      // than conversations/search — 150/AND-wrapped made it reject the request.
      const body = {
        query: { field: 'created_at', operator: '>', value: since },
        pagination: { per_page: 50, ...(after ? { starting_after: after } : {}) },
      };
      const r = await apiFetch(host + '/tickets/search', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', 'Intercom-Version': INTERCOM_VERSION },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error(`tickets ${r.status}: ${(r.json && (r.json.errors?.[0]?.message || r.json.message)) || ''}`);
      tickets.push(...(r.json.tickets || []));
      after = r.json.pages && r.json.pages.next && r.json.pages.next.starting_after;
      if (!after) break;
    }
    const tally = new Map();
    let openTickets = 0;
    for (const t of tickets) {
      const st = t.ticket_state;
      let label = typeof st === 'string' ? st
        : (st && (st.internal_label || st.external_label || st.category)) || 'unknown';
      label = label.replace(/_/g, ' ').replace(/^./, ch => ch.toUpperCase()); // waiting_on_customer → Waiting on customer
      const category = typeof st === 'string' ? st : (st && st.category) || 'unknown';
      const isOpen = t.open === true || (t.open == null && !/resolved/i.test(category));
      if (!tally.has(label)) tally.set(label, { label, category, open: 0, total: 0 });
      const e = tally.get(label);
      e.total++;
      if (isOpen) { e.open++; openTickets++; }
    }
    ticketStates = [...tally.values()].sort((a, b) => b.open - a.open || b.total - a.total);
    ticketsInfo = { total90d: tickets.length, open: openTickets };
    log(`intercom tickets: ${tickets.length} (90d), ${openTickets} open, ${ticketStates.length} states`);
  } catch (e) {
    log('tickets unavailable:', e.message); // app may lack the Tickets permission — states fall back to tags
  }

  // ── Needs response — open conversations where the customer spoke last ──
  const needsResp = openT.filter(c => {
    const s = c.statistics || {};
    return (s.last_contact_reply_at || 0) > (s.last_admin_reply_at || 0);
  });
  // Median wait computed on the FRESH queue (≤7d) — stale months-old threads
  // belong to the backlog story, not the "how fast are we responding" story.
  const nrWaits = needsResp.map(c => (nowS - c.statistics.last_contact_reply_at) / 60);
  const nrFresh = nrWaits.filter(v => v <= 7 * 1440);
  const needsResponse = {
    count: needsResp.length,
    freshCount: nrFresh.length,
    staleCount: nrWaits.length - nrFresh.length,
    medianWaitMins: median(nrFresh),
    // The "answer these first" queue — longest-waiting fresh customers, linked.
    items: needsResp
      .map(c => ({ c, waitMins: (nowS - c.statistics.last_contact_reply_at) / 60 }))
      .filter(x => x.waitMins <= 7 * 1440)
      .sort((a, b) => b.waitMins - a.waitMins)
      .slice(0, ATTENTION_LIMIT)
      .map(({ c, waitMins }) => ({
        id: String(c.id),
        title: (c.title || (c.source && c.source.subject) || 'Untitled conversation').replace(/<[^>]+>/g, '').slice(0, 80),
        assignee: nameOf(c.admin_assignee_id),
        waitMins: Math.round(waitMins),
        link: `https://app.intercom.com/a/inbox/${INTERCOM_APP_ID}/inbox/conversation/${c.id}`,
      })),
  };

  const oldestOpen = openT.slice()
    .sort((a, b) => a.created_at - b.created_at)
    .slice(0, ATTENTION_LIMIT)
    .map(c => ({
      id: String(c.id),
      title: (c.title || (c.source && c.source.subject) || 'Untitled conversation').replace(/<[^>]+>/g, '').slice(0, 80),
      createdAt: c.created_at * 1000,
      age: ageLabel(c.created_at * 1000),
      link: `https://app.intercom.com/a/inbox/${INTERCOM_APP_ID}/inbox/conversation/${c.id}`,
    }));

  return {
    status: 'ok',
    host,
    open: openT.length,             // Tech Support inboxes, all ages (true inbox counts)
    openWorkspace: openAll.length,  // whole workspace, all ages
    byDay,
    opened7d: convos.filter(c => c.created_at > cutoff7s).length,
    closed7d: convos.filter(c => c.statistics && c.statistics.last_close_at > cutoff7s).length,
    medianFirstReplyMins90d: median(frMins),
    medianFirstReplyMins7d: median(frMins7),
    weeklyOpened: bucketize(convos, c => c.created_at * 1000),
    weeklyClosed: bucketize(closed90, c => (c.statistics && c.statistics.last_close_at ? c.statistics.last_close_at * 1000 : null)),
    teammates,
    periods,
    backlogAges,
    snoozed,
    topTags,
    workflowStates,
    ticketStates,
    ticketsInfo,
    unassignedOpen: openAll.filter(c => c.admin_assignee_id == null).length,
    urgencyOpen,
    needsResponse,
    oldestOpen,
    sampled: convos.length,
  };
}

// ── Source: Jira ─────────────────────────────────────────────────────────────
// Uses the enhanced /search/jql endpoint (the classic /search API returned 410
// Gone in 2026 — see Atlassian CHANGE-2046). Pagination is token-based.
//
// Auth bases: CLASSIC API tokens work against the site URL; SCOPED tokens only
// work through the api.atlassian.com gateway (needs the cloudId). We resolve
// both and use whichever accepts the credentials.
async function jiraSearch(base, authHeader, jql, fields, maxPages = 10) {
  const issues = [];
  let nextPageToken = null;
  for (let p = 0; p < maxPages; p++) {
    const url = `${base}/search/jql?jql=${encodeURIComponent(jql)}&maxResults=100&fields=${fields.join(',')}`
      + (nextPageToken ? `&nextPageToken=${encodeURIComponent(nextPageToken)}` : '');
    const r = await apiFetch(url, { headers: { 'Authorization': authHeader, 'Accept': 'application/json' } });
    if (!r.ok) throw Object.assign(
      new Error(`Jira ${r.status}: ${(r.json && (r.json.errorMessages || []).join('; ')) || r.text.slice(0, 120)}`),
      { httpStatus: r.status });
    issues.push(...(r.json.issues || []));
    nextPageToken = r.json.nextPageToken || null;
    if (!nextPageToken || r.json.isLast) break;
  }
  return issues;
}

async function getJiraCloudId() {
  const r = await apiFetch(`${JIRA_HOST}/_edge/tenant_info`); // public, no auth
  return (r.ok && r.json && r.json.cloudId) || null;
}

async function collectJira(email, token) {
  if (!email || !token) return { status: 'missing-auth', detail: 'No Jira credentials (~/.claude/.atlassian-auth.json {email, token}).' };
  const auth = Buffer.from(`${email}:${token}`).toString('base64');
  // Project keys must be quoted — "IN" is a JQL reserved word (the `in` operator).
  const projects = JIRA_PROJECTS.map(p => `"${p}"`).join(',');
  const fields = ['status', 'created', 'resolutiondate', 'summary', 'priority', 'project'];

  const cloudId = await getJiraCloudId().catch(() => null);
  const gw = cloudId ? `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3` : null;
  // Attempts in order: classic token (Basic@site) → scoped token variants
  // (Basic@gateway, then Bearer@gateway — newer scoped tokens use Bearer).
  const attempts = [
    { name: 'site+basic',     base: `${JIRA_HOST}/rest/api/3`, hdr: 'Basic ' + auth },
    ...(gw ? [
      { name: 'gateway+basic',  base: gw, hdr: 'Basic ' + auth },
      { name: 'gateway+bearer', base: gw, hdr: 'Bearer ' + token },
    ] : []),
  ];

  let recent = null, openIssues = null, usedBase = null, lastErr = null;
  const authFailures = [];
  for (const at of attempts) {
    try {
      const [r, o] = await Promise.all([
        jiraSearch(at.base, at.hdr, `project in (${projects}) AND created >= -${BACKFILL_DAYS}d ORDER BY created DESC`, fields),
        jiraSearch(at.base, at.hdr, `project in (${projects}) AND resolution = Unresolved ORDER BY created ASC`, fields, 15),
      ]);
      // CRITICAL: 200-with-zero can be Jira's silent ANONYMOUS fallback (scoped
      // tokens on the site base). Verify identity before trusting an empty result;
      // if identity fails here, this attempt is wrong for the token — try the next.
      if (!r.length && !o.length) {
        const who = await apiFetch(`${at.base}/myself`, {
          headers: { 'Authorization': at.hdr, 'Accept': 'application/json' },
        }).catch(() => ({ ok: false, status: 'n/a' }));
        if (!who.ok) { authFailures.push(`${at.name}: HTTP ${who.status}`); continue; }
        const name = (who.json && (who.json.displayName || who.json.emailAddress)) || 'unknown user';
        return {
          status: 'error',
          detail: `Token authenticates as "${name}" (${at.name}) but sees 0 issues in IN/CO — missing Browse access or the read:jira-work scope.`,
        };
      }
      recent = r; openIssues = o; usedBase = at.name;
      break;
    } catch (e) {
      lastErr = e;
      // 401/403 = wrong auth style for this token — try the next attempt.
      if (e.httpStatus !== 401 && e.httpStatus !== 403) break;
      authFailures.push(`${at.name}: HTTP ${e.httpStatus}`);
    }
  }
  if (!recent) return {
    status: 'error',
    detail: authFailures.length
      ? `Jira auth failed (${authFailures.join(' · ')}). If every fresh token fails like this, either jiraEmail (${email}) isn't your Atlassian login email, or the org blocks API tokens (Atlassian Guard policy) — check with an admin.`
      : String(lastErr && lastErr.message || lastErr),
  };
  log(`jira: ${recent.length} recent, ${openIssues.length} open (via ${usedBase})`);

  const resolved90 = recent.filter(i => i.fields.resolutiondate);
  const perProject = {};
  for (const proj of JIRA_PROJECTS) {
    perProject[proj] = {
      open: openIssues.filter(i => i.fields.project && i.fields.project.key === proj).length,
      created90d: recent.filter(i => i.key.startsWith(proj + '-')).length,
    };
  }
  const aging = { d7: 0, d7_30: 0, d30: 0 };
  for (const i of openIssues) {
    const age = now() - Date.parse(i.fields.created);
    if (age < 7 * DAY) aging.d7++;
    else if (age < 30 * DAY) aging.d7_30++;
    else aging.d30++;
  }

  // Where the open pile actually sits — status + priority tallies (the fields
  // are already in the search payload; zero extra API calls).
  const tally = (items, keyOf) => {
    const m = new Map();
    for (const it of items) {
      const k = keyOf(it) || 'None';
      m.set(k, (m.get(k) || 0) + 1);
    }
    return [...m.entries()].map(([label, count]) => ({ label, count }))
      .sort((a, b) => b.count - a.count);
  };
  const byStatus = tally(openIssues, i => i.fields.status && i.fields.status.name).slice(0, 8);
  const byPriority = tally(openIssues, i => i.fields.priority && i.fields.priority.name);
  const resolveDays = resolved90
    .map(i => (Date.parse(i.fields.resolutiondate) - Date.parse(i.fields.created)) / DAY)
    .filter(v => v >= 0);

  return {
    status: 'ok',
    open: openIssues.length,
    openCapped: openIssues.length >= 1500, // pagination ceiling hit — real count is higher
    perProject,
    aging,
    byStatus,
    byPriority,
    medianResolveDays90d: resolveDays.length ? Math.round(median(resolveDays.map(v => v * 10)) / 10 * 10) / 10 : null,
    weeklyCreated: bucketize(recent, i => Date.parse(i.fields.created)),
    weeklyResolved: bucketize(resolved90, i => Date.parse(i.fields.resolutiondate)),
    oldestOpen: openIssues.slice(0, ATTENTION_LIMIT).map(i => ({
      key: i.key,
      summary: (i.fields.summary || '').slice(0, 80),
      createdAt: Date.parse(i.fields.created),
      age: ageLabel(Date.parse(i.fields.created)),
      priority: i.fields.priority && i.fields.priority.name || null,
      link: `${JIRA_HOST}/browse/${i.key}`,
    })),
  };
}

// ── Source: Slack #support ───────────────────────────────────────────────────
// Two paths, same output shape. Preferred: bot token + conversations.history.
// Fallback: ui/slack-metrics.json — a RAW thread list written by the
// an AI agent through a read-only Slack MCP (see README). All
// aggregation happens HERE either way, so both paths share the formulas.
const SLACK_MCP_FILE = path.join(UI_DIR, 'slack-metrics.json');

function slackFromMcpFile() {
  const f = readJsonSafe(SLACK_MCP_FILE);
  if (!f || !Array.isArray(f.threads)) return null;
  const collected = Date.parse(f.collectedAt);
  if (!Number.isFinite(collected)) return null;
  const ageH = Math.round((now() - collected) / 3600000);
  // Normalize MCP entries into the API-message shape aggregateSlack expects.
  const messages = f.threads.map(t => {
    const created = Date.parse(t.createdAt);
    const latest = t.latestReplyAt ? Date.parse(t.latestReplyAt) : null;
    if (!Number.isFinite(created)) return null;
    return {
      ts: t.ts || String(created / 1000),
      text: t.preview || '',
      escalation: t.escalation === true,
      reply_count: t.replies || 0,
      latest_reply: Number.isFinite(latest) ? String(latest / 1000) : null,
      _createdMs: created,
    };
  }).filter(Boolean);
  return {
    ...aggregateSlack(messages, m => m.escalation),
    via: 'mcp',
    collectedAt: f.collectedAt,
    detail: `via Slack MCP · collected ${ageH}h ago · regenerate slack-metrics.json to refresh`
      + (ageH > 48 ? ' · STALE' : ''),
  };
}

// Shared aggregation — messages need ts, text, reply_count, latest_reply.
function aggregateSlack(threads, isEscalation) {
  const escalations = threads.filter(isEscalation);
  const pool = escalations.length ? escalations : threads; // fall back if template changes
  const cutoff7 = (now() - 7 * DAY) / 1000;
  const graceTs = (now() - UNANSWERED_GRACE_H * 3600000) / 1000;
  const unansweredAll = pool.filter(m => !(m.reply_count > 0) && parseFloat(m.ts) < graceTs);
  const unanswered = unansweredAll
    .sort((a, b) => parseFloat(a.ts) - parseFloat(b.ts))
    .slice(0, ATTENTION_LIMIT)
    .map(m => ({
      ts: m.ts,
      preview: (m.text || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').slice(0, 80),
      createdAt: parseFloat(m.ts) * 1000,
      age: ageLabel(parseFloat(m.ts) * 1000),
      link: `https://${SLACK_WORKSPACE}/archives/${SLACK_SUPPORT_CH}/p${m.ts.replace('.', '')}`,
    }));
  const replyMins = pool
    .filter(m => m.reply_count > 0 && m.latest_reply)
    .map(m => (parseFloat(m.latest_reply) - parseFloat(m.ts)) / 60); // upper bound; see METRICS.md
  return {
    status: 'ok',
    threads7d: pool.filter(m => parseFloat(m.ts) > cutoff7).length,
    threads90d: pool.length,
    unansweredCount: unansweredAll.length,
    unanswered,
    medianThreadLifetimeMins: median(replyMins),
    weeklyThreads: bucketize(pool, m => parseFloat(m.ts) * 1000),
  };
}

async function collectSlack(token) {
  if (!token) {
    return slackFromMcpFile()
      || { status: 'missing-auth', detail: 'No Slack bot token (~/scripts/.slack-token.json) and no ui/slack-metrics.json — see README for the MCP-fallback pattern.' };
  }
  const oldest = ((now() - BACKFILL_DAYS * DAY) / 1000).toFixed(6);
  const messages = [];
  let cursor = null;
  try {
    for (let p = 0; p < 10; p++) {
      const url = `https://slack.com/api/conversations.history?channel=${SLACK_SUPPORT_CH}&oldest=${oldest}&limit=200${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`;
      const r = await apiFetch(url, { headers: { 'Authorization': 'Bearer ' + token } });
      if (!r.ok || !r.json || !r.json.ok) throw new Error(`Slack: ${(r.json && r.json.error) || r.status}`);
      messages.push(...(r.json.messages || []));
      cursor = r.json.response_metadata && r.json.response_metadata.next_cursor;
      if (!cursor) break;
    }
  } catch (e) {
    return slackFromMcpFile() || { status: 'error', detail: String(e.message || e) };
  }

  // Escalation threads = top-level human posts (the templated CSM asks).
  const threads = messages.filter(m => !m.subtype && m.ts);
  log(`slack: ${messages.length} msgs, ${threads.length} threads`);
  return { ...aggregateSlack(threads, m => /client\s*:/i.test(m.text || '')), via: 'bot' };
}

// ── Snapshot ─────────────────────────────────────────────────────────────────
function maybeSnapshot(metrics) {
  const today = new Date().toISOString().slice(0, 10);
  try {
    const lines = fs.existsSync(SNAPSHOT_FILE) ? fs.readFileSync(SNAPSHOT_FILE, 'utf8').trim().split('\n') : [];
    const last = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
    if (last && last.date === today) return;
    const snap = {
      date: today,
      intercomOpen: metrics.intercom.open ?? null,
      jiraOpen: metrics.jira.open ?? null,
      slackUnanswered: metrics.slack.unansweredCount ?? null,
      runsTotal: metrics.automations.ledgerSize ?? null,
      runsToday: metrics.automations.today ? metrics.automations.today.runs : null,
    };
    fs.appendFileSync(SNAPSHOT_FILE, JSON.stringify(snap) + '\n');
    log('snapshot appended for', today);
  } catch (e) { log('snapshot failed:', e.message); }
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function collect() {
  const started = now();
  const auth = loadAuth();
  const [intercom, jira, slack] = await Promise.all([
    collectIntercom(auth.intercomToken).catch(e => ({ status: 'error', detail: String(e.message || e) })),
    collectJira(auth.jiraEmail, auth.jiraToken).catch(e => ({ status: 'error', detail: String(e.message || e) })),
    collectSlack(auth.slackToken).catch(e => ({ status: 'error', detail: String(e.message || e) })),
  ]);
  const automations = collectAutomations();

  const metrics = {
    generatedAt: new Date().toISOString(),
    tookMs: now() - started,
    automations, intercom, jira, slack,
  };
  fs.writeFileSync(METRICS_FILE, JSON.stringify(metrics, null, 2));
  maybeSnapshot(metrics);
  log(`done in ${metrics.tookMs}ms → metrics.json`);
  return metrics;
}

function loadMetrics() {
  return readJsonSafe(METRICS_FILE);
}

function loadSnapshots() {
  try {
    return fs.readFileSync(SNAPSHOT_FILE, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  } catch { return []; }
}

module.exports = { collect, loadMetrics, loadSnapshots };

if (require.main === module) {
  collect().then(m => {
    const s = k => `${k}:${m[k].status}`;
    console.log(`collected in ${m.tookMs}ms — ${['intercom', 'jira', 'slack'].map(s).join(' ')} automations:ok`);
    if (VERBOSE) console.log(JSON.stringify(m, null, 2));
    for (const k of ['intercom', 'jira', 'slack']) {
      if (m[k].status !== 'ok') console.log(`  ${k}: ${m[k].detail}`);
    }
  }).catch(e => { console.error('collector failed:', e); process.exit(1); });
}
