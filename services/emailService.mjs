import nodemailer from 'nodemailer';
import { config, isTest } from '../config/env.mjs';
import { log } from '../middleware/requestContext.mjs';

const SEND_TIMEOUT_MS = 10_000;

const COPY = {
    signup: {
        subject: 'Your PerFormic sign-up code',
        intro: 'Use this code to finish creating your PerFormic account:',
        ignore: 'If you did not try to sign up, ignore this email. No account is created without the code.',
    },
    password_reset: {
        subject: 'Your PerFormic password reset code',
        intro: 'Use this code to set a new password for your PerFormic account:',
        ignore: 'If you did not ask for this, ignore this email. Your password stays the same.',
    },
};

let transport = null;
let overrideSender = null;

const getTransport = () => {
    transport ??= nodemailer.createTransport({
        host: config.SMTP_HOST,
        port: config.SMTP_PORT,
        secure: false,
        requireTLS: true,
        auth: { user: config.SMTP_USER, pass: config.SMTP_PASS },
        connectionTimeout: SEND_TIMEOUT_MS,
        greetingTimeout: SEND_TIMEOUT_MS,
        socketTimeout: SEND_TIMEOUT_MS,
    });
    return transport;
};

export const setEmailSenderForTests = (sender) => {
    overrideSender = sender;
};

const withTimeout = (promise) => {
    let timer;
    const timeout = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Email send timed out')), SEND_TIMEOUT_MS);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/** Sends one code. Rejects when the mail server does not accept it within ten seconds. */
export const sendCodeEmail = async ({ to, purpose, code, validMinutes }) => {
    if (overrideSender) return overrideSender({ to, purpose, code });
    if (isTest) return undefined;
    if (config.EMAIL_MODE === 'console') {
        // env.mjs refuses this mode in production, so codes never reach production logs.
        log('info', '[email] console mode, nothing was sent', { to, purpose, code });
        return undefined;
    }

    const { subject, intro, ignore } = COPY[purpose];
    const validity = `It works for ${validMinutes} minutes. Never share it with anyone, including PerFormic staff.`;
    return withTimeout(
        getTransport().sendMail({
            from: config.EMAIL_FROM,
            to,
            subject,
            text: `${intro}\n\n${code}\n\n${validity}\n\n${ignore}\n\nPerFormic\nhttps://performic.in`,
            html: `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#1f2937;max-width:480px">
<p>${intro}</p>
<p style="font-size:32px;font-weight:bold;letter-spacing:6px;margin:24px 0">${code}</p>
<p>${validity}</p>
<p style="color:#6b7280">${ignore}</p>
<p>PerFormic<br><a href="https://performic.in">performic.in</a></p>
</div>`,
        })
    );
};
