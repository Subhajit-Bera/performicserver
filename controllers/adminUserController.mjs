import pool, { withTransaction } from '../config/db.mjs';
import { ApiError } from '../utils/ApiError.mjs';
import { asyncHandler } from '../utils/asyncHandler.mjs';
import { paginated, parsePagination, parseId, sanitizeUser } from '../utils/http.mjs';
import { revokeUserSessions } from '../utils/sessionStore.mjs';
import { calculateProfileCompletion } from '../utils/profileCompletion.mjs';

const VALID_ROLES = ['user', 'agent', 'admin'];
const REFERRAL_TRANSITIONS = {
    'Not Referred': ['Referred'],
    Referred: ['Converted', 'Not Referred'],
    Converted: [],
};

export const getAllUsers = asyncHandler(async (req, res) => {
    const { page, limit, offset } = parsePagination(req.query);
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const role = typeof req.query.role === 'string' ? req.query.role.trim() : '';

    if (role && !VALID_ROLES.includes(role)) {
        throw ApiError.badRequest(`Invalid role filter. Allowed: ${VALID_ROLES.join(', ')}`);
    }

    const filters = [];
    const params = [];
    if (search) {
        params.push(`%${search}%`);
        filters.push(`(full_name ILIKE $${params.length} OR email ILIKE $${params.length} OR phone_number ILIKE $${params.length})`);
    }
    if (role) {
        params.push(role);
        filters.push(`role = $${params.length}`);
    }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';

    params.push(limit, offset);
    const rows = await pool.query(
        `SELECT id, full_name, email, role, phone_number, state_hometown, referral_status, referred_by, created_at
         FROM users ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
    );

    const totalResult = await pool.query(`SELECT count(*)::int AS total FROM users ${where}`, params.slice(0, -2));

    return res.json(paginated(rows.rows, { page, limit }, totalResult.rows[0].total));
});

export const updateUserRole = asyncHandler(async (req, res) => {
    const id = parseId(req.params.id, 'User id');
    const { role } = req.body;

    if (!VALID_ROLES.includes(role)) {
        throw ApiError.badRequest(`Invalid role. Allowed: ${VALID_ROLES.join(', ')}`);
    }
    if (id === req.user.id && role !== 'admin') {
        throw ApiError.badRequest('You cannot demote your own admin account');
    }

    const updated = await withTransaction(async (client) => {
        const target = await client.query('SELECT id, role FROM users WHERE id = $1 FOR UPDATE', [id]);
        if (target.rows.length === 0) throw ApiError.notFound('User not found');

        const currentRole = target.rows[0].role;
        if (currentRole === role) return { id, role, changed: false };

        if (currentRole === 'admin' && role !== 'admin') {
            const admins = await client.query(
                `SELECT count(*)::int AS count FROM users WHERE role = 'admin' AND id <> $1`,
                [id]
            );
            if (admins.rows[0].count === 0) {
                throw ApiError.conflict('Cannot demote the last remaining administrator');
            }
        }

        const result = await client.query(
            'UPDATE users SET role = $1 WHERE id = $2 RETURNING id, role',
            [role, id]
        );
        return { ...result.rows[0], changed: true };
    });

    // Role changes must invalidate already-issued sessions immediately.
    let sessionsRevoked = 0;
    if (updated.changed) {
        sessionsRevoked = await revokeUserSessions(updated.id, 'role-changed');
    }

    return res.json({ id: updated.id, role: updated.role, sessionsRevoked });
});

export const getAllAgents = asyncHandler(async (req, res) => {
    const { page, limit, offset } = parsePagination(req.query);

    const filters = ["a.role = 'agent'"];
    const params = [];

    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    if (search) {
        params.push(`%${search}%`);
        filters.push(
            `(a.full_name ILIKE $${params.length} OR a.email ILIKE $${params.length} OR a.phone_number ILIKE $${params.length})`
        );
    }

    const where = `WHERE ${filters.join(' AND ')}`;
    params.push(limit, offset);

    const rows = await pool.query(
        `SELECT a.id, a.full_name, a.email, a.phone_number,
                (
                    (SELECT count(*)::int FROM users r WHERE r.referred_by = a.id) +
                    (SELECT count(*)::int FROM agent_referrals er WHERE er.agent_id = a.id AND er.linked_user_id IS NULL)
                )::int AS referral_count
         FROM users a
         ${where}
         ORDER BY a.full_name, a.id
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
    );

    const total = await pool.query(
        `SELECT count(*)::int AS total FROM users a ${where}`,
        params.slice(0, -2)
    );

    return res.json(paginated(rows.rows, { page, limit }, total.rows[0].total));
});

export const getAgentDetails = asyncHandler(async (req, res) => {
    const id = parseId(req.params.id, 'Agent id');

    const agentResult = await pool.query(
        `SELECT id, full_name, email FROM users WHERE id = $1 AND role = 'agent'`,
        [id]
    );
    if (agentResult.rows.length === 0) throw ApiError.notFound('Agent not found');

    const referrals = await pool.query(
        `SELECT * FROM (
            SELECT u.id, 'registered'::text AS referral_source,
                   u.full_name, u.email, u.phone_number,
                   u.choice_of_stream, NULL::varchar AS university_name,
                   u.state_hometown AS address, u.referral_status, u.created_at
            FROM users u
            WHERE u.referred_by = $1
            UNION ALL
            SELECT er.id, 'external'::text AS referral_source,
                   er.student_name AS full_name, er.email, er.phone_number,
                   er.stream AS choice_of_stream, er.university_name,
                   er.address, er.referral_status, er.created_at
            FROM agent_referrals er
            WHERE er.agent_id = $1 AND er.linked_user_id IS NULL
        ) combined
        ORDER BY created_at DESC, id DESC
        LIMIT 500`,
        [id]
    );

    return res.json({ agent: agentResult.rows[0], referrals: referrals.rows });
});

export const getAllStudents = asyncHandler(async (req, res) => {
    const { page, limit, offset } = parsePagination(req.query);
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

    const filters = [`u.role = 'user'`];
    const params = [];
    if (search) {
        params.push(`%${search}%`);
        filters.push(
            `(u.full_name ILIKE $${params.length} OR u.email ILIKE $${params.length} OR u.phone_number ILIKE $${params.length} OR u.state_hometown ILIKE $${params.length})`
        );
    }
    const where = `WHERE ${filters.join(' AND ')}`;

    const filterParams = [...params];
    params.push(limit, offset);

    const rows = await pool.query(
        `SELECT u.id, u.full_name, u.email, u.phone_number, u.whatsapp_number,
                u.state_hometown, u.choice_of_stream, u.choice_of_stream_other,
                u.entry_level, u.entry_level_other, u.how_heard, u.how_heard_other,
                u.referral_status, u.referred_by, ref.full_name AS referrer_name,
                u.created_at, u.updated_at,
                (SELECT count(*)::int FROM applications app WHERE app.user_id = u.id) AS application_count,
                (SELECT count(*)::int FROM appointments appt WHERE appt.user_id = u.id) AS appointment_count
         FROM users u
         LEFT JOIN users ref ON ref.id = u.referred_by
         ${where}
         ORDER BY u.created_at DESC, u.id DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
    );

    const totalResult = await pool.query(
        `SELECT count(*)::int AS total FROM users u ${where}`,
        filterParams
    );

    const data = rows.rows.map((row) => ({
        ...row,
        profile_completion: calculateProfileCompletion(row),
    }));

    return res.json(paginated(data, { page, limit }, totalResult.rows[0].total));
});

export const getStudentDetails = asyncHandler(async (req, res) => {
    const id = parseId(req.params.id, 'Student id');

    const studentResult = await pool.query(
        `SELECT u.id, u.google_id, u.full_name, u.email, u.role,
                u.phone_number, u.whatsapp_number, u.state_hometown,
                u.choice_of_stream, u.choice_of_stream_other,
                u.entry_level, u.entry_level_other,
                u.how_heard, u.how_heard_other,
                u.referred_by, u.referral_status, u.created_at, u.updated_at,
                ref.full_name AS referrer_name, ref.email AS referrer_email
         FROM users u
         LEFT JOIN users ref ON ref.id = u.referred_by
         WHERE u.id = $1 AND u.role = 'user'`,
        [id]
    );
    const student = studentResult.rows[0];
    if (!student) throw ApiError.notFound('Student not found');

    const [applicationsResult, appointmentsResult, extReferralResult] = await Promise.all([
        pool.query(
            `SELECT app.id, app.university_id, app.course_name, app.status, app.applied_at, app.updated_at,
                    COALESCE(uni.name, app.university_name_snapshot) AS university_name,
                    uni.slug AS university_slug, uni.location AS university_location
             FROM applications app
             LEFT JOIN universities uni ON uni.id = app.university_id
             WHERE app.user_id = $1
             ORDER BY app.applied_at DESC, app.id DESC
             LIMIT 200`,
            [id]
        ),
        pool.query(
            `SELECT id, appointment_date, notes, status, created_at, updated_at
             FROM appointments
             WHERE user_id = $1
             ORDER BY appointment_date DESC, id DESC
             LIMIT 200`,
            [id]
        ),
        pool.query(
            `SELECT university_name, address, created_at AS referred_at
             FROM agent_referrals
             WHERE linked_user_id = $1
             LIMIT 1`,
            [id]
        ),
    ]);

    return res.json({
        student: {
            ...sanitizeUser(student),
            profile_completion: calculateProfileCompletion(student),
            referrer: student.referred_by
                ? { id: student.referred_by, full_name: student.referrer_name, email: student.referrer_email }
                : null,
            external_referral: extReferralResult.rows[0] ?? null,
        },
        applications: applicationsResult.rows,
        appointments: appointmentsResult.rows,
    });
});

export const updateReferralStatus = asyncHandler(async (req, res) => {
    const referralId = parseId(req.params.referralId, 'Referral id');
    const { status, source } = req.body;

    if (!Object.keys(REFERRAL_TRANSITIONS).includes(status)) {
        throw ApiError.badRequest(`Invalid status. Allowed: ${Object.keys(REFERRAL_TRANSITIONS).join(', ')}`);
    }

    const updated = await withTransaction(async (client) => {
        if (source === 'external') {
            const current = await client.query(
                'SELECT id, referral_status FROM agent_referrals WHERE id = $1 FOR UPDATE',
                [referralId]
            );
            const row = current.rows[0];
            if (!row) throw ApiError.notFound('External referral not found');
            if (row.referral_status === status) return { ...row, referral_source: 'external' };

            const allowed = REFERRAL_TRANSITIONS[row.referral_status] ?? [];
            if (!allowed.includes(status)) {
                throw ApiError.conflict(
                    `Cannot change referral status from "${row.referral_status}" to "${status}". Allowed next values: ${
                        allowed.length ? allowed.join(', ') : 'none (terminal state)'
                    }`
                );
            }

            const result = await client.query(
                'UPDATE agent_referrals SET referral_status = $1 WHERE id = $2 RETURNING id, referral_status',
                [status, referralId]
            );
            return { ...result.rows[0], referral_source: 'external' };
        }

        const current = await client.query(
            'SELECT id, referral_status, referred_by FROM users WHERE id = $1 FOR UPDATE',
            [referralId]
        );
        const row = current.rows[0];
        if (!row) throw ApiError.notFound('Referred user not found');
        if (!row.referred_by) {
            throw ApiError.unprocessable('This user has no referral, so a referral status cannot be set');
        }
        if (row.referral_status === status) return row;

        const allowed = REFERRAL_TRANSITIONS[row.referral_status] ?? [];
        if (!allowed.includes(status)) {
            throw ApiError.conflict(
                `Cannot change referral status from "${row.referral_status}" to "${status}". Allowed next values: ${
                    allowed.length ? allowed.join(', ') : 'none (terminal state)'
                }`
            );
        }

        const result = await client.query(
            'UPDATE users SET referral_status = $1 WHERE id = $2 RETURNING id, referral_status',
            [status, referralId]
        );
        return result.rows[0];
    });

    return res.json(updated);
});
