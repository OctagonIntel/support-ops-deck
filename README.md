# OpsDeck — support ops console & dashboard

A local-first web app for running a technical-support team: a **metrics
dashboard** that pulls Intercom, Jira and Slack into one honest picture, and a
**console** that runs AI playbooks (triage, drafting, ticket creation) through
[Claude Code](https://claude.com/claude-code) with streaming output and a
persistent run ledger.

Single Node server, zero runtime dependencies, one HTML file for the whole UI.
Built in about a week of daily iteration with Claude; this public version is
fully genericized — every workspace-specific value lives in a gitignored
config file, and the screenshot below is generated from synthetic demo data.

![Dashboard](docs/dashboard.png)

## Try it in 30 seconds (no credentials)

```
git clone <this repo> && cd support-ops-deck
npm run demo
```

then open http://localhost:3131/#dash — the demo generator writes a fully
synthetic `metrics.json` (fake teammates, fake companies, seeded RNG) so you
can explore every panel.

## What's on the dashboard

- **Right now** — the queue that matters: customers waiting longest (linked),
  unanswered escalation threads, backlog by age with the oldest conversations.
- **Stat rows** — open/opened/closed with prior-period deltas, needs-response,
  first-reply / time-to-close / handling medians, closed-in-24h, Jira open.
- **Trends** — 12 weeks of opened-vs-closed, escalations, Jira flow, and a
  day-by-day backlog line built from daily snapshots.
- **Team table** — per-assignee performance, sortable, period-aware.
- **Ticket states, urgency, Fin AI involvement, channel/tag/weekday detail.**
- Period pills (7/14/30/90d, instant client-side re-slice), per-card hide &
  restore, chart hover tooltips, `#dash` deep link, LAN mode for the team.

## The interesting engineering bits

Support metrics are easy to compute and easy to get **wrong**. The rules this
dashboard enforces (all documented in [`ui/METRICS.md`](ui/METRICS.md)):

- **Credit the replier, not the assignee.** Median first-reply looked like
  9.6h for one teammate; the truth was ~2 minutes. Assignee attribution blames
  whoever *inherited* a conversation for queue time they never saw, so the
  collector reads conversation parts to find who actually replied.
- **Fresh-flow, replied-only close medians.** One backlog bulk-close and your
  "time to close" reads 71 days; count auto-closes and it reads 2 minutes.
  Duration medians only count conversations created *and* closed in the
  window that a human actually replied to.
- **True inbox counts.** A 90-day search window silently hides that
  six-month-old open conversation. Open counts come from a dedicated
  no-age-limit query.
- **Don't trust a silent 200.** Jira's site base returns 200-with-zero-results
  for scoped tokens (anonymous fallback). Empty results are only trusted after
  `/myself` confirms an authenticated identity.
- **LLM extracts, code computes.** When no Slack bot token is available, an AI
  agent reads the channel through a read-only Slack MCP and writes a *raw
  thread list*; the collector computes every metric from it with the same
  deterministic code as the API path. The model never does arithmetic.
- **Business-hours clocks** (configurable), quoted JQL reserved words,
  pagination caps rendered as `1500+` instead of passed off as exact.

## Architecture

```
ui/server.js     HTTP server (no deps) — serves the UI, streams command runs
                 via SSE (claude -p), persists the run ledger, schedules the
                 collector every 30 min. --lan binds 0.0.0.0 for the team.
ui/collector.js  Read-only metrics collector → ui/metrics.json + daily
                 snapshots. Sources isolated: one failing never blocks others.
ui/index.html    The whole UI — console + dashboard, one file, no framework.
ui/demo-data.js  Synthetic data generator for demos/screenshots.
commands/        Your Claude Code playbooks (gitignored; example included).
config.json      Workspace specifics (gitignored; see config.example.json).
```

The console gates every write-command behind an explicit preview/confirm
dialog, warns on duplicate runs against the same URL, and renders streamed
markdown with per-section copy buttons. The collector never writes to any
external system.

## Running it for real

1. `cp config.example.json config.json` and fill in your workspace values
   (Intercom app ID, Jira host + project keys, Slack channel, business hours,
   team exclusions).
2. Put credentials in `ui/.metrics-auth.json` —
   `{ "intercomToken", "jiraEmail", "jiraToken", "slackToken" }` — or the
   matching env vars. Read-only scopes are enough (`read:jira-work` for Jira).
3. Drop your command playbooks in `commands/` (see the example) — the console
   needs [Claude Code](https://claude.com/claude-code) on PATH.
4. `npm start`.

Design notes: warm-paper theme, typography split (display face for structure,
humanist sans for prose, mono only for machine text), and a CVD-validated
chart palette where color follows the entity — opened/created is always blue,
closed/resolved always green — never reassigned by position.

---

*Personal portfolio project — shared to show the build. No customer data, no
credentials, and no organization-specific playbooks are included.*
