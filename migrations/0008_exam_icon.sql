-- 0008: allow admins to pick an icon for entrance exams (matches courses.icon_name).
ALTER TABLE exams
    ADD COLUMN IF NOT EXISTS icon_name CHARACTER VARYING(60);
