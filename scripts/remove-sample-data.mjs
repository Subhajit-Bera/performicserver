// Cleans up what earlier versions of the sample data put in a live database: four
// invented partners, ratings and placement figures without a source, and two
// accounts whose passwords were in the source code. A value is removed only while it
// still equals the sample. If you have confirmed a figure that happens to match, the
// preview lists it, so enter it again after the clean-up.
// Preview: npm run clean:samples
// Apply:   npm run clean:samples -- --apply
import bcrypt from 'bcryptjs';
import { isDeepStrictEqual } from 'node:util';
import pool, { closePool } from '../config/db.mjs';

const partners = [
    { name: 'Google Cloud Education', location: 'Bangalore, India', featured_text: 'Cloud certification curriculum & student developer labs',
        logo_url: 'https://images.unsplash.com/photo-1573164713988-8665fc963095?w=120&auto=format&fit=crop&q=80', link_stream_slug: 'engineering', link_city_slug: null },
    { name: 'Microsoft Enterprise', location: 'Hyderabad, India', featured_text: 'Campus hiring & Azure AI incubation programs',
        logo_url: 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=120&auto=format&fit=crop&q=80', link_stream_slug: 'engineering', link_city_slug: null },
    { name: 'Deloitte Consulting', location: 'Mumbai, India', featured_text: 'Strategic case study competitions & executive mentorship',
        logo_url: 'https://images.unsplash.com/photo-1554774853-aae0a22c8aa4?w=120&auto=format&fit=crop&q=80', link_stream_slug: 'management', link_city_slug: null },
    { name: 'Amazon Web Services', location: 'Bangalore, India', featured_text: 'Undergraduate deep learning fellowships & cloud credits',
        logo_url: 'https://images.unsplash.com/photo-1522071820081-009f0129c71c?w=120&auto=format&fit=crop&q=80', link_stream_slug: 'engineering', link_city_slug: null },
];
const universities = [
    { slug: 'iit-bombay', rating: 4.9, placements: { highest_package: 'Rs 1.68 Crore / year', average_package: 'Rs 21.8 Lakhs / year',
        top_recruiters: ['Google', 'Microsoft', 'Qualcomm', 'Apple', 'Goldman Sachs'] } },
    { slug: 'bits-pilani', rating: 4.8, placements: { highest_package: 'Rs 60.75 Lakhs / year', average_package: 'Rs 18.5 Lakhs / year',
        top_recruiters: ['Amazon', 'Microsoft', 'Uber', 'Cisco', 'Texas Instruments'] } },
    { slug: 'iim-ahmedabad', rating: 4.9, placements: { highest_package: 'Rs 1.15 Crore / year', average_package: 'Rs 34.3 Lakhs / year',
        top_recruiters: ['McKinsey & Co', 'BCG', 'Bain & Co', 'Morgan Stanley', 'Goldman Sachs'] } },
    { slug: 'aiims-new-delhi', rating: 4.9, placements: { highest_package: 'Central Residency Pay Scale', average_package: 'Rs 18.0 Lakhs / year',
        top_recruiters: ['Apollo Hospitals', 'Fortis Healthcare', 'Max Healthcare', 'Medanta', 'AIIMS Residency'] } },
    { slug: 'nid-ahmedabad', rating: 4.7, placements: { highest_package: 'Rs 30.0 Lakhs / year', average_package: 'Rs 12.5 Lakhs / year',
        top_recruiters: ['Tata Motors', 'Samsung Design', 'Frog Design', 'Adobe', 'Wipro Digital'] } },
];
// These two passwords were published with the code, so they protect nothing.
const accounts = [['admin@performic.com', 'Admin@12345'], ['agent@performic.com', 'Agent@12345']];

export async function cleanSamples({ apply = false, log = console.log } = {}) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        for (const sample of partners) {
            const { rows } = await client.query('SELECT * FROM partners WHERE name = $1 AND featured_text = $2 FOR UPDATE',
                [sample.name, sample.featured_text]);
            for (const partner of rows) {
                if (Object.entries(sample).some(([field, value]) => partner[field] !== value)) {
                    log(`partner "${partner.name}" (id ${partner.id}): keep, because it was edited. Check it by hand.`);
                    continue;
                }
                await client.query('DELETE FROM partners WHERE id = $1', [partner.id]);
                log(`partner "${partner.name}" (id ${partner.id}): remove`);
            }
        }
        for (const { slug, rating, placements: sample } of universities) {
            const { rows: [current] } = await client.query('SELECT rating, placements FROM universities WHERE slug = $1 FOR UPDATE', [slug]);
            if (!current) continue;
            if (current.rating !== null && Number(current.rating) === rating) {
                await client.query('UPDATE universities SET rating = NULL WHERE slug = $1', [slug]);
                log(`university "${slug}": remove the sample rating ${rating}`);
            }
            const entries = Object.entries(current.placements ?? {});
            const kept = entries.filter(([field, value]) => !(field in sample && isDeepStrictEqual(value, sample[field])));
            if (kept.length === entries.length) continue;
            await client.query('UPDATE universities SET placements = $2 WHERE slug = $1',
                [slug, kept.length ? JSON.stringify(Object.fromEntries(kept)) : null]);
            for (const [field, value] of entries) {
                const action = kept.some(([name]) => name === field) ? 'keep' : 'remove the sample';
                log(`university "${slug}": ${action} ${field} ${JSON.stringify(value)}`);
            }
        }
        for (const [email, password] of accounts) {
            const { rows: [user] } = await client.query('SELECT id, password_hash FROM users WHERE email = $1', [email]);
            if (!user?.password_hash || !(await bcrypt.compare(password, user.password_hash))) continue;
            await client.query('UPDATE users SET password_hash = NULL WHERE id = $1', [user.id]);
            await client.query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
            log(`account ${email}: remove the published password and sign out`);
        }
        await client.query(apply ? 'COMMIT' : 'ROLLBACK');
        log(apply ? '[clean] Saved.' : '[clean] Preview only. Nothing was changed. Add --apply to save.');
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

if (process.argv[1]?.endsWith('remove-sample-data.mjs')) {
    cleanSamples({ apply: process.argv.includes('--apply') })
        .catch(error => { console.error('[clean] Failed:', error.message); process.exitCode = 1; })
        .finally(closePool);
}
