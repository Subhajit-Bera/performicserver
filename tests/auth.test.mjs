import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';

import app from '../app.mjs';
import pool from '../config/db.mjs';
import {
    getPrimaryClientUrl,
    buildClientRedirectUrl,
    oauthStateCookieOptions,
    startOauthHandoff,
} from '../utils/tokenUtils.mjs';
import { registerAndVerify, resetDatabase, teardown, TEST_PASSWORD } from './helpers.mjs';

const jar = (res) => (res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ');

const register = (payload) => request(app).post('/api/auth/register').send(payload);
const login = (payload) => request(app).post('/api/auth/login').send(payload);

describe('authentication', () => {
    before(async () => {
        await resetDatabase();
    });
    after(teardown);

    test('registers a user, hashes the password and never leaks it', async () => {
        const res = await registerAndVerify({ fullName: 'Asha Rao', email: 'Asha@Example.com', password: TEST_PASSWORD });
        assert.equal(res.status, 201);
        assert.equal(res.body.user.email, 'asha@example.com');
        assert.equal(res.body.user.password_hash, undefined);
        assert.equal(res.body.user.refresh_token, undefined);
        assert.ok(res.body.accessToken);
        assert.match(jar(res), /refreshToken=/);
    });

    test('rejects duplicate registration with 409', async () => {
        const res = await register({ fullName: 'Asha Rao', email: 'asha@example.com', password: TEST_PASSWORD });
        assert.equal(res.status, 409);
        assert.equal(res.body.details.code, 'ACCOUNT_EXISTS');
    });

    test('rejects weak passwords and malformed emails with 400', async () => {
        const weak = await register({ fullName: 'Bad Pass', email: 'bad@example.com', password: 'short' });
        assert.equal(weak.status, 400);
        assert.ok(Array.isArray(weak.body.details));

        const badEmail = await register({ fullName: 'Bad Email', email: 'not-an-email', password: TEST_PASSWORD });
        assert.equal(badEmail.status, 400);
    });

    test('logs in with case-insensitive email and rejects wrong password with 401', async () => {
        const ok = await login({ email: 'ASHA@example.com', password: TEST_PASSWORD });
        assert.equal(ok.status, 200);
        assert.ok(ok.body.accessToken);

        const bad = await login({ email: 'asha@example.com', password: 'WrongPassword1!' });
        assert.equal(bad.status, 401);
        assert.equal(bad.body.message, 'Invalid email or password');
    });

    test('rotates the refresh token and invalidates the previous one', async () => {
        const first = await login({ email: 'asha@example.com', password: TEST_PASSWORD });
        const firstJar = jar(first);

        const rotated = await request(app).post('/api/auth/refresh').set('Cookie', firstJar).send({});
        assert.equal(rotated.status, 200);
        assert.ok(rotated.body.accessToken);
        const secondJar = jar(rotated);
        assert.notEqual(secondJar, firstJar);

        // Replaying the consumed token must fail and revoke the whole family.
        const reuse = await request(app).post('/api/auth/refresh').set('Cookie', firstJar).send({});
        assert.equal(reuse.status, 401);

        const afterReuse = await request(app).post('/api/auth/refresh').set('Cookie', secondJar).send({});
        assert.equal(afterReuse.status, 401, 'family must be revoked after reuse detection');
    });

    test('refresh without a cookie is rejected', async () => {
        const res = await request(app).post('/api/auth/refresh').send({});
        assert.equal(res.status, 401);
    });

    test('protected route requires a bearer token and rejects garbage', async () => {
        const missing = await request(app).get('/api/users/me');
        assert.equal(missing.status, 401);

        const garbage = await request(app).get('/api/users/me').set('Authorization', 'Bearer not-a-jwt');
        assert.equal(garbage.status, 401);
    });

    test('/users/me returns the caller plus profile completion', async () => {
        const loggedIn = await login({ email: 'asha@example.com', password: TEST_PASSWORD });
        const res = await request(app)
            .get('/api/users/me')
            .set('Authorization', `Bearer ${loggedIn.body.accessToken}`);
        assert.equal(res.status, 200);
        assert.equal(res.body.email, 'asha@example.com');
        assert.ok(typeof res.body.profile_completion === 'number');
    });

    test('logout revokes the session so the refresh token stops working', async () => {
        const loggedIn = await login({ email: 'asha@example.com', password: TEST_PASSWORD });
        assert.equal(loggedIn.status, 200);
        const cookie = jar(loggedIn);

        const out = await request(app).post('/api/auth/logout').set('Cookie', cookie).send({});
        assert.equal(out.status, 200);

        const refresh = await request(app).post('/api/auth/refresh').set('Cookie', cookie).send({});
        assert.equal(refresh.status, 401);
    });

    test('oauth exchange rejects an unknown or replayed code', async () => {
        const res = await request(app).post('/api/auth/oauth/exchange').send({ code: 'a'.repeat(40) });
        assert.equal(res.status, 401);
    });

    test('parses primary client url from comma-separated CLIENT_URL and trims trailing slash', () => {
        assert.equal(
            getPrimaryClientUrl(' https://performicfrontend.vercel.app/ , https://performic.in '),
            'https://performicfrontend.vercel.app'
        );
        assert.equal(
            buildClientRedirectUrl('/auth/callback', { code: 'abc' }, 'https://performicfrontend.vercel.app/,https://performic.in'),
            'https://performicfrontend.vercel.app/auth/callback?code=abc'
        );
    });

    test('oauth state cookie uses SameSite=Lax without Partitioned', async () => {
        const opts = oauthStateCookieOptions();
        assert.equal(opts.httpOnly, true);
        assert.equal(opts.sameSite, 'lax');
        assert.equal(opts.path, '/api/auth');
        assert.equal(opts.partitioned, undefined);

        const res = await request(app).get('/api/auth/google');
        assert.equal(res.status, 302);
        const location = new URL(res.headers.location);
        assert.equal(location.hostname, 'accounts.google.com');
        assert.match(location.searchParams.get('redirect_uri') ?? '', /\/api\/auth\/google\/callback$/);
        const stateCookie = (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('oauthState='));
        assert.ok(stateCookie, 'oauthState cookie must be set');
        assert.match(stateCookie, /SameSite=Lax/i);
        assert.doesNotMatch(stateCookie, /Partitioned/i);
    });

    test('oauth callback failures clear oauthState and redirect back to /login', async () => {
        const badState = await request(app)
            .get('/api/auth/google/callback?code=fake&state=wrong')
            .set('Cookie', 'oauthState=expected');
        assert.equal(badState.status, 302);
        assert.equal(badState.headers.location, `${getPrimaryClientUrl()}/login?error=oauth_state`);
        const cleared = (badState.headers['set-cookie'] ?? []).find((c) => c.startsWith('oauthState='));
        assert.ok(cleared, 'oauthState cookie must be cleared on mismatch');
        assert.match(cleared, /Expires=Thu, 01 Jan 1970/i);

        const cancelled = await request(app)
            .get('/api/auth/google/callback?error=access_denied')
            .set('Cookie', 'oauthState=expected');
        assert.equal(cancelled.status, 302);
        assert.equal(cancelled.headers.location, `${getPrimaryClientUrl()}/login?error=oauth_cancelled`);
    });

    test('oauth handoff defers refresh cookie until exchange and supports refresh rotation', async () => {
        const userRes = await pool.query('SELECT * FROM users WHERE email = $1', ['asha@example.com']);
        const user = userRes.rows[0];
        assert.ok(user);

        const cookiesSet = [];
        let redirectStatus = null;
        let redirectLocation = null;
        const mockReq = { get: () => 'node-test', ip: '127.0.0.1' };
        const mockRes = {
            cookie: (...args) => cookiesSet.push(args),
            redirect: (status, location) => {
                redirectStatus = status;
                redirectLocation = location;
            },
        };

        await startOauthHandoff(mockReq, mockRes, user);
        assert.equal(redirectStatus, 302);
        assert.equal(cookiesSet.length, 0, 'refreshToken must not be set on the 302 redirect');

        const code = new URL(redirectLocation).searchParams.get('code');
        assert.ok(code, 'one-time code must be present on callback redirect');

        const exchanged = await request(app).post('/api/auth/oauth/exchange').send({ code });
        assert.equal(exchanged.status, 200);
        assert.ok(exchanged.body.accessToken);
        assert.equal(exchanged.body.user.email, 'asha@example.com');
        assert.equal(exchanged.body.user.password_hash, undefined);
        const exchangedJar = jar(exchanged);
        assert.match(exchangedJar, /refreshToken=/);

        // The refresh cookie issued during exchange must immediately rotate on /refresh.
        const refreshed = await request(app).post('/api/auth/refresh').set('Cookie', exchangedJar).send({});
        assert.equal(refreshed.status, 200);
        assert.ok(refreshed.body.accessToken);

        // Replaying the consumed one-time code must fail with 401.
        const replay = await request(app).post('/api/auth/oauth/exchange').send({ code });
        assert.equal(replay.status, 401);
    });

    test('unknown routes return a JSON 404 with a request id', async () => {
        const res = await request(app).get('/api/does-not-exist');
        assert.equal(res.status, 404);
        assert.ok(res.body.requestId);
    });

    test('security headers are present', async () => {
        const res = await request(app).get('/health');
        assert.equal(res.status, 200);
        assert.equal(res.headers['x-powered-by'], undefined);
        assert.ok(res.headers['content-security-policy']);
        assert.ok(res.headers['x-content-type-options']);
    });
});
