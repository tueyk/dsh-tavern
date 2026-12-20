class ServiceError(Exception):
    """An error that can be safely returned to an HTTP client."""

    def __init__(self, status, code, message, extra=None):
        super().__init__(message)
        self.status = int(status)
        self.code = str(code)
        self.message = str(message)
        self.extra = extra or {}
