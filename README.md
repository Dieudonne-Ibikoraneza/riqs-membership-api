# RIQS Membership Backend

Standalone Node.js/Express API for authentication, membership applications, review and approval workflows, mentorship progression, APC assessments, payments, documents, email notifications, and WebSockets.

## Requirements

Node.js 22+, npm 10, a PostgreSQL-compatible database, MinIO or Supabase credentials for private storage, SMTP credentials, and Docker Engine/Compose v2 for container deployment.

## Local setup

```bash
cp .env.example .env
npm ci
npx prisma generate
npm run dev
```

The API defaults to `http://localhost:5000`. Health is `GET /health`; interactive API documentation is at `/api-docs`; API routes are under `/api/v1`.

Configure `PORT`, `DATABASE_URL`, `JWT_SECRET`, private storage, and SMTP settings in `.env`. Never commit `.env`, database URLs, service-role keys, JWT secrets, or SMTP passwords.

## Private document storage

| Backend environment | Default provider | Required credentials | Bucket setting |
| --- | --- | --- | --- |
| `NODE_ENV=development` or unset | Supabase | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | `SUPABASE_STORAGE_BUCKET` |
| `NODE_ENV=production` | MinIO | `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY` | `MINIO_BUCKET` |

Set `STORAGE_PROVIDER=minio` or `STORAGE_PROVIDER=supabase` to override the default in either environment. Only the selected provider needs credentials. Both buckets default to `riqs-membership`; create the selected bucket as **private** before uploading. Supabase uses its authenticated Storage REST API with backend service-role credentials; no anonymous key or public storage policy is needed.

For the production Docker Compose stack, use `MINIO_ENDPOINT=riqs-minio`, `MINIO_API_PORT=9000`, and `MINIO_USE_SSL=false` on the shared `riqs-net` network. For a backend running directly on the MinIO host, use `MINIO_ENDPOINT=127.0.0.1`. The endpoint is a hostname, without `http://` or a port. See [MinIO setup](../storage/README.md) for bucket initialization and persistent volumes. Docker Compose sets the API's `NODE_ENV=production` even if the local `.env` specifies development.

Uploads, authenticated downloads, and deletes use the same selected provider. Existing object keys and MinIO metadata remain compatible. There is no automatic fallback, copying, or migration between stores: point each environment at the storage holding its files. Switching providers alone does not move existing documents.

After changing environment variables, restart the API. Verify the configured provider with `npm run storage:check`. This uploads a uniquely named temporary private object, checks its bytes after download, deletes it, and confirms it is gone. It never creates membership documents, payments, or emails, and does not change bucket access policies.

## Payment queue order

Apply `20261210190000_gateway_payment_attempts` before starting this API version, and deploy the frontend with it. First-year and APC collections require the displayed `transactionId`, `expectedAmount`, and `expectedCurrency`. Processing-fee collections require the application's displayed amount and currency. Renewal collections require the displayed amount and currency plus the CPD document. Provider attempts are recorded before collection and retained across retries. An uncertain provider response stays pending until a callback or status check resolves it. Finance flags confirmed duplicate collections or amount mismatches for reconciliation and blocks further collection for that invoice. Its default verification queue also includes flagged paid invoices.

The existing twice-daily maintenance also checks pending gateway attempts, including payments whose browser session was closed. Each pass checks up to 100 attempts in least-recently-checked order. Historical duplicate paid processing fees are flagged by the migration for receipt reconciliation.

Run `PAYMENT_COLLECTION_TEST_DATABASE_URL=... node --test tests/paymentCollection.integration.test.js` against a disposable database with the current schema to check reservations, callbacks, and invoice assignment. These tests create synthetic members, applications and payments in that database.

The finance queue sorts by `activityAt` descending, then transaction ID descending for stable pagination. The database trigger advances activity when a payment is submitted/retried, its status changes, funds clear, or supporting proof changes while awaiting verification. Renewal fee recalculations, invoice PDFs, and official receipts generated after verification do not move transactions. `createdAt` remains the original invoice date. The frontend shows the activity date and time, refreshes when returning to the window, and provides a Refresh button.

Apply `20261101210000_payment_queue_activity` before deploying this API version. It recovers existing activity from invoice creation, payment clearance, and attached document dates without changing payment amounts, statuses, or invoice dates. Run the database regression against a test PostgreSQL instance with `PAYMENT_QUEUE_TEST_DATABASE_URL=... node --test tests/paymentQueueActivity.integration.test.js`. It uses a separate schema inside a rolled-back transaction; the standard test run skips it when that variable is absent.

## SMTP

The backend uses Nodemailer and database-backed email templates. Example settings:

```env
SMTP_HOST=mail.rwandaiqs.org
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=noreply-riqs@rwandaiqs.org
SMTP_PASSWORD="your-password"
SMTP_FROM="RIQS Registry <noreply-riqs@rwandaiqs.org>"
```

Quote passwords containing `#`, `;`, or spaces. SMTP `535` errors indicate rejected credentials or a malformed environment value.

## UrubutoPay setup

Set `URUBUTOPAY_BASE_URL` to the BK-confirmed API base URL (including `/api` for the tested staging gateway, but without `/v2` or `/reference/`). Set `URUBUTOPAY_API_KEY` to the key as issued; outbound requests include the `upg:` prefix. Set `URUBUTOPAY_ENVIRONMENT=testing` to send it in `x-api-key`, or `URUBUTOPAY_ENVIRONMENT=live` to send it in `Authorization`. If omitted, the adapter infers Testing from `staging.urubutopay.rw` and Live from `urubutopay.rw`. Explicit settings that contradict the official gateway hostname are rejected. `NODE_ENV` does not select the payment environment. BK must also identify the `URUBUTOPAY_MERCHANT_CODE` and `URUBUTOPAY_SERVICE_CODE` assigned to your account. The [payment-status reference](https://developers.urubutopay.rw/reference/#/Payments/PaymentController_getPaymentStatus_v2) documents the versioned path; the overview authentication table lists support for each header by environment.

Create strong, unique values for `URUBUTOPAY_WEBHOOK_USERNAME`, `URUBUTOPAY_WEBHOOK_PASSWORD`, and `URUBUTOPAY_WEBHOOK_JWT_SECRET` locally. Share only the webhook username/password and your public callback URLs with BK through an approved secure channel; keep the signing secret private. These are for BK's inbound authentication and callback flow, not additional BK-issued API credentials. Do not use the old `PAYMENT_GATEWAY_*` settings for UrubutoPay. Never commit real key material to this repository.

The adapter uses a 30-second request timeout, normalizes local Rwanda phone numbers, and selects `AIRTEL_MONEY` for 072/073 numbers and `MOMO` for 078/079 numbers. `URUBUTOPAY_WALLET_ACCOUNT_ID` is optional unless your merchant owns multiple wallets. Credentials stay in the backend `.env`.

Run `npm test` and `npm run build` for regression checks. Run the read-only curl smoke checks with:

```bash
npm run payments:check
npm run payments:check -- --transaction <existing-transaction-reference>
```

The script loads `.env` without printing credentials. It checks wallet access and transaction lookup; it never initiates a collection. The adapter supports both documented wallet responses (`status: true`) and staging responses (`status: 200`).

Register these public HTTPS endpoints with UrubutoPay:

- Authentication: `/auth/authenticate` (accepts `user_name` and `password`; returns a 24-hour Bearer JWT).
- Payer validation: `/payer/verify`.
- Payment callback: `/v2/webhook/callback`.

The `/api/v1/payments/callback` alias is also available. Configure URLs in UrubutoPay's merchant onboarding; `PAYMENT_CALLBACK_URL` is a legacy setting and is not sent with initiation. Localhost endpoints cannot receive external callbacks.

The member flows cover Processing Fee, First Year Fee, and Annual Renewal. `INITIATED` and `PENDING` remain `Pending_Verification`; they do not confirm payment. Only a successful payment status clears funds. Annual Renewal then awaits CPD review. Duplicate callbacks after clearance do not issue another receipt. Invoice creation, recurring debit execution, and bulk disbursement APIs are outside these membership payment flows.

On 23 October 2026, a staging curl payment of 5 RWF returned `INITIATED`, followed by `PENDING` on status lookup. Wallet access and the backend database connectivity check passed. This verifies initiation and polling; a completed debit and delivery to a public callback URL require separate verification.

## Build and start

```bash
npm run build
npm start
```

The build generates Prisma Client and compiles TypeScript into `dist/`.

## Membership and APC upgrade billing

System Settings uses **Annual Membership Fee** for both the first year and all renewals. The legacy `first_year_fee` API property is an alias of `annual_renewal_fee`; when both are submitted the annual value wins. The legacy database column is hidden from Prisma's client and synchronized by a trigger.

Admin/Approver approval of a Graduate/Associate mentorship upgrade request atomically creates one itemized **APC + Stamp Fee** invoice and emails it to the member. Both individual and bulk scheduling reject candidates until this invoice is paid and at least two membership years have cleared. Older requested assessments get their invoice on the first scheduling attempt; that attempt returns a payment-required message without assigning an assessment period. The invoice contains the destination category's APC + Stamp Fee plus any shortfall below two paid membership years, priced at the member's current category annual fee. One year paid at RWF 50,000 plus an APC + Stamp Fee of RWF 100,000 produces RWF 150,000; two years paid produces RWF 100,000. Time elapsed alone is not payment credit. Gateway-confirmed renewals count even while their CPD report awaits review; unverified manual payments must be reviewed before mentorship approval. An invoice/configuration failure rolls the approval back; it cannot leave an approved mentorship without its bill.

An existing open second-year renewal is folded into this invoice. Payment history and admin review show its line items. `/payments/upgrade-fee/initiate` and `/payments/upgrade-fee/status/:transactionId` support Mobile Money; manual proof must match the stored invoice total. Pre-assessment clearance marks the APC + Stamp Fee paid and preserves prepaid membership coverage, without changing the class or membership ID. A passed assessment and council confirmation issue the destination category annual-fee invoice; verification of that payment activates the new class and ID. A zero balance satisfies the payment prerequisite automatically. Separate renewal collection is blocked while its membership year is bundled in an open upgrade invoice. Council confirmation requires the earlier invoice to be paid and never creates another APC/stamp invoice. Legacy Professional/Technologist first-year bills require reconciliation before any new collection or manual clearance; they cannot create a later stamp bill.

New memberships receive one year from application approval. Each verified renewal, membership year bundled with APC + Stamp Fee, and post-APC category annual fee adds a year to the existing expiry. Early payment preserves the anniversary, and retries use the stored coverage without adding a year twice. Imported members receive December 31 expiry in their import year and retain calendar-year renewals.

For a previously verified legacy upgrade with an expired date and an existing stamp invoice, preview `node scripts/repair-upgrade-payment.cjs --reference=<verified-reference>` and add `--apply` to perform the audited repair. It requires matching activation evidence and one passed assessment. It preserves existing amounts/statuses and pending proofs, creates no invoice, and sends no email; repeated execution is a no-op. The existing stamp invoice is linked to the assessment so paying it updates APC fee/license flags correctly.

Apply `20261101140000_unified_membership_upgrade_billing` before starting the updated backend. Set the APC + Stamp Fee on each destination Professional/Technologist category; example amounts are not hardcoded. No external gateway or SMTP calls are made by the automated tests.

## Twice-daily maintenance and renewal policy

A single cron (`0 0,12 * * *`, timezone `Africa/Kigali`) runs at 00:00 and 12:00. It cleans up explicitly locked accounts whose deletion deadlines have expired, processes annual renewals, and checks mentorship milestones. A run cannot overlap itself. Expired explicit locks remain blocked at login until an administrator unlocks them or cleanup deletes them.

Each successful membership payment immediately prepares the next annual renewal invoice, allowing consecutive years to be prepaid. Initial membership activation, APC membership-year bundles, and category annual-fee activation use the same preparation. The maintenance job also prepares any missing next-year invoice. Reminder emails still begin three months before expiry, with reminders three, two, and one month before that date. For imported membership expiring on 31 December, renewal billing starts on 1 October. October, November and December each have one reminder slot, sent only while payment remains outstanding; a later payment stops subsequent reminders. Starting the system late sends the current reminder, without backfilling old notices. A unique `(member, renewal year)` key preserves one invoice per year, even after gateway/manual reference changes, and a durable per-invoice notice claim prevents twice-daily or multiple-server reminder duplication. Failed emails are retried on a later run. Existing open invoices are adopted with their quoted principal intact. Zero-fee categories are exempt.

The deadline is the member’s expiry; imported calendar-year memberships retain the start of 1 January in Kigali. Each started overdue calendar month adds **5% of the original annual fee**, without compounding: RWF 50,000 becomes RWF 52,500 in January and RWF 55,000 in February. Invoices store principal and late fee separately. A pending gateway attempt or uploaded proof retains its quoted total while being resolved; a rejected proof resumes the current penalty calculation. Gateway-confirmed funds stop fees and reminders even if CPD review is still pending. Monthly fees also apply to the membership portion of an APC bundle, excluding the APC + Stamp Fee itself.

After **12 full months** overdue (1 January of the following year), a separate `renewal_deactivated_at` flag blocks login, OTP completion, existing HTTP sessions, and socket access. This flag preserves records and never triggers locked-account deletion. The member is emailed and shown a Secretariat contact message. Staff can arrange payment/verification; completing the required renewal restores access once the remaining arrears are less than 12 months. The payment's named coverage year is used, so early payment or payment of old arrears does not accidentally skip a membership year.

Apply `20261101170000_renewal_lifecycle` before running this version. New reminder and invoice amounts are displayed in the payment pages. Automated tests stub email and payment providers; they do not send live notices or collect money.

## Prisma and migrations

```bash
npx prisma validate
npx prisma generate
npx prisma migrate deploy
```

An existing database with data but no Prisma migration history must be baselined before `migrate deploy`; otherwise Prisma returns `P3005`. Do not run migrations blindly against production. The reviewer-board migration creates `mentorship_reviews`; old applications may validly have zero rows there.

## Docker deployment

The multi-stage image generates Prisma Client, installs production dependencies, includes OpenSSL, runs as a non-root user, and exposes port 5000. The database and Supabase services are external and are supplied through `.env`.

```bash
./scripts/deploy.sh
./scripts/deploy.sh --pull
./scripts/deploy.sh --logs
./scripts/deploy.sh --migrate
./scripts/deploy.sh --down
```

The migration option is explicit because production databases may require baselining. Equivalent manual commands:

```bash
docker compose up --build -d
docker compose ps
docker compose logs -f api
docker compose run --rm api npx prisma migrate deploy
docker compose down
```

`--pull` runs `git pull --ff-only` before the Docker build. It stops when the
checkout has uncommitted or divergent changes, protecting local work. The
backend entrypoint keeps the container immutable; migrations remain explicit.

To deploy mentor correction emails to an existing database, run
`./scripts/deploy.sh --seed-mentorship-correction-email`. The script installs
only that template before starting the API. It preserves any edits to an
existing template. To install just the template outside Docker, run
`npm run seed:mentorship-correction-email` from `backend/`. The full Prisma
seed also installs it when setting up a fresh database.

Set `API_PORT` to change the host port while the container remains on 5000. The `/health` endpoint performs a database ping and is used by the Compose health check.

## Workflow and operations

Route middleware enforces Applicant, Mentor, Reviewer, Head Reviewer, Approver, and Admin permissions. Mentorship upgrades pass through mentor recommendation, reviewer-board reviews, Head Reviewer forwarding, and Admin/Approver final handling. Admin and Approver can schedule and grade APC assessments. Cron jobs and Socket.IO start with the API process; logs go to stdout/stderr.

## Troubleshooting

- Container exits: inspect `docker compose logs api` and required environment variables.
- Health returns 503: verify `DATABASE_URL` and database network access.
- Prisma `P3005`: baseline the existing database.
- Missing `mentorship_reviews`: apply the reviewer-board migration.
- SMTP `535`: verify credentials, host/port, mailbox permissions, and quoted passwords.
- CORS errors: verify the frontend API URL and production CORS policy.

## Repository layout

`src/` contains TypeScript source; `prisma/schema.prisma` and `prisma/migrations/` contain database definitions; `Dockerfile`, `docker-compose.yml`, `scripts/deploy.sh`, and `.env.example` contain deployment/configuration assets.

## Category names and descriptions

The application category selector displays the exact `category_name` returned by the categories API. Saved draft names are refreshed by category ID, and unavailable category data shows a loading/error state instead of placeholder categories. Existing eligibility rules still determine which categories are offered for each practice location and entity type.

Administrators can create or edit every category's formatted `description` in System Settings. The editor supports headings, bold, italic, underline, strikethrough, bullet and numbered lists, alignment, quotes and links, with an applicant preview. Descriptions are stored in the backend and rendered beside the selected category in the application form. Scripts, embedded resources, event handlers, unsupported CSS and unsafe URL schemes are removed on save and again in the browser; links open with `noopener noreferrer`.

Apply `20261101190000_category_descriptions` before starting this version. It supplies editable initial guidance for all existing categories, including firms, foreign categories and custom categories. Seed reruns only supply descriptions for newly created categories and preserve administrator edits to existing descriptions. Descriptions may be cleared intentionally.

## Development authentication

With `NODE_ENV=development`, registration, login, password reset and OTP resend store `123456` and skip OTP email delivery. Password checks, account-access restrictions, OTP expiry and one-time consumption remain enforced. Production, test, and an unset `NODE_ENV` generate random six-digit codes and send normal emails. The legacy `ENABLE_TEST_EMAIL_BYPASS` flag no longer enables predictable codes. Restart the backend after changing `NODE_ENV`.

## Certificate signatories

Admins can edit the Chairman and Registrar under **System Settings → Certificate Signatories**. Each role has a name and optional PNG/JPEG signature (maximum 2MB); transparent PNGs work best. Uploads use the configured private MinIO/Supabase store, and changes are audited. Members receive embedded image data for certificate preview, PDF export and printing; each signature sits directly above its name. Removing a signature takes effect when that role is saved. Existing downloaded PDFs remain unchanged; newly generated certificates/licenses use current signatories.

Apply `20261102120000_certificate_signatories` before starting this version. It seeds the existing certificate names without inventing signatures. The read endpoint requires authentication; updates require Admin. A storage failure prevents export rather than silently omitting an expected signature.

## New category annual fee after APC

The APC + Stamp invoice is paid before scheduling. After a passed APC grade is confirmed, a separate `First_Year_Fee` invoice charges the destination category's configured annual membership fee. Its unique `category_activation_assessment_id` prevents duplicate billing even if payment references change. The category annual fee adds one membership year to the existing expiry, preserving prepaid coverage. The new class/ID and license are held until this second invoice is paid and verified. Manual payment and gateway confirmation settle activation atomically. A zero annual fee activates automatically.

Apply `20261102230000_category_activation_fee`. For an account already upgraded under the preceding policy, `node scripts/issue-category-activation-fee.cjs --assessment=<id>` previews the category fee; `--apply` issues it once and marks credentials pending, preserving the existing ID and payment history; verification extends coverage by one year.


Membership expiry alone does not block viewing, downloading, or printing an already-issued certificate or membership card, including for imported members. Initial first-year fee clearance and category activation requirements still apply. Unpaid renewals produce expiry warnings and penalties; a future unpaid renewal invoice does not block credentials. Account deactivation after 12 months unpaid blocks authenticated access through the existing account-access checks.

Bulk imports derive expiry on the server from the year of the import request in Africa/Kigali, through December 31 at 23:59:59.999. The registration year remains historical; client-supplied expiry cannot shorten or extend imported coverage. Import previews and submission defaults use the same Kigali import year. Existing stored import dates are not bulk-rewritten.
