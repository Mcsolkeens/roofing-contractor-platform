-- EagleView order tracking + background job queue.
-- Idempotent: safe to run repeatedly. Mirrored in lib/migrate-sql.ts (SCHEMA_SQL),
-- which is what POST /api/admin/migrate runs. Requires measurement_requests (001).
--
-- Order statuses: SUBMITTING, SUBMITTED, PROCESSING, COMPLETED, DOWNLOADING, AVAILABLE, FAILED.

-- Fallback file store used when S3 is not configured.
CREATE TABLE IF NOT EXISTS report_files (
  key          TEXT PRIMARY KEY,
  content_type VARCHAR(80) NOT NULL DEFAULT 'application/pdf',
  bytes        BYTEA NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per EagleView order. ref_id is OUR reference (sent to EagleView as the
-- report reference and echoed back on webhooks as RefId); report_id is EagleView's.
CREATE TABLE IF NOT EXISTS eagleview_orders (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ref_id                  VARCHAR(24) NOT NULL UNIQUE,
  request_id              UUID REFERENCES measurement_requests(id) ON DELETE SET NULL,
  provider                VARCHAR(40) NOT NULL,
  eagleview_order_id      VARCHAR(40),
  report_id               VARCHAR(120) UNIQUE,
  primary_product_id      INTEGER,
  delivery_product_id     INTEGER,
  addon_product_ids       INTEGER[] NOT NULL DEFAULT '{}',
  scopes                  TEXT[] NOT NULL DEFAULT '{}',
  address_json            JSONB NOT NULL,
  status                  VARCHAR(16) NOT NULL DEFAULT 'SUBMITTING'
                          CHECK (status IN ('pending','submitted','processing','completed','delivered','failed',
                                            'SUBMITTING','SUBMITTED','PROCESSING','COMPLETED','DOWNLOADING','AVAILABLE','FAILED')),
  eagleview_status_id     INTEGER,
  eagleview_sub_status_id INTEGER,
  last_error              TEXT,
  submitted_at            TIMESTAMPTZ,
  completed_at            TIMESTAMPTZ,
  delivered_at            TIMESTAMPTZ,
  delivery_started_at     TIMESTAMPTZ,
  last_checked_at         TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ev_orders_request ON eagleview_orders(request_id);

-- Every status notification (webhook or poll), de-duplicated by dedupe_key.
CREATE TABLE IF NOT EXISTS eagleview_order_events (
  id            BIGSERIAL PRIMARY KEY,
  order_id      UUID REFERENCES eagleview_orders(id) ON DELETE CASCADE,
  ref_id        VARCHAR(64),
  report_id     VARCHAR(120),
  source        VARCHAR(12) NOT NULL,
  status_id     INTEGER,
  sub_status_id INTEGER,
  dedupe_key    TEXT UNIQUE,
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ev_events_order ON eagleview_order_events(order_id, received_at DESC);

-- Postgres-backed job queue. dedupe_key makes enqueueing idempotent.
CREATE TABLE IF NOT EXISTS eagleview_jobs (
  id           BIGSERIAL PRIMARY KEY,
  job_type     VARCHAR(24) NOT NULL
               CHECK (job_type IN ('submit_order','poll_status','download_report')),
  order_id     UUID REFERENCES eagleview_orders(id) ON DELETE CASCADE,
  report_id    VARCHAR(120),
  dedupe_key   TEXT NOT NULL UNIQUE,
  status       VARCHAR(10) NOT NULL DEFAULT 'queued'
               CHECK (status IN ('queued','running','done','failed')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 8,
  run_after    TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at    TIMESTAMPTZ,
  last_error   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_ev_jobs_queued ON eagleview_jobs(run_after) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS idx_ev_jobs_running ON eagleview_jobs(locked_at) WHERE status = 'running';

-- Order lifecycle upgrade (idempotent): also converts rows created under the old lowercase statuses.
ALTER TABLE eagleview_orders ADD COLUMN IF NOT EXISTS submit_started_at TIMESTAMPTZ;
ALTER TABLE eagleview_orders ADD COLUMN IF NOT EXISTS needs_review BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE eagleview_orders ADD COLUMN IF NOT EXISTS review_reason TEXT;
ALTER TABLE eagleview_orders ADD COLUMN IF NOT EXISTS available_at TIMESTAMPTZ;
ALTER TABLE eagleview_orders ADD COLUMN IF NOT EXISTS download_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE eagleview_orders ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ;
ALTER TABLE eagleview_orders ADD COLUMN IF NOT EXISTS notify_claimed_at TIMESTAMPTZ;

ALTER TABLE eagleview_orders DROP CONSTRAINT IF EXISTS eagleview_orders_status_check;
UPDATE eagleview_orders SET status = CASE status
    WHEN 'pending' THEN 'SUBMITTING'
    WHEN 'submitted' THEN 'SUBMITTED'
    WHEN 'processing' THEN 'PROCESSING'
    WHEN 'completed' THEN 'COMPLETED'
    WHEN 'delivered' THEN 'AVAILABLE'
    WHEN 'failed' THEN 'FAILED'
    ELSE status END
  WHERE status IN ('pending','submitted','processing','completed','delivered','failed');
UPDATE eagleview_orders SET available_at = delivered_at WHERE available_at IS NULL AND delivered_at IS NOT NULL;
UPDATE eagleview_orders SET notified_at = delivered_at WHERE notified_at IS NULL AND delivered_at IS NOT NULL;
ALTER TABLE eagleview_orders ALTER COLUMN status SET DEFAULT 'SUBMITTING';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'eagleview_orders_status_v2_check') THEN
    ALTER TABLE eagleview_orders ADD CONSTRAINT eagleview_orders_status_v2_check
      CHECK (status IN ('SUBMITTING','SUBMITTED','PROCESSING','COMPLETED','DOWNLOADING','AVAILABLE','FAILED'));
  END IF;
END $$;

DROP INDEX IF EXISTS idx_ev_orders_active;
CREATE INDEX IF NOT EXISTS idx_ev_orders_active_v2
  ON eagleview_orders(last_checked_at) WHERE status IN ('SUBMITTED','PROCESSING');
CREATE INDEX IF NOT EXISTS idx_ev_orders_review
  ON eagleview_orders(updated_at) WHERE needs_review;

-- Report files saved for an order (the bytes live in S3; this row points at them).
CREATE TABLE IF NOT EXISTS eagleview_report_files (
  id           BIGSERIAL PRIMARY KEY,
  order_id     UUID NOT NULL REFERENCES eagleview_orders(id) ON DELETE CASCADE,
  report_id    VARCHAR(120) NOT NULL,
  file_kind    VARCHAR(24) NOT NULL,
  storage      VARCHAR(8) NOT NULL,
  storage_key  TEXT NOT NULL,
  filename     TEXT NOT NULL,
  content_type VARCHAR(120) NOT NULL,
  size_bytes   BIGINT NOT NULL,
  sha256       CHAR(64) NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (order_id, file_kind)
);
