-- 004_email_otp.sql
-- Email OTP verification before sign-up (handoff "Cipher — Email OTP Verification", Dec 2026).
-- POST /auth/email-otp/send stores a code here, /verify checks it and issues a one-time
-- verification token, and A3 register records the token's jti so it works only once.
-- No change to accounts: is_verified already exists and A3 now sets it to TRUE.
-- Stale rows are removed by the daily otp-cleanup job (src/jobs/otpCleanup.js).

-- Pending codes: at most one live code per email + purpose
CREATE TABLE email_otps (
  email       VARCHAR(255) NOT NULL,          -- stored lower-cased
  purpose     VARCHAR(20)  NOT NULL DEFAULT 'signup',
  code_hash   CHAR(64)     NOT NULL,          -- HMAC-SHA256 hex, never the plain code
  attempts    SMALLINT     NOT NULL DEFAULT 0,
  sent_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ  NOT NULL,
  PRIMARY KEY (email, purpose)
);

-- Send log for the 5-per-hour-per-email limit
CREATE TABLE email_otp_sends (
  id          BIGSERIAL    PRIMARY KEY,
  email       VARCHAR(255) NOT NULL,
  sent_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX email_otp_sends_email_time ON email_otp_sends (email, sent_at);

-- Makes each verification token single-use
CREATE TABLE used_verification_tokens (
  jti         UUID         PRIMARY KEY,
  email       VARCHAR(255) NOT NULL,
  used_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);
