# FR U Logistics — Ops Dashboard (Next.js + MongoDB)

End-to-end operations dashboard evolving the working support-only app:
Email (n8n) + Booking Form tickets, Claude categorisation and
auto-assignment, user login/roles, admin, reports, Delhivery tracking.
WhatsApp (Chatomatic) is built in but PAUSED by default — see mail-only
mode below.

## Mail-only mode (WhatsApp paused) — current default
Chatomatic does not provide a send-message API usable from this dashboard,
so WhatsApp is on hold and the dashboard focuses on email.

- Env flag: `WHATSAPP_ENABLED` — unset or `false` (default) = mail-only.
- In mail-only mode the Chatomatic webhook
  (`/api/webhooks/chatomatic`) still answers verification challenges and
  acknowledges POSTs with 200 (`action: whatsapp_paused`), but creates NO
  tickets. The webhook can stay connected in Chatomatic harmlessly, or be
  paused there — either is fine.
- Existing WhatsApp tickets are hidden, NOT deleted: they are excluded
  from the queue, search, KPIs, graphs, reports, admin counts and the
  evening summary, so all numbers reflect Email + Booking Form only.
- UI shows "Email support", channel donut = Email + Booking Form, no
  WhatsApp simulate card or delivery badges. Email reply via n8n and the
  public booking form work exactly as before.
- To bring WhatsApp back: set `WHATSAPP_ENABLED=true` in Vercel
  Environment Variables and redeploy. Webhook ticket creation, the hidden
  WhatsApp tickets, and all WhatsApp UI return as before. Env changes
  always need a redeploy to take effect.

## Demo logins (change before real use)
Seeded automatically on first run if users collection is empty:
- admin@fru.local / Admin@123 (admin)
- pickup@fru.local / Pickup@123 (agent: Pickup, Booking)
- ndr@fru.local / Ndr@123 (agent: NDR, Delay, Not Delivered)
- accounts@fru.local / Accounts@123 (accounts: COD, Billing)
- support@fru.local / Support@123 (agent: Tracking, General, RTO, Damage, Address Change)

## Features
- 12 categories, Claude classify (category/confidence/tags/summary) with
  Hindi/Hinglish rule fallback. Confidence < 50 => Unassigned.
  Category owner mapping editable by admin; owner on leave => backup user.
- Tickets: real message + AI summary, AWB extraction, ask-AWB flow,
  merge same-customer waiting-AWB reply, duplicate message-id ignore,
  soft delete + Trash + restore (admin/manager), close/reopen, notes, history.
- Admin: KPIs, per-user performance, category counts, bulk transfer
  (leave), audit log. Users & Categories: add user, role, categories,
  leave toggle, backup user, owner mapping.
- Shipment status card per ticket with Refresh (Delhivery API or demo).
- Claude draft with shipment facts, editable, human approves send.
  WhatsApp sends directly from dashboard when CHATOMATIC_SEND_WEBHOOK is set
  (preferred: n8n webhook forwarding to Chatomatic); otherwise Send opens
  wa.me prefilled for manual sending. Email sends via n8n webhook if set.

## MongoDB Atlas setup
1. mongodb.com/atlas -> free cluster (Mumbai region if available).
2. Database Access: create user/password. Network Access: allow
   0.0.0.0/0 for Vercel testing (restrict later for in-house server).
3. Connect -> Drivers -> copy connection string.
4. Set env MONGODB_URI=<connection string>, MONGODB_DB=fru_ops.
Collections created automatically: users, tickets, settings, audit, debug.
Without MONGODB_URI the app uses a local JSON file store (data/db.json)
and labels storage as file-fallback. On Vercel without MongoDB, data is
temporary - always set MONGODB_URI there.

## Environment variables
See .env.example: MONGODB_URI, MONGODB_DB, SESSION_SECRET (long random),
ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL=https://api.mwapi.dev,
ANTHROPIC_MODEL=claude-haiku-5-5, WHATSAPP_ENABLED (default false = mail-only),
CHATOMATIC_WEBHOOK_SECRET (optional, only when WhatsApp enabled),
EMAIL_WEBHOOK_SECRET, N8N_EMAIL_SEND_WEBHOOK, CHATOMATIC_SEND_WEBHOOK,
CHATOMATIC_SEND_SECRET, DELHIVERY_API_TOKEN_C2C,
DELHIVERY_API_TOKEN_B2B, DELHIVERY_API_TOKEN_B2C, DELHIVERY_API_TOKEN (fallback).

## Run locally
npm install
cp .env.example .env.local   # fill values
npm run dev                  # http://localhost:3000

## Deploy on Vercel
1. Push this folder to GitHub, import in Vercel (Next.js auto-detected).
2. Add all env variables above before/with deploy, then redeploy.
3. Chatomatic webhook URL:
   https://YOUR-PROJECT.vercel.app/api/webhooks/chatomatic
   Tick Incoming Messages, plus Sent / Delivered / Read / Failed if you
   want WhatsApp delivery ticks on tickets (these are status notifications
   to the dashboard, not send commands; they update deliveryStatus on the
   matching Sent ticket and never create tickets). Verification challenge (including
   Chatomatic's "challange" spelling) is echoed by the endpoint.
   Note: adding ?secret= to the Chatomatic URL broke their verification
   earlier, so keep the URL plain and leave CHATOMATIC_WEBHOOK_SECRET
   unset unless Chatomatic confirms header support.

## Direct WhatsApp send from dashboard
Goal: support presses **Reply** in the dashboard and the approved
message goes directly to the customer on WhatsApp (not only read/manual).
Chatomatic's public send API endpoint/auth is NOT confirmed yet, so the
dashboard uses a configurable adapter and does not invent an endpoint:

- Set `CHATOMATIC_SEND_WEBHOOK` to an n8n Production webhook URL that
  forwards to the Chatomatic send API/automation (preferred), or to a
  confirmed Chatomatic send endpoint if Chatomatic provides one.
- Optional `CHATOMATIC_SEND_SECRET`: dashboard sends it as
  `x-webhook-secret` header; n8n Workflow 04 validates the same value.
- Dashboard POSTs JSON: `{ ticketId, to, message, awb, category,
  serviceType, client }` where `to` is the customer phone.
- Success (2xx) marks ticket Sent with mode `chatomatic-whatsapp-sent`.
  Failure/non-2xx returns 502 and ticket is NOT marked Sent.
- Ask-AWB button uses the same direct path when configured and keeps the
  ticket in Waiting for AWB. Without `CHATOMATIC_SEND_WEBHOOK`, dashboard
  stays in manual mode: Send/Ask-AWB opens wa.me prefilled.
- n8n template: `04-fru-whatsapp-send-via-chatomatic.json`
  (Webhook -> validate secret/normalize -> HTTP Request placeholder ->
  Respond). Replace the placeholder Chatomatic endpoint/auth/payload only
  after Chatomatic confirms them, publish, copy Production URL into
  `CHATOMATIC_SEND_WEBHOOK`, redeploy.

Ask the Chatomatic manager exactly:
1. What is the send-message API endpoint for our number/account?
2. What auth is required (API key/token/header name), and where do we get it?
3. What is the exact JSON payload for a text message (phone format with
   country code? message field name? any channel/inbox/conversation ID)?
4. 24-hour window rules: can we send free-form text only inside the
   customer-service window? Outside it, which approved template is needed?
5. How are delivery/read/failed statuses returned - API response and/or
   webhook? Which webhook events should we enable for sent/delivered/read/failed?
6. Rate limits and whether the same number can receive via webhook and send
   via API at the same time.


## Ignore ticket (agent queue cleanup)

Every ticket viewer (agents included) sees an **Ignore ticket** button on
the ticket, with an optional reason. Ignoring removes the ticket
immediately from all normal queues, lists, KPIs, graphs, reports and
evening-summary open counts. Ignored is a distinct state from Closed and
Deleted (`ignoredAt` / `ignoredBy` / `ignoreReason`; original status is
preserved). Only **Admin/Manager** can see ignored tickets, under
**Admin → Ignored tickets**, with who ignored it, when, category, AWB,
subject and reason. From there Admin/Manager can **Add back to queue**
(a restore note is required and is saved to the ticket's internal notes
and history with who restored it) or **Delete** it to Trash. Agents
cannot list, restore or delete ignored tickets — enforced server-side,
not just hidden in the UI. Ignore / restore / delete-from-ignored all
write audit entries. The evening summary shows the ignored count
separately.

## Email via n8n
Inbound workflow:
1. Gmail Trigger / Microsoft Outlook Trigger on support mailbox.
2. HTTP Request node: POST https://YOUR-PROJECT.vercel.app/api/webhooks/email
   Header x-webhook-secret: <EMAIL_WEBHOOK_SECRET>
   JSON body: { from, subject, text, html, messageId, threadId }
   (map from trigger output fields).
3. Ticket appears in dashboard with AI category + assignee.

**Strict single-AWB email filter (default ON).** care@ also receives many
info/status mails, so only a mail containing **exactly one unique AWB —
15... (Xpressbees), 36... (Delhivery), D1.../X1... (DTDC), or a 9-digit
Delhivery B2B LR number near LR context words (LR, L.R., lr number, bulk)** —
becomes a ticket. (DTDC pattern added with DTDC tracking so DTDC complaint
mails ticket too; a mail mixing one DTDC AWB with one Delhivery/Xpressbees
AWB counts as multiple and is skipped. Xpressbees B2B AWBs are deliberately
NOT counted in mail: they are long numeric numbers and phone numbers also
start with 91/95, so counting them would ticket every mail with a phone
number. Xpressbees B2B orders are tracked from AWB Master instead. A bare
9-digit number with no LR context is not counted either, so order/invoice
numbers do not become tickets.) The
same AWB repeated in subject and body counts once. A mail with no such
AWB, or with 2+ different AWBs (e.g. a status mail listing 10-20
shipments), creates **no ticket**; the webhook returns HTTP 200
`{ok:true, ignored:true, reason:"no_awb"|"multiple_awbs", awbCount}` so
n8n does not retry or error. AWB shape is 11-18 digits with digit
boundaries, so 10-digit phone-like numbers, pincodes, dates, amounts and
15/36 sequences buried inside longer order/reference numbers do not
count. The ticket stores the verified AWB and courier hint from the
pattern (36 Delhivery, 15 Xpressbees, D1/X1 DTDC, 9-digit LR-context Delhivery B2B). Skipped mails are logged
(sender, subject, reason, AWB count, first few AWBs, short snippet; no
full body; latest 500 retained) under **Admin → Skipped mails**
(Manager/Admin only), and the evening summary reports how many info
mails were filtered that day. Booking-form tickets and WhatsApp
mail-only behaviour are unaffected; existing tickets are untouched.
Set `EMAIL_REQUIRE_SINGLE_AWB=false` in Vercel and redeploy to restore
the old behaviour (every mail becomes a ticket).

Reply workflow:
1. Webhook node in n8n (POST), copy its Production URL into
   N8N_EMAIL_SEND_WEBHOOK env and redeploy.
2. Gmail/Outlook Send node using {{ $json.to }}, {{ $json.subject }},
   {{ $json.message }}; use threadId if your mail node supports threading.
Without N8N_EMAIL_SEND_WEBHOOK, email reply opens mail app prefilled.

## Delhivery API (multi-client: C2C / B2B / B2C)
Delhivery One holds separate client accounts for FR U (a Domestic C2C
client, B2B Surface, and Domestic/B2C). Each client account has its OWN
API token, so set one env var per client:
- DELHIVERY_API_TOKEN_C2C - Domestic C2C client token (Millie manages C2C)
- DELHIVERY_API_TOKEN_B2B - B2B Surface client token
- DELHIVERY_API_TOKEN_B2C - Domestic/B2C client token
- DELHIVERY_API_TOKEN - optional fallback/default used when the matching
  service token above is blank.
How to get each token: log in to Delhivery One, first switch/select that
client account in the top client dropdown, then go to
Main Menu > Settings > API Setup and copy that client's token (shown only
briefly, about 5 minutes). Repeat per client - selecting the wrong client
copies the wrong token. Paste each token into the matching Vercel env var
and redeploy. Never share tokens in chat/screenshots.
Warning: requesting/regenerating a new token kills that client's old token
immediately. If another system uses it, coordinate before regenerating.
Every ticket has a serviceType (C2C default, B2B, B2C) selectable in the
ticket detail next to Courier partner; booking form also asks shipment
type (default C2C). Ticket Refresh calls
https://track.delhivery.com/api/v1/packages/json/?waybill=AWB
with Authorization: Token <token for that serviceType>. Without a matching
or fallback token, clearly-labelled demo status is shown naming the missing
env var (e.g. DELHIVERY_API_TOKEN_C2C). Claude draft facts include the
service type and never invent shipment status. Other partners
(Xpressbees/DTDC/Blue Dart/in-house) are selectable on the ticket; add
their adapters in lib/courier.js.

## Security notes
- Change all demo passwords / create real users, then deactivate demo users.
- Set a long random SESSION_SECRET. Never commit .env.local.
- Admin/manager only: delete/restore, bulk transfer, reports, audit.

## Pickup booking form
Public page: /book-pickup (no login). Dashboard also has a Book Pickup
tab. Submitting creates a Pickup category ticket (source: Booking form),
auto-assigned to the Pickup category owner (backup if on leave),
confidence 100, High priority if pickup date is today (IST). Customer
sees a booking reference (PKP-...). Ticket detail shows structured
pickup details; "Pickup Arranged" marks pickupStatus=Arranged with
time/by, then Close completes it. Public endpoint has honeypot +
basic per-IP rate limit.

## Delete user (admin)
Users & Categories -> Delete user. Soft-delete: user cannot login and
is excluded from assignment/report active lists, history preserved.
Open tickets move to a chosen user or Unassigned. Admin cannot delete
self or the last active admin. Category-owner/backup references to the
deleted user are cleared/reassigned. Audit entry is written.

## Evening admin summary email
Daily report (Asia/Kolkata): pickups requested/arranged/completed/
pending, complicated cases (open High priority, Waiting for AWB, or
SLA > 24h; top 15 listed), tickets created/closed today, open by
category, completed by user today, pending by user, NDR/delay counts.
Clean HTML + plain text.
Schedule: vercel.json cron "30 13 * * *" (13:30 UTC = 19:00 IST)
hits GET /api/cron/daily-summary. Set CRON_SECRET (long random);
Vercel sends it as Authorization Bearer automatically.
Send path: POST to N8N_ADMIN_SUMMARY_WEBHOOK with
{ to: ADMIN_EMAIL, subject, html, text, report }.
n8n workflow: Webhook trigger (POST) -> Send Email node (Gmail/Outlook)
with To={{ $json.to }}, Subject={{ $json.subject }},
HTML={{ $json.html }}. Copy the webhook Production URL into
N8N_ADMIN_SUMMARY_WEBHOOK and set ADMIN_EMAIL, then redeploy.
Admin tab has Preview summary + Send evening summary now buttons.
Without the webhook env, send returns a clearly-labelled
not-configured result with the preview.

## Evening mails — 5 PM client MIS + courier chasing (AWB Master)
Daily 17:00 IST, two HTML mail sets from AWB Master rows, sent directly
via Zoho SMTP (SMTP_PASS etc., same as dashboard replies):
1. **Client MIS** — one mail per client with only the AWBs that client
   raised an open customer ticket against (active + delivered today IST;
   proactive-only AWBs excluded, AWB with both included once; other
   clients' tickets and Closed/Sent/Trash/ignored tickets excluded;
   Master Access tickets count under the AWB owner). Summary counts, MIS
   table (AWB, Order/Ref, Courier, Destination, Stage, Status, Location,
   Last scan, Expected delivery).
2. **Courier chasing** — one mail per courier partner/account: only
   delayed / stuck 48h / NDR / RTO / exception / not-found AWBs, asking
   reason + corrective action + resolution timeline by reply.
Safety: **OFF by default**. AWB Master > Evening Mails card (manager/
admin): add client + courier contacts (comma-separated emails, per-
contact on/off), set test email, Preview (missing contacts + stale
status warnings, nothing sent), Send test mails (all redirected to the
test email with [TEST] subject + intended recipient noted, no CC),
then tick Enabled + Save. Contacts are never guessed; client email comes only from saved evening-mail
contacts (never consignee email, never the upload file). Missing/disabled
contacts are skipped and reported.
Duplicate guard: one successful mail per IST date + type + group +
recipient (`mail_runs` collection); failures can retry.
Trigger: local n8n Workflow 07 (`07-fru-evening-mails-5pm.json`,
timezone Asia/Kolkata, cron `0 17 * * *`) POSTs
`/api/cron/evening-mails` with `x-cron-secret` = dashboard
`CRON_SECRET`. No third Vercel cron (Hobby limit). The trigger sends
live only when Enabled is ON. Manual "Send live now" in the card is an
explicit override with confirm. Tests: `node --test
tests/evening-mails.test.mjs` (no DB/SMTP, nothing sent).

## Design update (19 Dec 2026) — Slate Pro modern UI
Dark slate sidebar navigation (collapsible; drawer on phone), top bar with search + live indicator,
animated KPI count-up cards with sparklines, and animated graphs from real ticket data:
open tickets by category (bars), channel split WhatsApp/Email/Booking (donut),
tickets created last 7 days (area chart), team workload bars (Admin + Reports).
Ticket detail now has an animated Delhivery shipment timeline. Toast notifications,
skeleton loading, hover micro-interactions. Muted slate/blue-grey palette only.
Fixes: email subject no longer shows doubled "Subject: Subject:"; Delhivery expected
delivery date displays clean (e.g. 21 Dec 2026). UI-only change — no env vars,
webhook routes, or data model changes. Redeploy: push to GitHub / redeploy on Vercel.

## AWB Master (Manager/Admin only)

Proactive shipment watch, separate from complaint tickets. Manager/Admin get an
**AWB Master** tab; agents/accounts cannot see it or call its APIs (403).

1. Upload the day's Excel (.xlsx) or paste rows. The file MUST contain the
   exact headers `AWB_NO`, `CLIENT_NAME`, `ORDER_NO` (exact spelling/case,
   surrounding spaces trimmed; header row may sit below title rows). Extra
   columns are ignored — only these three are imported (AWB, client name,
   order no). No other columns are needed: status/courier/dates are fetched
   by the system and client email contacts are saved separately in Evening
   Mails settings. Missing/misspelled header rejects the whole file with
   "File format is wrong. Please upload correct file." and imports nothing.
   Duplicates are skipped, re-upload preserves existing tracking/lot fields,
   and error rows are listed with row number + reason. (Blue Dart paste-import
   and Bulk Status are separate.) **Download sample file**
   (`fru-awb-master-sample.csv`) gives exact headers only, no example rows —
   fill rows below the headers and upload the CSV back, or use **Fill paste
   box with sample headers** and paste rows below them.
2. If no file is uploaded today (IST) by `AWB_UPLOAD_CUTOFF_HOUR` (default 12),
   AWB Master + Admin show an alert banner and the evening summary email
   carries an ALERT line.
3. Tracking refresh: **Refresh all** button (anytime), per-row refresh, and
   Vercel Cron `/api/cron/awb-refresh` once daily at 10:00 IST
   ("30 4 * * *" UTC, same `CRON_SECRET`). Vercel Hobby accounts are limited
   to daily cron jobs, so more frequent auto-refresh runs from n8n instead:
   import `05-fru-awb-refresh-schedule.json` (Schedule Trigger every 3 hours
   -> POST /api/cron/awb-refresh with header
   `Authorization: Bearer <CRON_SECRET>`; replace
   `REPLACE_WITH_CRON_SECRET` with the same secret set in Vercel, then
   Publish/Activate the workflow). Evening summary cron stays daily
   19:00 IST. Rows are
   divided into stages: Booked, In Transit, Out for Delivery, Delivered, NDR,
   RTO, Delayed, Exception, Unknown. Office Closed / Unable To Deliver /
   undelivered / consignee unavailable = NDR; Network Issues / exception =
   Exception; delay wording or passed expected date = Delayed; any other
   fetched non-empty status = In Transit — Unknown is only "no status yet"
   (stored Unknown rows with a real status are corrected on read in Master,
   Bulk, proactive tickets and evening mails). Search/filter by AWB, client, order,
   phone, stage, vendor, type, client and booking date.
4. Anomaly auto-tickets (defaults): expected date passed = Delayed; no scan
   movement 48h = Stuck; NDR status = NDR/Address; RTO = RTO/Return;
   lost/damaged/exception = Damage/Lost. One open proactive ticket per
   AWB+anomaly, assigned by the category-owner mapping, with a distinct
   amber background. Nothing is auto-sent to customers. Manager sees
   Resolved vs Unsolved proactive lists inside AWB Master. Active anomaly
   tickets appear only in the separate sidebar **Proactive Ticket** section
   (visible to all logged-in users; ticket visibility still follows
   assignee/admin/manager/unassigned rules), never in Main Support Queue,
   All, or generic work filters. Existing AWB Watch tickets move there
   automatically by their proactive markers. Sent/Closed proactive tickets
   appear in Sent/Closed Tickets; ignored/deleted follow Ignored/Trash.
   Customer WhatsApp/email tickets never merge into proactive tickets, and
   proactive dedupe happens only within proactive tickets.
5. Rows without a service type default to C2C and use
   `DELHIVERY_API_TOKEN_C2C` (B2B/B2C rows use their own client tokens).
   Non-Delhivery vendors are stored but not auto-tracked until their API
   adapter is connected. If a Delhivery token is missing, refresh returns
   labelled demo status and raises no anomaly tickets from demo data.

## Blue Dart paste-import + office-PC agent

Blue Dart has no usable tracking API for FR U (licence mismatch, 23 Dec
2026) and sends no MIS/Excel, so Blue Dart runs on paste + portal agent:

1. Manager pastes messy Blue Dart text in **AWB Master -> Blue Dart**.
   All 11-digit AWBs are extracted (comma/space/newline/message/URL),
   duplicates and non-11-digit numbers shown in preview. Confirm add
   inserts rows `vendor=Blue Dart`, `source=Blue Dart paste`,
   `detailsPending=true` and triggers the agent **immediately**
   (POST `BLUEDART_AGENT_WEBHOOK` n8n webhook if configured).
2. Office-PC agent (`fru-bluedart-agent.zip`, Node + Playwright) polls
   `GET /api/agent/bluedart/pending` every ~90s, so paste -> pickup is
   ~2 minutes even without n8n. It logs in to the corporate portal
   (no captcha/OTP; session expires quickly, fresh login each run),
   tracks comma-separated batches, expands More Details, extracts
   Customer Name (most important: which FR U client/ID), Reference No,
   Service, Pickup Date, From/To, Product Type, Weight, Status,
   Expected Date, and posts `POST /api/agent/bluedart/update`.
   Client name clears `detailsPending`; stage/anomaly/proactive ticket
   logic runs with client name + Blue Dart partner.
3. Hourly: n8n Workflow 06 (`06-fru-bluedart-agent-trigger.json`) has an
   hourly schedule + paste webhook, both calling
   `POST /api/agent/bluedart/trigger`; non-delivered Blue Dart rows are
   status-rechecked by the agent, stale pending (>1h) is flagged.
   **Run Blue Dart agent now** button re-triggers anytime.
4. Env (Vercel): `BLUEDART_AGENT_SECRET` (required, protects agent APIs
   via `x-agent-secret`; same value in agent `.env` on office PC only),
   `BLUEDART_AGENT_WEBHOOK` (optional n8n production webhook URL).
   Portal username/password live ONLY in agent `.env`, never Vercel/chat.
5. Blue Dart rows are excluded from courier-API refresh (11-digit would
   misroute to Xpressbees B2B); Refresh all triggers the agent instead.
6. **Blue Dart Bulk Tracking** (Bulk Status tab, separate card): paste or
   upload (.xlsx/.csv/.txt) 11-digit AWBs into a temporary job (24h,
   Admin/Manager). Duplicates removed, invalid numbers counted. Bulk AWBs
   ride the same agent pending/update contract (pending includes them, so
   the Agent Hub agent needs no code change; webhook trigger fires if
   configured, otherwise the agent's ~90s poll picks them up). The UI polls
   the job and shows queued/checking/received counts with a progress bar;
   the results table and CSV contain only AWBs whose real status arrived
   (partial CSV while waiting, complete CSV at the end) — pending AWBs are
   never shown as Unknown placeholders, and offline/timeout shows
   Retry / Keep waiting without fabricating status. Bulk never creates
   tickets and never saves new AWB Master rows; an AWB already in Master
   may have its status updated, with no proactive ticket from bulk.
   Remove/clear job deletes the temporary job.


## Multi-courier tracking: 3 Delhivery + 2 Xpressbees + Xpressbees B2B + DTDC

One shared tracking service (`lib/courier.js`) is used by AWB Master refresh,
ticket tracking refresh and AI-draft shipment facts. Routing by AWB prefix:

- AWB starts **36** → Delhivery accounts first (preferred service-type client
  first), then Xpressbees Account 1, then Account 2.
- AWB starts **15** → Xpressbees Account 1, Account 2, then Delhivery accounts.
- AWB starts **D1 or X1** (letter + digits, e.g. `D1023659017`) → DTDC first,
  then Delhivery, then Xpressbees.
- AWB is **exactly 9 digits** → Delhivery B2B bulk LR public API first
  (`https://btob.api.delhivery.com/v2/track/{LR}?mwbn=true`, **no credential
  needed**, verified live 21 Dec 2026 with LR `323444260`: DELIVERED,
  Mohali→Ludhiana, master waybill returned), then fallback to other
  couriers. Vendor/type hint Delhivery B2B/bulk/LR also routes there first
  regardless of length. Anyone with an LR number can read this endpoint, so
  it is used inside the dashboard only — never share LR links outside.
  Optional override: `DELHIVERY_B2B_LR_TRACKING_URL`.
- **Xpressbees B2B (Account 3, Global Tracking API) is never identified by a
  91/95 prefix** — phone numbers start with 91/95 too. It is identified by:
  (a) vendor/type hint — vendor says Xpressbees B2B/cargo/global, or row type
  is B2B with an Xpressbees vendor → Global Tracking first;
  (b) length only — numeric AWB of exactly **11 or 15 digits** (the B2B sample
  lengths `91697698278` / `953668860200261`) not starting 36/15 → Global
  Tracking first;
  (c) fallback — Global Tracking tried last for any unresolved numeric AWB of
  11+ digits. A 10-digit phone-like number never routes to B2B.
- Other letter+digits AWB → Delhivery/Xpressbees first, DTDC as fallback.
- Vendor hint DTDC overrides the pattern (DTDC first even for numeric AWBs);
  Delhivery/Xpressbees vendor hints also order their courier first.

"Not found" on one account automatically tries the next account/courier.
Auth/config errors are recorded and also move on, so one bad account never
blocks the others. Final outcomes are distinct: **found** (courier + account
that answered is shown on the AWB row and ticket), **not found** on any
account, **all accounts errored**, or labelled **demo** only when no courier
API is configured at all. Anomaly/proactive tickets are never raised from
demo, not-found or error results. Refresh uses per-AWB tracking through
full routing (the Xpressbees bulk endpoint shape is unverified and unused).
Xpressbees AddCargoManifestDetails (order creation) is intentionally NOT
included — tracking only.

Env vars (Vercel, then redeploy; never share values in chat/screenshots):

- Delhivery account 1 (C2C, already live): `DELHIVERY_API_TOKEN_C2C`
- Delhivery account 2: `DELHIVERY_API_TOKEN_2`
- Delhivery account 3: `DELHIVERY_API_TOKEN_3`
  (`DELHIVERY_API_TOKEN_B2B` / `DELHIVERY_API_TOKEN_B2C` also work if that is
  a client's type, and `DELHIVERY_API_TOKEN` remains an optional
  extra/default; the same token value under two env names is tried only once.
  FR U has 3 Delhivery accounts: a 36-prefix AWB tries all three, preferred
  service-type client first, then Xpressbees 1/2; a 15-prefix AWB tries
  Xpressbees first, then all three Delhivery accounts.)
- Xpressbees account 1: `XPRESSBEES_1_USERNAME`, `XPRESSBEES_1_PASSWORD`,
  `XPRESSBEES_1_SECRET_KEY`, `XPRESSBEES_1_XB_KEY`
- Xpressbees account 2: `XPRESSBEES_2_USERNAME`, `XPRESSBEES_2_PASSWORD`,
  `XPRESSBEES_2_SECRET_KEY`, `XPRESSBEES_2_XB_KEY`
- Xpressbees B2B account 3: `XPRESSBEES_3_USERNAME`, `XPRESSBEES_3_PASSWORD`,
  `XPRESSBEES_3_SECRET_KEY`, `XPRESSBEES_3_XB_KEY`
- DTDC: `DTDC_ACCESS_TOKEN` only is required for tracking. Put **only the
  token part after the colon** in it (the dashboard prepends
  `<tracking-username>:`; a full `username:token` value is also accepted
  as-is). Tracking username `SL3283_trk_json` and customer code `SL3283`
  are defaults; override with `DTDC_TRACKING_USERNAME` /
  `DTDC_CUSTOMER_CODE` if DTDC changes them. `DTDC_API_KEY` and
  `DTDC_TRACKING_PASSWORD` are no longer required for tracking and are
  kept only as optional legacy fallback. Optional: `DTDC_SERVICE_TYPE`,
  `DTDC_TRACKING_URL`.)
- Optional endpoint overrides: `XPRESSBEES_TOKEN_URL`,
  `XPRESSBEES_TRACKING_URL`, `XPRESSBEES_BULK_TRACKING_URL`,
  `XPRESSBEES_GLOBAL_TRACKING_URL`
  (defaults are the production URLs Xpressbees shared; token generation is
  `https://userauthapis.xbees.in/api/auth/generateToken`, Auth Type New).

**Xpressbees token + tracking format verified live (21 Dec 2026).**
Token generation follows the official docs: `POST {"username":"...","password":"...","secretkey":"..."}`
to the token URL, success `{"token":"...","code":200}`, code `103` invalid
credentials, `104` operation failed; subsequent calls use headers
`Content-Type: application/json`, `token: <generated token>`,
`versionnumber: v1`. The token is cached and refreshed on 401/403 or
`ReturnCode` 101.

Tracking uses `POST {"AWBNumber": "<awb>"}` on `GetShipmentAuditLog` —
verified live: the owning account returns `ReturnCode` 100 with
`ShipmentLogDetails` (latest entry by `ShipmentStatusDateTime`,
`dd-MM-yyyy HH:mm:ss` IST; status from `Description`/`ShipmentStatus` code
such as `DLVD`/`OFD`; location from `HubLocation` + `City`/`State`). The
wrong account returns `ReturnCode` 103 `"Details not found"` with empty
logs, which is the not-found signal that moves routing to the next account.
Other body shapes return 103 `"Please provide AWB number"` and are not used.
XB-key headers remain only as a secondary fallback after an auth-style
rejection. Verify after env changes: Manager/Admin → AWB Master → **Test
courier APIs** with one real 36-prefix and one real 15-prefix AWB; the
diagnostic shows token result plus per-attempt HTTP status, response
code/message and a sanitized response snippet (secrets redacted).


**DTDC documented sample pinned (supplied by DTDC 23 Dec 2026).**
Endpoint `https://blktracksvc.dtdc.com/dtdc-api/rest/JSONCnTrk/getTrackDetails`.
The primary attempt is exactly DTDC's sample: headers
`Content-Type: application/json` and
`x-access-token: <tracking-username>:<token>` (tracking username default
`SL3283_trk_json`; `DTDC_ACCESS_TOKEN` holds only the token part after the
colon, or the full `username:token` value), **no api-key header**, and body
`{"trkType":"cnno","strcnno":"<awb>","addtnlDtl":"Y"}` with **no service
type**. DTDC confirmed the keys are active/working, and live auth +
response shape were verified 23 Dec 2026: HTTP 200
`{"errorDetails":null,"status":"SUCCESS","statusCode":200,"statusFlag":true,"trackDetails":[...]}`
with entries carrying `strAction`/`strCode` (e.g. Pickup Awaited/PCAW),
`strActionDate` DDMMYYYY + `strActionTime` HHMM (IST), `sTrRemarks`,
`strDestination`/`strDestinationCode`, `strManifestNo`, oldest-first —
the latest entry is the current status/stage, full bounded scan history
is kept, and empty `trackDetails` on SUCCESS is terminal not-found. A documented-sample found/not-found answer is
terminal for DTDC. Previous bounded header/body variants (api-key/access
token name variants, Bearer, basic auth; `cnNo`/`strCnno`/`awbNo`/
`consignmentNo`/`trackingNo`/`cnno`/`awb` shapes) run only as fallback
after primary auth or validation failure, and a successful fallback
combination + shape is cached in-process. Legacy fallback responses are
still parsed flexibly (nested status/location/date fields). Verify after env changes: AWB
Master → **Test courier APIs** with `D1023659017` (public DTDC page:
Delivered 9 Nov 2026, Delhi→Tirupati; expect Delivered via the attempt
labelled **DTDC documented sample**) and `X1005391104`. If the documented
sample still returns 401, recheck that `DTDC_ACCESS_TOKEN` contains only
the token part after the colon (not the username), with no spaces, then
redeploy and retest; if it persists, ask DTDC to rotate/activate the
token. The per-attempt list shows each attempt label (never values), body
shape, HTTP status and sanitized response.

**Xpressbees B2B Global Tracking auth UNVERIFIED — diagnostic first.**
Account 3 tracks via `GET https://global-api.xbees.in/global/v1/tracking/{AWB}`.
Token generation is the documented flow and happens internally — nobody
generates a token manually. Which auth header the Global API expects is not
documented, so bounded variants are tried in order: `token` +
`versionnumber: v1` (documented Xpressbees style), `Authorization: Bearer`,
`XB-Key`, then no auth; the first style that returns a real status is cached
in-process. Responses are parsed flexibly (nested status/location/date
fields mapped to stages). Verify after env changes: AWB Master → **Test
courier APIs** with `91697698278` and `953668860200261`; if it fails,
screenshot the per-attempt Global Tracking responses (sanitized, secrets
redacted) and ask Xpressbees which header the Global API expects.

## WhatsApp auto greeting / AWB gate (default OFF)

Admin tab → **WhatsApp auto greeting / AWB gate** (admin/manager toggle,
persisted as `settings.main.whatsappAutoAck.enabled`, default OFF; also
requires `WHATSAPP_ENABLED=true`). When OFF, WhatsApp behaviour is exactly
as before. When ON, WhatsApp only:

- First message of the IST day **with AWB(s)**: ticket created/merged as
  before + auto greeting with noted AWB(s).
- First message **without AWB**: no ticket; one auto ask-AWB reply;
  message stored as pending context in `whatsapp_days`
  (`phone_YYYY-MM-DD` IST). When an AWB later arrives, the ticket is
  created with the pending messages included and a "Noted AWB" reply.
- Later same-day **new AWB**: noted reply once per AWB per day; same AWB
  repeated gets no auto spam. Later no-AWB messages create no ticket and
  get no repeated auto reply (appended to the open ticket if one exists,
  otherwise to pending context).
- Duplicate Meta message IDs never duplicate ticket/pending/auto reply.
  Auto-send failure still saves ticket/pending and returns webhook success;
  failure is recorded in `whatsapp_days.autoReplies`, ticket history and
  audit. Email queues/flow are unchanged.

Tests: `node --test tests/whatsapp-auto-ack.test.mjs` (fake sender, temp
file DB — no real WhatsApp sent).

## AWB lot deletion (permanent) + Clear Trash
AWB Master > Recent lots > **Remove lot** (Admin/Manager only) first shows
a preview confirm: lot AWB/Master-row counts, tickets to permanently
delete (customer + proactive), multi-lot tickets kept, already-trashed
count. Confirming **permanently deletes** the lot's AWB Master rows and
every ticket whose AWBs (`proactiveAwb` + `awb` + `awbs[]`) are solely
from this lot — customer + proactive, any status including
Sent/Closed/Ignored/already-in-Trash. They do not go to Trash, cannot be
restored, and cannot appear in future evening MIS. A ticket also
containing another lot's AWB is kept, with this lot's AWBs stripped from
its `awbs[]`/log association and its primary AWB moved to a remaining
AWB; no-AWB tickets are never linked. WhatsApp conversation history is
not deleted and `mail_runs` history is kept. Old lots with no saved AWB
list and no matching rows report that limitation instead of guessing.
Inside Support queue > **Trash** filter, Admin/Manager see **Clear Trash**
(double confirm with count): permanently deletes only tickets currently in
Trash. Active/ignored tickets are never touched. Agents cannot clear.

## Ticket detail fields — Admin only

Category, Assignee, Status, Courier partner and Service type in ticket
detail are visible/editable as dropdowns **only for Admin**. Manager and
Agent see clean read-only label/value rows — no dropdowns, nothing in that
panel can be changed. Manual Reopen is Admin-only; Reply / Reply and
Close / Close ticket are workflow buttons for Agent, Manager and Admin
(see Ticket reply + close lifecycle below).
Server-enforced: `PATCH /api/tickets` rejects any Manager/Agent change to
those five fields with 403, including a combined patch (whole request
rejected, nothing updated). Bulk transfer is Admin-only (UI + route).
Non-admins can still reply, add notes, Ignore, add AWB, mark pickup
arranged and refresh tracking. Internal/system updates keep working and
are not user patches: Siya AI/auto-ack ticket updates, tracking-refresh
partner correction, reply-route Sent status, pickup-arranged and add-AWB
status, AWB-lot Trash moves, and user-delete ticket transfer (Admin-only
route). Manual WhatsApp mode records a manualReply; the server applies
the Sent/Closed lifecycle (client never patches Status).

## Ticket reply + close lifecycle

Support reply area shows a **To:** line — recipient name + phone for
WhatsApp tickets, recipient name + email address for Email tickets.
Buttons are **Reply**, **Reply and Close** and **Close ticket**
(Agent/Manager/Admin ticket viewers; dropdown fields above stay
Admin-only, manual Reopen stays Admin-only).

- **Reply** sends and moves a non-proactive ticket to **Sent** with the
  full conversation log (proactive tickets stay in Proactive queue).
  The manual reply is added to the ticket conversation log and, for
  WhatsApp, to WhatsApp Conversations history; email replies are logged
  on the ticket. Audit and delivery ticks are preserved.
- **Reply and Close** sends first and closes only on send success; a
  send failure leaves the ticket open and unclosed.
- **Close ticket** alone works only after at least one substantive
  customer-visible reply (human **Agent** or **Siya AI**); auto
  greeting / ask-AWB / system entries do not count. The button is
  disabled with “Send a reply first” and the server rejects otherwise
  (Admin Status dropdown included). Proactive tickets can close
  without a reply.
- A new customer message for the same AWB (WhatsApp or Email, same
  customer identity) reopens the same Sent/Closed non-proactive ticket
  into the correct Main/Multi-AWB/No-AWB queue with status **Waiting**
  and a visible **Reopened** tag, appends the message/log and clears
  closed/sent fields — no duplicate ticket. Deleted/ignored/trash
  tickets never auto-reopen and customer messages never merge into
  proactive tickets. Siya AI replies on the reopened ticket; the
  complaint gate still blocks mismatch complaints from creating or
  reopening a complaint ticket, while status can reopen.

## WhatsApp Conversations tab (all logged-in users)
Sidebar > **Conversations**: Apple/iPhone WhatsApp-style client list + chat
pane (beige patterned chat background, white incoming bubbles, light-green
outgoing bubbles with tails, IST date separators, small timestamp/ticks in
each bubble, blue read ticks). List rows show avatar, name, number, one-line
last-message preview with outgoing ticks, time and unread badge (AWBs are
searchable but not listed). Search by name/phone/AWB/filename, auto-refresh,
mobile back button. Composer is a paperclip + **Attach** button, rounded
message/caption pill and circular green WhatsApp send button — no camera/mic
icons. Attach supports JPG/PNG image, MP4/3GP video, AAC/AMR/MP3/M4A/OGG
audio and PDF/TXT/DOC/DOCX/PPT/PPTX/XLS/XLSX document, maximum **4 MB** per
file through the dashboard. Selected file shows a preview chip with filename,
type/size and remove ×. Typed text is the caption for image/video/document;
for audio it sends as a separate text after the audio. Server uploads to Meta
using existing `WHATSAPP_PHONE_NUMBER_ID` / `WHATSAPP_ACCESS_TOKEN` env only,
respecting the 24-hour reply window. Outgoing media is stored with media ID,
filename, MIME type, size and caption for chat preview/document open/download
and ticket log; human file sending does not pause Siya AI.
Storage `whatsapp_conversations` keyed by phone, **last 200 messages per
client** (older auto-removed from conversation storage only; ticket history
untouched). Records incoming (including no-AWB pending), auto
greeting/noted/ask-AWB, agent ticket replies/Ask-AWB and conversation
replies; dedupe by Meta message ID; delivery ticks update from webhook
statuses. Existing WhatsApp tickets + `whatsapp_days` pending/auto replies
backfill on first load (deduped, capped 200).
The chat header stays compact (avatar, name, phone, message count, client
tag, AI status and reply-window status). Client-tag editing/suggestions,
Pause/Resume AI, linked tickets and **Delete chat history** live inside the
small hamburger (☰) menu at the top-right of the chat. Linked tickets open
in their Main/Multi-AWB/No-AWB/Sent/Closed queue section. Admin/Manager see
**Delete chat history** inside that menu. Confirmation
shows name/phone and states the client tag will remain. It clears messages,
unread count, last-message preview and media references only; the
conversation record, client tag/suggestions, AI pause/takeover and greeting
state are preserved. Tickets, AWB Master rows, AI token usage and audit
history are not deleted, and cleared history is not restored by backfill.
**Who sent this WhatsApp message?** Every outgoing bubble in Conversations
and in the ticket conversation log is labelled **Siya AI**, **Auto reply**,
or simply **Agent** for manual dashboard sends (conversation reply, Attach
file, ticket reply/Ask-AWB) — the agent's name is not shown on messages.
Manual sends are audited internally with the acting user for Admin records.
Siya AI only replies to an incoming customer message — there is no
proactive/unsolicited status sender in the dashboard, and shorthand status
texts such as "Hi, Shipment Delivered" / "Hi RTO Delivered" are rejected
and replaced with the proper formatted AWB/status reply. If a customer
shows a message that is **not visible in dashboard Conversations**, it was
sent outside the dashboard (WhatsApp Business app on the same number, or
another automation/token using the number). If it is visible as
**Agent**, a dashboard user sent it (Admin can check the audit log for who). If it is labelled
**Siya AI**, report the screenshot and time for checking.
Reply box sends free text via Meta only inside the 24-hour window from the
customer's last message; outside it the box is disabled with
"template required". A conversation reply appends to the latest open
WhatsApp ticket for that phone without changing ticket status, and is
audited. APIs: `GET/POST /api/conversations` (login required),
`POST /api/tickets/clear-trash` (admin/manager).
Incoming image/document/video/audio/sticker media metadata (media ID, MIME,
filename, caption, sha256) is stored on the conversation message. Chat
bubbles show image/sticker preview (click for full), document card with
Open/Download, and video/audio controls. Media bytes are fetched through
authenticated `GET /api/conversations/media?phone=&messageId=` (add
`&download=1` for attachment), which verifies the media belongs to that
stored conversation, then uses the existing `WHATSAPP_ACCESS_TOKEN` against
Graph `GET /v21.0/{mediaId}` — no new Meta credential/webhook needed.
Private cache headers, 25 MB guard, clear expired/missing-token errors.
Old backfilled media without a stored media ID shows a placeholder.

Tests: `node --test tests/lot-conversations.test.mjs
tests/conversation-media.test.mjs` (fake sender/Graph fetch, temp file DB —
no real WhatsApp sent or downloaded).

## WhatsApp Siya AI automation (default OFF)

Admin tab → **WhatsApp Siya AI automation** (Admin master switch). Default
OFF until enabled after push. When ON it supersedes the auto-greeting gate
(one reply only) and replies 24/7 in the customer's language
(English/Hindi/Hinglish) using Claude (`ANTHROPIC_API_KEY`,
`ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL` env names only; values stay in
Vercel env).

Safety is enforced in code, not by Claude:

- Upload the **AWB Master master file with client names** first. That file is
  the primary AWB ownership source, including Blue Dart. Courier/portal
  client names are secondary only and never override the master file.
- In **Conversations**, Admin/Manager tags each chat with one or more client
  tags from the AWB Master client list (one person can represent multiple
  clients), plus a special **Master Access** tag that allows complaint
  tickets for every AWB. The system suggests tags from AWBs the customer
  sent (candidates with counts) but never auto-assigns. Tags are visible to
  all logged-in users; many representatives can share the same client tag.
- **Status is unlocked**: any customer (tagged, untagged, multi-tag or
  Master Access) gets courier status for any AWB, even one not in AWB
  Master if the courier can track it. Only status facts are shared (no COD,
  address, phone, consignee or internal notes).
- **Complaint tickets are ownership-gated**: a complaint/escalation ticket
  is raised only when the AWB's AWB Master `CLIENT_NAME` matches one of the
  chat's tags, or the chat has Master Access. Mismatch: no complaint ticket
  and the reply says the AWB does not belong to the customer's tagged
  client(s) so a complaint cannot be raised (owner never revealed; status
  still shared if asked). Untagged: no complaint ticket yet, AI asks the
  company name to verify/tag. AWB not in AWB Master: request forwarded to
  team for verification with a forwarded ticket.
- Authorized AWBs are tracked immediately (Delhivery/Xpressbees/DTDC/LR).
  Blue Dart uses fresh AWB Master/agent status; stale/no status says
  checking/forwarded and re-queues the Blue Dart agent.
- Every AWB gets a separate ticket (same open customer+AWB updates, no
  duplicate), with only that AWB's conversation log until manually closed:
  customer left, Siya AI/agent right, system events centred. Other-AWB and
  unrelated chat stays only in the Conversations tab (full last-200 chat).
  Multi-AWB ambiguous asks which AWB; "all" handles each.
- Claude is the primary conversational writer and uses recent chat context
  to answer the customer's actual message naturally, acknowledging intent
  or emotion specifically when relevant. Code is only the safety layer
  (ownership/status facts, scope, false promises/leaks, greeting and
  formatting); deterministic text is fallback only when Claude fails or
  returns an unsafe/generic/repeated reply. A generic acknowledgement is
  never sent as the whole reply. Capability questions ("What can you do
  for me?") list shipment status, delivery issues, pickup and complaints;
  clarification questions ("Meaning?", "What you are understanding")
  explain Siya's previous/quoted message simply; personal/Hinglish
  messages get a polite human redirect to FR U support. Vague follow-ups
  ("another query", "one more thing", "yes", "I need help") ask what the
  query is first — no AWB demand and no ticket until the customer says
  what the query is.
- Siya replies use clean WhatsApp formatting (bold heading, one labelled
  fact per line, no pipes/tables/sign-off). Delivered status shows
  **Delivered On** date/time (IST, when scan/delivered date is available)
  and never Current Location/Expected Delivery. Not-delivered status shows
  Current Location when known plus Expected Delivery date, or
  “Expected Delivery: Will be updated soon” when no date is known. The same
  rule applies to multi-AWB status lists and Claude ticket drafts. Full
  Hello greeting goes only
  on the first AI reply of the IST day per phone; later replies are on
  point, with only a brief Hello if the customer greets.
- Old ownership-mismatch tickets (pre-unlock) keep their red tags/banner;
  new mismatch complaints create no ticket.
- Status-only AI resolution adds **Resolved by Siya AI** tag; ticket stays
  open for manual close. COD/refund/damage/lost/address change/cancel/
  angry/legal/billing/price/pickup changes escalate to team. AI answers
  only FR U shipment/support topics; outside topics get a short redirect.
- Human + AI together: a person and Siya AI can both send in the same
  conversation. A manual reply from Conversations or a ticket does **not**
  pause AI. AI pauses only when a user explicitly clicks **Pause AI / Take
  over** in the Conversations hamburger menu (any logged-in agent); human
  sending while paused keeps it paused, and **Resume AI** re-enables it.
  Legacy timed pauses from the old manual-reply behaviour are ignored.
- Admin token-burn panel: client-wise, chat/phone-wise, ticket/AWB-wise,
  untagged/walk-in separate, today/7d/30d/all, top/lowest clients, CSV
  download. Estimated cost shows only if `AI_INPUT_TOKEN_PRICE_PER_1M` and
  `AI_OUTPUT_TOKEN_PRICE_PER_1M` are configured; otherwise tokens only.

Setup: push latest zip → upload AWB Master master file with client names →
tag clients in Conversations → Admin enables WhatsApp Siya AI automation →
test untagged status, mismatch status + blocked complaint, multi-tag/Master Access complaint, and not-in-master AWBs.
Tests: `node --test tests/whatsapp-ai.test.mjs` (fake Claude/courier/sender,
temp DB; no real WhatsApp/Claude/courier calls).
