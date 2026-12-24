import type { CaltraApiProblem } from "./types.js";

/** Preserves Caltra's stable RFC problem fields for application-level recovery decisions. */
export class CaltraApiError extends Error {
  constructor(readonly problem: CaltraApiProblem) {
    super(problem.detail);
    this.name = "CaltraApiError";
  }

  get code(): string {
    return this.problem.code;
  }

  get requestId(): string {
    return this.problem.request_id;
  }

  get retryable(): boolean {
    return this.problem.retryable;
  }

  get status(): number {
    return this.problem.status;
  }

  static async fromResponse(response: Response): Promise<CaltraApiError> {
    try {
      const problem = await response.json() as CaltraApiProblem;
      // A gateway can replace the problem body. Access decisions must follow HTTP.
      if (typeof problem?.detail !== "string") throw new Error("Missing problem detail");
      return new CaltraApiError({ ...problem, status: response.status });
    } catch {
      return new CaltraApiError({
        code: "invalid_response",
        detail: `Caltra returned HTTP ${response.status} without a valid problem body.`,
        request_id: response.headers.get("x-request-id") ?? "",
        retryable: response.status >= 500,
        status: response.status,
        title: "Invalid response",
        type: "about:blank",
      });
    }
  }
}

/** The message never reached the HTTP transport. The original draft is safe to restore. */
export class CaltraMessageNotSentError extends Error {
  constructor(cause: unknown) {
    super("The message was not submitted.", { cause });
    this.name = "CaltraMessageNotSentError";
  }
}
