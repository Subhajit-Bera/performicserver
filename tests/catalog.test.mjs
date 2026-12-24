import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';

import app from '../app.mjs';
import pool from '../config/db.mjs';
import {
    resetDatabase, teardown, seedUser, seedUniversity, seedCourse, seedStream,
    linkUniversityStream, TEST_PASSWORD,
} from './helpers.mjs';

const login = async (email) => {
    const res = await request(app).post('/api/auth/login').send({ email, password: TEST_PASSWORD });
    assert.equal(res.status, 200);
    return res.body.accessToken;
};

describe('public catalog and admin CRUD', () => {
    let adminToken;
    let stream;
    let course;
    let topUniversity;

    before(async () => {
        await resetDatabase();
        const admin = await seedUser({ email: 'admin@performic.test', role: 'admin', fullName: 'Admin One' });
        adminToken = await login('admin@performic.test');

        stream = await seedStream({ name: 'Engineering' });
        course = await seedCourse({ name: 'B.Tech Computer Science' });

        await seedUniversity({ name: 'Alpha Institute', location: 'Bengaluru, Karnataka', rating: 4.8 });
        topUniversity = await seedUniversity({
            name: 'Beta Institute', location: 'Pune, Maharashtra', rating: 4.1, isTop: true,
        });
        await linkUniversityStream(topUniversity.id, stream.id, { top: true });
        await pool.query(
            `INSERT INTO university_course_offerings (university_id, course_id, fee_amount, fee_display)
             VALUES ($1, $2, 150000, '₹1.5L / year')`,
            [topUniversity.id, course.id]
        );
        await pool.query(
            'INSERT INTO stream_courses (stream_id, course_id) VALUES ($1, $2)',
            [stream.id, course.id]
        );
        await pool.query(
            `INSERT INTO exams (name, slug, exam_date, exam_level, info)
             VALUES ('Joint Entrance Test', 'joint-entrance-test', '2026-04-10', 'National', $1)`,
            [JSON.stringify({ summary: 'Seeded exam' })]
        );
        await pool.query(
            `INSERT INTO partners (name, location, featured_text, logo_url, link_stream_slug, link_city_slug)
             VALUES ('Career Partner', 'Mumbai', 'Featured', 'https://example.com/logo.png', 'engineering', 'pune')`
        );
    });
    after(teardown);

    test('GET /api/universities returns an array with aggregated streams and city_slug', async () => {
        const res = await request(app).get('/api/universities');
        assert.equal(res.status, 200);
        assert.ok(Array.isArray(res.body));
        const beta = res.body.find((u) => u.name === 'Beta Institute');
        assert.deepEqual(beta.streams, ['Engineering']);
        assert.deepEqual(beta.stream_slugs, ['engineering']);
        assert.equal(beta.city_slug, 'pune');
    });

    test('university filters narrow the result set server-side', async () => {
        const byCity = await request(app).get('/api/universities?city=pune');
        assert.equal(byCity.status, 200);
        assert.deepEqual(byCity.body.map((u) => u.name), ['Beta Institute']);

        const byStream = await request(app).get('/api/universities?stream=engineering');
        assert.deepEqual(byStream.body.map((u) => u.name), ['Beta Institute']);

        const top = await request(app).get('/api/universities?filter=top');
        assert.deepEqual(top.body.map((u) => u.name), ['Beta Institute']);

        const search = await request(app).get('/api/universities?search=alpha');
        assert.deepEqual(search.body.map((u) => u.name), ['Alpha Institute']);

        const none = await request(app).get('/api/universities?city=nowhere');
        assert.deepEqual(none.body, []);

        const paged = await request(app).get('/api/universities?paginated=true&page=1&limit=1');
        assert.equal(paged.status, 200);
        assert.equal(paged.body.data.length, 1);
        assert.equal(paged.body.meta.total, 2);
        assert.equal(paged.body.meta.totalPages, 2);
        assert.equal(paged.body.meta.hasNext, true);
    });

    test('invalid university filter values are rejected', async () => {
        const res = await request(app).get('/api/universities?filter=bogus');
        assert.equal(res.status, 400);
    });

    test('top-by-stream groups universities under their stream', async () => {
        const res = await request(app).get('/api/universities/top-by-stream');
        assert.equal(res.status, 200);
        assert.equal(res.body.length, 1);
        assert.equal(res.body[0].stream_slug, 'engineering');
        assert.equal(res.body[0].universities.length, 1);
    });

    test('university by slug returns offerings, unknown slug returns 404', async () => {
        const found = await request(app).get(`/api/universities/${topUniversity.slug}`);
        assert.equal(found.status, 200);
        assert.equal(found.body.offerings.length, 1);
        assert.equal(found.body.offerings[0].course_name, 'B.Tech Computer Science');

        const missing = await request(app).get('/api/universities/no-such-university');
        assert.equal(missing.status, 404);
    });

    test('course by slug resolves universities through the offerings table', async () => {
        const res = await request(app).get(`/api/courses/${course.slug}`);
        assert.equal(res.status, 200);
        assert.equal(res.body.course.id, course.id);
        assert.deepEqual(res.body.streams.map((s) => s.slug), ['engineering']);
        assert.equal(res.body.universities.length, 1);
        assert.equal(res.body.universities[0].name, 'Beta Institute');
        assert.equal(Number(res.body.universities[0].fee_amount), 150000);
    });

    test('exams, streams and partners endpoints stay public and cached', async () => {
        const exams = await request(app).get('/api/exams');
        assert.equal(exams.status, 200);
        assert.equal(exams.body.length, 1);
        // A record without a syllabus and pattern is held back from search.
        assert.equal(exams.body[0].has_placeholder, true);
        assert.ok(!Object.hasOwn(exams.body[0], 'syllabus'));
        assert.match(exams.headers['cache-control'], /max-age/);

        const exam = await request(app).get('/api/exams/joint-entrance-test');
        assert.equal(exam.status, 200);
        assert.equal(exam.body.name, 'Joint Entrance Test');

        const missingExam = await request(app).get('/api/exams/nope');
        assert.equal(missingExam.status, 404);

        const streams = await request(app).get('/api/streams');
        assert.equal(streams.status, 200);
        assert.deepEqual(streams.body[0].course_ids, [course.id]);

        const partners = await request(app).get('/api/partners');
        assert.equal(partners.status, 200);
        assert.equal(partners.body.length, 1);
    });

    test('contact submissions are stored and rate-limited by design', async () => {
        const res = await request(app)
            .post('/api/contact')
            .send({ name: 'Visitor', email: 'visitor@example.com', message: 'Please call me back' });
        assert.equal(res.status, 201);

        const rows = await pool.query('SELECT name, email, message FROM contact_messages');
        assert.equal(rows.rows.length, 1);
        assert.equal(rows.rows[0].email, 'visitor@example.com');

        const invalid = await request(app).post('/api/contact').send({ name: 'X', email: 'nope', message: '' });
        assert.equal(invalid.status, 400);
    });

    test('admin can create, read, update and delete a university', async () => {
        const created = await request(app)
            .post('/api/admin/universities')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                name: 'Gamma Institute',
                location: 'Jaipur, Rajasthan',
                rating: 3.9,
                admission_open: true,
                admission_year: 2026,
                stream_ids: [stream.id],
                is_top_university: true,
                top_stream_ids: [stream.id],
                gallery_images: [
                    { url: 'https://example.com/campus-1.jpg', caption: 'Main Building' },
                    { url: 'https://example.com/campus-2.jpg', caption: 'Library' },
                ],
                offerings: [{ course_id: course.id, fee_amount: 90000, duration: '4 years' }],
            });
        assert.equal(created.status, 201);
        const id = created.body.id;

        const read = await request(app)
            .get(`/api/admin/universities/${id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(read.status, 200);
        assert.deepEqual(read.body.stream_ids, [stream.id]);
        assert.deepEqual(read.body.top_stream_ids, [stream.id]);
        assert.equal(read.body.offerings.length, 1);
        assert.equal(read.body.gallery_images.length, 2);

        const updated = await request(app)
            .put(`/api/admin/universities/${id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ ...read.body, name: 'Gamma Institute Renamed', rating: 4.4, stream_ids: [stream.id] });
        assert.equal(updated.status, 200);
        assert.equal(updated.body.name, 'Gamma Institute Renamed');

        const list = await request(app)
            .get('/api/admin/universities?search=Gamma')
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(list.status, 200);
        assert.equal(list.body.meta.total, 1);
        assert.equal(list.body.data[0].stream_name, 'Engineering');

        const removed = await request(app)
            .delete(`/api/admin/universities/${id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(removed.status, 204);
    });

    test('duplicate university names surface as a 409 conflict', async () => {
        const res = await request(app)
            .post('/api/admin/universities')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'Alpha Institute', location: 'Bengaluru, Karnataka' });
        assert.equal(res.status, 409);
    });

    test('admin exam CRUD validates payloads and reports 404s', async () => {
        const created = await request(app)
            .post('/api/admin/exams')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                name: 'New Entrance Exam',
                icon_name: 'Atom',
                exam_level: 'State',
                info: { conducting_body: 'State CET Cell' },
                important_dates: { registration: '2026-01-05' },
                admit_card_details: 'Download from official portal',
            });
        assert.equal(created.status, 201);
        assert.equal(created.body.icon_name, 'Atom');
        assert.deepEqual(created.body.info, { conducting_body: 'State CET Cell' });
        assert.deepEqual(created.body.important_dates, { registration: '2026-01-05' });
        assert.equal(created.body.admit_card_details, 'Download from official portal');

        const invalid = await request(app)
            .post('/api/admin/exams')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'x' });
        assert.equal(invalid.status, 400);

        const missing = await request(app)
            .get('/api/admin/exams/999999')
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(missing.status, 404);

        const removed = await request(app)
            .delete(`/api/admin/exams/${created.body.id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(removed.status, 204);

        const removedAgain = await request(app)
            .delete(`/api/admin/exams/${created.body.id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(removedAgain.status, 404);
    });

    test('admin stream CRUD guards course links', async () => {
        const created = await request(app)
            .post('/api/admin/streams')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'Design' });
        assert.equal(created.status, 201);

        const badLink = await request(app)
            .put(`/api/admin/streams/${created.body.id}/courses`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ course_ids: [999999] });
        assert.equal(badLink.status, 400);

        const goodLink = await request(app)
            .put(`/api/admin/streams/${created.body.id}/courses`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ course_ids: [course.id] });
        assert.equal(goodLink.status, 200);

        const byStreams = await request(app)
            .get(`/api/admin/courses-by-streams?stream_ids=${created.body.id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(byStreams.status, 200);
        assert.deepEqual(byStreams.body.map((c) => c.id), [course.id]);

        const removed = await request(app)
            .delete(`/api/admin/streams/${created.body.id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(removed.status, 204);
    });

    test('admin partner CRUD validates urls and reports missing rows', async () => {
        const invalid = await request(app)
            .post('/api/admin/partners')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'Bad Partner', logo_url: 'ftp://nope' });
        assert.equal(invalid.status, 400);

        const created = await request(app)
            .post('/api/admin/partners')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'Good Partner', logo_url: 'https://example.com/good.png' });
        assert.equal(created.status, 201);

        const missing = await request(app)
            .put('/api/admin/partners/999999')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'Ghost' });
        assert.equal(missing.status, 404);

        const removed = await request(app)
            .delete(`/api/admin/partners/${created.body.id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(removed.status, 204);
    });

    test('admin course list is paginated', async () => {
        const res = await request(app)
            .get('/api/admin/courses?page=1&limit=1')
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(res.status, 200);
        assert.equal(res.body.data.length, 1);
        assert.equal(res.body.meta.total, 1);
        assert.equal(res.body.meta.totalPages, 1);
    });

    test('pagination limit is capped at 100', async () => {
        const res = await request(app)
            .get('/api/admin/users?limit=1000')
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(res.status, 200);
        assert.equal(res.body.meta.limit, 100);
    });

    test('course stream links are written on create and replaced on update', async () => {
        const stream = await request(app)
            .post('/api/admin/streams')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'Marine Biology' });
        assert.equal(stream.status, 201);

        const created = await request(app)
            .post('/api/admin/courses')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'Aquaculture', description: 'Fish farming', icon_name: 'Fish', stream_ids: [stream.body.id] });
        assert.equal(created.status, 201);

        const loaded = await request(app)
            .get(`/api/admin/courses/${created.body.id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(loaded.status, 200);
        assert.deepEqual(loaded.body.stream_ids, [stream.body.id]);

        const cleared = await request(app)
            .put(`/api/admin/courses/${created.body.id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'Aquaculture', stream_ids: [] });
        assert.equal(cleared.status, 200);

        const reloaded = await request(app)
            .get(`/api/admin/courses/${created.body.id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        assert.deepEqual(reloaded.body.stream_ids, []);
    });

    test('streams and admin exams/courses support search queries', async () => {
        const streamMatch = await request(app).get('/api/streams?search=marine');
        assert.equal(streamMatch.status, 200);
        assert.deepEqual(streamMatch.body.map((s) => s.name), ['Marine Biology']);

        const examByLevel = await request(app)
            .get('/api/admin/exams?search=National')
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(examByLevel.status, 200);
        assert.ok(examByLevel.body.data.some((e) => e.name === 'Joint Entrance Test'));

        const courseBySlug = await request(app)
            .get('/api/admin/courses?search=aquaculture')
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(courseBySlug.status, 200);
        assert.ok(courseBySlug.body.data.some((c) => c.name === 'Aquaculture'));
    });

    test('university state filter matches tracked states and "others"', async () => {
        await seedUniversity({ name: 'Gamma Campus', location: 'Ahmedabad, Gujarat', rating: 4.5 });

        const byKarnataka = await request(app).get('/api/universities?state=Karnataka');
        assert.equal(byKarnataka.status, 200);
        assert.deepEqual(byKarnataka.body.map((u) => u.name), ['Alpha Institute']);

        const byOthers = await request(app).get('/api/universities?state=others');
        assert.equal(byOthers.status, 200);
        assert.deepEqual(byOthers.body.map((u) => u.name), ['Gamma Campus']);
    });

    test('exam test content blocks readiness even with complete review fields', async () => {
        const result = await pool.query(
            `INSERT INTO exams (name, slug, exam_date, exam_level, info, syllabus)
             VALUES ('Draft', 'draft-exam', '2026-04-10', 'National', '{}', $1) RETURNING id`,
            [JSON.stringify({ topics: ['Test', 'test', 'Test', 'Test'] })]);
        const id = result.rows[0].id;
        const update = await request(app).put('/api/admin/seo/exams/' + id)
            .set('Authorization', 'Bearer ' + adminToken)
            .send({ seo_title: 'Draft exam', seo_description: 'An exam', verified_at: '2024-01-01',
                source_url: 'https://exam.example.edu', verified_by: 'Editor', academic_year: '2026',
                next_review_at: '2099-01-01' });
        assert.equal(update.status, 200);
        assert.equal(update.body.flags.unverified, false);
        assert.equal(update.body.flags.placeholder, true);
        assert.equal(update.body.flags.ready, false);
        const list = await request(app).get('/api/exams');
        assert.equal(list.body.find(row => row.id === id).has_placeholder, true);
    });

    test('admin SEO endpoint lists records, validates updates, and reflects in public catalog', async () => {
        const list = await request(app)
            .get('/api/admin/seo?section=universities')
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(list.status, 200);
        assert.ok(list.body.summary.total >= 1);
        const target = list.body.data.find((u) => u.name === 'Beta Institute');
        assert.ok(target);

        const badUrl = await request(app)
            .put(`/api/admin/seo/universities/${target.id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ source_url: 'http://insecure.example.com/page' });
        assert.equal(badUrl.status, 400);

        const badSection = await request(app)
            .put(`/api/admin/seo/partners/${target.id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ seo_title: 'Invalid section' });
        assert.equal(badSection.status, 400);

        const put = body => request(app).put('/api/admin/seo/universities/' + target.id)
            .set('Authorization', 'Bearer ' + adminToken).send(body);
        for (const invalid of [{}, { noindex: 'false' }, { verified_at: '2026-02-30' },
            { verified_at: '9999-01-01' }, { source_url: 'https://editor:pass@example.edu/' }]) {
            assert.equal((await put(invalid)).status, 400);
        }
        const updated = await request(app)
            .put(`/api/admin/seo/universities/${target.id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                seo_title: 'Beta Institute Pune – Engineering Fees & Admissions',
                seo_description: 'Compare courses, verified tuition fees, and admission timelines at Beta Institute Pune.',
                source_url: 'https://beta.example.edu/admissions/2026',
                verified_by: 'Editorial Lead',
                verified_at: '2024-02-29',
                next_review_at: '2099-06-01',
                academic_year: '2026-27',
                noindex: false,
            });
        assert.equal(updated.status, 200);
        assert.equal(updated.body.flags.ready, true);

        const pub = await request(app).get(`/api/universities/${target.slug}`);
        assert.equal(pub.status, 200);
        assert.equal(pub.body.seo_title, 'Beta Institute Pune – Engineering Fees & Admissions');
        assert.ok(pub.body.updated_at);
        assert.equal(pub.body.verified_by, 'Editorial Lead');
        assert.equal(pub.body.noindex, false);
        assert.equal(pub.body.verified_at, '2024-02-29');
        assert.equal(pub.body.next_review_at, '2099-06-01');
        assert.equal(updated.body.verified_at, pub.body.verified_at);
        assert.equal((await put({ next_review_at: '2024-02-28' })).status, 400);
        assert.equal((await put({ noindex: true })).body.flags.ready, false);
        const partial = await put({ seo_title: 'Updated title' });
        assert.equal(partial.body.noindex, true);
        assert.equal(partial.body.source_url, pub.body.source_url);
        assert.equal((await put({ noindex: false, next_review_at: '' })).body.flags.unverified, true);
        assert.equal((await put({ next_review_at: '2099-06-01' })).body.flags.ready, true);

        const readyList = await request(app)
            .get('/api/admin/seo?status=ready&search=beta')
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(readyList.status, 200);
        assert.equal(readyList.body.data.length, 1);

        const unauth = await request(app).get('/api/admin/seo');
        assert.equal(unauth.status, 401);
    });
});
