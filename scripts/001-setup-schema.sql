-- RoofPitch operational schema. Apply to the explicitly configured RoofPitch Aurora database.
-- Contractor profile data is stored in one row; homeowner measurement requests and
-- their contractor matches remain separate because they have independent lifecycles.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS contractors (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company            VARCHAR(160) NOT NULL,
  contact_name       VARCHAR(120) NOT NULL,
  email              VARCHAR(160) NOT NULL,
  phone              VARCHAR(40),
  service_area        VARCHAR(120),
  postal_prefix       VARCHAR(3),
  specialties         TEXT[] NOT NULL DEFAULT '{}',
  description         VARCHAR(1000),
  year_established    INTEGER,
  logo_url            TEXT,
  logo_key            TEXT,
  website             VARCHAR(500),
  onboarding          JSONB NOT NULL DEFAULT '{}'::jsonb,
  verified_business   BOOLEAN NOT NULL DEFAULT false,
  verified_iko        BOOLEAN NOT NULL DEFAULT false,
  verified_bp         BOOLEAN NOT NULL DEFAULT false,
  verified_insurance  BOOLEAN NOT NULL DEFAULT false,
  verified_wsib       BOOLEAN NOT NULL DEFAULT false,
  status              VARCHAR(12) NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Bring earlier versions of the contractor table forward without replacing data.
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
-- Supports the exact UPPER(LEFT(postal_prefix, 2)) metro-area filter used by matching.
CREATE INDEX IF NOT EXISTS idx_contractors_approved_area_match
  ON contractors (UPPER(LEFT(postal_prefix, 2)), UPPER(LEFT(postal_prefix, 3)), created_at DESC)
  WHERE status = 'approved';

CREATE TABLE IF NOT EXISTS measurement_requests (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  address         VARCHAR(255) NOT NULL,
  postal_code     VARCHAR(12) NOT NULL,
  product         VARCHAR(40) NOT NULL,
  color           VARCHAR(60),
  homeowner_email VARCHAR(160),
  status          VARCHAR(24) NOT NULL DEFAULT 'created'
                  CHECK (status IN ('created','measurement_ordered','measurement_ready','contractors_notified','failed')),
  job_id          VARCHAR(120),
  provider        VARCHAR(40),
  report_url      TEXT,
  materials_url   TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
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

-- Kept as a compatibility store for report files when S3 is not selected.
CREATE TABLE IF NOT EXISTS report_files (
  key          TEXT PRIMARY KEY,
  content_type VARCHAR(80) NOT NULL DEFAULT 'application/pdf',
  bytes        BYTEA NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
