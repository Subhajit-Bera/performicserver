import { test, beforeEach, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';

import app from '../app.mjs';
import pool from '../config/db.mjs';
import { findOrCreateGoogleUser } from '../config/passport.mjs';
import { isFrontendServer } from '../middleware/rateLimiters.mjs';
import { setEmailSenderForTests } from '../services/emailService.mjs';
import { pruneOldCodes } from '../services/otpService.mjs';
import { backgroundIdle } from '../utils/background.mjs';
import { catchEmails, mailbox, registerAndVerify, resetDatabase, seedUser, teardown, TEST_PASSWORD } from './helpers.mjs';

const NEW_PASSWORD = 'An0ther!Secret';
const UNKNOWN_TOKEN = 'A'.repeat(43);

const post = (path, body) => request(app).post(`/api/auth/${path}`).send(body);
const register = (email, extra = {}) => post('register', { fullName: 'Asha Rao', email, password: TEST_PASSWORD, ...extra });
const login = (email, password = TEST_PASSWORD) => post('login', { email, password });
const resend = (requestToken) => post('send-otp', { requestToken });
const verify = (requestToken, code) => post('verify-otp', { requestToken, code });
const lastCode = () => mailbox.at(-1).code;
const wrongCode = (code) => (code === '123456' ? '654321' : '123456');
const jar = (res) => (res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]).join('; ');

const askReset = async (email, requestToken) => {
    const res = await post('send-otp', { purpose: 'password_reset', email, requestToken });
    await backgroundIdle();
    return res;
};

/** Makes every saved code look older, so that a test does not have to wait. */
const age = (interval) =>
    pool.query(
        'UPDATE email_otps SET created_at = created_at - $1::interval, expires_at = expires_at - $1::interval',
        [interval]
    );
const count = async (sql, params) => Number((await pool.query(`SELECT count(*) FROM ${sql}`, params)).rows[0].count);

beforeEach(async () => {
    await resetDatabase();
    catchEmails();
});
after(teardown);

describe('sign-up with an emailed code', () => {
    test('no account and no session exist until the code is entered', async () => {
        const started = await register('Asha@Example.com');
        assert.equal(started.status, 202);
        assert.equal(started.body.status, 'OTP_SENT');
        assert.match(started.body.requestToken, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(started.headers['set-cookie'], undefined);
        assert.equal(await count('users'), 0);
        assert.equal((await login('asha@example.com')).status, 401);
        assert.deepEqual(mailbox.map((m) => [m.to, m.purpose]), [['asha@example.com', 'signup']]);

        const done = await verify(started.body.requestToken, lastCode());
        assert.equal(done.status, 201);
        assert.ok(done.body.accessToken);
        assert.match(jar(done), /refreshToken=/);
        assert.equal(await count('users WHERE email_verified_at IS NOT NULL'), 1);
        assert.equal((await login('asha@example.com')).status, 200);
    });

    test('the code and the request token are not stored in readable form', async () => {
        const started = await register('asha@example.com');
        const { rows } = await pool.query('SELECT * FROM email_otps');
        const stored = JSON.stringify(rows);
        assert.ok(!stored.includes(started.body.requestToken));
        assert.ok(!stored.includes(`"${lastCode()}"`));
        assert.ok(!stored.includes(TEST_PASSWORD));
    });

    test('the right code is refused after five wrong ones', async () => {
        const { requestToken } = (await register('asha@example.com')).body;
        const code = lastCode();
        for (let i = 0; i < 5; i += 1) {
            const res = await verify(requestToken, wrongCode(code));
            assert.equal(res.status, 400);
            assert.equal(res.body.details.code, 'OTP_INVALID');
        }
        assert.equal((await verify(requestToken, code)).status, 400);
        assert.equal(await count('users'), 0);
    });

    test('five wrong codes sent together count as five', async () => {
        const { requestToken } = (await register('asha@example.com')).body;
        const code = lastCode();
        await Promise.all(Array.from({ length: 5 }, () => verify(requestToken, wrongCode(code))));
        assert.equal((await verify(requestToken, code)).status, 400);
    });

    test('one code used twice at the same moment creates one account', async () => {
        const { requestToken } = (await register('asha@example.com')).body;
        const results = await Promise.all([verify(requestToken, lastCode()), verify(requestToken, lastCode())]);
        assert.deepEqual(results.map((r) => r.status).sort(), [201, 400]);
        assert.equal(await count('users'), 1);
    });

    test('a code works only with the request it was sent for', async () => {
        const first = (await register('asha@example.com')).body;
        const code = lastCode();
        const second = (await register('ravi@example.com')).body;
        assert.equal((await verify(second.requestToken, code)).status, 400);
        assert.equal((await verify(UNKNOWN_TOKEN, code)).status, 400);
        assert.equal((await verify(first.requestToken, code)).status, 201);
    });

    test('an expired code is refused and a resend after that still works', async () => {
        const { requestToken } = (await register('asha@example.com')).body;
        const oldCode = lastCode();
        await age('11 minutes');
        assert.equal((await verify(requestToken, oldCode)).status, 400);

        const again = await resend(requestToken);
        assert.equal(again.status, 202);
        assert.equal(again.body.requestToken, requestToken);
        assert.equal((await verify(requestToken, lastCode())).status, 201);
        assert.equal((await login('asha@example.com')).status, 200, 'the password from the first form is kept');
    });

    test('a resend during the wait is refused and the first code keeps working', async () => {
        const { requestToken } = (await register('asha@example.com')).body;
        const early = await resend(requestToken);
        assert.equal(early.status, 429);
        assert.equal(early.body.details.code, 'OTP_COOLDOWN');
        assert.ok(early.body.details.retryAfterSeconds > 0 && early.body.details.retryAfterSeconds <= 60);
        assert.equal(early.headers['retry-after'], String(early.body.details.retryAfterSeconds));
        assert.equal(mailbox.length, 1);
        assert.equal((await verify(requestToken, lastCode())).status, 201);
    });

    test('a resend replaces the earlier code', async () => {
        const { requestToken } = (await register('asha@example.com')).body;
        const oldCode = lastCode();
        await age('61 seconds');
        assert.equal((await resend(requestToken)).status, 202);
        if (oldCode !== lastCode()) assert.equal((await verify(requestToken, oldCode)).status, 400);
        assert.equal((await verify(requestToken, lastCode())).status, 201);
    });

    test('a resend is refused for an unknown token and after 24 hours', async () => {
        const { requestToken } = (await register('asha@example.com')).body;
        assert.equal((await resend(UNKNOWN_TOKEN)).status, 400);
        await age('24 hours 1 minute');
        const late = await resend(requestToken);
        assert.equal(late.status, 400);
        assert.equal(late.body.details.code, 'SIGNUP_EXPIRED');
    });

    test('a stranger who registers the same email first gains nothing', async () => {
        const stranger = (await register('asha@example.com', { fullName: 'Stranger', password: 'Str4nger!Pass' })).body;
        await age('61 seconds');
        const owner = (await register('asha@example.com')).body;
        const ownerCode = lastCode();

        assert.equal((await verify(stranger.requestToken, ownerCode)).status, 400);
        const done = await verify(owner.requestToken, ownerCode);
        assert.equal(done.status, 201);
        assert.equal(done.body.user.full_name, 'Asha Rao');
        assert.equal((await login('asha@example.com', 'Str4nger!Pass')).status, 401);
        assert.equal((await login('asha@example.com')).status, 200);
        assert.equal((await resend(stranger.requestToken)).status, 409);
    });

    test('a Google account made while the code is pending is left alone', async () => {
        const { requestToken } = (await register('asha@example.com')).body;
        await findOrCreateGoogleUser({ googleId: 'g-1', email: 'asha@example.com', displayName: 'Asha' });

        const res = await verify(requestToken, lastCode());
        assert.equal(res.status, 409);
        assert.equal(res.body.details.code, 'ACCOUNT_USES_GOOGLE');
        assert.equal(await count('users WHERE password_hash IS NULL'), 1);

        const again = await register('asha@example.com');
        assert.equal(again.status, 409);
        assert.equal(again.body.details.code, 'ACCOUNT_USES_GOOGLE');
    });

    test('a failed email answers 503 and allows an immediate retry', async () => {
        setEmailSenderForTests(async () => {
            throw new Error('mail server is down');
        });
        const failed = await register('asha@example.com');
        assert.equal(failed.status, 503);
        assert.equal(failed.body.details.code, 'EMAIL_SEND_FAILED');
        assert.ok(!JSON.stringify(failed.body).includes('mail server is down'));
        assert.equal(await count('email_otps'), 0);

        catchEmails();
        assert.equal((await register('asha@example.com')).status, 202);
    });

    test('a failed resend keeps the earlier code working', async () => {
        const { requestToken } = (await register('asha@example.com')).body;
        const code = lastCode();
        await age('61 seconds');
        setEmailSenderForTests(async () => {
            throw new Error('mail server is down');
        });
        assert.equal((await resend(requestToken)).status, 503);
        assert.equal((await verify(requestToken, code)).status, 201);
    });
});

describe('sending limits', () => {
    test('one email address gets five codes an hour', async () => {
        for (let i = 0; i < 5; i += 1) {
            assert.equal((await register('asha@example.com')).status, 202);
            await age('61 seconds');
        }
        const sixth = await register('asha@example.com');
        assert.equal(sixth.status, 429);
        assert.equal(sixth.body.details.code, 'OTP_HOURLY_LIMIT');
        assert.ok(sixth.body.details.retryAfterSeconds > 3000);
        assert.equal((await register('ravi@example.com')).status, 202, 'other addresses are not affected');
    });

    test('two requests at the same moment send one email', async () => {
        const results = await Promise.all([register('asha@example.com'), register('asha@example.com')]);
        assert.deepEqual(results.map((r) => r.status).sort(), [202, 429]);
        assert.equal(mailbox.length, 1);
    });

    test('the daily limit covers all addresses', async () => {
        await pool.query(
            `INSERT INTO email_otps (email, purpose, request_token_hash, code_hash, expires_at, created_at)
             SELECT 'u' || n || '@example.com', 'password_reset', 'h' || n, 'c', now(), now() - interval '2 hours'
             FROM generate_series(1, 90) AS n`
        );
        const res = await register('asha@example.com');
        assert.equal(res.status, 429);
        assert.equal(res.body.details.code, 'EMAIL_DAILY_LIMIT');
        await age('23 hours');
        assert.equal((await register('asha@example.com')).status, 202);
    });

    test('codes older than a day are deleted, newer ones stay', async () => {
        await register('asha@example.com');
        await age('25 hours');
        await register('ravi@example.com');
        assert.equal(await pruneOldCodes(), 1);
        assert.equal(await count('email_otps'), 1);
    });
});

describe('password reset', () => {
    test('sets a new password and ends every open session', async () => {
        await seedUser({ email: 'asha@example.com' });
        const oldSession = jar(await login('asha@example.com'));
        const { requestToken } = (await askReset('Asha@Example.com')).body;
        assert.equal(mailbox.at(-1).purpose, 'password_reset');

        const done = await post('reset-password', { requestToken, code: lastCode(), newPassword: NEW_PASSWORD });
        assert.equal(done.status, 200);
        assert.equal(done.body.accessToken, undefined);
        assert.equal((await request(app).post('/api/auth/refresh').set('Cookie', oldSession).send({})).status, 401);
        assert.equal((await login('asha@example.com')).status, 401);
        assert.equal((await login('asha@example.com', NEW_PASSWORD)).status, 200);

        const replay = await post('reset-password', { requestToken, code: lastCode(), newPassword: 'Th1rd!Password' });
        assert.equal(replay.status, 400);
    });

    test('answers the same for known and unknown emails, first time and on resend', async () => {
        await seedUser({ email: 'asha@example.com' });
        const shape = (res) => [res.status, { ...res.body, requestToken: res.body.requestToken.length }];

        const known = await askReset('asha@example.com');
        const unknown = await askReset('nobody@example.com');
        assert.deepEqual(shape(known), shape(unknown));

        const knownAgain = await askReset('asha@example.com', known.body.requestToken);
        const unknownAgain = await askReset('nobody@example.com', unknown.body.requestToken);
        assert.deepEqual(shape(knownAgain), shape(unknownAgain));
        assert.equal(knownAgain.body.requestToken, known.body.requestToken);
        assert.equal(unknownAgain.body.requestToken, unknown.body.requestToken);

        assert.equal(mailbox.length, 1, 'the early resend and the unknown email send nothing');
        assert.equal(await count('email_otps'), 1, 'unknown emails add no rows');
        assert.equal(
            (await post('reset-password', {
                requestToken: known.body.requestToken, code: lastCode(), newPassword: NEW_PASSWORD,
            })).status,
            200,
            'the first code still works after an early resend'
        );
    });

    test('a failed email does not show in the answer or stop the server', async () => {
        await seedUser({ email: 'asha@example.com' });
        setEmailSenderForTests(async () => {
            throw new Error('mail server is down');
        });
        const res = await askReset('asha@example.com');
        assert.equal(res.status, 202);
        assert.equal(await count('email_otps'), 0);
    });

    test('a sign-up code cannot reset a password and a reset code cannot sign up', async () => {
        await seedUser({ email: 'ravi@example.com' });
        const signup = (await register('asha@example.com')).body;
        const signupCode = lastCode();
        const reset = (await askReset('ravi@example.com')).body;
        const swapped = await post('reset-password', {
            requestToken: signup.requestToken, code: signupCode, newPassword: NEW_PASSWORD,
        });
        assert.equal(swapped.status, 400);
        assert.equal((await verify(reset.requestToken, lastCode())).status, 400);
    });

    test('a weak new password is refused without using up the code', async () => {
        await seedUser({ email: 'asha@example.com' });
        const { requestToken } = (await askReset('asha@example.com')).body;
        const weak = await post('reset-password', { requestToken, code: lastCode(), newPassword: 'short' });
        assert.equal(weak.status, 400);
        const good = await post('reset-password', { requestToken, code: lastCode(), newPassword: NEW_PASSWORD });
        assert.equal(good.status, 200);
    });

    test('someone who uses Google can add a password', async () => {
        await findOrCreateGoogleUser({ googleId: 'g-1', email: 'asha@example.com', displayName: 'Asha' });
        const { requestToken } = (await askReset('asha@example.com')).body;
        const done = await post('reset-password', { requestToken, code: lastCode(), newPassword: NEW_PASSWORD });
        assert.equal(done.status, 200);
        assert.equal((await login('asha@example.com', NEW_PASSWORD)).status, 200);
    });
});

describe('Google sign-in and existing accounts', () => {
    const google = (googleId = 'g-1') =>
        findOrCreateGoogleUser({ googleId, email: 'asha@example.com', displayName: 'Asha' });

    test('linking an unverified account removes its password and sessions', async () => {
        const seeded = await seedUser({ email: 'asha@example.com' });
        await pool.query('UPDATE users SET email_verified_at = NULL');
        const strangerSession = jar(await login('asha@example.com'));

        const linked = await google();
        assert.equal(linked.id, seeded.id);
        assert.equal(linked.password_hash, undefined);
        assert.equal((await login('asha@example.com')).status, 401);
        const refresh = await request(app).post('/api/auth/refresh').set('Cookie', strangerSession).send({});
        assert.equal(refresh.status, 401);
        assert.equal(await count('users WHERE google_id IS NOT NULL AND email_verified_at IS NOT NULL'), 1);
    });

    test('linking a verified account keeps its password and sessions', async () => {
        await registerAndVerify({ fullName: 'Asha Rao', email: 'asha@example.com', password: TEST_PASSWORD });
        const session = jar(await login('asha@example.com'));
        await google();
        assert.equal((await login('asha@example.com')).status, 200);
        assert.equal((await request(app).post('/api/auth/refresh').set('Cookie', session).send({})).status, 200);
    });

    test('a second sign-in finds the same account and another Google account is refused', async () => {
        const first = await google();
        assert.equal((await google()).id, first.id);
        await assert.rejects(google('g-2'), { authFailure: true });
        assert.equal(await count('users'), 1);
    });
});

describe('crawler pass for the frontend server', () => {
    const SECRET = 's'.repeat(40);
    const req = (header, remoteAddress = '127.0.0.1') => ({ get: () => header, socket: { remoteAddress } });

    test('needs both the right secret and a local connection', () => {
        assert.equal(isFrontendServer(req(SECRET), SECRET), true);
        assert.equal(isFrontendServer(req(SECRET, '::ffff:127.0.0.1'), SECRET), true);
        assert.equal(isFrontendServer(req('wrong'), SECRET), false);
        assert.equal(isFrontendServer(req(undefined), SECRET), false);
        assert.equal(isFrontendServer(req(SECRET, '10.0.0.5'), SECRET), false);
        assert.equal(isFrontendServer(req(''), ''), false, 'an unset secret never matches');
        assert.equal(isFrontendServer(req('anything'), ''), false);
    });
});
