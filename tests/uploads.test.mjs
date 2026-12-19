import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import sharp from 'sharp';

import app from '../app.mjs';
import { setStorageClientForTests } from '../services/storageService.mjs';
import { resetDatabase, teardown, seedUser, TEST_PASSWORD } from './helpers.mjs';

const PUBLIC_BASE = 'https://assets.performic.in';

const login = async (email) => {
    const res = await request(app).post('/api/auth/login').send({ email, password: TEST_PASSWORD });
    assert.equal(res.status, 200);
    return res.body.accessToken;
};

const makePngBuffer = (width, height, color = { r: 11, g: 65, b: 122, alpha: 0.7 }) =>
    sharp({ create: { width, height, channels: 4, background: color } }).png().toBuffer();

const makeJpegBuffer = (width, height) =>
    sharp({ create: { width, height, channels: 3, background: { r: 20, g: 80, b: 140 } } }).jpeg().toBuffer();

describe('admin Cloudflare R2 uploads and orphan cleanup', () => {
    let adminToken;
    let userToken;
    const sentCommands = [];
    let deleteBehavior = 'ok';

    before(async () => {
        process.env.R2_PUBLIC_BASE_URL = PUBLIC_BASE;
        process.env.R2_BUCKET_NAME = 'performic-test-bucket';

        setStorageClientForTests({
            async send(command) {
                sentCommands.push(command);
                if (command.constructor?.name === 'DeleteObjectCommand' && deleteBehavior === 'missing') {
                    const err = new Error('NoSuchKey');
                    err.name = 'NoSuchKey';
                    throw err;
                }
                return {};
            },
        });

        await resetDatabase();
        await seedUser({ email: 'admin-upload@performic.test', role: 'admin', fullName: 'Upload Admin' });
        await seedUser({ email: 'student-upload@performic.test', role: 'user', fullName: 'Regular Student' });
        adminToken = await login('admin-upload@performic.test');
        userToken = await login('student-upload@performic.test');
    });

    beforeEach(() => {
        sentCommands.length = 0;
        deleteBehavior = 'ok';
    });

    after(async () => {
        setStorageClientForTests(null);
        await teardown();
    });

    test('rejects unauthenticated and non-admin callers on upload and delete', async () => {
        const png = await makePngBuffer(64, 64);

        const unauth = await request(app).post('/api/admin/uploads').field('category', 'partner-logo').attach('file', png, 'logo.png');
        assert.equal(unauth.status, 401);

        const forbidden = await request(app)
            .post('/api/admin/uploads')
            .set('Authorization', `Bearer ${userToken}`)
            .field('category', 'partner-logo')
            .attach('file', png, 'logo.png');
        assert.equal(forbidden.status, 403);

        const forbiddenDel = await request(app)
            .delete('/api/admin/uploads')
            .set('Authorization', `Bearer ${userToken}`)
            .send({ url: `${PUBLIC_BASE}/partners/logos/00000000-0000-0000-0000-000000000001.webp` });
        assert.equal(forbiddenDel.status, 403);
    });

    test('rejects invalid category, raw SVG, spoofed non-image, and oversized files', async () => {
        const png = await makePngBuffer(64, 64);

        const badCat = await request(app)
            .post('/api/admin/uploads')
            .set('Authorization', `Bearer ${adminToken}`)
            .field('category', '../secrets')
            .attach('file', png, 'logo.png');
        assert.equal(badCat.status, 400);

        const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
        const badSvg = await request(app)
            .post('/api/admin/uploads')
            .set('Authorization', `Bearer ${adminToken}`)
            .field('category', 'partner-logo')
            .attach('file', svg, { filename: 'spoof.png', contentType: 'image/png' });
        assert.equal(badSvg.status, 400);

        const garbage = Buffer.from('not really an image file at all');
        const badBytes = await request(app)
            .post('/api/admin/uploads')
            .set('Authorization', `Bearer ${adminToken}`)
            .field('category', 'university-cover')
            .attach('file', garbage, { filename: 'fake.jpg', contentType: 'image/jpeg' });
        assert.equal(badBytes.status, 400);

        const tooLargeLogo = Buffer.alloc(2 * 1024 * 1024 + 10, 1);
        const oversizedLogo = await request(app)
            .post('/api/admin/uploads')
            .set('Authorization', `Bearer ${adminToken}`)
            .field('category', 'partner-logo')
            .attach('file', tooLargeLogo, { filename: 'huge.png', contentType: 'image/png' });
        assert.equal(oversizedLogo.status, 413);

        const tooLargeCover = Buffer.alloc(5 * 1024 * 1024 + 10, 1);
        const oversizedCover = await request(app)
            .post('/api/admin/uploads')
            .set('Authorization', `Bearer ${adminToken}`)
            .field('category', 'university-cover')
            .attach('file', tooLargeCover, { filename: 'huge.jpg', contentType: 'image/jpeg' });
        assert.equal(oversizedCover.status, 413);

        assert.equal(sentCommands.length, 0);
    });

    test('converts JPEG cover to <=1600px WebP and PNG logo to <=512x512 WebP with immutable cache header', async () => {
        const jpeg = await makeJpegBuffer(2200, 1100);
        const coverRes = await request(app)
            .post('/api/admin/uploads')
            .set('Authorization', `Bearer ${adminToken}`)
            .field('category', 'university-cover')
            .attach('file', jpeg, 'campus.jpg');

        assert.equal(coverRes.status, 201);
        assert.match(coverRes.body.key, /^universities\/covers\/[0-9a-f-]{36}\.webp$/);
        assert.equal(coverRes.body.url, `${PUBLIC_BASE}/${coverRes.body.key}`);
        assert.equal(coverRes.body.width, 1600);
        assert.ok(coverRes.body.size > 0);

        const putCover = sentCommands[0].input;
        assert.equal(putCover.ContentType, 'image/webp');
        assert.equal(putCover.CacheControl, 'public, max-age=31536000, immutable');
        assert.equal(putCover.Bucket, 'performic-test-bucket');

        const png = await makePngBuffer(1024, 512);
        const logoRes = await request(app)
            .post('/api/admin/uploads')
            .set('Authorization', `Bearer ${adminToken}`)
            .field('category', 'partner-logo')
            .attach('file', png, 'logo.png');

        assert.equal(logoRes.status, 201);
        assert.match(logoRes.body.key, /^partners\/logos\/[0-9a-f-]{36}\.webp$/);
        assert.ok(logoRes.body.width <= 512 && logoRes.body.height <= 512);
    });

    test('batch gallery upload returns items and rolls back on invalid later file', async () => {
        const p1 = await makePngBuffer(400, 300);
        const p2 = await makeJpegBuffer(400, 300);
        const okBatch = await request(app)
            .post('/api/admin/uploads')
            .set('Authorization', `Bearer ${adminToken}`)
            .field('category', 'university-gallery')
            .attach('files', p1, 'one.png')
            .attach('files', p2, 'two.jpg');

        assert.equal(okBatch.status, 201);
        assert.equal(okBatch.body.items.length, 2);
        for (const item of okBatch.body.items) {
            assert.match(item.key, /^universities\/gallery\/[0-9a-f-]{36}\.webp$/);
        }

        sentCommands.length = 0;
        const badBatch = await request(app)
            .post('/api/admin/uploads')
            .set('Authorization', `Bearer ${adminToken}`)
            .field('category', 'university-gallery')
            .attach('files', p1, 'ok.png')
            .attach('files', Buffer.from('corrupt'), { filename: 'bad.png', contentType: 'image/png' });

        assert.equal(badBatch.status, 400);
        const putCount = sentCommands.filter((c) => c.constructor?.name === 'PutObjectCommand').length;
        const delCount = sentCommands.filter((c) => c.constructor?.name === 'DeleteObjectCommand').length;
        assert.equal(putCount, 1);
        assert.equal(delCount, 1);
    });

    test('DELETE ignores external URLs and tolerates missing R2 objects', async () => {
        const skipped = await request(app)
            .delete('/api/admin/uploads')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ url: 'https://images.unsplash.com/photo-12345' });
        assert.equal(skipped.status, 200);
        assert.equal(skipped.body.skipped, true);
        assert.equal(sentCommands.length, 0);

        deleteBehavior = 'missing';
        const missing = await request(app)
            .delete('/api/admin/uploads')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ key: 'partners/logos/11111111-1111-4111-8111-111111111111.webp' });
        assert.equal(missing.status, 200);
        assert.equal(missing.body.missing, true);
    });

    test('replacing and deleting university and partner images only deletes R2-owned URLs', async () => {
        const r2Cover1 = `${PUBLIC_BASE}/universities/covers/11111111-1111-4111-8111-111111111111.webp`;
        const r2Gallery1 = `${PUBLIC_BASE}/universities/gallery/22222222-2222-4222-8222-222222222222.webp`;
        const r2Cover2 = `${PUBLIC_BASE}/universities/covers/33333333-3333-4333-8333-333333333333.webp`;
        const externalUrl = 'https://images.unsplash.com/photo-existing';

        const createdUni = await request(app)
            .post('/api/admin/universities')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                name: 'R2 Cleanup University',
                location: 'Kolkata, West Bengal',
                image_url: r2Cover1,
                gallery_images: [{ url: r2Gallery1, caption: 'Gate' }, { url: externalUrl, caption: 'Legacy' }],
            });
        assert.equal(createdUni.status, 201);

        sentCommands.length = 0;
        const updatedUni = await request(app)
            .put(`/api/admin/universities/${createdUni.body.id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                name: 'R2 Cleanup University',
                location: 'Kolkata, West Bengal',
                image_url: r2Cover2,
                gallery_images: [{ url: externalUrl, caption: 'Legacy' }],
            });
        assert.equal(updatedUni.status, 200);
        const deletedAfterUpdate = sentCommands.map((c) => c.input?.Key).sort();
        assert.deepEqual(deletedAfterUpdate, [
            'universities/covers/11111111-1111-4111-8111-111111111111.webp',
            'universities/gallery/22222222-2222-4222-8222-222222222222.webp',
        ]);

        sentCommands.length = 0;
        const deletedUni = await request(app)
            .delete(`/api/admin/universities/${createdUni.body.id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(deletedUni.status, 204);
        assert.deepEqual(sentCommands.map((c) => c.input?.Key), [
            'universities/covers/33333333-3333-4333-8333-333333333333.webp',
        ]);

        const r2Logo1 = `${PUBLIC_BASE}/partners/logos/44444444-4444-4444-8444-444444444444.webp`;
        const createdPartner = await request(app)
            .post('/api/admin/partners')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'R2 Partner', logo_url: r2Logo1 });
        assert.equal(createdPartner.status, 201);

        sentCommands.length = 0;
        const deletedPartner = await request(app)
            .delete(`/api/admin/partners/${createdPartner.body.id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        assert.equal(deletedPartner.status, 204);
        assert.deepEqual(sentCommands.map((c) => c.input?.Key), [
            'partners/logos/44444444-4444-4444-8444-444444444444.webp',
        ]);
    });
});
