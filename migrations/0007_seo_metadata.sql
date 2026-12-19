-- 0007: add SEO & editorial review metadata columns to public catalogue tables,
-- and guarantee updated_at exists so sitemap lastModified reflects real edits.
DO $$
DECLARE
    target TEXT;
BEGIN
    FOREACH target IN ARRAY ARRAY['universities', 'courses', 'exams']
    LOOP
        IF to_regclass('public.' || target) IS NULL THEN
            CONTINUE;
        END IF;

        IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = target AND column_name = 'updated_at'
        ) THEN
            EXECUTE format('ALTER TABLE %I ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now()', target);
        END IF;

        EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS seo_title VARCHAR(160)', target);
        EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS seo_description VARCHAR(320)', target);
        EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS source_url TEXT', target);
        EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS verified_by VARCHAR(120)', target);
        EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS verified_at DATE', target);
        EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS next_review_at DATE', target);
        EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS academic_year VARCHAR(32)', target);
        EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS noindex BOOLEAN NOT NULL DEFAULT FALSE', target);

        EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', target || '_set_updated_at', target);
        EXECUTE format(
            'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
            target || '_set_updated_at',
            target
        );
    END LOOP;
END $$;
