export class ProblemError extends Error {
  constructor(
    public status: number,
    public type: string,
    public title: string,
    public detail: string,
    public instance?: string
  ) {
    super(detail);
    this.name = "ProblemError";
  }

  toProblem() {
    return {
      type: this.type,
      title: this.title,
      status: this.status,
      detail: this.detail,
      ...(this.instance && { instance: this.instance }),
    };
  }
}

export class ValidationError extends ProblemError {
  constructor(detail: string, instance?: string) {
    super(
      400,
      "urn:zk-bridge:problem:validation-error",
      "Validation Error",
      detail,
      instance
    );
  }
}

export class UnauthorizedError extends ProblemError {
  constructor() {
    super(
      401,
      "urn:zk-bridge:problem:unauthorized",
      "Unauthorized",
      "Missing or invalid authentication"
    );
  }
}

export class ForbiddenError extends ProblemError {
  constructor(detail: string) {
    super(
      403,
      "urn:zk-bridge:problem:forbidden",
      "Forbidden",
      detail
    );
  }
}

export class NotFoundError extends ProblemError {
  constructor(detail: string, instance?: string) {
    super(
      404,
      "urn:zk-bridge:problem:not-found",
      "Not Found",
      detail,
      instance
    );
  }
}

export class QueueFullError extends ProblemError {
  constructor(detail: string) {
    super(
      503,
      "urn:zk-bridge:problem:queue-full",
      "Service Unavailable",
      detail
    );
  }
}

export class DeviceUnreachableError extends ProblemError {
  constructor(detail: string, instance?: string) {
    super(
      502,
      "urn:zk-bridge:problem:device-unreachable",
      "Bad Gateway",
      detail,
      instance
    );
  }
}

export class RequestTimeoutError extends ProblemError {
  constructor(detail: string, instance?: string) {
    super(
      504,
      "urn:zk-bridge:problem:request-timeout",
      "Gateway Timeout",
      detail,
      instance
    );
  }
}

export function isProblemError(err: unknown): err is ProblemError {
  return err instanceof ProblemError;
}

export class ConflictError extends ProblemError {
  constructor(detail: string, instance?: string) {
    super(409, "urn:zk-bridge:problem:conflict", "Conflict", detail, instance);
  }
}

/** The device answered, but refused the operation (SDK returned false). */
export class DeviceRejectedError extends ProblemError {
  constructor(detail: string, instance?: string) {
    super(502, "urn:zk-bridge:problem:device-rejected", "Device Rejected", detail, instance);
  }
}
