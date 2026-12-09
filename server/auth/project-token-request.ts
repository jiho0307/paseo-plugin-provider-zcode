const REQUEST_TIMEOUT_MS = 15_000;

/** What an answer that refused the request says about asking again. Neither is a credential. */
export interface ProjectTokenRefusal {
  readonly status: number;
  readonly retryAfterMs?: number;
}

export class ProjectTokenError extends Error {
  readonly code: string;
  /** The status of an answer that refused the request. */
  readonly status?: number;
  /** How long an answer that refused the request asked to wait before another one. */
  readonly retryAfterMs?: number;

  constructor(code: string, message: string, refusal?: ProjectTokenRefusal) {
    super(message);
    this.name = "ProjectTokenError";
    this.code = code;
    if (refusal) {
      this.status = refusal.status;
      if (refusal.retryAfterMs !== undefined) {
        this.retryAfterMs = refusal.retryAfterMs;
      }
    }
  }
}

/**
 * How long a `Retry-After` header asks to wait, in milliseconds. ZCode takes a number of seconds
 * or a date, and nothing from a value that is neither. Only the wait is kept, not the header.
 */
export function retryAfterMs(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const milliseconds = Number(text) * 1_000;
    return Number.isFinite(milliseconds) ? milliseconds : undefined;
  }
  const timestamp = Date.parse(text);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : undefined;
}

/** The two codes ZCode gives a token request that brought no HTTP response. */
export type ProjectTokenTransportCode = "project_token_network_error" | "project_token_timeout";

/**
 * Whether the agent of ZCode retries a project token failure with this code. It does so within the
 * budget it keeps for network failures, and ends the turn on every other failure.
 */
export function isProjectTokenTransportFailureCode(
  code: string,
): code is ProjectTokenTransportCode {
  return code === "project_token_network_error" || code === "project_token_timeout";
}

/** What fetch throws for a request that brought no HTTP response, named the way ZCode names it. */
export function transportFailureCode(error: unknown): ProjectTokenTransportCode | undefined {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return "project_token_timeout";
  }
  // fetch reports a connection that failed, a name that did not resolve, or a broken pipe this way.
  return error instanceof TypeError ? "project_token_network_error" : undefined;
}

export function createDefaultFetchJson(
  request: typeof fetch = fetch,
): (url: string, init: RequestInit) => Promise<unknown> {
  return async function fetchJson(url: string, init: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await request(url, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      // ZCode keeps neither the message nor the cause of a request failure, because either may
      // carry a credential. Its agent retries only the two transport codes.
      const code = transportFailureCode(error);
      if (code !== undefined) {
        throw new ProjectTokenError(code, code);
      }
      throw new ProjectTokenError("project_token_request_failed", "ZCode token exchange failed");
    }
    if (!response.ok) {
      const requested = retryAfterMs(response.headers.get("Retry-After"));
      throw new ProjectTokenError(
        "project_token_http_error",
        `ZCode token exchange failed with HTTP ${response.status}`,
        {
          status: response.status,
          ...(requested !== undefined ? { retryAfterMs: requested } : {}),
        },
      );
    }
    try {
      return await response.json();
    } catch (error) {
      // The body can break off like the request. One that is not JSON is not quoted, since the
      // message of the parser would quote it, credentials and all.
      const code = transportFailureCode(error);
      if (code !== undefined) {
        throw new ProjectTokenError(code, code);
      }
      throw new ProjectTokenError(
        "project_token_invalid_response",
        "ZCode answered with a body that is not JSON",
      );
    }
  };
}
