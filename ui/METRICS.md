# Dashboard metric definitions

Single source of truth for every number on the Dashboard. If a figure looks
wrong, check the formula here first, then `collector.js` (which must match
this file).

**Data flow:** `collector.js` pulls each source → writes `ui/metrics.json` →
the dashboard reads it via `GET /metrics`. The collector runs at server start
and every 30 minutes; **Refresh** forces a pull. Daily rollups append to
`ui/metrics-history.jsonl` (one line per calendar day — feeds the
day-by-day backlog line).

**Windows:** trends cover the last 12 ISO weeks (Mon–Sun, UTC buckets); the
backfill window is 90 days. Aggregates are **medians**, so one weekend ticket
doesn't skew a week.

## Sources & auth

| Source | Method | Credentials |
|---|---|---|
| Automations | `ui/history.json` (run ledger, last 200 runs) | none |
| Intercom | REST `POST /conversations/search` + `/tickets/search`, US/EU host auto-detected | `intercomToken` |
| Jira | REST `GET …/search/jql` (enhanced search; classic `/search` is 410 Gone). Base auto-detected: site URL for classic tokens, the `api.atlassian.com/ex/jira/{cloudId}` gateway for scoped tokens | `jiraEmail` + `jiraToken` |
| Slack | REST `conversations.history` on the configured channel — **or** a pre-extracted raw thread list in `ui/slack-metrics.json` (e.g. written by an AI agent through a read-only Slack MCP); the collector aggregates both paths with the same code | `slackToken`, or none for the file path |

Credentials go in `ui/.metrics-auth.json` (gitignored) or env vars
(`INTERCOM_TOKEN`, `JIRA_EMAIL`, `JIRA_TOKEN`, `SLACK_BOT_TOKEN`). Workspace
specifics (hosts, project keys, channel ID, team roster, business hours) go in
`config.json`. A source with missing/broken auth shows an amber/red chip in
the footer; its panels read "—". Nothing else is affected.

## Correctness rules (each one earned the hard way)

- **Open counts are true inbox counts** — a dedicated `state=open` query with
  no age limit, separate from the 90-day flow search. A six-month-old open
  conversation still counts.
- **First reply is business-hours time, credited to the actual replier.** The
  collector reads conversation parts (last 14d, capped) to find who really
  sent the first reply — assignee-based attribution blames whoever inherited
  the conversation for queue time they never saw. Longer windows approximate
  by assignee and say so (`replyExact`).
- **Close/handling medians are fresh-flow and replied-only** — created AND
  closed inside the window, with a real admin reply. Otherwise backlog
  bulk-closes read as "71 days to close" and auto-closes as "2 minutes".
- **Jira empty results are verified against `/myself`** — the site base
  silently returns 200-with-zero for scoped tokens (anonymous fallback), so an
  empty result is only trusted from an authenticated identity.
- **JQL project keys are quoted** — `IN` is a reserved word.
- The unresolved Jira search paginates 15×100; at the cap the count renders
  with `+` (`openCapped`).

## Panels

- **Stat rows** — volume (open/opened/closed/needs-response/Jira open) and
  speed (first reply, time to close, handling, closed <24h, Slack threads).
  Deltas compare the immediately preceding window of equal length; direction-
  aware colors (more closed = green, more opened = amber).
- **Answer these first** — open conversations where the customer spoke last
  (`last_contact_reply_at > last_admin_reply_at`), longest-waiting first,
  deep-linked. Median wait is computed on the fresh (≤7d) queue only.
- **Open backlog by age** — the true open set bucketed <1d/1–3d/3–7d/7–30d/
  >30d, plus the oldest conversations.
- **Trends** — weekly opened-vs-closed, escalation threads, Jira
  created-vs-resolved, automation runs; a conversation opened in week A and
  closed in week B counts once in each series.
- **Jira open pile** — unresolved issues by status and priority. Issues at
  Done/Won't-Do with `resolution` still empty match the JQL and are called
  out as a hygiene note rather than silently inflating the count.
- **Ticket states** — Intercom ticket `ticket_state` tallies (falls back to
  tag-pattern matching when the Tickets permission is absent).
- **Team table** — per assignee, follows the period: open now, opened, closed,
  reply/close/handle medians (same fresh-flow rules).
- **Slack thread lifetime** uses `latest_reply − ts` — an upper bound on
  first-response time (per-thread first-reply fetches were deliberately
  skipped for speed).
