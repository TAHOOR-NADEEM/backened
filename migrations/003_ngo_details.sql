-- 003_ngo_details.sql
-- Extra NGO sign-up details collected by the web portal (user decision: store them), plus
-- the registration certificate file and the approval timestamp.
-- New NGOs sign up as status 'pending_approval' and can log in while pending (user decision);
-- an admin approves them later (approved_at).
-- All columns are nullable / defaulted so NGOs created before this migration stay valid;
-- the sign-up validator makes the required ones mandatory for new NGOs.

ALTER TABLE ngo_profiles
  ADD COLUMN organization_type          VARCHAR(20)
    CHECK (organization_type IN ('NGO', 'SHELTER', 'LEGAL_AID', 'CRISIS_HELPLINE', 'OTHER')),
  ADD COLUMN year_established           SMALLINT CHECK (year_established BETWEEN 1900 AND 2100),
  ADD COLUMN contact_person_designation VARCHAR(100),
  ADD COLUMN helpline_number            VARCHAR(20),
  ADD COLUMN is_24x7                    BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN operating_hours            VARCHAR(100),
  ADD COLUMN languages                  TEXT[] NOT NULL DEFAULT '{}'
    CHECK (languages <@ ARRAY['URDU', 'ENGLISH', 'PUNJABI', 'SINDHI', 'PASHTO', 'BALOCHI', 'SARAIKI']::TEXT[]),
  ADD COLUMN services                   TEXT[] NOT NULL DEFAULT '{}'
    CHECK (services <@ ARRAY['LEGAL_AID', 'SHELTER', 'COUNSELLING', 'MEDICAL_SUPPORT', 'POLICE_LIAISON', 'FINANCIAL_AID']::TEXT[]),
  ADD COLUMN postal_code                VARCHAR(10),
  ADD COLUMN coverage_areas             VARCHAR(500),
  ADD COLUMN certificate_storage_key    VARCHAR(255),   -- file in services/storage, never served without auth
  ADD COLUMN certificate_mime           VARCHAR(50),
  ADD COLUMN certificate_size_bytes     BIGINT,
  ADD COLUMN terms_accepted_at          TIMESTAMPTZ,    -- all three sign-up consents given
  ADD COLUMN approved_at                TIMESTAMPTZ;    -- set when an admin approves the NGO

-- Admin review lists (phase 2) filter NGOs by account status.
CREATE INDEX accounts_role_status_idx ON accounts (role, status);
