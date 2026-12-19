import multer from 'multer';
import { ApiError } from '../utils/ApiError.mjs';
import { asyncHandler } from '../utils/asyncHandler.mjs';
import {
    uploadImage,
    deleteObjectByKeyOrUrl,
    deleteAssetsSafely,
    validateCategory,
} from '../services/storageService.mjs';

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_BATCH_FILES = 12;

export const uploadMiddleware = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: MAX_UPLOAD_BYTES,
        files: MAX_BATCH_FILES,
    },
}).fields([
    { name: 'file', maxCount: 1 },
    { name: 'files', maxCount: MAX_BATCH_FILES },
]);

export const uploadAsset = asyncHandler(async (req, res) => {
    const { category } = validateCategory(req.body?.category);
    const singleFiles = Array.isArray(req.files?.file) ? req.files.file : [];
    const batchFiles = Array.isArray(req.files?.files) ? req.files.files : [];
    const allFiles = [...singleFiles, ...batchFiles];

    if (allFiles.length === 0) {
        throw ApiError.badRequest('No image file provided. Send a multipart field named "file" or "files".');
    }

    if (singleFiles.length === 1 && batchFiles.length === 0) {
        const uploaded = await uploadImage({ buffer: singleFiles[0].buffer, category });
        return res.status(201).json(uploaded);
    }

    const uploadedItems = [];
    try {
        for (const file of allFiles) {
            const uploaded = await uploadImage({ buffer: file.buffer, category });
            uploadedItems.push(uploaded);
        }
    } catch (error) {
        // Avoid leaving orphan objects in R2 if a later file in a batch fails validation or upload.
        if (uploadedItems.length > 0) {
            await deleteAssetsSafely(uploadedItems.map((item) => item.url)).catch(() => {});
        }
        throw error;
    }

    return res.status(201).json({ items: uploadedItems });
});

export const deleteAsset = asyncHandler(async (req, res) => {
    const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';

    if (!key && !url) {
        throw ApiError.badRequest('Provide either "key" or "url" to delete.');
    }

    const result = await deleteObjectByKeyOrUrl({ key: key || undefined, url: url || undefined });
    return res.json(result);
});
