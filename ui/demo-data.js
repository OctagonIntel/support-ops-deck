#!/usr/bin/env node
'use strict';
// ═══════════════════════════════════════════════════════════════════════════
// DEMO DATA — writes a fully synthetic ui/metrics.json + metrics-history.jsonl
// + history.json so the dashboard can be exercised (and screenshotted) with
// zero real credentials or customer data. Everything below is invented.
//
//   node ui/demo-data.js && npm start
// ═══════════════════════════════════════════════════════════════════════════
const fs = require('fs');
const path = require('path');

// Seeded PRNG so the demo is stable between runs
let seed = 42;
const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));

const DAY = 86400000;
const now = Date.now();
const iso = ts => new Date(ts).toISOString();

const TEAM = ['Alex Rivera', 'Sam Chen', 'Priya Patel', 'Jordan Lee'];
const COMPANIES = ['Acme Robotics', 'Northwind Labs', 'Globex', 'Initech', 'Umbrella Co', 'Stark Industries'];
const TOPICS = [
  'SSO login loop after IdP change', 'CSV export times out on large ranges',
  'Webhook retries firing twice', 'Custom domain verification failing',
  'API rate limit on nightly sync', 'Report totals off by one day (timezone)',
];

function weeks(n, lo, hi) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(now - i * 7 * DAY);
    const day = (d.getUTCDay() + 6) % 7;
    d.setUTCHours(0, 0, 0, 0);
    out.push({ weekStart: new Date(d.getTime() - day * DAY).toISOString().slice(0, 10), count: ri(lo, hi) });
  }
  return out;
}

function period(p) {
  const opened = ri(p * 3, p * 6), closed = ri(p * 3, p * 6);
  return {
    bySource: { conversation: Math.round(opened * .7), email: Math.round(opened * .3) },
    byWeekday: Array.from({ length: 7 }, (_, i) => (i < 5 ? ri(4, 14) : ri(0, 2))),
    reopenRatePct: ri(4, 18), priorityCount: ri(0, 3),
    finPct: ri(55, 80), finRouted: ri(5, 20),
    opened, closed, openedPrev: ri(p * 3, p * 6), closedPrev: ri(p * 3, p * 6),
    csat: { pct: null, n: 0 },
    medianFirstReplyMins: ri(6, 25), replyExact: p <= 14,
    medianCloseMins: ri(300, 1100), medianHandleMins: ri(250, 900),
    closedWithin24hPct: ri(55, 80),
    teammates: TEAM.map(name => ({
      name, open: ri(3, 20), opened: ri(2, p), closed: ri(2, p),
      medianFirstReplyMins: ri(3, 30), medianCloseMins: ri(120, 2000), medianHandleMins: ri(60, 1500),
    })).sort((a, b) => b.open - a.open),
  };
}

const link = id => `https://example.com/inbox/${id}`;
const openTotal = 52;

const metrics = {
  generatedAt: iso(now), tookMs: 148000,
  automations: {
    status: 'ok',
    commands: ['triage', 'check-issue', 'create-ticket', 'draft', 'slack-create', 'slack-metrics'].map((id, i) => ({
      id, total: ri(4, 40), runs7d: ri(0, 9), runs30d: ri(4, 30),
      successRate: ri(85, 100), medianMs: ri(45, 180) * 1000,
      lastRun: { ts: iso(now - ri(1, 48) * 3600000), status: rnd() < .9 ? 'done' : 'error', runBy: TEAM[i % TEAM.length].split(' ')[0] },
    })),
    today: { runs: 6, done: 5, error: 1 },
    weekly: weeks(12, 2, 18), ledgerSize: 87,
  },
  intercom: {
    status: 'ok', host: 'https://api.intercom.io',
    open: openTotal, openWorkspace: openTotal + 61,
    byDay: Array.from({ length: 7 }, (_, i) => {
      const d = new Date(now - (6 - i) * DAY);
      return { label: d.toLocaleDateString('en', { weekday: 'short' }) + ' ' + d.getDate(), count: ri(0, 13) };
    }),
    opened7d: 41, closed7d: 44,
    medianFirstReplyMins90d: 21, medianFirstReplyMins7d: 14,
    weeklyOpened: weeks(12, 24, 62), weeklyClosed: weeks(12, 22, 64),
    teammates: [],
    periods: { 7: period(7), 14: period(14), 30: period(30), 90: period(90) },
    backlogAges: { h24: 6, d3: 7, d7: 9, d30: 18, d30p: 12 },
    snoozed: 3,
    topTags: ['Integrations', 'Billing', 'Exports', 'SSO', 'API', 'Onboarding'].map((name, i) => ({ name, open: ri(2, 12), total: ri(10, 60) })),
    workflowStates: [],
    ticketStates: [
      { label: 'Waiting on customer', category: 'waiting_on_customer', open: 24, total: 78 },
      { label: 'In progress', category: 'in_progress', open: 14, total: 41 },
      { label: 'Escalated', category: 'in_progress', open: 6, total: 19 },
      { label: 'Resolved', category: 'resolved', open: 3, total: 160 },
    ],
    ticketsInfo: { total90d: 298, open: 47 },
    unassignedOpen: 9,
    urgencyOpen: { High: 5, Medium: 17, Low: 22, unset: 8 },
    needsResponse: {
      count: 7, freshCount: 6, staleCount: 1, medianWaitMins: 340,
      items: Array.from({ length: 5 }, (_, i) => ({
        id: String(1000 + i),
        title: `${COMPANIES[i]} — ${TOPICS[i]}`,
        assignee: TEAM[i % TEAM.length], waitMins: ri(90, 2600), link: link(1000 + i),
      })).sort((a, b) => b.waitMins - a.waitMins),
    },
    oldestOpen: Array.from({ length: 4 }, (_, i) => ({
      id: String(2000 + i), title: `${COMPANIES[i + 1]} — ${TOPICS[(i + 2) % TOPICS.length]}`,
      createdAt: now - ri(35, 80) * DAY, age: ri(35, 80) + 'd', link: link(2000 + i),
    })),
    sampled: 640,
  },
  jira: {
    status: 'ok', open: 214, openCapped: false,
    perProject: { SUP: { open: 76, created90d: 130 }, ENG: { open: 138, created90d: 95 } },
    aging: { d7: 22, d7_30: 61, d30: 131 },
    byStatus: [
      { label: 'To Do', count: 118 }, { label: 'In Progress', count: 43 },
      { label: 'Blocked', count: 19 }, { label: 'Code Review', count: 14 },
      { label: 'Backlog', count: 12 }, { label: 'Done', count: 8 },
    ],
    byPriority: [
      { label: 'Medium', count: 150 }, { label: 'High', count: 38 },
      { label: 'Low', count: 20 }, { label: 'Highest', count: 6 },
    ],
    medianResolveDays90d: 7.2,
    weeklyCreated: weeks(12, 8, 28), weeklyResolved: weeks(12, 7, 26),
    oldestOpen: Array.from({ length: 3 }, (_, i) => ({
      key: `SUP-${140 + i}`, summary: TOPICS[i], createdAt: now - ri(40, 90) * DAY,
      age: ri(40, 90) + 'd', priority: 'High', link: `https://example.atlassian.net/browse/SUP-${140 + i}`,
    })),
  },
  slack: {
    status: 'ok', via: 'demo',
    threads7d: 11, threads90d: 178, unansweredCount: 3,
    unanswered: Array.from({ length: 3 }, (_, i) => ({
      ts: String((now - ri(6, 48) * 3600000) / 1000),
      preview: `Client: ${COMPANIES[i + 2]} — ${TOPICS[(i + 3) % TOPICS.length]}`,
      createdAt: now - ri(6, 48) * 3600000, age: ri(6, 48) + 'h',
      link: 'https://example.slack.com/archives/C000/p0',
    })),
    medianThreadLifetimeMins: 610,
    weeklyThreads: weeks(12, 6, 24),
  },
};

// 45 days of daily snapshots — a believable, slowly-declining backlog line
const snaps = [];
let level = 74;
for (let i = 44; i >= 0; i--) {
  level = Math.max(30, level + ri(-3, 2));
  snaps.push(JSON.stringify({
    date: new Date(now - i * DAY).toISOString().slice(0, 10),
    intercomOpen: level, jiraOpen: 214 + ri(-6, 6), slackUnanswered: ri(0, 5),
    runsTotal: 87 - i, runsToday: ri(0, 8),
  }));
}

// A few finished runs so the ledger/triage cards render
const history = Array.from({ length: 5 }, (_, i) => ({
  id: 'demo' + i, command: i < 3 ? 'triage' : 'draft',
  url: link(3000 + i), url2: '', specs: '', runBy: TEAM[i % TEAM.length].split(' ')[0],
  prompt: `/ops:${i < 3 ? 'triage' : 'draft'} ${link(3000 + i)}`,
  timestamp: iso(now - (i + 1) * 5400000),
  output: `# Triage — ${COMPANIES[i]}\n\n**Company:** ${COMPANIES[i]}\n**Summary:** ${TOPICS[i]}\n\n${i === 0 ? 'Escalating to engineering.' : i === 1 ? 'Waiting on customer for logs.' : 'Resolved — expected behaviour, documented.'}`,
  stderr: '', status: 'done', exitCode: 0, duration: ri(40, 160) * 1000,
}));

fs.writeFileSync(path.join(__dirname, 'metrics.json'), JSON.stringify(metrics, null, 2));
fs.writeFileSync(path.join(__dirname, 'metrics-history.jsonl'), snaps.join('\n') + '\n');
fs.writeFileSync(path.join(__dirname, 'history.json'), JSON.stringify(history, null, 2));
console.log('demo data written: ui/metrics.json, ui/metrics-history.jsonl, ui/history.json');
