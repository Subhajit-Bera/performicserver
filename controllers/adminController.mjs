import pool from '../config/db.mjs';
import { asyncHandler } from '../utils/asyncHandler.mjs';

const CHART_CONFIG = {
    week: {
        windowUnit: 'week',
        spanInterval: '6 days',
        stepInterval: '1 day',
        truncUnit: 'day',
        labelFormat: 'Dy',
    },
    month: {
        windowUnit: 'month',
        spanInterval: '1 month - 1 day',
        stepInterval: '1 day',
        truncUnit: 'day',
        labelFormat: 'FMDD',
    },
    year: {
        windowUnit: 'year',
        spanInterval: '11 months',
        stepInterval: '1 month',
        truncUnit: 'month',
        labelFormat: 'Mon',
    },
};

const fetchChartSeries = async (period) => {
    const cfg = CHART_CONFIG[period];
    const result = await pool.query(
        `WITH buckets AS (
            SELECT generate_series(
                date_trunc($1, CURRENT_TIMESTAMP),
                date_trunc($1, CURRENT_TIMESTAMP) + $2::interval,
                $3::interval
            ) AS bucket
        ),
        user_counts AS (
            SELECT date_trunc($4, created_at) AS bucket,
                   COUNT(*) FILTER (WHERE role = 'user')::int AS students,
                   COUNT(*) FILTER (WHERE role = 'agent')::int AS agents
            FROM users
            WHERE created_at >= date_trunc($1, CURRENT_TIMESTAMP)
            GROUP BY 1
        ),
        session_booked AS (
            SELECT date_trunc($4, created_at) AS bucket, COUNT(*)::int AS cnt
            FROM appointments
            WHERE created_at >= date_trunc($1, CURRENT_TIMESTAMP)
            GROUP BY 1
        ),
        session_converted AS (
            SELECT date_trunc($4, updated_at) AS bucket, COUNT(*)::int AS cnt
            FROM appointments
            WHERE status = 'Converted' AND updated_at >= date_trunc($1, CURRENT_TIMESTAMP)
            GROUP BY 1
        ),
        app_booked AS (
            SELECT date_trunc($4, applied_at) AS bucket, COUNT(*)::int AS cnt
            FROM applications
            WHERE applied_at >= date_trunc($1, CURRENT_TIMESTAMP)
            GROUP BY 1
        ),
        app_converted AS (
            SELECT date_trunc($4, updated_at) AS bucket, COUNT(*)::int AS cnt
            FROM applications
            WHERE status = 'Converted' AND updated_at >= date_trunc($1, CURRENT_TIMESTAMP)
            GROUP BY 1
        )
        SELECT btrim(to_char(b.bucket, $5)) AS label,
               COALESCE(u.students, 0)::int AS "newStudents",
               COALESCE(u.agents, 0)::int AS "newAgents",
               COALESCE(sb.cnt, 0)::int AS "sessionsBooked",
               COALESCE(sc.cnt, 0)::int AS "sessionsConverted",
               COALESCE(ab.cnt, 0)::int AS "applicationsBooked",
               COALESCE(ac.cnt, 0)::int AS "applicationsConverted"
        FROM buckets b
        LEFT JOIN user_counts u ON u.bucket = b.bucket
        LEFT JOIN session_booked sb ON sb.bucket = b.bucket
        LEFT JOIN session_converted sc ON sc.bucket = b.bucket
        LEFT JOIN app_booked ab ON ab.bucket = b.bucket
        LEFT JOIN app_converted ac ON ac.bucket = b.bucket
        ORDER BY b.bucket ASC`,
        [cfg.windowUnit, cfg.spanInterval, cfg.stepInterval, cfg.truncUnit, cfg.labelFormat]
    );
    return result.rows;
};

export const getDashboardStats = asyncHandler(async (_req, res) => {
    const [
        summaryResult,
        periodUsersResult,
        periodSessionsResult,
        periodAppsResult,
        weekChart,
        monthChart,
        yearChart,
    ] = await Promise.all([
        pool.query(`
            SELECT
                (SELECT count(*)::int FROM users) AS total_users,
                (SELECT count(*)::int FROM users WHERE role = 'user') AS total_students,
                (SELECT count(*)::int FROM users WHERE role = 'agent') AS total_agents,
                (SELECT count(*)::int FROM universities) AS total_universities,
                (SELECT count(*)::int FROM exams) AS total_exams,
                (SELECT count(*)::int FROM applications) AS total_applications,
                (SELECT count(*)::int FROM applications WHERE status = 'Applied') AS pending_applications,
                (SELECT count(*)::int FROM appointments) AS total_appointments,
                (SELECT count(*)::int FROM agent_referrals WHERE linked_user_id IS NULL) AS total_external_referrals
        `),
        pool.query(`
            SELECT
                COUNT(*) FILTER (WHERE role = 'user' AND created_at >= date_trunc('week', CURRENT_TIMESTAMP))::int AS students_week,
                COUNT(*) FILTER (WHERE role = 'user' AND created_at >= date_trunc('month', CURRENT_TIMESTAMP))::int AS students_month,
                COUNT(*) FILTER (WHERE role = 'user' AND created_at >= date_trunc('year', CURRENT_TIMESTAMP))::int AS students_year,
                COUNT(*) FILTER (WHERE role = 'agent' AND created_at >= date_trunc('week', CURRENT_TIMESTAMP))::int AS agents_week,
                COUNT(*) FILTER (WHERE role = 'agent' AND created_at >= date_trunc('month', CURRENT_TIMESTAMP))::int AS agents_month,
                COUNT(*) FILTER (WHERE role = 'agent' AND created_at >= date_trunc('year', CURRENT_TIMESTAMP))::int AS agents_year
            FROM users
        `),
        pool.query(`
            SELECT
                COUNT(*) FILTER (WHERE created_at >= date_trunc('week', CURRENT_TIMESTAMP))::int AS booked_week,
                COUNT(*) FILTER (WHERE created_at >= date_trunc('month', CURRENT_TIMESTAMP))::int AS booked_month,
                COUNT(*) FILTER (WHERE created_at >= date_trunc('year', CURRENT_TIMESTAMP))::int AS booked_year,
                COUNT(*) FILTER (WHERE status = 'Converted' AND updated_at >= date_trunc('week', CURRENT_TIMESTAMP))::int AS converted_week,
                COUNT(*) FILTER (WHERE status = 'Converted' AND updated_at >= date_trunc('month', CURRENT_TIMESTAMP))::int AS converted_month,
                COUNT(*) FILTER (WHERE status = 'Converted' AND updated_at >= date_trunc('year', CURRENT_TIMESTAMP))::int AS converted_year
            FROM appointments
        `),
        pool.query(`
            SELECT
                COUNT(*) FILTER (WHERE applied_at >= date_trunc('week', CURRENT_TIMESTAMP))::int AS booked_week,
                COUNT(*) FILTER (WHERE applied_at >= date_trunc('month', CURRENT_TIMESTAMP))::int AS booked_month,
                COUNT(*) FILTER (WHERE applied_at >= date_trunc('year', CURRENT_TIMESTAMP))::int AS booked_year,
                COUNT(*) FILTER (WHERE status = 'Converted' AND updated_at >= date_trunc('week', CURRENT_TIMESTAMP))::int AS converted_week,
                COUNT(*) FILTER (WHERE status = 'Converted' AND updated_at >= date_trunc('month', CURRENT_TIMESTAMP))::int AS converted_month,
                COUNT(*) FILTER (WHERE status = 'Converted' AND updated_at >= date_trunc('year', CURRENT_TIMESTAMP))::int AS converted_year
            FROM applications
        `),
        fetchChartSeries('week'),
        fetchChartSeries('month'),
        fetchChartSeries('year'),
    ]);

    const summary = summaryResult.rows[0];
    const pu = periodUsersResult.rows[0];
    const ps = periodSessionsResult.rows[0];
    const pa = periodAppsResult.rows[0];

    const buildPeriod = (key) => ({
        newStudents: pu[`students_${key}`],
        newAgents: pu[`agents_${key}`],
        sessionsBooked: ps[`booked_${key}`],
        sessionsConverted: ps[`converted_${key}`],
        applicationsBooked: pa[`booked_${key}`],
        applicationsConverted: pa[`converted_${key}`],
    });

    return res.json({
        totalUsers: summary.total_users,
        totalStudents: summary.total_students,
        totalAgents: summary.total_agents,
        totalUniversities: summary.total_universities,
        totalExams: summary.total_exams,
        totalApplications: summary.total_applications,
        pendingApplications: summary.pending_applications,
        totalAppointments: summary.total_appointments,
        totalExternalReferrals: summary.total_external_referrals,
        periods: {
            week: buildPeriod('week'),
            month: buildPeriod('month'),
            year: buildPeriod('year'),
        },
        charts: {
            week: weekChart,
            month: monthChart,
            year: yearChart,
        },
    });
});
