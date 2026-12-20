export class SyncError extends Error {
  constructor(code, message, details) {
    super(message || code)
    this.name = 'SyncError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

export class ApiError extends SyncError {
  constructor(status, code, message, details) {
    super(code, message, details)
    this.name = 'ApiError'
    this.status = status
    this.apiCode = code
  }
}

export function fail(code, message, details) {
  throw new SyncError(code, message, details)
}
