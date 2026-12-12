-- 0006: support external / unregistered student referrals submitted by agents.
CREATE TABLE IF NOT EXISTS agent_referrals (
    id SERIAL PRIMARY KEY,
    agent_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    linked_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    student_name CHARACTER VARYING(120) NOT NULL,
    email CHARACTER VARYING(255) NOT NULL,
    phone_number CHARACTER VARYING(30) NOT NULL,
    stream CHARACTER VARYING(120),
    university_name CHARACTER VARYING(255),
    address TEXT,
    referral_status CHARACTER VARYING(50) NOT NULL DEFAULT 'Referred'
        CHECK (referral_status IN ('Referred', 'Converted')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_referrals_email_lower_unique ON agent_referrals(lower(email));
CREATE INDEX IF NOT EXISTS idx_agent_referrals_agent_id ON agent_referrals(agent_id);
CREATE INDEX IF NOT EXISTS idx_agent_referrals_linked_user ON agent_referrals(linked_user_id);

DROP TRIGGER IF EXISTS agent_referrals_set_updated_at ON agent_referrals;
CREATE TRIGGER agent_referrals_set_updated_at
    BEFORE UPDATE ON agent_referrals
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
