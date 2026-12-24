import crypto from 'node:crypto';
import pool, { withTransaction } from '../config/db.mjs';
import { config } from '../config/env.mjs';
import { log } from '../middleware/requestContext.mjs';
import { hashToken } from '../utils/sessionStore.mjs';
import { sendCodeEmail } from './emailService.mjs';

export const CODE_TTL_MINUTES = 10;
export const RESEND_SECONDS = 60;
const MAX_PER_HOUR = 5;

export const generateRequestToken = () => crypto.randomBytes(32).toString('base64url');

const hashCode = ({ email, purpose, requestToken, code }) =>
    crypto
        .createHmac('sha256', config.OTP_SECRET)
        .update(`${email.toLowerCase()}:${purpose}:${requestToken}:${code}`)
        .digest('hex');

const sameHash = (a, b) => {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && crypto.timingSafeEqual(left, right);
};

/** Returns the limit that blocks another email right now, or null. */
const findLimit = async (client, email, purpose) => {
    const { rows } = await client.query(
        `SELECT
            count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS sent_today,
            count(*) FILTER (WHERE mine AND created_at > now() - interval '1 hour')::int AS sent_hour,
            ceil(extract(epoch FROM max(created_at) FILTER (WHERE mine) + make_interval(secs => $3) - now()))::int AS cooldown,
            ceil(extract(epoch FROM min(created_at) FILTER (WHERE mine AND created_at > now() - interval '1 hour')
                + interval '1 hour' - now()))::int AS hour_wait
         FROM (SELECT created_at, (lower(email) = $1 AND purpose = $2) AS mine FROM email_otps) AS sent`,
        [email, purpose, RESEND_SECONDS]
    );
    const { sent_today: today, sent_hour: hour, cooldown, hour_wait: hourWait } = rows[0];
    if (cooldown > 0) return { code: 'OTP_COOLDOWN', retryAfterSeconds: cooldown };
    if (hour >= MAX_PER_HOUR) return { code: 'OTP_HOURLY_LIMIT', retryAfterSeconds: Math.max(hourWait, 1) };
    if (today >= config.EMAIL_DAILY_LIMIT) {
        log('error', '[otp] daily email limit reached, no codes are being sent', { limit: config.EMAIL_DAILY_LIMIT });
        return { code: 'EMAIL_DAILY_LIMIT', retryAfterSeconds: 3600 };
    }
    return null;
};

/**
 * Saves a new code and emails it. Returns the blocking limit, or null when sent.
 * If the email fails, the row is removed so that it counts towards no limit and
 * an earlier code of the same request keeps working. The error is then rethrown.
 */
export const issueCode = async ({ email, purpose, requestToken, ipAddress, fullName = null, passwordHash = null }) => {
    const code = String(crypto.randomInt(100000, 1000000));
    const tokenHash = hashToken(requestToken);

    const saved = await withTransaction(async (client) => {
        // One lock for all codes keeps the daily count exact.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('performic:otp-issue', 0))");
        const limit = await findLimit(client, email, purpose);
        if (limit) return { limit };
        const { rows } = await client.query(
            `INSERT INTO email_otps
                (email, purpose, request_token_hash, code_hash, pending_full_name, pending_password_hash, ip_address, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(mins => $8))
             RETURNING id`,
            [email, purpose, tokenHash, hashCode({ email, purpose, requestToken, code }), fullName, passwordHash,
                ipAddress ?? null, CODE_TTL_MINUTES]
        );
        return { id: rows[0].id };
    });
    if (saved.limit) return saved.limit;

    try {
        await sendCodeEmail({ to: email, purpose, code, validMinutes: CODE_TTL_MINUTES });
    } catch (err) {
        await pool.query('DELETE FROM email_otps WHERE id = $1', [saved.id]);
        throw err;
    }
    await pool.query(
        `UPDATE email_otps SET consumed_at = now()
         WHERE request_token_hash = $1 AND purpose = $2 AND id < $3 AND consumed_at IS NULL`,
        [tokenHash, purpose, saved.id]
    );
    return null;
};

/** The pending sign-up behind a request token, even when its code has expired. */
export const findPendingSignup = async (requestToken) => {
    const { rows } = await pool.query(
        `SELECT email, pending_full_name, pending_password_hash
         FROM email_otps
         WHERE request_token_hash = $1 AND purpose = 'signup' AND created_at > now() - interval '24 hours'
         ORDER BY id DESC LIMIT 1`,
        [hashToken(requestToken)]
    );
    return rows[0] ?? null;
};

/**
 * Checks a code and returns its row, or null. The attempt is counted in its own
 * statement before the comparison: inside a transaction that ends in an error, the
 * rollback would undo the count and allow unlimited guesses.
 */
export const checkCode = async ({ requestToken, purpose, code }) => {
    const { rows } = await pool.query(
        `UPDATE email_otps SET attempts = attempts + 1
         WHERE id = (SELECT id FROM email_otps
                     WHERE request_token_hash = $1 AND purpose = $2
                     ORDER BY id DESC LIMIT 1)
           AND consumed_at IS NULL AND expires_at > now() AND attempts < max_attempts
         RETURNING *`,
        [hashToken(requestToken), purpose]
    );
    const row = rows[0];
    if (!row) return null;
    return sameHash(row.code_hash, hashCode({ email: row.email, purpose, requestToken, code })) ? row : null;
};

/** Single use: of two requests with the same code, only one gets true. */
export const consumeCode = async (client, id) => {
    const result = await client.query(
        'UPDATE email_otps SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL',
        [id]
    );
    return result.rowCount === 1;
};

export const consumeAllCodes = (client, email, purpose) =>
    client.query(
        'UPDATE email_otps SET consumed_at = now() WHERE lower(email) = $1 AND purpose = $2 AND consumed_at IS NULL',
        [email, purpose]
    );

/** Rows are kept for 24 hours because the daily limit counts them. */
export const pruneOldCodes = async () => {
    const result = await pool.query(`DELETE FROM email_otps WHERE created_at < now() - interval '24 hours'`);
    return result.rowCount;
};
