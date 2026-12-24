import { todayInIndia, validSource, examNeedsContent } from '../utils/seo.mjs';
import { EXAM_COLUMNS } from './examController.mjs';
import pool, { withTransaction } from '../config/db.mjs';
import { ApiError } from '../utils/ApiError.mjs';
import { asyncHandler } from '../utils/asyncHandler.mjs';
import { parseId } from '../utils/http.mjs';

const TABLE_BY_SECTION = {
    universities: 'universities',
    courses: 'courses',
    exams: 'exams',
};

const columnsFor = section => section === 'exams' ? EXAM_COLUMNS :
    (section === 'universities' ? 'location, ' : '') +
    'id, name, slug, updated_at, seo_title, seo_description, source_url, verified_by, ' +
    'verified_at::text AS verified_at, next_review_at::text AS next_review_at, academic_year, noindex';

const computeStatusFlags = (section, row, today) => {
    const missingSeo = !row.seo_title?.trim() || !row.seo_description?.trim();
    const placeholder = section === 'exams' && examNeedsContent(row);
    const unverified = !validSource(row.source_url) || !row.verified_by?.trim() || !row.academic_year?.trim() ||
        !row.verified_at || row.verified_at > today || !row.next_review_at;
    const overdue = Boolean(row.next_review_at && row.next_review_at < today);
    const noindexed = Boolean(row.noindex);
    const ready = !placeholder && !missingSeo && !unverified && !overdue && !noindexed;
    return { placeholder, missingSeo, unverified, overdue, noindexed, ready };
};

const normalizeSeoRow = (section, row, today) => {
    const flags = computeStatusFlags(section, row, today);
    return {
        id: row.id,
        section,
        name: row.name,
        ...(row.location ? { location: row.location } : {}),
        slug: row.slug,
        updated_at: row.updated_at,
        seo_title: row.seo_title || '',
        seo_description: row.seo_description || '',
        source_url: row.source_url || '',
        verified_by: row.verified_by || '',
        verified_at: row.verified_at || '',
        next_review_at: row.next_review_at || '',
        academic_year: row.academic_year || '',
        noindex: Boolean(row.noindex),
        flags,
    };
};

export const listSeoRecords = asyncHandler(async (req, res) => {
    const rawSection = String(req.query.section || 'all').toLowerCase();
    if (!['all', 'universities', 'courses', 'exams'].includes(rawSection)) {
        throw ApiError.badRequest('section must be one of all, universities, courses, exams');
    }
    const status = String(req.query.status || 'all').toLowerCase();
    const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
    const today = todayInIndia();

    const sections = rawSection === 'all' ? Object.keys(TABLE_BY_SECTION) : [rawSection];
    const queries = sections.map(async (section) => {
        const table = TABLE_BY_SECTION[section];
        const result = await pool.query(
            `SELECT ${columnsFor(section)}
             FROM ${table}
             ORDER BY name ASC, id ASC`
        );
        return result.rows.map((row) => normalizeSeoRow(section, row, today));
    });

    const allRows = (await Promise.all(queries)).flat();
    const summary = {
        total: allRows.length,
        ready: allRows.filter((r) => r.flags.ready).length,
        missingSeo: allRows.filter((r) => r.flags.missingSeo).length,
        unverified: allRows.filter((r) => r.flags.unverified).length,
        overdue: allRows.filter((r) => r.flags.overdue).length,
        noindexed: allRows.filter((r) => r.flags.noindexed).length,
    };

    const filtered = allRows.filter((row) => {
        if (search && !row.name.toLowerCase().includes(search) && !row.slug.toLowerCase().includes(search)) {
            return false;
        }
        if (status === 'missing') return row.flags.missingSeo;
        if (status === 'unverified') return row.flags.unverified;
        if (status === 'overdue') return row.flags.overdue;
        if (status === 'noindexed') return row.flags.noindexed;
        if (status === 'ready') return row.flags.ready;
        return true;
    });

    return res.json({ summary, data: filtered });
});

export const updateSeoRecord = asyncHandler(async (req, res) => {
    const section = String(req.params.section || '').toLowerCase();
    const table = TABLE_BY_SECTION[section];
    if (!table) {
        throw ApiError.badRequest('section must be one of universities, courses, exams');
    }
    const id = parseId(req.params.id, 'Record id');
    const data = req.validatedBody ?? req.body;
    const fields = ['seo_title', 'seo_description', 'source_url', 'verified_by',
        'verified_at', 'next_review_at', 'academic_year', 'noindex'];
    const supplied = fields.filter(field => Object.hasOwn(data, field));
    if (!supplied.length) throw ApiError.badRequest('Provide at least one SEO field');

    const row = await withTransaction(async client => {
        // Check the resulting pair even when the editor submits only one date.
        if (supplied.some(field => field === 'verified_at' || field === 'next_review_at')) {
            const current = await client.query(
                `SELECT verified_at::text, next_review_at::text FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
            if (!current.rowCount) throw ApiError.notFound('Record not found');
            const dates = { ...current.rows[0], ...data };
            if (dates.verified_at && dates.next_review_at && dates.verified_at > dates.next_review_at) {
                throw ApiError.badRequest('Next review cannot precede verification');
            }
        }
        const assignments = supplied.map((field, index) => field + ' = $' + (index + 2));
        const values = supplied.map(field => data[field] === '' ? null : data[field]);
        const result = await client.query(
            `UPDATE ${table} SET ${assignments.join(', ')}, updated_at = now()
             WHERE id = $1 RETURNING ${columnsFor(section)}`, [id, ...values]);
        if (!result.rowCount) throw ApiError.notFound('Record not found');
        return result.rows[0];
    });
    return res.json(normalizeSeoRow(section, row, todayInIndia()));
});
