/**
 * Application error hierarchy.
 *
 * AppErrors carry a stable machine-readable `code`, an HTTP `status` and an
 * `expose` flag. Only exposed errors have their message returned to clients;
 * everything else is reported as a generic internal error.
 */

export class AppError extends Error {
  /**
   * @param {string} code stable, machine-readable error code
   * @param {string} message human-readable message
   * @param {{ status?: number, details?: unknown, expose?: boolean, cause?: unknown }} [opts]
   */
  constructor(code, message, opts = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = this.constructor.name;
    this.code = code;
    this.status = opts.status ?? 500;
    this.details = opts.details;
    this.expose = opts.expose ?? this.status < 500;
  }
}

export class ValidationError extends AppError {
  constructor(message = 'The request is invalid.', details) {
    super('validation_failed', message, { status: 400, details });
  }
}

export class AuthenticationError extends AppError {
  constructor(message = 'Authentication is required.') {
    super('authentication_required', message, { status: 401 });
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'You do not have permission to perform this action.') {
    super('forbidden', message, { status: 403 });
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'The requested resource was not found.') {
    super('not_found', message, { status: 404 });
  }
}

export class MethodNotAllowedError extends AppError {
  constructor(allowed) {
    super('method_not_allowed', 'This method is not allowed for the requested resource.', {
      status: 405,
      details: { allowed },
    });
    this.allowed = allowed;
  }
}

export class ConflictError extends AppError {
  constructor(message = 'The request conflicts with the current state of the resource.', details) {
    super('conflict', message, { status: 409, details });
  }
}

export class PayloadTooLargeError extends AppError {
  constructor(limit) {
    super('payload_too_large', `The request body exceeds the ${limit} byte limit.`, { status: 413 });
  }
}

export class UnsupportedMediaTypeError extends AppError {
  constructor(expected = 'application/json') {
    super('unsupported_media_type', `The request body must be ${expected}.`, { status: 415 });
  }
}

export class RateLimitedError extends AppError {
  constructor(retryAfterSeconds) {
    super('rate_limited', 'Too many requests. Please try again later.', {
      status: 429,
      details: { retryAfterSeconds },
    });
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message = 'The service is temporarily unavailable.') {
    super('service_unavailable', message, { status: 503, expose: true });
  }
}
