import { createHash, timingSafeEqual } from 'node:crypto';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { config, isTest } from '../config/env.mjs';

// NOTE: the default in-memory store is per process. When running more than one
// API replica, supply a shared store (Redis/Postgres) via RATE_LIMIT_STORE.
const base = {
    windowMs: config.RATE_LIMIT_WINDOW_MS,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: () => isTest,
};

// ipKeyGenerator normalizes IPv6 to its /56 subnet so a single client cannot
// rotate addresses to escape the limit.
const ipKey = (req) => ipKeyGenerator(req.ip ?? '');
const keyByUserOrIp = (req) => (req.user?.id ? `user:${req.user.id}` : `ip:${ipKey(req)}`);

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const digest = (value) => createHash('sha256').update(value).digest();

/**
 * True for catalogue requests from our own frontend server. Every crawled page
 * makes some, and together they would use up one visitor's allowance. Nginx also
 * connects from loopback, so the shared secret is what separates the two.
 */
export const isFrontendServer = (req, secret = config.INTERNAL_SSR_SECRET) => {
    const presented = req.get('x-internal-ssr-secret');
    if (!secret || !presented || !LOOPBACK.has(req.socket.remoteAddress)) return false;
    return timingSafeEqual(digest(presented), digest(secret));
};

export const apiLimiter = rateLimit({
    ...base,
    skip: (req) => isTest || isFrontendServer(req),
    limit: config.RATE_LIMIT_MAX,
    message: { message: 'Too many requests. Please try again later.' },
});

export const authLimiter = rateLimit({
    ...base,
    limit: config.AUTH_RATE_LIMIT_MAX,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => `auth:${ipKey(req)}:${String(req.body?.email ?? '').toLowerCase()}`,
    message: { message: 'Too many authentication attempts. Please try again later.' },
});

// Counts successful requests too, because each one can send an email. The limit is per
// address across all emails; otpService also limits each email and the whole day.
export const otpSendLimiter = rateLimit({
    ...base,
    windowMs: 15 * 60 * 1000,
    limit: 20,
    keyGenerator: (req) => `otp-send:${ipKey(req)}`,
    message: { message: 'Too many code requests. Please try again later.' },
});

export const otpVerifyLimiter = rateLimit({
    ...base,
    windowMs: 15 * 60 * 1000,
    limit: 30,
    keyGenerator: (req) => `otp-verify:${ipKey(req)}`,
    message: { message: 'Too many attempts. Please try again later.' },
});

export const writeLimiter = rateLimit({
    ...base,
    limit: config.WRITE_RATE_LIMIT_MAX,
    keyGenerator: keyByUserOrIp,
    message: { message: 'Too many write operations. Please slow down.' },
});

export const searchLimiter = rateLimit({
    ...base,
    limit: config.SEARCH_RATE_LIMIT_MAX,
    keyGenerator: keyByUserOrIp,
    message: { message: 'Too many search requests. Please slow down.' },
});

export const contactLimiter = rateLimit({
    ...base,
    windowMs: 60 * 60 * 1000,
    limit: 5,
    keyGenerator: (req) => `contact:${ipKey(req)}`,
    message: { message: 'Too many contact submissions. Please try again later.' },
});

export const uploadLimiter = rateLimit({
    ...base,
    limit: config.UPLOAD_RATE_LIMIT_MAX,
    keyGenerator: keyByUserOrIp,
    message: { message: 'Too many upload requests. Please slow down.' },
});
