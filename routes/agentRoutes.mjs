import { Router } from 'express';
import { authMiddleware, agentMiddleware } from '../middleware/authMiddleware.mjs';
import { searchUser, referUser, referExternalStudent, getMyReferrals } from '../controllers/agentController.mjs';
import { searchLimiter, writeLimiter } from '../middleware/rateLimiters.mjs';
import { validate } from '../utils/validate.mjs';
import { z } from 'zod';

const searchQuerySchema = z.object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(120),
    contact: z.string().trim().min(3, 'Email or phone number is required').max(120),
});

const referBodySchema = z.preprocess(
    (value) => {
        if (!value || typeof value !== 'object') return value;
        const body = { ...value };
        if (body.userId === undefined && body.user_id !== undefined) body.userId = body.user_id;
        return body;
    },
    z.object({ userId: z.coerce.number().int().positive() })
);

const referExternalSchema = z.preprocess(
    (value) => {
        if (!value || typeof value !== 'object') return value;
        const body = { ...value };
        if (body.studentName === undefined) {
            body.studentName = body.student_name ?? body.fullName ?? body.full_name ?? body.name;
        }
        if (body.phoneNumber === undefined) {
            body.phoneNumber = body.phone_number ?? body.phone ?? body.mobile ?? body.number;
        }
        if (body.universityName === undefined) {
            body.universityName = body.university_name ?? body.university;
        }
        if (body.stream === undefined) {
            body.stream = body.choice_of_stream ?? body.choiceOfStream;
        }
        if (body.address === undefined) {
            body.address = body.location ?? body.state_hometown;
        }
        return body;
    },
    z.object({
        studentName: z.string().trim().min(2, 'Student name must be at least 2 characters').max(120),
        email: z
            .string()
            .trim()
            .min(3, 'Email is required')
            .max(254)
            .refine((v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), 'Provide a valid email address')
            .transform((v) => v.toLowerCase()),
        phoneNumber: z
            .string()
            .trim()
            .refine((v) => /^[0-9+\-\s()]{6,20}$/.test(v), 'Provide a valid phone number'),
        stream: z.string().trim().max(120).optional().nullable().transform((v) => (v === '' ? null : v)),
        universityName: z.string().trim().max(255).optional().nullable().transform((v) => (v === '' ? null : v)),
        address: z.string().trim().max(1000).optional().nullable().transform((v) => (v === '' ? null : v)),
    })
);

const router = Router();
router.use(authMiddleware, agentMiddleware);

router.get('/search-user', searchLimiter, validate({ query: searchQuerySchema }), searchUser);
router.post('/refer-user', writeLimiter, validate({ body: referBodySchema }), referUser);
router.post('/refer-external', writeLimiter, validate({ body: referExternalSchema }), referExternalStudent);
router.get('/my-referrals', getMyReferrals);

export default router;
