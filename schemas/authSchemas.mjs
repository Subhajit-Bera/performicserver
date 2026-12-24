import { z } from 'zod';

const emailSchema = z
    .string()
    .trim()
    .min(3, 'Email is required')
    .max(254, 'Email is too long')
    .refine((value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value), 'Provide a valid email address')
    .transform((value) => value.toLowerCase());

const passwordSchema = z
    .string()
    .min(8, 'Password must be at least 8 characters long')
    .max(200, 'Password is too long');

// Clients in this codebase mix camelCase and snake_case field names. Normalising
// on the server keeps one canonical shape internally without breaking either caller.
const acceptAliases = (aliases) => (value) => {
    if (!value || typeof value !== 'object') return value;
    const normalized = { ...value };
    for (const [canonical, alternatives] of Object.entries(aliases)) {
        if (normalized[canonical] !== undefined) continue;
        const found = alternatives.find((alias) => normalized[alias] !== undefined);
        if (found) normalized[canonical] = normalized[found];
    }
    return normalized;
};

const withAliases = (schema, aliases) => z.preprocess(acceptAliases(aliases), schema);

const optionalText = (max) =>
    z
        .string()
        .trim()
        .max(max)
        .nullish()
        .transform((value) => (value === '' ? null : value));

export const registerSchema = withAliases(
    z.object({
        fullName: z.string().trim().min(2, 'Full name is required').max(100),
        email: emailSchema,
        password: passwordSchema,
    }),
    { fullName: ['full_name', 'name'] }
);

export const loginSchema = z.object({
    email: emailSchema,
    password: z.string().min(1, 'Password is required').max(200),
});

const requestTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Invalid request token');
const codeSchema = z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code');

export const verifyOtpSchema = z.object({ requestToken: requestTokenSchema, code: codeSchema });

// A password reset is asked for by email. A sign-up resend is asked for by its token.
export const sendOtpSchema = z.union([
    z.object({
        purpose: z.literal('password_reset'),
        email: emailSchema,
        requestToken: requestTokenSchema.optional(),
    }),
    z.object({ purpose: z.literal('signup').default('signup'), requestToken: requestTokenSchema }),
]);

export const resetPasswordSchema = z.object({
    requestToken: requestTokenSchema,
    code: codeSchema,
    newPassword: passwordSchema,
});

export const oauthExchangeSchema = z.object({
    code: z.string().min(16, 'Invalid authorization code').max(128),
});

export const profileUpdateSchema = withAliases(
    z.object({
        fullName: z.string().trim().min(2).max(100).optional(),
        phoneNumber: z
            .string()
            .trim()
            .max(20)
            .refine((value) => value === '' || /^[0-9+\-\s()]{6,20}$/.test(value), 'Provide a valid phone number')
            .nullish()
            .transform((value) => (value === '' ? null : value)),
        whatsAppNumber: z
            .string()
            .trim()
            .max(20)
            .refine((value) => value === '' || /^[0-9+\-\s()]{6,20}$/.test(value), 'Provide a valid WhatsApp number')
            .nullish()
            .transform((value) => (value === '' ? null : value)),
        stateHometown: optionalText(100),
        choiceOfStream: optionalText(100),
        choiceOfStreamOther: optionalText(100),
        entryLevel: optionalText(100),
        entryLevelOther: optionalText(100),
        howHeard: optionalText(100),
        howHeardOther: optionalText(100),
    }),
    {
        fullName: ['full_name'],
        phoneNumber: ['phone_number'],
        whatsAppNumber: ['whatsapp_number', 'whatsApp_number'],
        stateHometown: ['state_hometown'],
        choiceOfStream: ['choice_of_stream'],
        choiceOfStreamOther: ['choice_of_stream_other'],
        entryLevel: ['entry_level'],
        entryLevelOther: ['entry_level_other'],
        howHeard: ['how_heard'],
        howHeardOther: ['how_heard_other'],
    }
);

export const applySchema = withAliases(
    z.object({
        universityId: z.coerce.number().int().positive('universityId must be a positive integer'),
        courseOfferingId: z.coerce.number().int().positive().nullish(),
        courseOfferingIds: z.array(z.coerce.number().int().positive()).max(50).optional(),
        courseName: z.string().trim().min(1).max(255).nullish(),
        courseNames: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    }),
    {
        universityId: ['university_id'],
        courseOfferingId: ['course_offering_id'],
        courseName: ['course_name'],
        courseNames: ['course_names'],
    }
);

export const bookAppointmentSchema = withAliases(
    z.object({
        date: z.coerce
            .date({ message: 'A valid appointment date is required' })
            .refine((value) => value.getTime() > Date.now(), 'Select a future date and time'),
        notes: z
            .string()
            .trim()
            .max(1000, 'Notes must be 1000 characters or fewer')
            .nullish()
            .transform((value) => (value === '' ? null : value)),
    }),
    { date: ['appointment_date', 'appointmentDate', 'slot'] }
);

export const contactSchema = z.object({
    name: z.string().trim().min(2, 'Name is required').max(120),
    email: emailSchema,
    phone: z
        .string()
        .trim()
        .max(30)
        .refine((value) => value === '' || /^[0-9+\-\s()]{6,30}$/.test(value), 'Provide a valid phone number')
        .nullish()
        .transform((value) => (value === '' ? null : value)),
    message: z.string().trim().min(5, 'Message is required').max(4000),
});

export const idParamSchema = z.object({
    id: z.coerce.number().int().positive(),
});

export const slugParamSchema = z.object({
    slug: z.string().trim().min(1).max(255),
});
