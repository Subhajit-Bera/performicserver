import pool from '../config/db.mjs';
import { ApiError } from '../utils/ApiError.mjs';
import { asyncHandler } from '../utils/asyncHandler.mjs';
import { parseId } from '../utils/http.mjs';

const TABLE_BY_SECTION = {
    universities: 'universities',
    courses: 'courses',
    exams: 'exams',
};

const formatDate = (val) => {
    if (!val) return null;
    if (val instanceof Date) return val.toISOString().slice(0, 10);
    return String(val).slice(0, 10);
};

const computeStatusFlags = (row, today) => {
    const missingSeo = !row.seo_title?.trim() || !row.seo_description?.trim();
    const unverified = !row.source_url?.trim() || !row.verified_by?.trim() || !row.verified_at;
    const overdue = Boolean(row.next_review_at && formatDate(row.next_review_at) < today);
    const noindexed = Boolean(row.noindex);
    const ready = !missingSeo && !unverified && !overdue && !noindexed;
    return { missingSeo, unverified, overdue, noindexed, ready };
};

const normalizeSeoRow = (section, row, today) => {
    const verifiedAt = formatDate(row.verified_at);
    const nextReviewAt = formatDate(row.next_review_at);
    const flags = computeStatusFlags({ ...row, verified_at: verifiedAt, next_review_at: nextReviewAt }, today);
    return {
        id: row.id,
        section,
        name: row.name,
        slug: row.slug,
        updated_at: row.updated_at,
        seo_title: row.seo_title || '',
        seo_description: row.seo_description || '',
        source_url: row.source_url || '',
        verified_by: row.verified_by || '',
        verified_at: verifiedAt || '',
        next_review_at: nextReviewAt || '',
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
    const today = new Date().toISOString().slice(0, 10);

    const sections = rawSection === 'all' ? Object.keys(TABLE_BY_SECTION) : [rawSection];
    const queries = sections.map(async (section) => {
        const table = TABLE_BY_SECTION[section];
        const result = await pool.query(
            `SELECT id, name, slug, updated_at, seo_title, seo_description, source_url,
                    verified_by, verified_at, next_review_at, academic_year, noindex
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
    const clean = (v) => (typeof v === 'string' && v.trim() === '' ? null : v ?? null);

    const result = await pool.query(
        `UPDATE ${table} SET
            seo_title = $1,
            seo_description = $2,
            source_url = $3,
            verified_by = $4,
            verified_at = $5,
            next_review_at = $6,
            academic_year = $7,
            noindex = $8,
            updated_at = now()
         WHERE id = $9
         RETURNING id, name, slug, updated_at, seo_title, seo_description, source_url,
                   verified_by, verified_at, next_review_at, academic_year, noindex`,
        [
            clean(data.seo_title),
            clean(data.seo_description),
            clean(data.source_url),
            clean(data.verified_by),
            clean(data.verified_at),
            clean(data.next_review_at),
            clean(data.academic_year),
            Boolean(data.noindex),
            id,
        ]
    );

    if (result.rows.length === 0) throw ApiError.notFound(`${section.slice(0, -1)} not found`);
    return res.json(normalizeSeoRow(section, result.rows[0], new Date().toISOString().slice(0, 10)));
});
