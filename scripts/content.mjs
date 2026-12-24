// Adds the launch content. In an existing record it changes only fields that are empty
// or still equal to the old sample value. Any other value is kept.
// Preview: npm run content
// Apply:   npm run content -- --apply
import { isDeepStrictEqual } from 'node:util';
import pool, { closePool } from '../config/db.mjs';
import { exams, sampleExamValues } from '../content/exams.mjs';
import { colleges } from '../content/colleges.mjs';

const JSON_FIELDS = new Set(['info', 'application_form', 'important_dates', 'syllabus', 'exam_pattern']);
const FIELDS = ['name', 'exam_date', 'exam_level', 'icon_name', 'seo_title', 'seo_description', ...JSON_FIELDS,
    'admit_card_details', 'result_details', 'cutoff_details'];

const isEmpty = value => value === null || value === undefined ||
    (typeof value === 'string' && !value.trim()) ||
    (typeof value === 'object' && !Object.keys(value).length);

const isSample = (slug, field, value) => {
    const sample = sampleExamValues[slug]?.[field];
    return sample !== undefined && isDeepStrictEqual(value, sample);
};

const encode = (field, value) => JSON_FIELDS.has(field) ? JSON.stringify(value) : value;

export async function addExams(client, log = () => {}) {
    for (const exam of exams) {
        const { rows: [current] } = await client.query('SELECT * FROM exams WHERE slug = $1 FOR UPDATE', [exam.slug]);
        const fields = FIELDS.filter(field => exam[field] !== undefined &&
            (!current || isEmpty(current[field]) || isSample(exam.slug, field, current[field])));
        if (!fields.length) continue;
        const values = fields.map(field => encode(field, exam[field]));
        if (current) {
            await client.query(
                `UPDATE exams SET ${fields.map((field, i) => `${field} = $${i + 2}`).join(', ')} WHERE slug = $1`,
                [exam.slug, ...values]);
            const filled = fields.filter(field => isEmpty(current[field]));
            if (filled.length) log(`exam ${exam.slug}: fill empty ${filled.join(', ')}`);
            for (const field of fields.filter(field => !filled.includes(field))) {
                log(`exam ${exam.slug}: replace sample ${field} ${JSON.stringify(current[field])}`);
            }
        } else {
            await client.query(
                `INSERT INTO exams (slug, ${fields.join(', ')}) VALUES (${['slug', ...fields].map((_, i) => `$${i + 1}`).join(', ')})`,
                [exam.slug, ...values]);
            log(`exam ${exam.slug}: add`);
        }
    }
}

export async function addColleges(client, log = () => {}) {
    const { rows: [stream] } = await client.query(
        `INSERT INTO streams (name, slug) VALUES ('Engineering', 'engineering')
         ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug RETURNING id`);
    await client.query(
        `INSERT INTO courses (name, slug, description, icon_name) VALUES ($1, 'btech-cse', $2, 'Cpu') ON CONFLICT (slug) DO NOTHING`,
        ['B.Tech Computer Science & Engineering', 'A four-year undergraduate degree in programming, computer systems, data and software engineering.']);
    const { rows: [course] } = await client.query(`SELECT id, name FROM courses WHERE slug = 'btech-cse'`);
    await client.query('INSERT INTO stream_courses (stream_id, course_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [stream.id, course.id]);

    for (const college of colleges) {
        // Ratings stay empty and applications stay closed until the owner sets them.
        const { rows: [added] } = await client.query(
            `INSERT INTO universities (name, slug, location, description, rating, details, facilities, courses_and_fees,
                admission_open, is_top_university, seo_title, seo_description)
             VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, FALSE, FALSE, $8, $9)
             ON CONFLICT (slug) DO NOTHING RETURNING id`,
            [college.name, college.slug, college.location, college.description, JSON.stringify(college.details), college.facilities,
                JSON.stringify([{ course: course.name, duration: '4 years', fees: college.fee_display }]),
                college.seo_title, college.seo_description]);
        if (!added) continue;
        await client.query('INSERT INTO university_streams (university_id, stream_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [added.id, stream.id]);
        await client.query(
            `INSERT INTO university_course_offerings (university_id, course_id, fee_amount, fee_display, duration, eligibility)
             VALUES ($1, $2, $3, $4, '4 years', $5) ON CONFLICT (university_id, course_id) DO NOTHING`,
            [added.id, course.id, college.fee_amount ?? null, college.fee_display, college.eligibility]);
        log(`college ${college.slug}: add`);
    }
}

export async function runContent({ apply = false, log = console.log } = {}) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await addExams(client, log);
        await addColleges(client, log);
        await client.query(apply ? 'COMMIT' : 'ROLLBACK');
        log(apply ? '[content] Saved.' : '[content] Preview only. Nothing was saved. Add --apply to save.');
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

if (process.argv[1]?.endsWith('content.mjs')) {
    runContent({ apply: process.argv.includes('--apply') })
        .catch(error => { console.error('[content] Failed:', error.message); process.exitCode = 1; })
        .finally(closePool);
}
