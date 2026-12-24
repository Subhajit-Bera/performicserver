-- 0009: verified email addresses, and the codes sent for sign-up and password reset.
-- A pending sign-up lives here until its code is verified. No users row exists before that.
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;

UPDATE users
SET email_verified_at = created_at
WHERE google_id IS NOT NULL AND email_verified_at IS NULL;

CREATE TABLE IF NOT EXISTS email_otps (
    id                    BIGSERIAL PRIMARY KEY,
    email                 CHARACTER VARYING(255) NOT NULL,
    purpose               CHARACTER VARYING(40) NOT NULL
                              CHECK (purpose IN ('signup', 'password_reset')),
    request_token_hash    TEXT NOT NULL,
    code_hash             TEXT NOT NULL,
    pending_full_name     CHARACTER VARYING(100),
    pending_password_hash CHARACTER VARYING(255),
    attempts              SMALLINT NOT NULL DEFAULT 0,
    max_attempts          SMALLINT NOT NULL DEFAULT 5,
    expires_at            TIMESTAMPTZ NOT NULL,
    consumed_at           TIMESTAMPTZ,
    ip_address            INET,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT email_otps_signup_has_pending CHECK (
        purpose <> 'signup'
        OR (pending_full_name IS NOT NULL AND pending_password_hash IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_email_otps_request
    ON email_otps (request_token_hash, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_email_otps_email
    ON email_otps (lower(email), purpose, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_email_otps_created
    ON email_otps (created_at);
