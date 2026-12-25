/**
 * Database schema + seed, inlined as strings so they are always bundled into
 * the serverless function. (Reading .sql files from disk at runtime fails in
 * production because Next.js does not trace the /scripts folder into the
 * function output.)
 *
 * Every statement is idempotent (IF NOT EXISTS / ON CONFLICT), so the migration
 * endpoint is safe to run repeatedly.
 */

export const SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS contractors (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company       VARCHAR(160) NOT NULL,
  contact_name  VARCHAR(120) NOT NULL,
  email         VARCHAR(160) NOT NULL,
  phone         VARCHAR(40),
  service_area  VARCHAR(120),
  postal_prefix VARCHAR(3),
  specialties   TEXT[] NOT NULL DEFAULT '{}',
  description   VARCHAR(1000),
  year_established INTEGER,
  logo_url      TEXT,
  logo_key      TEXT,
  website       VARCHAR(500),
  onboarding    JSONB NOT NULL DEFAULT '{}'::jsonb,
  verified_business BOOLEAN NOT NULL DEFAULT false,
  verified_iko BOOLEAN NOT NULL DEFAULT false,
  verified_bp BOOLEAN NOT NULL DEFAULT false,
  verified_insurance BOOLEAN NOT NULL DEFAULT false,
  verified_wsib BOOLEAN NOT NULL DEFAULT false,
  status        VARCHAR(12) NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE contractors ADD COLUMN IF NOT EXISTS description VARCHAR(1000);
ALTER TABLE contractors ADD COLUMN IF NOT EXISTS year_established INTEGER;
ALTER TABLE contractors ADD COLUMN IF NOT EXISTS logo_url TEXT;
ALTER TABLE contractors ADD COLUMN IF NOT EXISTS logo_key TEXT;
ALTER TABLE contractors ADD COLUMN IF NOT EXISTS website VARCHAR(500);
ALTER TABLE contractors ADD COLUMN IF NOT EXISTS onboarding JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE contractors ADD COLUMN IF NOT EXISTS verified_business BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE contractors ADD COLUMN IF NOT EXISTS verified_iko BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE contractors ADD COLUMN IF NOT EXISTS verified_bp BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE contractors ADD COLUMN IF NOT EXISTS verified_insurance BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE contractors ADD COLUMN IF NOT EXISTS verified_wsib BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_contractors_status ON contractors(status);
CREATE INDEX IF NOT EXISTS idx_contractors_postal_prefix ON contractors(postal_prefix);
CREATE INDEX IF NOT EXISTS idx_contractors_approved_area
  ON contractors(postal_prefix) WHERE status = 'approved';
-- Matches the metro filter expression in DbContractorRepository.findNearest.
CREATE INDEX IF NOT EXISTS idx_contractors_approved_area_match
  ON contractors (UPPER(LEFT(postal_prefix, 2)), UPPER(LEFT(postal_prefix, 3)), created_at DESC)
  WHERE status = 'approved';

CREATE TABLE IF NOT EXISTS measurement_requests (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  address        VARCHAR(255) NOT NULL,
  postal_code    VARCHAR(12) NOT NULL,
  product        VARCHAR(40) NOT NULL,
  color          VARCHAR(60),
  homeowner_email VARCHAR(160),
  status         VARCHAR(24) NOT NULL DEFAULT 'created'
                 CHECK (status IN ('created','measurement_ordered','measurement_ready','contractors_notified','failed')),
  job_id         VARCHAR(120),
  provider       VARCHAR(40),
  report_url     TEXT,
  materials_url  TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_requests_job_id ON measurement_requests(job_id);
CREATE INDEX IF NOT EXISTS idx_requests_status ON measurement_requests(status);
CREATE INDEX IF NOT EXISTS idx_requests_created_at ON measurement_requests(created_at DESC);

CREATE TABLE IF NOT EXISTS request_contractors (
  request_id    UUID NOT NULL REFERENCES measurement_requests(id) ON DELETE CASCADE,
  contractor_id UUID NOT NULL REFERENCES contractors(id) ON DELETE CASCADE,
  notified_at   TIMESTAMPTZ,
  PRIMARY KEY (request_id, contractor_id)
);

CREATE INDEX IF NOT EXISTS idx_request_contractors_contractor ON request_contractors(contractor_id);

CREATE TABLE IF NOT EXISTS report_files (
  key          TEXT PRIMARY KEY,
  content_type VARCHAR(80) NOT NULL DEFAULT 'application/pdf',
  bytes        BYTEA NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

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

-- Order lifecycle upgrade (idempotent). Statuses become:
-- SUBMITTING, SUBMITTED, PROCESSING, COMPLETED, DOWNLOADING, AVAILABLE, FAILED.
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
`

/**
 * Demo contractors. postal_prefix is a real Canadian FSA (first 3 chars of a
 * postal code); matching is done on the metro "area key" (letter+digit), so
 * M5V/M5H = downtown Toronto, P3A = Greater Sudbury, L5B = Mississauga.
 *
 * Northern Peak (Sudbury) is seeded as approved so Sudbury postal codes return
 * a match immediately for testing. Unserved areas (e.g. Halifax B3H) correctly
 * return none.
 */
export const SEED_SQL = `
INSERT INTO contractors (company, contact_name, email, phone, service_area, postal_prefix, specialties, status)
SELECT * FROM (VALUES
  ('Summit Roofing Co.',    'Dave Nguyen',   'leads@summitroofing.example', '416-555-0110', 'Downtown Toronto',       'M5V', ARRAY['shingles','metal'],        'approved'),
  ('Maple Leaf Exteriors',  'Sarah Bianchi', 'quotes@mapleleaf.example',    '416-555-0134', 'Downtown Toronto',       'M5H', ARRAY['shingles','flat'],         'approved'),
  ('Northern Peak Roofers', 'Tom Reyes',     'hello@northernpeak.example',  '705-555-0177', 'Greater Sudbury',        'P3A', ARRAY['metal','shingles'],        'approved'),
  ('TrueLine Roofing',      'Priya Shah',    'office@trueline.example',     '905-555-0199', 'Mississauga, Oakville',  'L5B', ARRAY['shingles','flat','metal'], 'pending')
) AS seed(company, contact_name, email, phone, service_area, postal_prefix, specialties, status)
-- Only seed when the table is empty, so re-running migrate never duplicates.
WHERE NOT EXISTS (SELECT 1 FROM contractors);
`
