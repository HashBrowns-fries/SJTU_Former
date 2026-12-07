/**
 * Typed error hierarchy and deterministic exit codes for AI-Agent consumption.
 */

export const EXIT_CODES = {
  OK: 0,
  RUNTIME_OR_API: 1,
  USAGE: 2,
  AUTH: 3,
  PERMISSION: 4,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export interface ErrnoMeta {
  readonly ecode: string;
  readonly summary: string;
  readonly hint: string;
  readonly retryable: boolean;
}

export const ERRNO_CATALOG: Readonly<Record<number, ErrnoMeta>> = {
  0: {
    ecode: "SUCCEED",
    summary: "Success",
    hint: "",
    retryable: false,
  },
  9999: {
    ecode: "PARTIAL_TIMEOUT",
    summary: "Aggregator partial timeout",
    hint: "Upstream returned partial timeout (errno 9999), but entities data is still usable.",
    retryable: false,
  },
  10001: {
    ecode: "BAD_PARAMETERS",
    summary: "Bad or missing implicit parameters",
    hint: "Check required form/query parameters (e.g. suggest settings or fieldChanging context).",
    retryable: false,
  },
  10005: {
    ecode: "ACCESS_DENIED",
    summary: "Access denied or wrong ID type",
    hint: "Verify permissions and ensure numeric entryId (not UUID instanceId) is used for progress.",
    retryable: false,
  },
  10091: {
    ecode: "SAFETY_PROTECTION_CSRF",
    summary: "CSRF token missing or expired",
    hint: "Extract fresh token from entities[0] and retry once.",
    retryable: true,
  },
  50001: {
    ecode: "THING_NOT_FOUND",
    summary: "Thing ID not found",
    hint: "Target task may be a non-form thing rather than an InfoPlus workflow.",
    retryable: false,
  },
};

export interface ErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly exitCode: ExitCode;
  readonly errno?: number;
  readonly ecode?: string;
  readonly hint?: string;
  readonly retryable: boolean;
  readonly origin?: string;
}

export class SjtuFormError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;
  readonly errno?: number;
  readonly ecode?: string;
  readonly hint?: string;
  readonly retryable: boolean;
  readonly origin?: string;

  constructor(opts: {
    code: string;
    message: string;
    exitCode?: ExitCode;
    errno?: number;
    ecode?: string;
    hint?: string;
    retryable?: boolean;
    origin?: string;
    cause?: unknown;
  }) {
    super(opts.message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "SjtuFormError";
    this.code = opts.code;
    this.exitCode = opts.exitCode ?? EXIT_CODES.RUNTIME_OR_API;
    if (opts.errno !== undefined) this.errno = opts.errno;
    if (opts.ecode !== undefined) this.ecode = opts.ecode;
    if (opts.hint !== undefined) this.hint = opts.hint;
    this.retryable = opts.retryable ?? false;
    if (opts.origin !== undefined) this.origin = opts.origin;
  }

  toPayload(): ErrorPayload {
    const payload: ErrorPayload = {
      code: this.code,
      message: this.message,
      exitCode: this.exitCode,
      retryable: this.retryable,
    };
    return {
      ...payload,
      ...(this.errno !== undefined ? { errno: this.errno } : {}),
      ...(this.ecode !== undefined ? { ecode: this.ecode } : {}),
      ...(this.hint !== undefined ? { hint: this.hint } : {}),
      ...(this.origin !== undefined ? { origin: this.origin } : {}),
    };
  }
}

export class SessionExpiredError extends SjtuFormError {
  constructor(origin: string, message: string, hint?: string) {
    super({
      code: "SESSION_EXPIRED",
      message,
      exitCode: EXIT_CODES.AUTH,
      ecode: "USER_LOGIN_REQUIRED",
      hint: hint ?? `Re-export fresh cookies for ${origin} from your browser and update env/cookie file.`,
      retryable: false,
      origin,
    });
    this.name = "SessionExpiredError";
  }
}

export class ConfigError extends SjtuFormError {
  constructor(message: string, hint?: string) {
    super({
      code: "CONFIG_ERROR",
      message,
      exitCode: EXIT_CODES.AUTH,
      ...(hint !== undefined ? { hint } : {}),
      retryable: false,
    });
    this.name = "ConfigError";
  }
}

export class ValidationError extends SjtuFormError {
  constructor(message: string, hint?: string) {
    super({
      code: "VALIDATION_ERROR",
      message,
      exitCode: EXIT_CODES.USAGE,
      ...(hint !== undefined ? { hint } : {}),
      retryable: false,
    });
    this.name = "ValidationError";
  }
}

export class PermissionDeniedError extends SjtuFormError {
  constructor(message: string, hint?: string) {
    super({
      code: "PERMISSION_DENIED",
      message,
      exitCode: EXIT_CODES.PERMISSION,
      ...(hint !== undefined ? { hint } : {}),
      retryable: false,
    });
    this.name = "PermissionDeniedError";
  }
}

export class ApiError extends SjtuFormError {
  constructor(opts: {
    origin: string;
    errno?: number;
    ecode?: string;
    message: string;
    hint?: string;
    retryable?: boolean;
  }) {
    const meta = opts.errno !== undefined ? ERRNO_CATALOG[opts.errno] : undefined;
    const resolvedEcode = opts.ecode ?? meta?.ecode;
    const resolvedHint = opts.hint ?? meta?.hint;
    const exitCode =
      resolvedEcode === "USER_LOGIN_REQUIRED"
        ? EXIT_CODES.AUTH
        : opts.errno === 10005
          ? EXIT_CODES.PERMISSION
          : EXIT_CODES.RUNTIME_OR_API;

    super({
      code: "API_ERROR",
      message: opts.message,
      exitCode,
      ...(opts.errno !== undefined ? { errno: opts.errno } : {}),
      ...(resolvedEcode !== undefined ? { ecode: resolvedEcode } : {}),
      ...(resolvedHint !== undefined ? { hint: resolvedHint } : {}),
      retryable: opts.retryable ?? meta?.retryable ?? false,
      origin: opts.origin,
    });
    this.name = "ApiError";
  }
}

export class NotImplementedError extends SjtuFormError {
  constructor(feature: string, reason: string) {
    super({
      code: "NOT_IMPLEMENTED",
      message: `${feature} is not enabled yet: ${reason}`,
      exitCode: EXIT_CODES.USAGE,
      hint: "Phase 1 is strictly read-only. See docs/architecture.md for Phase 2/3 verification roadmap.",
      retryable: false,
    });
    this.name = "NotImplementedError";
  }
}
