import { after, before, describe, test } from 'node:test';
import { strict as assert } from 'node:assert';
import bcrypt from 'bcryptjs';
import pool from '../config/db.mjs';
import { runContent } from '../scripts/content.mjs';
import { cleanSamples } from '../scripts/remove-sample-data.mjs';
import { runSeed } from '../scripts/seed.mjs';
import { sampleExamValues } from '../content/exams.mjs';
import { examNeedsContent } from '../utils/seo.mjs';
import { resetDatabase, seedUser, teardown } from './helpers.mjs';

const quiet = () => {};
const exam = async slug => (await pool.query('SELECT * FROM exams WHERE slug = $1', [slug])).rows[0];
const count = async table => (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;

describe('launch content and sample clean-up', () => {
    before(resetDatabase);
    after(async () => {
        await resetDatabase();
        await teardown();
    });

    test('preview saves nothing', async () => {
        await runContent({ log: quiet });
        assert.equal(await count('exams'), 0);
        assert.equal(await count('universities'), 0);
    });

    test('replaces old sample values but keeps what an editor wrote', async () => {
        await pool.query(
            `INSERT INTO exams (name, slug, exam_date, exam_level, info, syllabus) VALUES
             ('NEET UG 2026', 'neet', 'May 3, 2026', 'National Level', $1, '{"Physics": ["Edited topic"]}'),
             ('CAT for MBA', 'cat', 'Edited date', 'National Level', '{"note": "Edited"}', NULL)`,
            [JSON.stringify({ mode: 'Pen and Paper (OMR)', conducting_body: 'National Testing Agency (NTA)', frequency: 'Once a year' })]);
        await runContent({ apply: true, log: quiet });

        const neet = await exam('neet');
        assert.equal(neet.name, 'NEET UG 2027');
        assert.equal(neet.exam_date, 'Not announced');
        assert.ok(neet.info.official_website);
        assert.deepEqual(neet.syllabus, { Physics: ['Edited topic'] });

        const cat = await exam('cat');
        assert.equal(cat.name, 'CAT for MBA');
        assert.equal(cat.exam_date, 'Edited date');
        assert.deepEqual(cat.info, { note: 'Edited' });
        assert.ok(cat.exam_pattern);
    });

    test('keeps an edited info object that still has the three sample keys', async () => {
        const { rows: before } = await pool.query('SELECT * FROM exams ORDER BY slug');
        try {
            for (const [slug, { info }] of Object.entries(sampleExamValues)) {
                for (const key of Object.keys(info)) {
                    const edited = { ...info, [key]: 'Edited by an admin' };
                    await pool.query('UPDATE exams SET info = $2 WHERE slug = $1', [slug, JSON.stringify(edited)]);
                    await runContent({ apply: true, log: quiet });
                    assert.deepEqual((await exam(slug)).info, edited, `${slug} ${key}`);
                }
            }
            await pool.query('UPDATE exams SET info = $1 WHERE slug = $2', [JSON.stringify(sampleExamValues.cat.info), 'cat']);
            const lines = [];
            await runContent({ log: line => lines.push(line) });
            assert.ok(lines.some(line => line.startsWith('exam cat: replace sample info') && line.includes('Indian Institute of Management')), 'preview shows the old value');
            assert.deepEqual((await exam('cat')).info, sampleExamValues.cat.info, 'preview saves nothing');
        } finally {
            for (const row of before) await pool.query('UPDATE exams SET info = $2 WHERE id = $1', [row.id, JSON.stringify(row.info)]);
        }
    });

    test('every exam is complete and fits its columns, and a second run changes nothing', async () => {
        const { rows } = await pool.query('SELECT * FROM exams');
        assert.equal(rows.length, 6);
        for (const row of rows) assert.equal(examNeedsContent(row), false, row.slug);

        await pool.query(`UPDATE universities SET description = 'Edited', rating = 4.1 WHERE slug = 'jadavpur-university'`);
        const lines = [];
        await runContent({ apply: true, log: line => lines.push(line) });
        assert.deepEqual(lines, ['[content] Saved.']);
        const { rows: [college] } = await pool.query(`SELECT description, rating, admission_open FROM universities WHERE slug = 'jadavpur-university'`);
        assert.equal(college.description, 'Edited');
        assert.equal(Number(college.rating), 4.1);
        assert.equal(college.admission_open, false);
    });

    test('clean-up removes only untouched sample values and the published password', async () => {
        await pool.query(`INSERT INTO partners (name, location, featured_text, logo_url, link_stream_slug) VALUES
            ($1, 'Bangalore, India', $2, $3, 'engineering'), ($1, 'Kolkata, India', $2, $3, 'engineering'), ($1, NULL, 'A real partnership', NULL, NULL)`,
        ['Amazon Web Services', 'Undergraduate deep learning fellowships & cloud credits',
            'https://images.unsplash.com/photo-1522071820081-009f0129c71c?w=120&auto=format&fit=crop&q=80']);
        const sample = await seedUser({ email: 'admin@performic.com', role: 'admin', fullName: 'Sample' });
        await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [await bcrypt.hash('Admin@12345', 4), sample.id]);
        const changed = await seedUser({ email: 'agent@performic.com', role: 'agent', fullName: 'Changed' });

        await pool.query(`INSERT INTO universities (name, slug, rating, placements) VALUES
            ('Sample', 'iit-bombay', 4.9, '{"highest_package": "Rs 1.68 Crore / year"}'),
            ('Edited', 'bits-pilani', 4.2, '{"highest_package": "Checked"}')`);

        await cleanSamples({ log: quiet });
        assert.equal(await count('partners'), 3);

        await cleanSamples({ apply: true, log: quiet });
        const { rows } = await pool.query('SELECT location FROM partners ORDER BY id');
        assert.deepEqual(rows, [{ location: 'Kolkata, India' }, { location: null }]);
        const { rows: campuses } = await pool.query(`SELECT rating, placements FROM universities WHERE slug IN ('iit-bombay', 'bits-pilani') ORDER BY slug`);
        assert.deepEqual(campuses, [{ rating: '4.2', placements: { highest_package: 'Checked' } }, { rating: null, placements: null }]);
        const hash = async id => (await pool.query('SELECT password_hash FROM users WHERE id = $1', [id])).rows[0].password_hash;
        assert.equal(await hash(sample.id), null);
        assert.ok(await hash(changed.id));
    });

    test('clean-up works field by field, and a second run changes nothing', async () => {
        const recruiters = ['Google', 'Microsoft', 'Qualcomm', 'Apple', 'Goldman Sachs'];
        const sample = { highest_package: 'Rs 1.68 Crore / year', average_package: 'Rs 21.8 Lakhs / year', top_recruiters: recruiters };
        const cases = [
            [sample, null],
            [{ ...sample, average_package: 'Confirmed 2026' }, { average_package: 'Confirmed 2026' }],
            [{ ...sample, top_recruiters: ['Confirmed'] }, { top_recruiters: ['Confirmed'] }],
            [{ ...sample, highest_package: 'Confirmed 2026' }, { highest_package: 'Confirmed 2026' }],
            [{ ...sample, source: 'https://example.org/report' }, { source: 'https://example.org/report' }],
            [{ highest_package: 'Confirmed', average_package: 'Confirmed' }, { highest_package: 'Confirmed', average_package: 'Confirmed' }],
        ];
        const read = async () => (await pool.query(`SELECT rating, placements, updated_at FROM universities WHERE slug = 'iit-bombay'`)).rows[0];
        for (const [stored, expected] of cases) {
            await pool.query(`UPDATE universities SET rating = 4.6, placements = $1 WHERE slug = 'iit-bombay'`, [JSON.stringify(stored)]);
            const lines = [];
            await cleanSamples({ log: line => lines.push(line) });
            assert.deepEqual((await read()).placements, stored, 'preview changes nothing');
            const removed = Object.keys(stored).filter(key => !(key in (expected ?? {})));
            for (const key of removed) assert.ok(lines.some(line => line.includes(`remove the sample ${key} `)), `preview names ${key}`);

            await cleanSamples({ apply: true, log: quiet });
            const saved = await read();
            assert.deepEqual(saved.placements, expected);
            assert.equal(saved.rating, '4.6');
            await cleanSamples({ apply: true, log: quiet });
            assert.deepEqual(await read(), saved);
        }
    });

    test('sample seed refuses to run in production', async () => {
        const previous = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        try {
            await assert.rejects(runSeed(), /disabled in production/);
        } finally {
            process.env.NODE_ENV = previous;
        }
    });
});
