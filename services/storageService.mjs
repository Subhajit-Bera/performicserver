import crypto from 'node:crypto';
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { config, isProduction } from '../config/env.mjs';
import { ApiError } from '../utils/ApiError.mjs';

export const UPLOAD_CATEGORIES = Object.freeze({
    'university-cover': {
        prefix: 'universities/covers',
        maxBytes: 5 * 1024 * 1024,
        maxWidth: 1600,
        maxHeight: null,
        quality: 80,
    },
    'university-gallery': {
        prefix: 'universities/gallery',
        maxBytes: 5 * 1024 * 1024,
        maxWidth: 1600,
        maxHeight: null,
        quality: 80,
    },
    'partner-logo': {
        prefix: 'partners/logos',
        maxBytes: 2 * 1024 * 1024,
        maxWidth: 512,
        maxHeight: 512,
        quality: 85,
    },
});

const ALLOWED_FORMATS = new Set(['jpeg', 'png', 'webp']);
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const VALID_KEY_PATTERN = /^(universities\/covers|universities\/gallery|partners\/logos)\/[0-9a-f-]{36}\.webp$/i;

let cachedClient = null;
let overrideClient = null;

const getPublicBaseUrl = () => {
    const base = (process.env.R2_PUBLIC_BASE_URL || config.R2_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
    return base;
};

const getBucketName = () => (process.env.R2_BUCKET_NAME || config.R2_BUCKET_NAME || '').trim();

const getR2Config = () => {
    const accountId = (process.env.R2_ACCOUNT_ID || config.R2_ACCOUNT_ID || '').trim();
    const accessKeyId = (process.env.R2_ACCESS_KEY_ID || config.R2_ACCESS_KEY_ID || '').trim();
    const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || config.R2_SECRET_ACCESS_KEY || '').trim();
    const bucket = getBucketName();
    const publicBaseUrl = getPublicBaseUrl();

    if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !publicBaseUrl) {
        throw new ApiError(
            503,
            'Image storage is not configured. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, and R2_PUBLIC_BASE_URL.'
        );
    }
    const allowR2Dev = ['true', '1'].includes(String(process.env.ALLOW_R2_DEV_PUBLIC_URL || '').toLowerCase()) || config.ALLOW_R2_DEV_PUBLIC_URL;
    if (isProduction && !allowR2Dev && /\.r2\.dev(?:\/|$)/i.test(publicBaseUrl)) {
        throw new ApiError(500, 'R2_PUBLIC_BASE_URL must use a custom domain in production, or set ALLOW_R2_DEV_PUBLIC_URL=true for temporary demo mode.');
    }
    return { accountId, accessKeyId, secretAccessKey, bucket, publicBaseUrl };
};

const getClient = () => {
    if (overrideClient) return overrideClient;
    if (cachedClient) return cachedClient;
    const { accountId, accessKeyId, secretAccessKey } = getR2Config();
    cachedClient = new S3Client({
        region: 'auto',
        endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
        credentials: { accessKeyId, secretAccessKey },
    });
    return cachedClient;
};

export const setStorageClientForTests = (client) => {
    overrideClient = client;
};

export const isOwnedAssetUrl = (url) => {
    const base = getPublicBaseUrl();
    if (!base || typeof url !== 'string') return false;
    return url.trim().startsWith(`${base}/`);
};

export const extractKeyFromUrl = (url) => {
    if (!isOwnedAssetUrl(url)) return null;
    const base = getPublicBaseUrl();
    const key = url.trim().slice(base.length + 1).split('?')[0].split('#')[0];
    if (!VALID_KEY_PATTERN.test(key)) return null;
    return key;
};

export const validateCategory = (category) => {
    const key = typeof category === 'string' ? category.trim() : '';
    const spec = UPLOAD_CATEGORIES[key];
    if (!spec) {
        throw ApiError.badRequest(
            `Invalid upload category. Expected one of: ${Object.keys(UPLOAD_CATEGORIES).join(', ')}`
        );
    }
    return { category: key, spec };
};

export const processImageBuffer = async (buffer, category) => {
    const { spec } = validateCategory(category);
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw ApiError.badRequest('Empty image file');
    }
    if (buffer.length > spec.maxBytes) {
        const maxMb = Math.round((spec.maxBytes / (1024 * 1024)) * 10) / 10;
        throw new ApiError(413, `Image exceeds the maximum size of ${maxMb} MB for ${category}`);
    }

    // Reject obvious raw SVG/XML payloads before decoding, then inspect real image bytes via sharp.
    const head = buffer.subarray(0, 512).toString('utf8');
    if (/<svg[\s>]/i.test(head)) {
        throw ApiError.badRequest('SVG uploads are not allowed. Upload a PNG, JPEG, or WebP image.');
    }

    let metadata;
    try {
        metadata = await sharp(buffer, { limitInputPixels: 40_000_000 }).metadata();
    } catch {
        throw ApiError.badRequest('Uploaded file is not a valid image');
    }

    if (!metadata?.format || !ALLOWED_FORMATS.has(metadata.format)) {
        throw ApiError.badRequest('Only JPEG, PNG, and WebP images are allowed');
    }

    // .rotate() auto-orients from EXIF; sharp strips metadata by default when withMetadata() is omitted.
    const resizeOptions = spec.maxHeight
        ? { width: spec.maxWidth, height: spec.maxHeight, fit: 'inside', withoutEnlargement: true }
        : { width: spec.maxWidth, fit: 'inside', withoutEnlargement: true };

    const { data, info } = await sharp(buffer, { limitInputPixels: 40_000_000 })
        .rotate()
        .resize(resizeOptions)
        .webp({ quality: spec.quality, alphaQuality: 90 })
        .toBuffer({ resolveWithObject: true });

    return {
        buffer: data,
        size: info.size,
        width: info.width,
        height: info.height,
        contentType: 'image/webp',
    };
};

export const uploadImage = async ({ buffer, category }) => {
    const { spec } = validateCategory(category);
    const processed = await processImageBuffer(buffer, category);
    const { bucket, publicBaseUrl } = overrideClient
        ? {
            bucket: getBucketName() || 'test-bucket',
            publicBaseUrl: getPublicBaseUrl() || 'https://assets.performic.in',
        }
        : getR2Config();

    const key = `${spec.prefix}/${crypto.randomUUID()}.webp`;
    const client = getClient();

    await client.send(
        new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: processed.buffer,
            ContentType: processed.contentType,
            CacheControl: IMMUTABLE_CACHE_CONTROL,
        })
    );

    return {
        url: `${publicBaseUrl}/${key}`,
        key,
        size: processed.size,
        width: processed.width,
        height: processed.height,
    };
};

export const deleteObjectByKeyOrUrl = async ({ key, url } = {}) => {
    let targetKey = null;
    if (key) {
        const cleanKey = String(key).trim();
        if (!VALID_KEY_PATTERN.test(cleanKey)) {
            throw ApiError.badRequest('Invalid asset key');
        }
        targetKey = cleanKey;
    } else if (url) {
        targetKey = extractKeyFromUrl(url);
        if (!targetKey) return { deleted: false, skipped: true };
    } else {
        return { deleted: false, skipped: true };
    }

    const bucket = overrideClient ? (getBucketName() || 'test-bucket') : getR2Config().bucket;
    const client = getClient();

    try {
        await client.send(
            new DeleteObjectCommand({
                Bucket: bucket,
                Key: targetKey,
            })
        );
        return { deleted: true, key: targetKey };
    } catch (error) {
        const code = error?.name || error?.Code || error?.$metadata?.httpStatusCode;
        if (code === 'NoSuchKey' || code === 'NotFound' || code === 404) {
            console.warn(`[storage] object already missing during delete: ${targetKey}`);
            return { deleted: false, missing: true, key: targetKey };
        }
        console.warn(`[storage] non-fatal delete failure for ${targetKey}: ${error?.message || error}`);
        return { deleted: false, error: error?.message || 'delete failed', key: targetKey };
    }
};

export const deleteAssetsSafely = async (urls = []) => {
    const unique = [...new Set(urls.filter((u) => isOwnedAssetUrl(u)))];
    if (unique.length === 0) return [];
    return Promise.all(unique.map((url) => deleteObjectByKeyOrUrl({ url })));
};
