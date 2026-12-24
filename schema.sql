-- ==============================================================================
-- PerFormic -- Complete Production Database Bootstrap Script (PostgreSQL 13+)
-- ==============================================================================
-- Matches migrations 0001_baseline.sql through 0009_email_otp.sql exactly.
-- Clean schema ONLY: no sample data, no legacy dropped columns, no passwords,
-- and no pg_dump/psql-only meta-commands (works in psql, pgAdmin, DBeaver,
-- Neon SQL Editor, Supabase SQL Editor, Render Postgres, and AWS RDS).
--
-- Usage (recommended, via psql):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f schema.sql
--
-- Or copy & paste the entire file into your database provider's SQL Editor.
--
-- After running this script:
--   1. Deploy performicserver and performicfrontend with your production env vars
--      (including Cloudflare R2 credentials for admin image uploads).
--   2. Start the server — pendingMigrations() will see 0001..0009 as applied.
--   3. Sign up once on the website (email/password or Google), then promote your
--      account to admin:
--        UPDATE users SET role = 'admin' WHERE lower(email) = 'you@example.com';
--   4. Sign in to /admin to add streams, courses, exams, universities, partners,
--      and upload images directly to Cloudflare R2.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- Enum types
-- ------------------------------------------------------------------------------
DO $$ BEGIN
    CREATE TYPE user_role AS ENUM ('user', 'admin', 'agent');
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- ------------------------------------------------------------------------------
-- Helper functions
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END $$;

-- Immutable slug helper used by the generated universities.city_slug column.
CREATE OR REPLACE FUNCTION immutable_slug(input text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT NULLIF(
        regexp_replace(
            regexp_replace(lower(coalesce(input, '')), '[^a-z0-9]+', '-', 'g'),
            '(^-+|-+$)', '', 'g'
        ), '');
$$;

-- ------------------------------------------------------------------------------
-- Migration registry (keeps `npm run migrate` and server boot check in sync)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS schema_migrations (
    version    TEXT PRIMARY KEY,
    filename   TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------------------------
-- Core catalogue tables
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS streams (
    id         SERIAL PRIMARY KEY,
    name       CHARACTER VARYING(100) NOT NULL UNIQUE,
    slug       CHARACTER VARYING(100) NOT NULL UNIQUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS universities (
    id                SERIAL PRIMARY KEY,
    name              CHARACTER VARYING(255) NOT NULL,
    slug              CHARACTER VARYING(255) NOT NULL UNIQUE,
    location          CHARACTER VARYING(255),
    image_url         TEXT,
    rating            NUMERIC(2, 1) DEFAULT 0.0,
    description       TEXT,
    details           JSONB,
    courses_and_fees  JSONB,
    placements        JSONB,
    facilities        TEXT[],
    admission_open    BOOLEAN DEFAULT FALSE,
    admission_year    INTEGER,
    created_at        TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    is_top_university BOOLEAN DEFAULT FALSE,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    city_slug         CHARACTER VARYING(120) GENERATED ALWAYS AS (
                          immutable_slug(split_part(coalesce(location, ''), ',', 1))
                      ) STORED,
    gallery_images    JSONB NOT NULL DEFAULT '[]'::jsonb,
    seo_title         VARCHAR(160),
    seo_description   VARCHAR(320),
    source_url        TEXT,
    verified_by       VARCHAR(120),
    verified_at       DATE,
    next_review_at    DATE,
    academic_year     VARCHAR(32),
    noindex           BOOLEAN NOT NULL DEFAULT FALSE,
    CONSTRAINT universities_rating_range CHECK (rating IS NULL OR (rating >= 0 AND rating <= 5)),
    CONSTRAINT universities_admission_year_range CHECK (admission_year IS NULL OR (admission_year BETWEEN 2000 AND 2100))
);

CREATE TABLE IF NOT EXISTS courses (
    id              SERIAL PRIMARY KEY,
    name            CHARACTER VARYING(100) NOT NULL,
    slug            CHARACTER VARYING(100) NOT NULL UNIQUE,
    description     TEXT,
    icon_name       CHARACTER VARYING(50),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    seo_title       VARCHAR(160),
    seo_description VARCHAR(320),
    source_url      TEXT,
    verified_by     VARCHAR(120),
    verified_at     DATE,
    next_review_at  DATE,
    academic_year   VARCHAR(32),
    noindex         BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS exams (
    id                 SERIAL PRIMARY KEY,
    name               CHARACTER VARYING(100) NOT NULL,
    slug               CHARACTER VARYING(100) NOT NULL UNIQUE,
    exam_date          CHARACTER VARYING(100),
    exam_level         CHARACTER VARYING(100),
    info               JSONB,
    application_form   JSONB,
    important_dates    JSONB,
    syllabus           JSONB,
    exam_pattern       JSONB,
    admit_card_details TEXT,
    result_details     TEXT,
    cutoff_details     TEXT,
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    seo_title          VARCHAR(160),
    seo_description    VARCHAR(320),
    source_url         TEXT,
    verified_by        VARCHAR(120),
    verified_at        DATE,
    next_review_at     DATE,
    academic_year      VARCHAR(32),
    noindex            BOOLEAN NOT NULL DEFAULT FALSE,
    icon_name          CHARACTER VARYING(60)
);

CREATE TABLE IF NOT EXISTS partners (
    id               SERIAL PRIMARY KEY,
    name             CHARACTER VARYING(100) NOT NULL,
    location         CHARACTER VARYING(100),
    featured_text    CHARACTER VARYING(255),
    logo_url         TEXT,
    link_stream_slug CHARACTER VARYING(100),
    link_city_slug   CHARACTER VARYING(100),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------------------------
-- Users, auth sessions, and OAuth handoff
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
    id                     SERIAL PRIMARY KEY,
    google_id              CHARACTER VARYING(255) UNIQUE,
    full_name              CHARACTER VARYING(100) NOT NULL,
    email                  CHARACTER VARYING(255) NOT NULL UNIQUE,
    password_hash          CHARACTER VARYING(255),
    role                   user_role NOT NULL DEFAULT 'user'::user_role,
    phone_number           CHARACTER VARYING(20),
    whatsapp_number        CHARACTER VARYING(20),
    state_hometown         CHARACTER VARYING(100),
    choice_of_stream       CHARACTER VARYING(100),
    choice_of_stream_other CHARACTER VARYING(100),
    entry_level            CHARACTER VARYING(100),
    entry_level_other      CHARACTER VARYING(100),
    how_heard              CHARACTER VARYING(100),
    how_heard_other        CHARACTER VARYING(100),
    referred_by            INTEGER REFERENCES users(id) ON DELETE SET NULL,
    referral_status        CHARACTER VARYING(50) DEFAULT 'Not Referred',
    created_at             TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    email_verified_at      TIMESTAMPTZ,
    CONSTRAINT users_referral_status_check CHECK (referral_status IN ('Not Referred', 'Referred', 'Converted')),
    CONSTRAINT users_phone_length_check CHECK (phone_number IS NULL OR char_length(phone_number) <= 20)
);

CREATE TABLE IF NOT EXISTS sessions (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash     TEXT NOT NULL UNIQUE,
    family_id      UUID NOT NULL,
    parent_id      UUID REFERENCES sessions(id) ON DELETE SET NULL,
    user_agent     TEXT,
    ip_address     INET,
    expires_at     TIMESTAMPTZ NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at   TIMESTAMPTZ,
    revoked_at     TIMESTAMPTZ,
    revoked_reason CHARACTER VARYING(60)
);

CREATE TABLE IF NOT EXISTS oauth_codes (
    code        CHARACTER VARYING(128) PRIMARY KEY,
    session_id  UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at  TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Codes for sign-up and password reset. A pending sign-up lives here until its code
-- is verified. No users row exists before that.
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

-- ------------------------------------------------------------------------------
-- Relationship / join tables and course offerings
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS university_streams (
    university_id INTEGER NOT NULL REFERENCES universities(id) ON DELETE CASCADE,
    stream_id     INTEGER NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (university_id, stream_id)
);

CREATE TABLE IF NOT EXISTS top_university_streams (
    university_id INTEGER NOT NULL REFERENCES universities(id) ON DELETE CASCADE,
    stream_id     INTEGER NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (university_id, stream_id),
    CONSTRAINT top_stream_requires_stream
        FOREIGN KEY (university_id, stream_id)
        REFERENCES university_streams(university_id, stream_id)
        ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS stream_courses (
    stream_id  INTEGER NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
    course_id  INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (stream_id, course_id)
);

CREATE TABLE IF NOT EXISTS university_course_offerings (
    id             SERIAL PRIMARY KEY,
    university_id  INTEGER NOT NULL REFERENCES universities(id) ON DELETE CASCADE,
    course_id      INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    fee_amount     NUMERIC(12, 2) CHECK (fee_amount IS NULL OR fee_amount >= 0),
    fee_currency   CHARACTER VARYING(8) NOT NULL DEFAULT 'INR',
    fee_display    CHARACTER VARYING(120),
    duration       CHARACTER VARYING(80),
    eligibility    TEXT,
    admission_year INTEGER,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (university_id, course_id)
);

-- ------------------------------------------------------------------------------
-- Applications, appointments, contact intake, referrals, and audit history
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS applications (
    id                       SERIAL PRIMARY KEY,
    user_id                  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    university_id            INTEGER NOT NULL REFERENCES universities(id) ON DELETE CASCADE,
    course_name              CHARACTER VARYING(255),
    status                   CHARACTER VARYING(50) NOT NULL DEFAULT 'Applied',
    applied_at               TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    course_offering_id       INTEGER REFERENCES university_course_offerings(id) ON DELETE SET NULL,
    university_name_snapshot CHARACTER VARYING(255),
    updated_by               INTEGER REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT applications_user_id_university_id_key UNIQUE (user_id, university_id),
    CONSTRAINT applications_status_check CHECK (status IN ('Applied', 'Called', 'Converted', 'Rejected'))
);

CREATE TABLE IF NOT EXISTS appointments (
    id               SERIAL PRIMARY KEY,
    user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    appointment_date TIMESTAMPTZ NOT NULL,
    notes            TEXT,
    status           CHARACTER VARYING(50) NOT NULL DEFAULT 'Booked',
    created_at       TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT appointments_status_check CHECK (status IN ('Booked', 'Called', 'Converted', 'Cancelled', 'Completed', 'No Show')),
    CONSTRAINT appointments_notes_length CHECK (notes IS NULL OR char_length(notes) <= 1000)
);

CREATE TABLE IF NOT EXISTS contact_messages (
    id         SERIAL PRIMARY KEY,
    name       CHARACTER VARYING(120) NOT NULL,
    email      CHARACTER VARYING(255) NOT NULL,
    phone      CHARACTER VARYING(30),
    message    TEXT NOT NULL,
    ip_address INET,
    user_agent TEXT,
    handled_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS application_status_history (
    id             SERIAL PRIMARY KEY,
    application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
    from_status    CHARACTER VARYING(50),
    to_status      CHARACTER VARYING(50) NOT NULL,
    changed_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    note           TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS appointment_status_history (
    id             SERIAL PRIMARY KEY,
    appointment_id INTEGER NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
    from_status    CHARACTER VARYING(50),
    to_status      CHARACTER VARYING(50) NOT NULL,
    changed_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    note           TEXT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agent_referrals (
    id              SERIAL PRIMARY KEY,
    agent_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    linked_user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
    student_name    CHARACTER VARYING(120) NOT NULL,
    email           CHARACTER VARYING(255) NOT NULL,
    phone_number    CHARACTER VARYING(30) NOT NULL,
    stream          CHARACTER VARYING(120),
    university_name CHARACTER VARYING(255),
    address         TEXT,
    referral_status CHARACTER VARYING(50) NOT NULL DEFAULT 'Referred'
        CHECK (referral_status IN ('Referred', 'Converted')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------------------------
-- Indexes
-- ------------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique ON users(lower(email));
CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referred_by);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_family_id ON sessions(family_id);
CREATE INDEX IF NOT EXISTS idx_sessions_active_expiry ON sessions(expires_at) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_oauth_codes_expires ON oauth_codes(expires_at);

CREATE INDEX IF NOT EXISTS idx_email_otps_request ON email_otps (request_token_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_otps_email ON email_otps (lower(email), purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_otps_created ON email_otps (created_at);

CREATE INDEX IF NOT EXISTS idx_universities_top_rating ON universities(is_top_university, rating DESC);
CREATE INDEX IF NOT EXISTS idx_universities_courses_and_fees ON universities USING gin (courses_and_fees);
CREATE INDEX IF NOT EXISTS idx_universities_city_slug ON universities(city_slug);

CREATE INDEX IF NOT EXISTS idx_courses_created_at ON courses(created_at);
CREATE INDEX IF NOT EXISTS idx_exams_created_at ON exams(created_at);

CREATE INDEX IF NOT EXISTS idx_university_streams_stream_id ON university_streams(stream_id);
CREATE INDEX IF NOT EXISTS idx_top_university_streams_stream_id ON top_university_streams(stream_id);
CREATE INDEX IF NOT EXISTS idx_stream_courses_course_id ON stream_courses(course_id);

CREATE INDEX IF NOT EXISTS idx_offerings_course_id ON university_course_offerings(course_id);
CREATE INDEX IF NOT EXISTS idx_offerings_university_id ON university_course_offerings(university_id);

CREATE INDEX IF NOT EXISTS idx_applications_university_id ON applications(university_id);
CREATE INDEX IF NOT EXISTS idx_applications_course_offering ON applications(course_offering_id);
CREATE INDEX IF NOT EXISTS idx_applications_status ON applications(status);

CREATE INDEX IF NOT EXISTS idx_appointments_user_id ON appointments(user_id);
CREATE INDEX IF NOT EXISTS idx_appointments_date ON appointments(appointment_date);
CREATE INDEX IF NOT EXISTS idx_appointments_status_date ON appointments(status, appointment_date);
CREATE UNIQUE INDEX IF NOT EXISTS appointments_unique_active_slot
    ON appointments(user_id, appointment_date)
    WHERE status = 'Booked';

CREATE INDEX IF NOT EXISTS idx_contact_messages_created_at ON contact_messages(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_application_history_application ON application_status_history(application_id);
CREATE INDEX IF NOT EXISTS idx_appointment_history_appointment ON appointment_status_history(appointment_id);

CREATE UNIQUE INDEX IF NOT EXISTS agent_referrals_email_lower_unique ON agent_referrals(lower(email));
CREATE INDEX IF NOT EXISTS idx_agent_referrals_agent_id ON agent_referrals(agent_id);
CREATE INDEX IF NOT EXISTS idx_agent_referrals_linked_user ON agent_referrals(linked_user_id);

-- ------------------------------------------------------------------------------
-- updated_at triggers
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'users',
        'universities',
        'courses',
        'exams',
        'partners',
        'streams',
        'applications',
        'appointments',
        'university_course_offerings',
        'agent_referrals'
    ]
    LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', tbl || '_set_updated_at', tbl);
        EXECUTE format(
            'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
            tbl || '_set_updated_at',
            tbl
        );
    END LOOP;
END $$;

-- ------------------------------------------------------------------------------
-- Record migrations as applied (0001..0009)
-- ------------------------------------------------------------------------------
INSERT INTO schema_migrations (version, filename) VALUES
    ('0001_baseline', '0001_baseline.sql'),
    ('0002_hardening', '0002_hardening.sql'),
    ('0003_deprecations', '0003_deprecations.sql'),
    ('0004_timestamps', '0004_timestamps.sql'),
    ('0005_university_gallery', '0005_university_gallery.sql'),
    ('0006_agent_referrals', '0006_agent_referrals.sql'),
    ('0007_seo_metadata', '0007_seo_metadata.sql'),
    ('0008_exam_icon', '0008_exam_icon.sql'),
    ('0009_email_otp', '0009_email_otp.sql')
ON CONFLICT (version) DO NOTHING;

COMMIT;

-- ==============================================================================
-- Optional post-setup SQL (run manually AFTER you sign up once on the website):
--
--   UPDATE users
--   SET role = 'admin'
--   WHERE lower(email) = 'your-real-admin-email@example.com';
--
-- Quick verification query:
--
--   SELECT table_name
--   FROM information_schema.tables
--   WHERE table_schema = 'public'
--   ORDER BY table_name;
-- ==============================================================================
