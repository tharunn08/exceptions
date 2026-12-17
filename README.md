# ShipTrack — Order Management, Delivery Operations & Real-Time Shipment Tracking

One platform, three experiences that stay in sync through MySQL + Socket.IO:

| App | URL | Who |
|---|---|---|
| Customer store + tracking | `/` · `/order.html?o=…` · `/track.html#t=…` | Shoppers |
| Operations command center | `/admin/` | Admin + support staff |
| Delivery-partner app (mobile-first) | `/agent/` | Delivery agents |

**Stack:** Node.js 20+ · Express 4 · MySQL 8 / MariaDB 10.6+ (mysql2) · Socket.IO 4 · HTML5/CSS3/vanilla JS · Leaflet + OpenStreetMap · Browser Geolocation API.

---

## Core workflow

```
Browse → cart → checkout (GPS / map pin / typed address) → ORDER + reservation + SHIPMENT + tracking token (one transaction)
→ ops: Processing → Packed → Ready for Dispatch → offer to agent  (or hand to courier)
→ agent accepts → pickup (stock deducted) → live GPS → In Transit → Out for Delivery
→ proof of delivery (4-digit code + COD amount + optional photo/signature + GPS) → Delivered
→ returns → reverse pickup → warehouse → inspection → refund (admin-recorded)
```

Every status change goes through one state machine (`src/domain/status.js`), is validated server-side and stored as a timestamped `shipment_events` row.

## What is real vs. demo (honesty rules)

| Area | Behaviour |
|---|---|
| Payments | **Demo only.** COD or a clearly labelled “Prepaid — demo”. No card/UPI/bank data is collected; order shows “no real payment was taken”. |
| Refunds | Admin-controlled workflow. “Refund processed” requires a payout reference + explicit confirmation; `provider_confirmed` stays `0` because no payment provider is connected. |
| COD | Marked collected only by the agent at proof of delivery (amount must match) or by an admin recording a courier remittance reference. |
| Couriers | `SwiftShip Express` and `Bharat Logistics` are **simulated** partners with different status vocabularies. Their events travel through the real signed-webhook pipeline. No real courier is connected. |
| GPS | Device GPS (agent opts in) or a **simulation mode**. Simulated points are stored with `source = SIMULATED` and shown with a SIMULATED tag everywhere. |
| ETA | Straight-line distance × road factor ÷ average urban speed. **No traffic data.** Each ETA shows its basis and calculation time. |
| SMS / WhatsApp / email | In-app notifications are real. External channels are recorded as `DEMO_NOT_SENT` until provider credentials are configured. |
| Analytics | Computed from stored records; results with < 5 samples are flagged “low sample”. |
| Delays | The monitor raises alerts for missing updates; it never invents progress. |

## Feature map

- **Storefront:** 10 seeded products (idempotent seed), illustrated product images, categories, search, price/stock filters, sort, product page, guest cart merged at sign-in, server cart, registration/login, checkout, order history, confirmation, branded tracking.
- **Customer location at checkout:** “Use My Current Location” (Geolocation API, permission errors handled), Leaflet map with draggable pin / tap-to-drop, accuracy circle, server-side reverse geocoding (Nominatim, cached, rate-limited, honest fallback), auto-filled address/city/state/PIN (PIN only when well-formed), editable fields, explicit “confirm pin” step, coordinates stored with the order and used as the shipment destination, shown on confirmation, admin and agent screens. Pins are restricted to India’s bounding box.
- **Tracking:** progress bar + timeline, last update, stale-update warning, estimated vs. confirmed delivery, live agent marker, delivery code, proof of delivery, per-package items.
- **Split shipments:** ops split any pre-dispatch shipment by item quantity; each package gets its own `SH-` / `PKG-` IDs, ETA, status and POD. Orders become `PARTIALLY_DELIVERED` until every package is done; COD is split per shipment.
- **Self-service:** address change (instant before *Ready for Dispatch*, otherwise review; courier shipments also need a recorded courier confirmation), reschedule (≤ 7 days), cancellation (instant before pickup, review when an agent is assigned, rejected after pickup), delivery instructions, NDR responses. Every request: `REQUESTED → APPROVED/REJECTED → COMPLETED`.
- **Failed delivery / NDR / RTO:** reason codes, attempt history, customer response, ops re-attempt / reassign / RTO, auto-fail after `MAX_DELIVERY_ATTEMPTS`, RTO restocks inventory.
- **Secure tracking links:** 256-bit tokens stored only as SHA-256, masked name/phone/address, last-4-digit phone verification (HMAC proof, 30 min), revoke after 5 failures, expiry.
- **Ops command center:** DB-driven KPIs, WISMO search (order, tracking ID, AWB, phone, email, name), filters (status, courier, agent, date, delayed), shipment detail (timeline, map + GPS trail, assignments, alerts, attempts, courier scans, POD), live map, exception queue, returns, complaints, agents, analytics, inventory, integrations, audit history, CSV export.
- **Agent app:** availability, offers with accept/reject (contact details only after acceptance), pickup, status updates, delay reporting, failed-attempt reasons, OSM navigation links, consent-based GPS sharing with offline queue, POD with signature pad and photo, history. One live assignment per shipment enforced by a unique index.
- **Integration hub:** order-ingestion API (API key, `external_reference` idempotency), HMAC-signed courier webhooks with timestamp tolerance, duplicate-event protection (unique key), courier adapters + status mapping, out-of-order protection, failed-event log + replay, outbound signed webhooks with exponential back-off, health view.
- **Inventory (minimum):** reserve at confirmation (atomic conditional UPDATE), deduct at pickup, release on cancellation, restock on RTO / passed return inspection, low-stock alerts, movement history, manual adjustments.

## Project layout

```
server.js                 entry: migrate → seed → HTTP + Socket.IO → monitor
db/migrations/*.sql       forward-only schema migrations (checksummed)
db/migrate.js, seed.js    runners (both idempotent)
src/config.js             env parsing
src/db.js                 pool + transaction helper with after-commit hooks
src/domain/status.js      shipment state machine
src/services/             orders, shipments, delivery (assign/GPS/NDR/POD), requests, returns,
                          inventory, eta, integrations, analytics, notify, geo, views (read models)
src/integrations/adapters.js  courier vocabularies → internal statuses
src/jobs/monitor.js       inactivity / promise breach / stale GPS / unassigned alerts, webhook retries
src/routes/               auth, store, track, agent, admin, integrations, files
public/                   storefront pages, /admin, /agent, css, js, product images
test/e2e.test.js          34 end-to-end API tests against a real DB
test/ui/ui_check.py       Playwright walkthrough across all three apps (desktop + mobile)
```

## Database

Tables: `users, sessions, customers, delivery_agents, categories, products, inventory_balances, inventory_movements, cart_items, courier_partners, orders, order_items, shipments, shipment_packages, package_items, shipment_events, driver_assignments, driver_locations, delivery_attempts, proof_of_delivery, tracking_tokens, customer_requests, complaints, delay_alerts, returns, return_items, return_events, reverse_shipments, refund_records, notifications, notification_deliveries, integration_clients, webhook_endpoints, integration_events, courier_tracking_events, audit_logs, app_settings, id_sequences, schema_migrations`.

Highlights: FK + unique constraints throughout, `CHECK (reserved <= on_hand)`, generated-column unique guards (one live assignment per shipment, one open alert per type), idempotency keys on orders and integration events, human IDs (`ORD-2026-00001`, `SH-…`, `PKG-…`, `REQ-…`, `RET-…`, `RSH-…`, `CMP-…`) from a locked sequence table. All timestamps UTC.

## API summary

All JSON. Cookie-session APIs require the `X-CSRF-Token` header (value of the `csrf_token` cookie) on non-GET requests.

| Area | Endpoints |
|---|---|
| Auth | `POST /api/auth/register` · `POST /api/auth/login {email,password,portal}` · `POST /api/auth/logout` · `GET /api/auth/me` |
| Catalogue | `GET /api/products?q&category&min&max&inStock&sort` · `GET /api/products/:slug` · `GET /api/categories` · `GET /api/config` |
| Cart | `GET /api/cart` · `PUT /api/cart/items/:productId {quantity}` · `POST /api/cart/merge {items}` |
| Checkout | `POST /api/checkout {name,phone,email,line,landmark,city,state,pincode,instructions,lat,lng,accuracy,locationSource,locationConfirmed,paymentMethod,demoPaymentAcknowledged,idempotencyKey}` |
| Orders | `GET /api/orders` · `GET /api/orders/:n` · `POST /api/orders/:n/tracking-link` · `POST /api/orders/:n/requests {type,shipmentNumber,payload}` · `POST /api/orders/:n/ndr-response` · `POST /api/orders/:n/returns` · `POST /api/orders/:n/complaints` |
| Tracking (public) | `GET /api/track/:token` (+ `X-Track-Proof`) · `POST /api/track/:token/verify {phoneLast4}` |
| Misc | `GET /api/notifications` · `POST /api/notifications/read` · `GET /api/geo/reverse?lat&lng` · `GET /api/pod/:shipment/(photo|signature)` · `GET /health` |
| Agent | `GET /api/agent/me` · `PATCH /api/agent/availability` · `GET /api/agent/assignments` · `GET /api/agent/history` · `GET /api/agent/shipments/:n` · `POST /api/agent/assignments/:id/(accept|reject)` · `POST /api/agent/shipments/:n/(pickup|status|attempt-failed|deliver)` · `POST /api/agent/location` |
| Admin | `GET /api/admin/(dashboard|analytics|orders|shipments|agents|live-map|exceptions|returns|complaints|inventory|integrations|audit|meta)` · `GET /api/admin/orders/:n` · `GET /api/admin/shipments/:n` · `POST /api/admin/shipments/:n/(status|assign|unassign|handover|ndr-action|cod-confirm|split|note)` · `POST /api/admin/requests/:n/(decision|courier-confirm)` · `POST /api/admin/returns/:n/advance` · `POST /api/admin/alerts/:id/(ack|resolve)` · `POST /api/admin/inventory/:id/adjust` · `POST /api/admin/integrations/(simulate|webhook-endpoints)` · `POST /api/admin/integrations/events/:id/replay` · `GET /api/admin/reports/shipments.csv` |
| Integrations | `POST /api/integrations/v1/orders` (`X-API-Key`) · `GET /api/integrations/v1/shipments/:n` · `POST /api/integrations/webhooks/couriers/:code` (`X-Timestamp`, `X-Signature: sha256=HMAC(secret, ts + "." + rawBody)`) |

Socket.IO events: `shipment:update`, `agent:location`, `notification`, `assignment:new`, `assignment:update`, `track:refresh`. Clients join rooms only after server-side authorisation (`subscribe:order`, `subscribe:track`).

Roles: `CUSTOMER`, `AGENT`, `SUPPORT` (read everything, NDR actions, requests, complaints), `ADMIN` (everything incl. status overrides, assignment, refunds, inventory, integrations).

## Security

bcrypt (cost 11) · opaque session tokens (hashed in DB, HttpOnly, SameSite=Lax, Secure in prod) · double-submit CSRF · login lockout (5 failures / 15 min) · role checks on every route and socket room · parameterised SQL only · output escaping in all templates + strict CSP (`script-src 'self'`) · Helmet headers, HSTS, HTTPS redirect in production · rate limits (global, login, checkout, geocoding, tracking verify) · magic-byte checked uploads stored outside the web root and served only to the owner/agent/ops · masked PII on public pages · HMAC-signed webhooks · AES-256-GCM for recoverable secrets · CSV formula-injection guard · full audit log.

## Local setup (VS Code)

Prerequisites: **Node.js 20+**, **MySQL 8** (or MariaDB 10.6+) — or Docker Desktop instead of installing MySQL.

```bash
git clone https://github.com/tharunn08/exceptions.git
cd exceptions
code .                                    # open in VS Code
npm install
cp .env.development.example .env          # Windows PowerShell: copy .env.development.example .env
```

Database — pick one:

- **Installed MySQL:** run `db/create-local-db.sql` as root (MySQL Workbench → open file → run, or `mysql -u root -p < db/create-local-db.sql`). Change `change_me_local` in that file and in `.env` to your own password.
- **Docker:** `docker compose up -d` (MySQL 8 on port 3306, matches the defaults in `.env.development.example`).

Fill the `DEMO_*_PASSWORD` values in `.env` (your choice), then:

```bash
npm run doctor     # checks Node, .env and MySQL connection
npm start          # migrations + seed run automatically → http://localhost:3000
```

Or press **F5** in VS Code (“Start ShipTrack”, `.vscode/launch.json`).

| Open | Sign in with |
|---|---|
| http://localhost:3000 | register a new customer, or `priya@shiptrack.demo` / `DEMO_CUSTOMER_PASSWORD` |
| http://localhost:3000/admin/ | `admin@shiptrack.demo` / `DEMO_ADMIN_PASSWORD` (support: `support@shiptrack.demo`) |
| http://localhost:3000/agent/ | `ravi.agent@shiptrack.demo` / `DEMO_AGENT_PASSWORD` (also `meena.agent@…`, `arjun.agent@…`) |

Tips:
- `localhost` counts as a secure origin, so “Use My Current Location” and device GPS work without HTTPS. Open the agent app in a second browser (or a private window) so customer and agent sessions don’t share cookies.
- Map tiles and address lookup need internet access (OpenStreetMap).
- Delete everything and start fresh: drop + recreate the `shiptrack` database, then `npm start`.
- To demo delay alerts quickly, lower `INACTIVITY_MINUTES` in `.env` and restart.

Tests:

```bash
npm test           # 34 end-to-end API tests; drops & recreates the shiptrack_test database
pip install playwright && playwright install chromium
BASE_URL=http://localhost:3000 ADMIN_PW=<admin pw> AGENT_PW=<agent pw> python3 test/ui/ui_check.py   # browser walkthrough (needs a fresh DB)
```

## Deployment (Hostinger Node.js web app or any Node host)

1. Create a MySQL database + user in hPanel.
2. Create a Node.js website from this GitHub repo (branch `main`), entry file `server.js`, Node 20+, build command `npm ci` (or `npm install`), start command `npm start`.
3. Set environment variables from `.env.example` (`NODE_ENV=production`, `DB_HOST=127.0.0.1`, strong `APP_ENCRYPTION_KEY`, `MOCK_COURIER_WEBHOOK_SECRET`, `DEMO_*`). Never commit them.
4. Deploy. On start the app applies migrations and seeds idempotently. Check `GET /health` → `{"status":"ok","db":"up"}`.
5. Enable SSL for the domain; the app redirects HTTP → HTTPS and sends HSTS in production.

**Logs:** stdout/stderr (hPanel → Node.js → logs). Unhandled errors are logged with method + path; clients only see a generic message.

**Backups:** enable daily hosting backups; additionally `mysqldump --single-transaction --routines DB > backup-$(date +%F).sql` before each deploy and keep `storage/uploads/` (POD images) in the file backup.

**Rollback:** redeploy the previous Git commit. Migrations are forward-only and additive; to roll back the schema, restore the pre-deploy dump. The `schema_migrations` table records what was applied (with checksums).

## Known limitations

- Couriers, payment and SMS/WhatsApp/email providers are demo/simulated until real credentials are supplied.
- ETAs do not use live traffic.
- Product images are illustrations bundled with the project, not studio photographs.
- Rate limiting and the reverse-geocode cache are in-process (single instance). For multiple instances use a shared store (Redis) and the Socket.IO Redis adapter.
- The monitor runs in-process; with several instances run it on one only (`DISABLE_MONITOR=true` elsewhere).
