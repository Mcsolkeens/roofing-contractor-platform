-- EagleView order tracking + background job queue.
-- Idempotent: safe to run repeatedly. Mirrored in lib/migrate-sql.ts (SCHEMA_SQL).

-- One row per EagleView order. ref_id is OUR reference (sent to EagleView as the
-- report ReferenceID and echoed back on webhooks as RefId); report_id is EagleView's.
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
  status                  VARCHAR(16) NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending','submitted','processing','completed','delivered','failed')),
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
CREATE INDEX IF NOT EXISTS idx_ev_orders_active
  ON eagleview_orders(last_checked_at) WHERE status IN ('submitted','processing');

-- Audit log of every status notification. dedupe_key makes webhook replays harmless.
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

-- Postgres-backed work queue. Workers claim rows with FOR UPDATE SKIP LOCKED.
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
