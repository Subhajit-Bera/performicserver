import pool, { withTransaction } from '../config/db.mjs';
import { ApiError } from '../utils/ApiError.mjs';
import { asyncHandler } from '../utils/asyncHandler.mjs';
import { paginated, parsePagination, parseId } from '../utils/http.mjs';

const REFERRAL_TRANSITIONS = {
    'Not Referred': ['Referred'],
    Referred: ['Converted', 'Not Referred'],
    Converted: [],
};

export const searchUser = asyncHandler(async (req, res) => {
    const name = typeof req.query.name === 'string' ? req.query.name.trim() : '';
    const contact = typeof req.query.contact === 'string' ? req.query.contact.trim().toLowerCase() : '';

    if (name.length < 2 || !contact) {
        throw ApiError.badRequest('Name (min 2 characters) and contact (email/phone) are required');
    }

    const result = await pool.query(
        `SELECT id, full_name, email, phone_number, referred_by, referral_status
         FROM users
         WHERE role = 'user'
           AND full_name ILIKE $1
           AND (lower(email) = $2 OR phone_number = $3)
         ORDER BY full_name, id
         LIMIT 25`,
        [`%${name}%`, contact, contact]
    );

    return res.json(result.rows);
});

export const referUser = asyncHandler(async (req, res) => {
    const userId = parseId(req.body.userId, 'User id');
    const agentId = req.user.id;

    if (userId === agentId) throw ApiError.badRequest('You cannot refer yourself');

    // The role and "not already referred" checks are part of the same atomic
    // UPDATE, so a concurrent role change cannot slip past the validation.
    const result = await pool.query(
        `UPDATE users
         SET referred_by = $1, referral_status = 'Referred'
         WHERE id = $2
           AND role = 'user'
           AND referred_by IS NULL
           AND id <> $1
         RETURNING id, full_name, referred_by, referral_status`,
        [agentId, userId]
    );

    const referral = result.rows[0];
    if (!referral) {
        const existing = await pool.query('SELECT id, role, referred_by FROM users WHERE id = $1', [userId]);
        if (existing.rows.length === 0) throw ApiError.notFound('User not found');
        if (existing.rows[0].role !== 'user') {
            throw ApiError.badRequest('Only standard users can be referred');
        }
        throw ApiError.conflict('This user has already been referred');
    }

    return res.json({ ...referral, referral_source: 'registered' });
});

export const referExternalStudent = asyncHandler(async (req, res) => {
    const agentId = req.user.id;
    const { studentName, email, phoneNumber, stream, universityName, address } = req.body;

    const callerEmail = req.user.email ? String(req.user.email).trim().toLowerCase() : null;
    if (callerEmail && email === callerEmail) {
        throw ApiError.badRequest('You cannot refer yourself');
    }

    const referral = await withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`refer-external:${email}`]);

        // If the student already has a registered account with this email, link on users cleanly.
        const existingUser = await client.query(
            'SELECT id, role, referred_by FROM users WHERE lower(email) = $1 FOR UPDATE',
            [email]
        );
        if (existingUser.rows[0]) {
            const target = existingUser.rows[0];
            if (target.role !== 'user') {
                throw ApiError.badRequest('Only standard users can be referred');
            }
            if (target.referred_by) {
                throw ApiError.conflict('This student has already been referred');
            }
            const linked = await client.query(
                `UPDATE users
                 SET referred_by = $1,
                     referral_status = 'Referred',
                     phone_number = COALESCE(NULLIF(phone_number, ''), $2),
                     choice_of_stream = COALESCE(NULLIF(choice_of_stream, ''), $3),
                     state_hometown = COALESCE(NULLIF(state_hometown, ''), $4)
                 WHERE id = $5 AND role = 'user' AND referred_by IS NULL
                 RETURNING id, full_name, email, phone_number, whatsapp_number, choice_of_stream,
                           state_hometown AS address, referred_by, referral_status, created_at`,
                [agentId, phoneNumber, stream ?? null, address ?? null, target.id]
            );
            if (!linked.rows[0]) {
                throw ApiError.conflict('This student has already been referred');
            }
            return {
                ...linked.rows[0],
                referral_source: 'registered',
                university_name: universityName ?? null,
                address: address ?? linked.rows[0].address ?? null,
            };
        }

        const existingExternal = await client.query(
            'SELECT id FROM agent_referrals WHERE lower(email) = $1 FOR UPDATE',
            [email]
        );
        if (existingExternal.rows[0]) {
            throw ApiError.conflict('This student has already been referred');
        }

        const inserted = await client.query(
            `INSERT INTO agent_referrals
                (agent_id, student_name, email, phone_number, stream, university_name, address, referral_status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'Referred')
             RETURNING id, student_name AS full_name, email, phone_number,
                       NULL::varchar AS whatsapp_number, stream AS choice_of_stream,
                       university_name, address, referral_status, created_at`,
            [agentId, studentName, email, phoneNumber, stream ?? null, universityName ?? null, address ?? null]
        );
        return { ...inserted.rows[0], referral_source: 'external' };
    });

    return res.status(201).json(referral);
});

export const getMyReferrals = asyncHandler(async (req, res) => {
    const { page, limit, offset } = parsePagination(req.query);

    const rows = await pool.query(
        `SELECT * FROM (
            SELECT u.id, 'registered'::text AS referral_source,
                   u.full_name, u.email, u.phone_number, u.whatsapp_number,
                   u.choice_of_stream, NULL::varchar AS university_name,
                   u.state_hometown AS address, u.referral_status, u.created_at
            FROM users u
            WHERE u.referred_by = $1
            UNION ALL
            SELECT er.id, 'external'::text AS referral_source,
                   er.student_name AS full_name, er.email, er.phone_number,
                   NULL::varchar AS whatsapp_number, er.stream AS choice_of_stream,
                   er.university_name, er.address, er.referral_status, er.created_at
            FROM agent_referrals er
            WHERE er.agent_id = $1 AND er.linked_user_id IS NULL
        ) combined
        ORDER BY created_at DESC, id DESC
        LIMIT $2 OFFSET $3`,
        [req.user.id, limit, offset]
    );

    const total = await pool.query(
        `SELECT (
            (SELECT count(*)::int FROM users WHERE referred_by = $1) +
            (SELECT count(*)::int FROM agent_referrals WHERE agent_id = $1 AND linked_user_id IS NULL)
        )::int AS total`,
        [req.user.id]
    );

    return res.json(paginated(rows.rows, { page, limit }, total.rows[0].total));
});

export { REFERRAL_TRANSITIONS };
