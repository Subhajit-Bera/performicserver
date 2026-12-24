import bcrypt from 'bcryptjs';
import pool, { withTransaction } from '../config/db.mjs';
import { ApiError } from '../utils/ApiError.mjs';
import { asyncHandler } from '../utils/asyncHandler.mjs';
import {
    sendAuthTokens,
    startOauthHandoff,
    clearRefreshCookie,
    setRefreshCookie,
    generateAccessToken,
    REFRESH_COOKIE_NAME,
} from '../utils/tokenUtils.mjs';
import {
    rotateSession,
    revokeSession,
    revokeUserSessions,
    hashToken,
    generateOpaqueToken,
    consumeOauthCode,
} from '../utils/sessionStore.mjs';
import { sanitizeUser } from '../utils/http.mjs';
import { linkExternalReferralOnSignup } from '../utils/referralLinker.mjs';
import { lockAccount } from '../utils/accountLock.mjs';
import { runInBackground } from '../utils/background.mjs';
import { log } from '../middleware/requestContext.mjs';
import {
    CODE_TTL_MINUTES,
    RESEND_SECONDS,
    checkCode,
    consumeAllCodes,
    consumeCode,
    findPendingSignup,
    generateRequestToken,
    issueCode,
} from '../services/otpService.mjs';

// Constant-cost comparison for accounts that do not exist, which keeps login
// timing from revealing whether an email is registered.
const DUMMY_HASH = bcrypt.hashSync('performic-timing-equalizer', 10);

const USER_COLUMNS = `id, google_id, full_name, email, role, phone_number, whatsapp_number,
    state_hometown, choice_of_stream, choice_of_stream_other, entry_level, entry_level_other,
    how_heard, how_heard_other, referred_by, referral_status, created_at, updated_at`;

const accountExists = (account) => {
    const usesGoogleOnly = Boolean(account.google_id) && !account.password_hash;
    return ApiError.conflict(
        usesGoogleOnly
            ? 'This email already has an account that uses Google. Sign in with Google, or use "Forgot password" to set a password.'
            : 'An account with this email already exists. Sign in, or use "Forgot password".',
        { code: usesGoogleOnly ? 'ACCOUNT_USES_GOOGLE' : 'ACCOUNT_EXISTS' }
    );
};

const findAccount = async (email, client = pool) => {
    const result = await client.query('SELECT id, google_id, password_hash FROM users WHERE lower(email) = $1', [email]);
    return result.rows[0] ?? null;
};

const codeSent = (requestToken) => ({
    status: 'OTP_SENT',
    requestToken,
    resendAfterSeconds: RESEND_SECONDS,
    expiresInSeconds: CODE_TTL_MINUTES * 60,
});

const invalidCode = () =>
    ApiError.badRequest('That code is wrong or no longer valid. Check it, or ask for a new one.', { code: 'OTP_INVALID' });

const sendSignupCode = async (res, options) => {
    let limit;
    try {
        limit = await issueCode({ ...options, purpose: 'signup' });
    } catch (err) {
        log('error', '[auth] sign-up code could not be sent', { error: err?.message });
        throw ApiError.unavailable('We could not send the email. Please try again.', { code: 'EMAIL_SEND_FAILED' });
    }
    if (limit) {
        res.set('Retry-After', String(limit.retryAfterSeconds));
        throw ApiError.tooMany('Please wait before asking for another code.', limit);
    }
    return res.status(202).json(codeSent(options.requestToken));
};

/** Saves a pending sign-up and emails a code. The account is created in verifySignup. */
export const registerUser = asyncHandler(async (req, res) => {
    const { fullName, email, password } = req.body;

    const account = await findAccount(email);
    if (account) throw accountExists(account);

    return sendSignupCode(res, {
        email,
        requestToken: generateRequestToken(),
        ipAddress: req.ip,
        fullName,
        passwordHash: await bcrypt.hash(password, 10),
    });
});

export const sendOtp = asyncHandler(async (req, res) => {
    if (req.body.purpose === 'password_reset') {
        const { email } = req.body;
        const requestToken = req.body.requestToken ?? generateRequestToken();
        const ipAddress = req.ip;

        // Answer first. Neither the reply nor its timing may show whether the account exists.
        res.status(202).json(codeSent(requestToken));
        runInBackground('password reset email', async () => {
            if (await findAccount(email)) {
                await issueCode({ email, purpose: 'password_reset', requestToken, ipAddress });
            }
        });
        return undefined;
    }

    const { requestToken } = req.body;
    const pending = await findPendingSignup(requestToken);
    if (!pending) {
        throw ApiError.badRequest('This sign-up has expired. Please register again.', { code: 'SIGNUP_EXPIRED' });
    }
    const account = await findAccount(pending.email);
    if (account) throw accountExists(account);

    return sendSignupCode(res, {
        email: pending.email,
        requestToken,
        ipAddress: req.ip,
        fullName: pending.pending_full_name,
        passwordHash: pending.pending_password_hash,
    });
});

/** Creates the account once the emailed code proves who owns the address. */
export const verifySignup = asyncHandler(async (req, res) => {
    const pending = await checkCode({ ...req.body, purpose: 'signup' });
    if (!pending) throw invalidCode();

    const outcome = await withTransaction(async (client) => {
        await lockAccount(client, pending.email);
        if (!(await consumeCode(client, pending.id))) return { used: true };

        const account = await findAccount(pending.email, client);
        if (account) return { account };

        const inserted = await client.query(
            `INSERT INTO users (full_name, email, password_hash, email_verified_at)
             VALUES ($1, $2, $3, now())
             RETURNING ${USER_COLUMNS}`,
            [pending.pending_full_name, pending.email, pending.pending_password_hash]
        );
        await consumeAllCodes(client, pending.email, 'signup');
        return { user: await linkExternalReferralOnSignup(client, pending.email, inserted.rows[0], USER_COLUMNS) };
    });

    if (outcome.used) throw invalidCode();
    if (outcome.account) throw accountExists(outcome.account);
    return sendAuthTokens(req, res, outcome.user, 201);
});

export const resetPassword = asyncHandler(async (req, res) => {
    const { requestToken, code, newPassword } = req.body;
    const reset = await checkCode({ requestToken, code, purpose: 'password_reset' });
    if (!reset) throw invalidCode();

    const passwordHash = await bcrypt.hash(newPassword, 10);
    const done = await withTransaction(async (client) => {
        await lockAccount(client, reset.email);
        if (!(await consumeCode(client, reset.id))) return false;

        const updated = await client.query(
            `UPDATE users SET password_hash = $1, email_verified_at = COALESCE(email_verified_at, now())
             WHERE lower(email) = $2 RETURNING id`,
            [passwordHash, reset.email]
        );
        if (updated.rowCount === 0) return false;

        await revokeUserSessions(updated.rows[0].id, 'password-reset', client);
        await consumeAllCodes(client, reset.email, 'password_reset');
        return true;
    });
    if (!done) throw invalidCode();

    clearRefreshCookie(res);
    return res.status(200).json({ status: 'PASSWORD_CHANGED' });
});

export const loginUser = asyncHandler(async (req, res) => {
    const { email, password } = req.body;

    const result = await pool.query(`SELECT ${USER_COLUMNS}, password_hash FROM users WHERE lower(email) = $1`, [email]);
    const user = result.rows[0];

    const isMatch = await bcrypt.compare(password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !user.password_hash || !isMatch) {
        throw ApiError.unauthorized('Invalid email or password');
    }

    return sendAuthTokens(req, res, sanitizeUser({ ...user, password_hash: undefined }));
});

export const refreshToken = asyncHandler(async (req, res) => {
    const presented = req.cookies?.[REFRESH_COOKIE_NAME];
    if (!presented) throw ApiError.unauthorized('No refresh token provided');

    const rotated = await rotateSession(presented, {
        userAgent: req.get('user-agent'),
        ipAddress: req.ip,
    });

    setRefreshCookie(res, rotated.rawToken);

    return res.status(200).json({
        accessToken: generateAccessToken(rotated.user, rotated.session.id),
        user: sanitizeUser(rotated.user),
    });
});

export const logoutUser = asyncHandler(async (req, res) => {
    const presented = req.cookies?.[REFRESH_COOKIE_NAME];
    if (presented) {
        const result = await pool.query('SELECT id FROM sessions WHERE token_hash = $1', [hashToken(presented)]);
        if (result.rows[0]) await revokeSession(result.rows[0].id, 'logout');
    }
    clearRefreshCookie(res);
    return res.status(200).json({ message: 'Logged out successfully' });
});

export const handleGoogleCallback = asyncHandler(async (req, res) => {
    if (!req.user) throw ApiError.unauthorized('Google authentication failed');
    return startOauthHandoff(req, res, req.user);
});

/** Trades the single-use OAuth code for an access token and a refresh cookie. */
export const exchangeOauthCode = asyncHandler(async (req, res) => {
    const { code } = req.body;
    const outcome = await withTransaction(async (client) => {
        const consumed = await consumeOauthCode(code, client);
        if (!consumed) return { error: 'invalid_code' };

        const result = await client.query(
            `SELECT s.id AS session_id, s.expires_at, u.*
             FROM sessions s
             JOIN users u ON u.id = s.user_id
             WHERE s.id = $1 AND s.user_id = $2 AND s.revoked_at IS NULL AND s.expires_at > now()
             FOR UPDATE OF s`,
            [consumed.session_id, consumed.user_id]
        );

        const row = result.rows[0];
        if (!row) return { error: 'invalid_session' };

        // The refresh token is issued here, so it never travels through the redirect.
        const rawToken = generateOpaqueToken();
        const userAgent = req.get('user-agent');
        const ipAddress = req.ip;
        await client.query(
            `UPDATE sessions
             SET token_hash = $1,
                 last_used_at = now(),
                 user_agent = COALESCE($2, user_agent),
                 ip_address = COALESCE($3, ip_address)
             WHERE id = $4`,
            [
                hashToken(rawToken),
                typeof userAgent === 'string' && userAgent.length > 300 ? userAgent.slice(0, 300) : (userAgent ?? null),
                ipAddress ?? null,
                row.session_id,
            ]
        );

        return { row, rawToken };
    });

    if (outcome.error === 'invalid_code') {
        throw ApiError.unauthorized('Authorization code is invalid or already used');
    }
    if (outcome.error === 'invalid_session') {
        throw ApiError.unauthorized('Session is no longer valid. Please sign in again.');
    }

    setRefreshCookie(res, outcome.rawToken);

    return res.status(200).json({
        accessToken: generateAccessToken(outcome.row, outcome.row.session_id),
        user: sanitizeUser(outcome.row),
    });
});
