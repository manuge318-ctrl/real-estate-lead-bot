# Real Estate Lead Bot

An automation bot that watches a real estate agency's inbox, turns incoming
portal leads (Idealista, Fotocasa, Habitaclia, Spainhouses, the agency's own
website) into structured records, drafts a personalized reply with Claude,
registers the contact in the agency's CRM, and routes it to the right sales
agent — with a safe simulation mode so the whole pipeline can be validated
against real traffic before it's allowed to send or write anything for real.

This is a sanitized, standalone snapshot of a bot that has been running in
production for a small real estate agency. All company names, domains,
staff names, phone numbers and client data have been replaced with
placeholders; `config/agentes.json` ships with 4 fictional demo agents so
the code is runnable out of the box.

## The problem

A small agency gets leads from half a dozen sources — three portals, its
own CRM's own lead-capture form, its website's contact form — each with a
different email format, and each needing:

- A fast, personalized reply to the client (leads go cold in minutes, not
  hours).
- A new (or updated) contact in the CRM, without duplicating people who
  contact the agency more than once.
- Assignment to *the correct* sales agent, following rules that depend on
  the lead's source, whether the contact already exists, whether they're
  already tied to a property, and whose turn it is on the on-call rotation.
- A heads-up email to that agent, and — in the cases where the CRM doesn't
  create it automatically — a note to the office admin to finish the CRM
  side manually.

Doing this by hand doesn't scale past a handful of leads a day. This bot
does all of the above end to end, unattended, while staying safe to test
against real traffic before switching it to production mode.

## Architecture

```
Gmail inbox (IMAP)
      │
      ▼
Platform detection + parser  ──  emailParser.js
  (Idealista / Fotocasa / Habitaclia / Spainhouses /
   Inmovilla-generic / website contact form / office inbox)
      │
      ▼
Claude (Anthropic API)  ──  anthropicClient.js
  drafts a personalized reply per platform / case
      │
      ▼
Lead processing pipeline  ──  leadProcessor.js
  dedup, discard rules, case classification
      │
      ▼
CRM registration + agent assignment  ──  leadAssigner.js
  Inmovilla CRM REST API: find-or-create contact,
  resolve the right agent (6 assignment cases + on-call
  rotation), reassign, queue-and-retry if the CRM contact
  doesn't exist yet
      │
      ├──▶ Reply to the client       ──  mailer.js (Resend API)
      ├──▶ Notification to the agent ──  mailer.js
      └──▶ Note to office admin (when the CRM needs a
           manual follow-up)         ──  mailer.js

Supporting subsystems:
  guardiasReader.js / guardiasPlantilla.js  — monthly on-call rotation,
    read from / generated as an Excel file stored on Google Drive
  simulationStore.js / processedUidsStore.js / pendingAssignments.js
    — on-disk state for dedup and delayed CRM assignment retries
  valoracionesParser.js / valoracionesReport.js — weekly digest of
    property-valuation requests, emailed as a PDF
  server.js — lightweight HTTP endpoint for health checks and
    manually triggering a poll cycle (used by the hosting platform
    and for on-demand testing)
```

The bot polls the inbox on an interval (`POLL_INTERVAL_MS`), rather than
using push notifications, to keep the integration surface small — it only
needs IMAP credentials, not a webhook endpoint or OAuth app registration
with each portal.

## Tech stack

- **Node.js** (CommonJS), no framework — a small polling loop plus a thin
  HTTP server for health checks.
- **Anthropic API** (`@anthropic-ai/sdk`) — drafts client-facing replies.
- **imap-simple** + **mailparser** — reads and parses the raw mailbox.
- **node-html-parser** — extracts structured fields out of the different
  HTML email templates each portal sends.
- **Resend** — outbound transactional email.
- **Inmovilla REST API** — the agency's CRM (contacts, CRM "demandas"/leads,
  follow-up tracking).
- **googleapis** + **exceljs** — reads/writes the on-call rotation
  spreadsheet stored on Google Drive.
- **pdfkit** — generates the weekly valuation-requests report.
- **luxon** — timezone-aware scheduling (Europe/Madrid) for the weekly
  report trigger.

## Interesting technical challenges

**Multi-platform email parsing.** Each portal (and the CRM's own
notification emails) uses a different subject format, sender address, and
either plain text or a full HTML template with the actual data buried
inside. `emailParser.js` combines sender/subject pattern matching with
per-platform HTML/table extraction, with a layered discard system
(`discardedGenericos.js`) so system notifications, RGPD emails, and the
bot's own outgoing mail don't get reprocessed as new leads.

**CRM contact-creation lag.** For leads that arrive through the CRM's own
integration, the contact isn't always created in the CRM by the time the
bot's next poll cycle runs — there's a race between the CRM's own async
processing and the bot's polling. Rather than dropping those leads,
`pendingAssignments.js` queues them and retries resolution with a bounded
backoff, giving up (and notifying the office admin) only after a timeout.

**Phone number formatting for the CRM API.** The CRM's API rejects phone
numbers that aren't a bare integer (spaces, dashes, or a leading `+34`
country code all trigger a validation error), while the portals send phone
numbers in every possible human format. `telefonoParaCRM()` normalizes
input into the numeric shape the API expects without silently dropping
leading digits.

**Agent-assignment cascade.** Which agent a lead should go to depends on
several signals in combination: is this a brand-new contact or a returning
one, do they already have a tag showing interest in a specific property, is
their current CRM agent just a placeholder (the office admin account), and
whose turn is it in the on-call rotation. `leadAssigner.js` implements this
as six explicit, independently testable cases rather than one large
conditional, plus a `determinarAgenteFinal()` "preview" function used to
keep the reply signature and the actual CRM assignment consistent even when
they happen at slightly different points in the pipeline.

**Simulation mode for safe production testing.** Because the bot processes
real, live leads, `SIMULATION_MODE=true` lets it run its full decision
logic — parsing, dedup, CRM lookups, agent resolution — against real
traffic while suppressing every side effect (no email sent, no CRM writes,
IMAP messages left unread) and instead emailing a readable per-lead summary
to a monitor address. A narrow, explicit whitelist
(`CRM_REAL_WRITE_WHITELIST`) allows individual test leads to hit the real
CRM even while simulation is otherwise on, so the CRM-write path itself can
be validated safely before flipping the switch for everyone.

## Project structure

```
src/
  server.js              HTTP entrypoint, polling loop
  imapClient.js           IMAP connection and message fetching
  emailParser.js           platform detection + per-platform field extraction
  discardedGenericos.js     rules for what should never be treated as a lead
  anthropicClient.js       Claude prompt + reply generation
  leadProcessor.js         per-lead pipeline / case classification
  leadAssigner.js          CRM registration + agent assignment logic
  mailer.js                outbound email (client reply, agent + admin notices)
  guardiasReader.js        reads the on-call rotation from Google Drive
  guardiasPlantilla.js     generates the monthly on-call spreadsheet template
  valoracionesParser.js    parses valuation-request notifications
  valoracionesReport.js    builds the weekly PDF digest
  simulationStore.js       dedup store used while SIMULATION_MODE=true
  processedUidsStore.js    dedup store for already-processed IMAP UIDs
  pendingAssignments.js    retry queue for leads with no CRM contact yet
  responseTracker.js       tracks whether a lead has already been replied to
  config.js                central env-var configuration
config/
  agentes.json             agent roster + on-call config (demo data)
test/
  test-*.js                self-contained unit/integration tests (see below)
```

## Setup

```bash
npm install
cp .env.example .env
# fill in .env with your own credentials — see comments in .env.example
npm start
```

All configuration is read from environment variables — see
[`.env.example`](.env.example) for the full list with explanations. At
minimum you'll need a Gmail account with an app password, an
[Anthropic API key](https://console.anthropic.com), and a
[Resend API key](https://resend.com). The Inmovilla CRM integration and
Google Drive on-call rotation are optional; the bot degrades gracefully if
those credentials are absent.

Leave `SIMULATION_MODE=true` (the default) while testing — it runs the
entire pipeline against your real inbox without sending anything or
touching the CRM, and instead emails you a readable summary of what it
*would* have done via `MONITOR_EMAIL`.

## Tests

```bash
node test/test-dedup-sim.js
node test/test-crm-dry-run-bypass.js
node test/test-crm-inmovilla-pending.js
node test/test-office-admin-followup.js
```

These are self-contained: they stub the required environment variables and
mock the CRM API (`https.request`) and outbound mail, so they run offline
without any real credentials. They cover the dry-run/bypass logic, the
agent-assignment cascade across all six cases, the on-call rotation, the
CRM-contact-creation race handling, and the simulation-mode dedup store.

The original project also has an end-to-end test suite that replays real
captured emails through the full parsing pipeline. Those fixtures contained
real client data and were excluded from this public snapshot rather than
reproduced synthetically, to avoid shipping anything that even loosely
resembles real personal data.
