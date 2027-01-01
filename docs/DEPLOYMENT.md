# RoofPitch deployment configuration inventory

Single reference for everything needed to run RoofPitch outside of Vercel (AWS Amplify, ECS/Fargate, EC2 or any Node host running `next start`). Keep it updated whenever an env var, table, job or schedule changes.

Values marked **TODO** are decisions or facts the code cannot know. Never put secret values in this file.

## 1. Environment variables

Set `APP_ENV=production` in production. Hosting-specific variables (`VERCEL*`) are optional and only read as fallbacks.

### Core

| Variable | Purpose | Secret |
| --- | --- | --- |
| `APP_ENV` | `production`, `preview` or `development`. Controls production safety rules. Falls back to `VERCEL_ENV`. | no |
| `NEXT_PUBLIC_SITE_URL` / `APP_BASE_URL` | Public https origin. Builds the webhook URL and email links. `APP_BASE_URL` wins. No hosting URL is ever used as a fallback. | no |
| `AWS_CREDENTIALS_MODE` | `default` (instance, task or Lambda role) or `vercel-oidc`. Unset means OIDC on Vercel, default elsewhere. | no |

### Database

| Variable | Purpose | Secret |
| --- | --- | --- |
| `DATA_DRIVER` | Selects the data layer (Postgres vs. in-memory fallback). | no |
| `ROOFPITCH_NEW_PGHOST`, `_PGPORT`, `_PGDATABASE`, `_PGUSER` | Aurora PostgreSQL connection (IAM auth). | no |
| `ROOFPITCH_NEW_AWS_REGION`, `_AWS_ROLE_ARN` | Region and role used to sign the Aurora IAM token (role only needed for Vercel OIDC). | no |
| `DATABASE_URL`, `DATABASE_SSL` | Plain connection string for non-IAM databases (local, preview). `DATABASE_SSL=false` disables TLS. Ignored when `APP_ENV=production`. | yes |

### EagleView

| Variable | Purpose | Secret |
| --- | --- | --- |
| `MEASUREMENT_PROVIDER` | `eagleview` for real orders, otherwise a mock. | no |
| `EAGLEVIEW_ENV` | `sandbox` or `production`. | no |
| `EAGLEVIEW_CLIENT_ID` / `EAGLEVIEW_CLIENT_SECRET` | Sandbox OAuth credentials. | secret |
| `EAGLEVIEW_PROD_CLIENT_ID` / `EAGLEVIEW_PROD_CLIENT_SECRET` | Production OAuth credentials. | secret |
| `EAGLEVIEW_PROMO_CODE`, `EAGLEVIEW_PRODUCT_ID`, `EAGLEVIEW_DELIVERY_PRODUCT_ID`, `EAGLEVIEW_SIDING_ADDON_ID`, `EAGLEVIEW_MEASUREMENT_INSTRUCTION_TYPE`, `EAGLEVIEW_ADDRESS_TYPE` | Order shape. | no |
| `EAGLEVIEW_API_BASE`, `EAGLEVIEW_TOKEN_URL`, `EAGLEVIEW_TIMEOUT_MS` | Endpoint overrides and request timeout. | no |
| `EAGLEVIEW_FAILED_STATUS_IDS` | Comma-separated numeric status IDs to treat as failed. | no |
| `EAGLEVIEW_WEBHOOK_URL` | Overrides the displayed callback URL (for example an API Gateway address). | no |

### Queue and worker

| Variable | Purpose | Default |
| --- | --- | --- |
| `EAGLEVIEW_QUEUE` | Queue implementation. Only `db` exists today. | `db` |
| `EAGLEVIEW_MAX_CONCURRENT_JOBS` | Cap on jobs in flight across all workers. | `5` |
| `EAGLEVIEW_POLL_STALE_MINUTES` | Age after which an order with no callback is polled. | `30` |
| `EAGLEVIEW_INLINE_WORKER` | `false` stops requests from starting the worker after the response, so only the scheduler runs jobs. Use `false` on Lambda. | on |
| `WORKER_SECRET` | Bearer token the scheduler sends to `/api/cron/poll-jobs`. Missing in production rejects every call. | secret |
| `CRON_SECRET` | Accepted as a fallback for `WORKER_SECRET` (Vercel Cron sends it). | secret |

### Storage (reports and logos)

| Variable | Purpose |
| --- | --- |
| `REPORT_S3_BUCKET`, `REPORT_S3_REGION`, `REPORT_S3_ROLE_ARN` | Report bucket. `AWS_S3_S3_BUCKET_NAME`, `AWS_S3_AWS_REGION`, `AWS_S3_AWS_ROLE_ARN` are read when these are absent. |
| `EAGLEVIEW_REPORT_STORAGE` | `db` forces storing report bytes in the database. |
| `STORAGE_PROVIDER` | Provider for contractor logos. |

### Email, payments, admin

| Variable | Purpose | Secret |
| --- | --- | --- |
| `EMAIL_PROVIDER`, `EMAIL_FROM` | Email driver and verified sender address. | no |
| `RESEND_API_KEY` | Resend API key. | secret |
| `ROOFPITCH_ADMIN_EMAIL`, `ADMIN_NOTIFICATION_EMAIL` | Default recipients for report and failure notices. | no |
| `PAYMENT_PROVIDER`, `STRIPE_SECRET_KEY` | Checkout. | secret for the key |
| `ADMIN_PASSWORD` | Admin login. | secret |
| `MIGRATE_TOKEN` | Authorises `POST /api/admin/migrate`. | secret |

## 2. Database connection settings

- Engine: Amazon Aurora PostgreSQL.
- Production uses IAM authentication: the app signs a short-lived token (15 minutes, never cached) with the role in `ROOFPITCH_NEW_AWS_ROLE_ARN` or the host's own role, and connects over TLS with `rejectUnauthorized: true` using the bundled `certs/rds-global-bundle.pem`.
- Pool size: 10 per process. Multiply by instance count when sizing Aurora `max_connections`.
- Non-production can use `DATABASE_URL`. In production it is ignored on purpose.
- The database must be reachable from the app. Off Vercel this means the app runs in the same VPC (or has a route and security-group rule to the cluster on port 5432). **TODO:** confirm cluster is publicly accessible or place the app inside the VPC.

## 3. Migrations and schema version

- Source of truth: `lib/migrate-sql.ts`. The standalone files `scripts/001-setup-schema.sql`, `002-seed-contractors.sql` and `003-eagleview-orders.sql` mirror it. Run `npm run check:sql-sync` after editing the contractor seed: it fails if the file and the embedded `SEED_SQL` differ.
- Every statement is idempotent (`IF NOT EXISTS`, `ON CONFLICT`), so running it twice is safe. The `003` section also upgrades databases that ran the first version of the order tables.
- Run with `POST /api/admin/migrate` (header `x-migrate-token: $MIGRATE_TOKEN`) or `node scripts/run-sql.mjs <file>`.
- There is no schema-version table. The "version" is the set of idempotent migration files above. **TODO:** add a `schema_migrations` table if you want an auditable version number.
- Tables: `contractors`, `measurement_requests`, `request_contractors`, `report_files`, `eagleview_orders`, `eagleview_order_events`, `eagleview_jobs`, `eagleview_report_files`.

## 4. Queue configuration

- Implementation: Postgres table `eagleview_jobs` behind the `JobQueue` interface in `lib/eagleview/queue.ts`.
- Job types: `submit_order`, `poll_status`, `download_report`.
- Idempotent enqueue per dedupe key. Jobs are claimed with row locks, capped by `EAGLEVIEW_MAX_CONCURRENT_JOBS`.
- Default 8 attempts per job (12 for the report download). Backoff is `30s * 2^(attempt-1)`, capped at 30 minutes. A claimed job that is never finished becomes claimable again.
- Order submission is never retried blindly: after a timeout the order is marked uncertain for review so a second paid order is not placed.
- Moving to SQS: implement `JobQueue`, return it for `EAGLEVIEW_QUEUE=sqs`. No order logic changes. Use a FIFO queue with the dedupe key as `MessageDeduplicationId`.

## 5. Storage configuration

- Reports: private S3 bucket, object keys per order reference. Access is only through `GET /api/admin/reports/[ref]`, which checks admin auth and issues a 5-minute signed URL. Emails carry that route, not a public link.
- Bucket settings to apply: block all public access, default encryption (SSE-S3), versioning optional, lifecycle rule to expire or move old reports (**TODO:** retention period).
- Fallback: set `EAGLEVIEW_REPORT_STORAGE=db` to keep report bytes in Postgres when no bucket is configured.
- Contractor logos use the same S3 settings through `lib/aws/s3.ts`.

## 6. Email configuration

- Provider: Resend via `RESEND_API_KEY`. Sender: `EMAIL_FROM` (domain must be verified in Resend with SPF and DKIM DNS records).
- Recipients: `ROOFPITCH_ADMIN_EMAIL` / `ADMIN_NOTIFICATION_EMAIL`.
- Sent: report-ready notice with secure download link, failure and review alerts. Each notification is claimed once per order, so a repeated webhook cannot send it twice.

## 7. Webhook configuration

- Endpoint: `POST {origin}/api/webhooks/eagleview/OrderStatusUpdate`.
- Placeholder until the production domain exists: `https://YOUR-DOMAIN.com/api/webhooks/eagleview/OrderStatusUpdate`. The admin screen (`GET /api/admin/eagleview`) shows the live value and whether it is still a placeholder.
- Register the final URL manually in the EagleView developer portal. The app never registers it for you.
- Behaviour: validate, match by `ReferenceId` or `ReportId`, record the event, update status, queue `download_report`, return 200 immediately. Duplicates are ignored. No downloading or emailing happens in the request.
- Must be reachable from the public internet over https and must not sit behind admin auth or a WAF rule that blocks EagleView.

## 8. Scheduled-job configuration

- One endpoint: `GET /api/cron/poll-jobs`, every minute, header `Authorization: Bearer $WORKER_SECRET`.
- It claims due jobs, runs them within a time budget, and sweeps orders that have had no callback for `EAGLEVIEW_POLL_STALE_MINUTES`.
- `vercel.json` carries a daily Vercel Cron entry (`0 9 * * *`) because the Hobby plan rejects anything more frequent and fails the whole deployment. Daily is only a safety net. For real polling every minute, use an external scheduler (EventBridge Scheduler rate 1 minute, GitHub Actions, or a server cron using `curl`) or upgrade to Vercel Pro and set `* * * * *`.
- Without a scheduler, jobs only run when a request triggers the inline worker, so a scheduler is required in production.

## 9. Secrets and IAM permissions

Secrets live in the host's secret store (AWS Secrets Manager or SSM Parameter Store), not in the repo: `EAGLEVIEW_*_CLIENT_SECRET`, `RESEND_API_KEY`, `WORKER_SECRET`, `ADMIN_PASSWORD`, `MIGRATE_TOKEN`, `STRIPE_SECRET_KEY`.

IAM role for the running app (task role, instance profile or Amplify service role):

- `rds-db:connect` on the Aurora DB user resource (`arn:aws:rds-db:<region>:<account>:dbuser:<cluster-resource-id>/<db-user>`).
- `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` on `arn:aws:s3:::<bucket>/*`, and `s3:ListBucket` on the bucket.
- If SQS is adopted later: `sqs:SendMessage`, `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility`.

Rotation: EagleView and Resend keys on a schedule you choose (**TODO**), `WORKER_SECRET` whenever the scheduler config changes.

## 10. Domain and DNS

- **TODO:** production domain (e.g. `app.example.com`). Set `NEXT_PUBLIC_SITE_URL` to it.
- Records: an `A`/`ALIAS`/`CNAME` for the app to the load balancer or hosting target, plus the SPF, DKIM and DMARC records Resend gives you for the `EMAIL_FROM` domain.
- TLS certificate through ACM (or the host) for the app domain. The webhook needs valid https.

## 11. Build and deployment

- Node 20+, pnpm. `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm start` (must be `next start` or a standalone server, not a static export, because API routes and the worker need a Node runtime).
- The server needs `certs/rds-global-bundle.pem` at the working directory (it is in the repo).
- Order of a first deploy:
  1. Create the S3 bucket and IAM role, set all env vars.
  2. Deploy the app.
  3. Run the migration (`/api/admin/migrate`).
  4. Create the scheduler for `/api/cron/poll-jobs`.
  5. Register the webhook URL in EagleView.
  6. Place a sandbox order and confirm: `SUBMITTED`, `PROCESSING`, `COMPLETED`, `DOWNLOADING`, `AVAILABLE`.
- Do not scale to multiple instances with `EAGLEVIEW_INLINE_WORKER` on unless you accept several workers; the claim locks and concurrency cap keep that safe.
