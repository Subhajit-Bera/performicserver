export class ApiError extends Error {
    constructor(status, message, details) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.expose = true;
        if (details) this.details = details;
    }

    static badRequest(message = 'Invalid request', details) {
        return new ApiError(400, message, details);
    }

    static unauthorized(message = 'Authentication required') {
        return new ApiError(401, message);
    }

    static forbidden(message = 'You do not have access to this resource') {
        return new ApiError(403, message);
    }

    static notFound(message = 'Resource not found') {
        return new ApiError(404, message);
    }

    static conflict(message = 'Resource already exists', details) {
        return new ApiError(409, message, details);
    }

    static unprocessable(message = 'Request could not be processed', details) {
        return new ApiError(422, message, details);
    }

    static tooMany(message = 'Too many requests', details) {
        return new ApiError(429, message, details);
    }

    static unavailable(message = 'Service temporarily unavailable', details) {
        return new ApiError(503, message, details);
    }
}

export default ApiError;
