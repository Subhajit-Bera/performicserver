-- 0005: add structured campus gallery images array to universities.
ALTER TABLE universities
    ADD COLUMN IF NOT EXISTS gallery_images JSONB NOT NULL DEFAULT '[]'::jsonb;
