import bcrypt from 'bcryptjs';
import pool, { closePool } from '../config/db.mjs';
import { addColleges, addExams } from './content.mjs';

// Sample catalogue data for local development and tests. Running it again resets
// the sample universities and courses, so it must never touch live data.
export const runSeed = async () => {
    if (process.env.NODE_ENV === 'production') {
        throw new Error('The sample data seed is disabled in production. Use "npm run content" for launch content.');
    }
    const client = await pool.connect();
    try {
        console.log('[seed] Starting database seeding...');
        await client.query('BEGIN');

        // 1. Streams
        const streams = [
            { name: 'Engineering', slug: 'engineering' },
            { name: 'Management', slug: 'management' },
            { name: 'Medical', slug: 'medical' },
            { name: 'Science', slug: 'science' },
            { name: 'Design & Architecture', slug: 'design-architecture' },
        ];
        const streamMap = new Map();
        for (const s of streams) {
            const res = await client.query(
                `INSERT INTO streams (name, slug)
                 VALUES ($1, $2)
                 ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
                 RETURNING id, slug`,
                [s.name, s.slug]
            );
            streamMap.set(s.slug, res.rows[0].id);
        }

        // 2. Courses
        const courses = [
            { name: 'B.Tech Computer Science & Engineering', slug: 'btech-cse', description: 'Flagship 4-year undergraduate program in computing and AI systems.', icon_name: 'Cpu' },
            { name: 'B.Tech Electronics & Communication', slug: 'btech-ece', description: 'Core program covering embedded systems, VLSI, and signal processing.', icon_name: 'Radio' },
            { name: 'Master of Business Administration (MBA)', slug: 'mba-general', description: 'Premier 2-year leadership and management program.', icon_name: 'Briefcase' },
            { name: 'Bachelor of Medicine, Bachelor of Surgery (MBBS)', slug: 'mbbs', description: '5.5-year clinical medical program with mandatory rotatory internship.', icon_name: 'HeartPulse' },
            { name: 'B.Des Industrial & Product Design', slug: 'bdes-design', description: 'Rigorous studio program focused on user ergonomics and physical-digital products.', icon_name: 'Palette' },
            { name: 'B.Sc Data Science & AI', slug: 'bsc-data-science', description: 'Modern 3-year quantitative curriculum covering machine learning, statistics, and cloud data engineering.', icon_name: 'Database' },
        ];
        const courseMap = new Map();
        for (const c of courses) {
            const res = await client.query(
                `INSERT INTO courses (name, slug, description, icon_name)
                 VALUES ($1, $2, $3, $4)
                 ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description
                 RETURNING id, slug`,
                [c.name, c.slug, c.description, c.icon_name]
            );
            courseMap.set(c.slug, res.rows[0].id);
        }

        // Link Stream -> Courses
        const streamCourseLinks = [
            ['engineering', 'btech-cse'],
            ['engineering', 'btech-ece'],
            ['management', 'mba-general'],
            ['medical', 'mbbs'],
            ['design-architecture', 'bdes-design'],
            ['science', 'bsc-data-science'],
        ];
        for (const [streamSlug, courseSlug] of streamCourseLinks) {
            const streamId = streamMap.get(streamSlug);
            const courseId = courseMap.get(courseSlug);
            if (streamId && courseId) {
                await client.query(
                    `INSERT INTO stream_courses (stream_id, course_id)
                     VALUES ($1, $2)
                     ON CONFLICT DO NOTHING`,
                    [streamId, courseId]
                );
            }
        }

        // 3. Universities
        const universities = [
            {
                name: 'Indian Institute of Technology, Bombay',
                slug: 'iit-bombay',
                location: 'Powai, Mumbai, Maharashtra',
                rating: null,
                image_url: 'https://images.unsplash.com/photo-1562774053-701939374585?w=900&auto=format&fit=crop&q=80',
                description: 'Recognized worldwide as a premier center of technical education and research. Set on the banks of Powai Lake.',
                is_top: true,
                streams: ['engineering', 'science'],
                gallery_images: [
                    { url: 'https://images.unsplash.com/photo-1562774053-701939374585?w=900&auto=format&fit=crop&q=80', caption: 'Main Academic Building' },
                    { url: 'https://images.unsplash.com/photo-1524995997946-a1c2e315a42f?w=900&auto=format&fit=crop&q=80', caption: 'Central Research Library' },
                    { url: 'https://images.unsplash.com/photo-1581091226825-a6a2a5aee158?w=900&auto=format&fit=crop&q=80', caption: 'Engineering & Robotics Lab' },
                    { url: 'https://images.unsplash.com/photo-1523240795612-9a054b0db644?w=900&auto=format&fit=crop&q=80', caption: 'Student Collaboration Hub' }
                ],
                details: {
                    established_year: '1958',
                    university_type: 'Public / Autonomous',
                    accredited_by: 'NAAC A++ / NIRF #3',
                    campus_size_acres: '550'
                },
                placements: {
                    highest_package: 'Rs 1.68 Crore / year',
                    average_package: 'Rs 21.8 Lakhs / year',
                    top_recruiters: ['Google', 'Microsoft', 'Qualcomm', 'Apple', 'Goldman Sachs']
                },
                facilities: ['Central Library', 'Hostels & Dining', 'Olympic Sports Complex', 'High-Speed Wi-Fi', 'Robotics Lab'],
                courses_and_fees: [
                    { course: 'B.Tech Computer Science & Engineering', duration: '4 Years', fees: 'Rs 2.2 Lakhs / year' },
                    { course: 'B.Tech Electronics & Communication', duration: '4 Years', fees: 'Rs 2.2 Lakhs / year' }
                ],
                courses: [
                    { slug: 'btech-cse', fee: 220000, fee_display: 'Rs 2.2 Lakhs / year', duration: '4 Years', eligibility: 'JEE Advanced top 200 rank' },
                    { slug: 'btech-ece', fee: 220000, fee_display: 'Rs 2.2 Lakhs / year', duration: '4 Years', eligibility: 'JEE Advanced top 600 rank' },
                ],
            },
            {
                name: 'Birla Institute of Technology and Science, Pilani',
                slug: 'bits-pilani',
                location: 'Pilani, Rajasthan',
                rating: null,
                image_url: 'https://images.unsplash.com/photo-1541339907198-e08756dedf3f?w=900&auto=format&fit=crop&q=80',
                description: 'All-India Institute for higher education deemed to be a university by UGC. Known for zero-attendance policy and Practice School.',
                is_top: true,
                streams: ['engineering', 'science'],
                gallery_images: [
                    { url: 'https://images.unsplash.com/photo-1541339907198-e08756dedf3f?w=900&auto=format&fit=crop&q=80', caption: 'Convocation Courtyard' },
                    { url: 'https://images.unsplash.com/photo-1519452575417-564c1401ecc0?w=900&auto=format&fit=crop&q=80', caption: 'Campus Clock Tower Walkway' },
                    { url: 'https://images.unsplash.com/photo-1498243691581-b145c3f54a5a?w=900&auto=format&fit=crop&q=80', caption: 'Innovation & Study Hall' },
                    { url: 'https://images.unsplash.com/photo-1571260899304-425eee4c7efc?w=900&auto=format&fit=crop&q=80', caption: 'Academic Lecture Complex' }
                ],
                details: {
                    established_year: '1964',
                    university_type: 'Private Deemed University',
                    accredited_by: 'NAAC A Grade',
                    campus_size_acres: '328'
                },
                placements: {
                    highest_package: 'Rs 60.75 Lakhs / year',
                    average_package: 'Rs 18.5 Lakhs / year',
                    top_recruiters: ['Amazon', 'Microsoft', 'Uber', 'Cisco', 'Texas Instruments']
                },
                facilities: ['Innovation Lab', 'Student Activity Center', 'High-Tech Classrooms', 'Auditorium', 'Sports Grounds'],
                courses_and_fees: [
                    { course: 'B.Tech Computer Science & Engineering', duration: '4 Years', fees: 'Rs 5.2 Lakhs / year' },
                    { course: 'B.Sc Data Science & AI', duration: '3 Years', fees: 'Rs 4.2 Lakhs / year' }
                ],
                courses: [
                    { slug: 'btech-cse', fee: 520000, fee_display: 'Rs 5.2 Lakhs / year', duration: '4 Years', eligibility: 'BITSAT score 320+' },
                    { slug: 'bsc-data-science', fee: 420000, fee_display: 'Rs 4.2 Lakhs / year', duration: '3 Years', eligibility: 'Class 12 80%+ PCM' },
                ],
            },
            {
                name: 'Indian Institute of Management, Ahmedabad',
                slug: 'iim-ahmedabad',
                location: 'Vastrapur, Ahmedabad, Gujarat',
                rating: null,
                image_url: 'https://images.unsplash.com/photo-1592280771190-3e2e4d571952?w=900&auto=format&fit=crop&q=80',
                description: 'The foremost management institute in India, consistently ranked amongst the top business schools globally.',
                is_top: true,
                streams: ['management'],
                gallery_images: [
                    { url: 'https://images.unsplash.com/photo-1592280771190-3e2e4d571952?w=900&auto=format&fit=crop&q=80', caption: 'Red Brick Heritage Plaza' },
                    { url: 'https://images.unsplash.com/photo-1497366216548-37526070297c?w=900&auto=format&fit=crop&q=80', caption: 'Executive Management Wing' },
                    { url: 'https://images.unsplash.com/photo-1524995997946-a1c2e315a42f?w=900&auto=format&fit=crop&q=80', caption: 'Vikram Sarabhai Library' },
                    { url: 'https://images.unsplash.com/photo-1523240795612-9a054b0db644?w=900&auto=format&fit=crop&q=80', caption: 'Syndicate Case Discussion Room' }
                ],
                details: {
                    established_year: '1961',
                    university_type: 'Autonomous Business School',
                    accredited_by: 'EQUIS Accredited',
                    campus_size_acres: '106'
                },
                placements: {
                    highest_package: 'Rs 1.15 Crore / year',
                    average_package: 'Rs 34.3 Lakhs / year',
                    top_recruiters: ['McKinsey & Co', 'BCG', 'Bain & Co', 'Morgan Stanley', 'Goldman Sachs']
                },
                facilities: ['Louis Kahn Plaza', 'Vikram Sarabhai Library', 'Executive Residence', 'Syndicate Rooms'],
                courses_and_fees: [
                    { course: 'Master of Business Administration (MBA)', duration: '2 Years', fees: 'Rs 25 Lakhs' }
                ],
                courses: [
                    { slug: 'mba-general', fee: 1250000, fee_display: 'Rs 25 Lakhs (2-Year Program)', duration: '2 Years', eligibility: 'CAT 99+ percentile and interview' },
                ],
            },
            {
                name: 'All India Institute of Medical Sciences',
                slug: 'aiims-new-delhi',
                location: 'Ansari Nagar, New Delhi, Delhi',
                rating: null,
                image_url: 'https://images.unsplash.com/photo-1584515979956-d9f6e5d09982?w=900&auto=format&fit=crop&q=80',
                description: 'Apex healthcare institute of India, established by an Act of Parliament with state-of-the-art super-specialty research wings.',
                is_top: true,
                streams: ['medical'],
                gallery_images: [
                    { url: 'https://images.unsplash.com/photo-1584515979956-d9f6e5d09982?w=900&auto=format&fit=crop&q=80', caption: 'Clinical Teaching Wing' },
                    { url: 'https://images.unsplash.com/photo-1576091160399-112ba8d25d1d?w=900&auto=format&fit=crop&q=80', caption: 'Medical Research Facility' },
                    { url: 'https://images.unsplash.com/photo-1524995997946-a1c2e315a42f?w=900&auto=format&fit=crop&q=80', caption: 'National Medical Library' },
                    { url: 'https://images.unsplash.com/photo-1580582932707-520aed937b7b?w=900&auto=format&fit=crop&q=80', caption: 'Academic Seminar Hall' }
                ],
                details: {
                    established_year: '1956',
                    university_type: 'Autonomous Medical Institute',
                    accredited_by: 'MCI / NMC Recognized',
                    campus_size_acres: '115'
                },
                placements: {
                    highest_package: 'Central Residency Pay Scale',
                    average_package: 'Rs 18.0 Lakhs / year',
                    top_recruiters: ['Apollo Hospitals', 'Fortis Healthcare', 'Max Healthcare', 'Medanta', 'AIIMS Residency']
                },
                facilities: ['Super Specialty Hospital', 'Digital Cadaver Lab', 'Trauma Center', 'Medical Research Library'],
                courses_and_fees: [
                    { course: 'Bachelor of Medicine, Bachelor of Surgery (MBBS)', duration: '5.5 Years', fees: 'Rs 1,628 (Subsidized)' }
                ],
                courses: [
                    { slug: 'mbbs', fee: 1628, fee_display: 'Subsidized Central Merit', duration: '5.5 Years', eligibility: 'NEET UG top 50 AIR rank' },
                ],
            },
            {
                name: 'National Institute of Design',
                slug: 'nid-ahmedabad',
                location: 'Paldi, Ahmedabad, Gujarat',
                rating: null,
                image_url: 'https://images.unsplash.com/photo-1509062522246-3755977927d7?w=900&auto=format&fit=crop&q=80',
                description: 'Institute of National Importance internationally renowned for education and research in industrial, textile, and communication design.',
                is_top: true,
                streams: ['design-architecture'],
                gallery_images: [
                    { url: 'https://images.unsplash.com/photo-1509062522246-3755977927d7?w=900&auto=format&fit=crop&q=80', caption: 'Industrial Design Studio' },
                    { url: 'https://images.unsplash.com/photo-1497366216548-37526070297c?w=900&auto=format&fit=crop&q=80', caption: 'Exhibition & Critique Hall' },
                    { url: 'https://images.unsplash.com/photo-1498243691581-b145c3f54a5a?w=900&auto=format&fit=crop&q=80', caption: 'Design Knowledge Center' },
                    { url: 'https://images.unsplash.com/photo-1523240795612-9a054b0db644?w=900&auto=format&fit=crop&q=80', caption: 'Collaborative Workshop' }
                ],
                details: {
                    established_year: '1961',
                    university_type: 'Institute of National Importance',
                    accredited_by: 'DPIIT, Ministry of Commerce',
                    campus_size_acres: '45'
                },
                placements: {
                    highest_package: 'Rs 30.0 Lakhs / year',
                    average_package: 'Rs 12.5 Lakhs / year',
                    top_recruiters: ['Tata Motors', 'Samsung Design', 'Frog Design', 'Adobe', 'Wipro Digital']
                },
                facilities: ['Design Prototyping Labs', 'Ergonomics Studio', 'Printing & Textile Workshops', 'Knowledge Resource Center'],
                courses_and_fees: [
                    { course: 'B.Des Industrial & Product Design', duration: '4 Years', fees: 'Rs 3.5 Lakhs / year' }
                ],
                courses: [
                    { slug: 'bdes-design', fee: 350000, fee_display: 'Rs 3.5 Lakhs / year', duration: '4 Years', eligibility: 'NID DAT Prelims & Mains' },
                ],
            },
        ];

        for (const u of universities) {
            const uniRes = await client.query(
                `INSERT INTO universities (
                    name, slug, location, rating, image_url, gallery_images, description,
                    admission_open, admission_year, is_top_university,
                    details, placements, facilities, courses_and_fees
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, 2026, $8, $9, $10, $11, $12)
                 ON CONFLICT (slug) DO UPDATE SET
                    name = EXCLUDED.name,
                    location = EXCLUDED.location,
                    rating = EXCLUDED.rating,
                    image_url = EXCLUDED.image_url,
                    gallery_images = CASE WHEN jsonb_array_length(COALESCE(universities.gallery_images, '[]'::jsonb)) = 0 THEN EXCLUDED.gallery_images ELSE universities.gallery_images END,
                    description = EXCLUDED.description,
                    admission_open = TRUE,
                    is_top_university = EXCLUDED.is_top_university,
                    details = EXCLUDED.details,
                    placements = EXCLUDED.placements,
                    facilities = EXCLUDED.facilities,
                    courses_and_fees = EXCLUDED.courses_and_fees
                 RETURNING id`,
                [
                    u.name,
                    u.slug,
                    u.location,
                    u.rating,
                    u.image_url,
                    JSON.stringify(u.gallery_images || []),
                    u.description,
                    u.is_top,
                    JSON.stringify(u.details),
                    JSON.stringify(u.placements),
                    u.facilities,
                    JSON.stringify(u.courses_and_fees)
                ]
            );
            const universityId = uniRes.rows[0].id;

            // Junctions: streams & top_streams
            for (const streamSlug of u.streams) {
                const streamId = streamMap.get(streamSlug);
                if (streamId) {
                    await client.query(
                        `INSERT INTO university_streams (university_id, stream_id)
                         VALUES ($1, $2)
                         ON CONFLICT DO NOTHING`,
                        [universityId, streamId]
                    );
                    if (u.is_top) {
                        await client.query(
                            `INSERT INTO top_university_streams (university_id, stream_id)
                             VALUES ($1, $2)
                             ON CONFLICT DO NOTHING`,
                            [universityId, streamId]
                        );
                    }
                }
            }

            // Offerings
            for (const courseOffer of u.courses) {
                const courseId = courseMap.get(courseOffer.slug);
                if (courseId) {
                    await client.query(
                        `INSERT INTO university_course_offerings (
                            university_id, course_id, fee_amount, fee_display, duration, eligibility, admission_year
                         ) VALUES ($1, $2, $3, $4, $5, $6, 2026)
                         ON CONFLICT (university_id, course_id) DO UPDATE SET
                            fee_amount = EXCLUDED.fee_amount,
                            fee_display = EXCLUDED.fee_display,
                            duration = EXCLUDED.duration,
                            eligibility = EXCLUDED.eligibility`,
                        [universityId, courseId, courseOffer.fee, courseOffer.fee_display, courseOffer.duration, courseOffer.eligibility]
                    );
                }
            }
        }

        // 4. Exam pages and Kolkata colleges use the same content as a live launch.
        await addExams(client);
        await addColleges(client);

        // 5. Optional administrator for a new local database. Existing accounts are never changed.
        const adminEmail = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
        const adminPassword = process.env.SEED_ADMIN_PASSWORD;
        if (adminEmail && adminPassword) {
            if (adminPassword.length < 12) throw new Error('SEED_ADMIN_PASSWORD must be at least 12 characters long');
            const { rowCount } = await client.query(
                `INSERT INTO users (full_name, email, password_hash, role)
                 VALUES ($1, $2, $3, 'admin'::user_role)
                 ON CONFLICT (email) DO NOTHING`,
                ['Administrator', adminEmail, await bcrypt.hash(adminPassword, 12)]
            );
            console.log(rowCount ? '[seed] Administrator created.' : '[seed] Administrator already exists, left unchanged.');
        }

        await client.query('COMMIT');
        console.log('[seed] Seeding completed successfully!');
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[seed] Seeding failed:', err);
        throw err;
    } finally {
        client.release();
    }
};

if (process.argv[1]?.endsWith('seed.mjs')) {
    runSeed()
        .then(() => closePool())
        .then(() => process.exit(0))
        .catch((err) => {
            console.error(err);
            process.exit(1);
        });
}

