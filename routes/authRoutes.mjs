import crypto from 'node:crypto';
import { Router } from 'express';
import passport from 'passport';
import { timingSafeEqual } from 'node:crypto';
import {
    registerUser,
    verifySignup,
    sendOtp,
    resetPassword,
    loginUser,
    refreshToken,
    logoutUser,
    handleGoogleCallback,
    exchangeOauthCode,
} from '../controllers/authController.mjs';
import { validate } from '../utils/validate.mjs';
import {
    registerSchema,
    loginSchema,
    verifyOtpSchema,
    sendOtpSchema,
    resetPasswordSchema,
    oauthExchangeSchema,
} from '../schemas/authSchemas.mjs';
import { authLimiter, otpSendLimiter, otpVerifyLimiter } from '../middleware/rateLimiters.mjs';
import { asyncHandler } from '../utils/asyncHandler.mjs';
import {
    issueOauthStateCookie,
    clearOauthStateCookie,
    buildClientRedirectUrl,
    OAUTH_STATE_COOKIE_NAME,
} from '../utils/tokenUtils.mjs';

const router = Router();

router.post('/register', otpSendLimiter, validate({ body: registerSchema }), registerUser);
router.post('/send-otp', otpSendLimiter, validate({ body: sendOtpSchema }), sendOtp);
router.post('/verify-otp', otpVerifyLimiter, validate({ body: verifyOtpSchema }), verifySignup);
router.post('/reset-password', otpVerifyLimiter, validate({ body: resetPasswordSchema }), resetPassword);
router.post('/login', authLimiter, validate({ body: loginSchema }), loginUser);
router.post('/refresh', refreshToken);
router.post('/logout', logoutUser);
router.post('/oauth/exchange', validate({ body: oauthExchangeSchema }), exchangeOauthCode);

const safeEqual = (a, b) => {
    const left = Buffer.from(String(a ?? ''));
    const right = Buffer.from(String(b ?? ''));
    if (left.length !== right.length) return false;
    return timingSafeEqual(left, right);
};

const oauthErrorCodeFromMessage = (message = '') => {
    const text = String(message).toLowerCase();
    if (text.includes('no email')) return 'oauth_no_email';
    if (text.includes('not verified')) return 'oauth_unverified_email';
    if (text.includes('different google account')) return 'oauth_account_conflict';
    return 'oauth_failed';
};

const redirectOauthError = (res, code) => {
    clearOauthStateCookie(res);
    return res.redirect(302, buildClientRedirectUrl('/login', { error: code }));
};

// Issues an anti-CSRF state value and stores it in a short-lived HttpOnly cookie.
const beginGoogleAuth = asyncHandler(async (req, res, next) => {
    const state = crypto.randomBytes(24).toString('base64url');
    issueOauthStateCookie(res, state);
    return passport.authenticate('google', { scope: ['profile', 'email'], state, session: false })(req, res, next);
});

const verifyGoogleState = (req, res, next) => {
    if (req.query?.error) {
        const code = req.query.error === 'access_denied' ? 'oauth_cancelled' : 'oauth_failed';
        return redirectOauthError(res, code);
    }
    const expected = req.cookies?.[OAUTH_STATE_COOKIE_NAME];
    if (!expected || !safeEqual(expected, req.query?.state)) {
        return redirectOauthError(res, 'oauth_state');
    }
    return next();
};

router.get('/google', authLimiter, beginGoogleAuth);

router.get(
    '/google/callback',
    verifyGoogleState,
    (req, res, next) => {
        clearOauthStateCookie(res);
        passport.authenticate('google', { session: false, failWithError: true }, (err, user, info) => {
            if (err) {
                console.error(`[${req.id}] Google OAuth callback error:`, err?.message || err);
                return redirectOauthError(res, 'oauth_failed');
            }
            if (!user) {
                return redirectOauthError(res, oauthErrorCodeFromMessage(info?.message));
            }
            req.user = user;
            return next();
        })(req, res, next);
    },
    handleGoogleCallback
);

export default router;
