-- 002_performance_indexes.sql
-- Indexes only: no column, type or constraint changes to the section 8 schema.
-- Added in the final review after EXPLAIN showed these lookups walking whole tables.

-- C11 / C12 / B1: recipients of a page of alerts (WHERE alert_id = ANY(..) ORDER BY id).
CREATE INDEX alert_recipients_alert_idx ON alert_recipients (alert_id, id);

-- C11 / C12 / B1: the SOS evidence linked to an alert.
CREATE INDEX evidence_alert_idx ON evidence (alert_id) WHERE alert_id IS NOT NULL;

-- POST /webhooks/sms-status: find the recipient by the provider's message id.
CREATE INDEX alert_recipients_provider_msg_idx ON alert_recipients (provider_msg_id)
  WHERE provider_msg_id IS NOT NULL;

-- A6 password reset ("revoke all refresh tokens of the account") and W6 previous login.
CREATE INDEX refresh_tokens_account_idx ON refresh_tokens (account_id);

-- A4: invalidate older unused reset tokens of the account.
CREATE INDEX password_reset_tokens_account_idx ON password_reset_tokens (account_id)
  WHERE used_at IS NULL;
