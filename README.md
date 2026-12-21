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
Goal: support presses **Send this msg** in the dashboard and the approved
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
info/status mails, so only a mail containing **exactly one unique AWB
starting with 15 (Xpressbees) or 36 (Delhivery)** becomes a ticket. The
same AWB repeated in subject and body counts once. A mail with no such
AWB, or with 2+ different AWBs (e.g. a status mail listing 10-20
shipments), creates **no ticket**; the webhook returns HTTP 200
`{ok:true, ignored:true, reason:"no_awb"|"multiple_awbs", awbCount}` so
n8n does not retry or error. AWB shape is 11-18 digits with digit
boundaries, so 10-digit phone-like numbers, pincodes, dates, amounts and
15/36 sequences buried inside longer order/reference numbers do not
count. The ticket stores the verified AWB and courier hint from the
prefix (36 Delhivery, 15 Xpressbees). Skipped mails are logged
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

1. Upload the day's Excel (.xlsx) or paste rows with a header row. Only AWB is
   required; recognised columns include order no, client/merchant, vendor,
   B2B/B2C/C2C, booking date, destination/pincode, consignee name/phone/email,
   COD amount, value and expected delivery date. Duplicates are skipped and
   error rows are listed with row number + reason. Re-uploading the same file
   inserts 0 new rows.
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
   RTO, Delayed, Exception, Unknown. Search/filter by AWB, client, order,
   phone, stage, vendor, type, client and booking date.
4. Anomaly auto-tickets (defaults): expected date passed = Delayed; no scan
   movement 48h = Stuck; NDR status = NDR/Address; RTO = RTO/Return;
   lost/damaged/exception = Damage/Lost. One open proactive ticket per
   AWB+anomaly, assigned by the category-owner mapping, with a distinct
   PROACTIVE / AWB WATCH tag and amber background in the queue. Nothing is
   auto-sent to customers. Manager sees Resolved vs Unsolved proactive lists
   inside AWB Master; agents solve them in the normal queue.
5. Rows without a service type default to C2C and use
   `DELHIVERY_API_TOKEN_C2C` (B2B/B2C rows use their own client tokens).
   Non-Delhivery vendors are stored but not auto-tracked until their API
   adapter is connected. If a Delhivery token is missing, refresh returns
   labelled demo status and raises no anomaly tickets from demo data.

## Multi-courier tracking: 3 Delhivery + 2 Xpressbees accounts

One shared tracking service (`lib/courier.js`) is used by AWB Master refresh,
ticket tracking refresh and AI-draft shipment facts. Routing by AWB prefix:

- AWB starts **36** → Delhivery accounts first (preferred service-type client
  first), then Xpressbees Account 1, then Account 2.
- AWB starts **15** → Xpressbees Account 1, Account 2, then Delhivery accounts.
- Other prefix → vendor hint first, then every configured account.

"Not found" on one account automatically tries the next account/courier.
Auth/config errors are recorded and also move on, so one bad account never
blocks the others. Final outcomes are distinct: **found** (courier + account
that answered is shown on the AWB row and ticket), **not found** on any
account, **all accounts errored**, or labelled **demo** only when no courier
API is configured at all. Anomaly/proactive tickets are never raised from
demo, not-found or error results. Xpressbees AWBs in a bulk refresh use the
bulk endpoint (`GetCurrentShipmentStatus`) per account first, then fall back
to per-AWB summary tracking (`GetShipmentAuditLog`) and full routing.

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
- Optional endpoint overrides: `XPRESSBEES_TOKEN_URL`,
  `XPRESSBEES_TRACKING_URL`, `XPRESSBEES_BULK_TRACKING_URL`
  (defaults are the production URLs Xpressbees shared; token generation is
  `https://userauthapis.xbees.in/api/auth/generateToken`, Auth Type New).

**Xpressbees token format is now documented; tracking body is not.**
The official Xpressbees order-creation docs supplied by Millie document token
generation exactly: `POST {"username":"...","password":"...","secretkey":"..."}`
to the token URL, success `{"token":"...","code":200}`, code `103` for invalid
credentials and `104` for operation failed. Subsequent API calls use headers
`Content-Type: application/json`, `token: <generated token>` and
`versionnumber: v1`. The adapter follows that exactly, caches the token, and
refreshes it on 401/403 or `ReturnCode` 101. The supplied PDF is manifest/order
creation documentation and does **not** contain a tracking request-body sample,
so tracking tries a bounded set of body shapes in order —
`{AirWayBillNO}`, `{AWBNo}`, `{AWBNumber}`, `{awbNumber}`, `{awb}`, `{AWB}`,
array forms — on `GetShipmentAuditLog`, stopping at the first real status,
then falls back to `GetCurrentShipmentStatus` bulk shapes (`[AWB]`,
`{AWBNumbers:[AWB]}`, ...) for the same AWB. Flexible response parsing and
XB-key headers only as a secondary fallback after an auth-style rejection
remain in place. Verify live tracking before relying on it: login as
Manager/Admin → AWB Master → **Test courier APIs** → enter one real 36-prefix
AWB, run; then one real 15-prefix AWB, run. The diagnostic distinguishes token
success (code 200) from invalid credentials (code 103) and now shows every
Xpressbees attempt: endpoint, body shape, HTTP status, response code/message
and a sanitized ~300-char response snippet (secrets redacted). If one account's
token is OK but tracking is empty while the other account's credentials are
invalid (code 103), the AWB may belong to the invalid account — fix that
account's `XPRESSBEES_<n>_*` env values in Vercel (exactly as Xpressbees gave,
no spaces), redeploy and rerun the diagnostic with the same AWB before asking
the Xpressbees RM for a `GetShipmentAuditLog` sample.

