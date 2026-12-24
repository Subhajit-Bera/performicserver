import { Strategy as GoogleStrategy } from 'passport-google-oauth20';
import { withTransaction } from './db.mjs';
import { config } from './env.mjs';
import { lockAccount } from '../utils/accountLock.mjs';
import { linkExternalReferralOnSignup } from '../utils/referralLinker.mjs';
import { revokeUserSessions } from '../utils/sessionStore.mjs';

const USER_COLUMNS = `id, google_id, full_name, email, role, phone_number, whatsapp_number,
    state_hometown, choice_of_stream, choice_of_stream_other, entry_level, entry_level_other,
    how_heard, how_heard_other, referred_by, referral_status, created_at, updated_at`;

/**
 * Finds the account for a verified Google profile, or creates it.
 *
 * An existing account whose email was never verified may have been made by someone
 * else with this person's address. Google has now proved who owns it, so the old
 * password and every open session are removed before the account is linked.
 */
export const findOrCreateGoogleUser = ({ googleId, email, displayName }) =>
    withTransaction(async (client) => {
        await lockAccount(client, email);

        const byGoogleId = await client.query(`SELECT ${USER_COLUMNS} FROM users WHERE google_id = $1`, [googleId]);
        if (byGoogleId.rows[0]) return byGoogleId.rows[0];

        const existing = await client.query(
            'SELECT id, google_id, email_verified_at FROM users WHERE lower(email) = $1 FOR UPDATE',
            [email]
        );
        const account = existing.rows[0];

        if (account?.google_id) {
            throw Object.assign(new Error('This email is already linked to a different Google account'), {
                authFailure: true,
            });
        }

        let saved;
        if (account) {
            saved = await client.query(
                `UPDATE users
                 SET google_id = $1,
                     password_hash = CASE WHEN email_verified_at IS NULL THEN NULL ELSE password_hash END,
                     email_verified_at = COALESCE(email_verified_at, now())
                 WHERE id = $2
                 RETURNING ${USER_COLUMNS}`,
                [googleId, account.id]
            );
            if (!account.email_verified_at) await revokeUserSessions(account.id, 'google-link-unverified', client);
        } else {
            saved = await client.query(
                `INSERT INTO users (google_id, email, full_name, role, email_verified_at)
                 VALUES ($1, $2, $3, 'user', now())
                 RETURNING ${USER_COLUMNS}`,
                [googleId, email, displayName]
            );
        }
        return linkExternalReferralOnSignup(client, email, saved.rows[0], USER_COLUMNS);
    });

const initializePassport = (passport) => {
    const serverUrl = config.SERVER_URL.trim().replace(/\/+$/, '');
    passport.use(
        new GoogleStrategy(
            {
                clientID: config.GOOGLE_CLIENT_ID.trim(),
                clientSecret: config.GOOGLE_CLIENT_SECRET.trim(),
                callbackURL: `${serverUrl}/api/auth/google/callback`,
            },
            async (_accessToken, _refreshToken, profile, done) => {
                try {
                    const email = profile?.emails?.[0]?.value;

                    if (!email) return done(null, false, { message: 'Google account has no email address' });
                    // Reject unverified addresses so an attacker cannot claim an
                    // existing account by registering an unverified Google email.
                    if (profile.emails[0].verified === false) {
                        return done(null, false, { message: 'Google email address is not verified' });
                    }

                    const normalizedEmail = email.trim().toLowerCase();
                    const googleId = String(profile.id);
                    const displayName = (profile.displayName || normalizedEmail).slice(0, 100);

                    const user = await findOrCreateGoogleUser({ googleId, email: normalizedEmail, displayName });

                    return done(null, user);
                } catch (err) {
                    if (err?.authFailure) return done(null, false, { message: err.message });
                    return done(err);
                }
            }
        )
    );
};

export default initializePassport;
