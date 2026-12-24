import 'dotenv/config';
import { z } from 'zod';

const secret = (name) =>
    z
        .string({ message: `${name} is required` })
        .min(1, `${name} is required`)
        .refine((value) => value.length >= 32, {
            message: `${name} should be at least 32 characters; rotate it before production use`,
        });

const schema = z.object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    // Only this machine can reach the API directly. Nginx is the public entry point.
    HOST: z.string().trim().min(1).default('127.0.0.1'),
    PORT: z.coerce.number().int().positive().max(65535).default(3001),

    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    DB_SSL_CA_FILE: z.string().min(1).optional(),
    DB_SSL_REJECT_UNAUTHORIZED: z
        .enum(['true', 'false', '1', '0'])
        .default('true')
        .transform((value) => value === 'true' || value === '1'),
    DB_POOL_MAX: z.coerce.number().int().positive().max(200).default(20),
    DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
    DB_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),

    JWT_ACCESS_SECRET: secret('JWT_ACCESS_SECRET'),
    JWT_REFRESH_SECRET: secret('JWT_REFRESH_SECRET'),
    ACCESS_TOKEN_TTL: z.string().min(2).default('15m'),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().max(90).default(7),

    CLIENT_URL: z.string().min(1, 'CLIENT_URL is required'),
    SERVER_URL: z.string().min(1, 'SERVER_URL is required'),

    GOOGLE_CLIENT_ID: z.string().min(1, 'GOOGLE_CLIENT_ID is required'),
    GOOGLE_CLIENT_SECRET: z.string().min(1, 'GOOGLE_CLIENT_SECRET is required'),
    OAUTH_CODE_TTL_SECONDS: z.coerce.number().int().positive().max(600).default(120),

    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(600),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),
    WRITE_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),
    SEARCH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),
    UPLOAD_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(40),

    // Cloudflare R2 object storage (optional until configured; required at upload runtime)
    R2_ACCOUNT_ID: z.string().trim().optional().default(''),
    R2_ACCESS_KEY_ID: z.string().trim().optional().default(''),
    R2_SECRET_ACCESS_KEY: z.string().trim().optional().default(''),
    R2_BUCKET_NAME: z.string().trim().optional().default(''),
    R2_PUBLIC_BASE_URL: z
        .string()
        .trim()
        .optional()
        .default('')
        .transform((value) => value.replace(/\/+$/, ''))
        .refine(
            (value) => !value || /^https:\/\/[^/\s]+/i.test(value),
            { message: 'R2_PUBLIC_BASE_URL must start with https://' }
        ),
    // Set to 'true' only on temporary demo deployments before attaching a custom domain like assets.performic.in
    ALLOW_R2_DEV_PUBLIC_URL: z
        .enum(['true', 'false', '1', '0'])
        .default('false')
        .transform((value) => value === 'true' || value === '1'),

    // Shared with the frontend server so that its own catalogue requests skip the general rate limit.
    INTERNAL_SSR_SECRET: z.string().trim().optional().default(''),

    // Emailed codes for sign-up and password reset
    OTP_SECRET: z.string().trim().optional().default(''),
    EMAIL_MODE: z.enum(['smtp', 'console']).optional(),
    EMAIL_DAILY_LIMIT: z.coerce.number().int().positive().default(90),
    EMAIL_FROM: z.string().trim().min(3).default('PerFormic <no-reply@performic.in>'),
    SMTP_HOST: z.string().trim().optional().default(''),
    SMTP_PORT: z.coerce.number().int().positive().max(65535).default(587),
    SMTP_USER: z.string().trim().optional().default(''),
    SMTP_PASS: z.string().optional().default(''),

    // Time to receive one whole request. A batch of photos needs more than 30 seconds on a slow connection.
    REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(120000),
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(3).default(0),
    SCHEDULER_INTERVAL_MINUTES: z.coerce.number().int().positive().default(10),
    ENABLE_SCHEDULER: z
        .enum(['true', 'false', '1', '0'])
        .default('true')
        .transform((value) => value === 'true' || value === '1'),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
});

const DEV_OTP_SECRET = 'development-only-otp-secret-never-used-in-production';

const checked = schema
    .superRefine((value, ctx) => {
        const production = value.NODE_ENV === 'production';
        const fail = (path, message) => ctx.addIssue({ code: 'custom', path: [path], message });

        for (const name of ['INTERNAL_SSR_SECRET', 'OTP_SECRET']) {
            if ((production || value[name]) && value[name].length < 32) {
                fail(name, `${name} must be at least 32 characters`);
            }
        }
        if (production && value.EMAIL_MODE === 'console') {
            fail('EMAIL_MODE', 'console mode writes codes to the log and is not allowed in production');
        }
        if (value.EMAIL_MODE === 'smtp' || (production && !value.EMAIL_MODE)) {
            for (const name of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS']) {
                if (!value[name]) fail(name, `${name} is required to send email`);
            }
        }
    })
    .transform((value) => ({
        ...value,
        OTP_SECRET: value.OTP_SECRET || DEV_OTP_SECRET,
        EMAIL_MODE: value.EMAIL_MODE ?? (value.NODE_ENV === 'production' ? 'smtp' : 'console'),
    }));

const parsed = checked.safeParse(process.env);

if (!parsed.success) {
    const details = parsed.error.issues
        .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('\n');
    console.error('[config] Invalid or missing environment configuration:\n' + details);
    process.exit(1);
}

if (
    parsed.data.NODE_ENV === 'production' &&
    !parsed.data.ALLOW_R2_DEV_PUBLIC_URL &&
    /\.r2\.dev(?:\/|$)/i.test(parsed.data.R2_PUBLIC_BASE_URL)
) {
    console.error('[config] R2_PUBLIC_BASE_URL must use a custom domain (e.g. https://assets.performic.in) in production, or set ALLOW_R2_DEV_PUBLIC_URL=true for temporary demo mode.');
    process.exit(1);
}

export const config = Object.freeze(parsed.data);
export const isProduction = config.NODE_ENV === 'production';
export const isTest = config.NODE_ENV === 'test';
