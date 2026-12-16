/**
 * API error semantics shared by the request layer and the screens. Pure and
 * React-Native-free so the classification logic is unit-testable.
 */

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /**
     * Machine-readable server code (e.g. `not_found`) when the response body
     * carried one. Old or self-hosted servers answer routes they lack with a
     * bare 404 and no structured body, so `code` stays undefined for them.
     */
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Builds the ApiError for a non-OK or unparsable response body. */
export function apiErrorFromBody(status: number, body: unknown): ApiError {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  // A 5xx without the server's own words is a gateway page (the tunnel while
  // the server restarts), not something to print a status code for.
  const message =
    typeof record.error === "string"
      ? record.error
      : status >= 500
        ? "Sidetone isn’t responding. Try again in a moment."
        : `Request failed (${status})`;
  const code = typeof record.code === "string" ? record.code : undefined;
  return new ApiError(message, status, code);
}

/**
 * True for failures to reach the server at all (no response).
 *
 * Expo's fetch rejects with a plain `Error` whose message is
 * `fetch failed: <native reason>` (a timeout, no connection, a failed DNS
 * lookup), not the `TypeError("Network request failed")` React Native's fetch
 * threw, so both shapes count.
 */
export function isNetworkError(error: unknown): boolean {
  if (error instanceof ApiError) return false;
  if (error instanceof TypeError) return true;
  return error instanceof Error && /^fetch failed\b|network/i.test(error.message);
}

/**
 * `work`, or a failed-connection error once `ms` pass without it settling
 * (`onTimeout` runs first, to cancel it). Expo's fetch has no timeout of its
 * own, and reading a body never settles when the connection drops after the
 * headers arrived, so a request awaited without this can hold its caller,
 * and every queue waiting behind it, for good.
 */
export function settleWithin<T>(
  work: PromiseLike<T>,
  ms: number,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error("fetch failed: The request timed out."));
    }, ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
const CONNECTION = "Check your connection, then try again.";

/**
 * What went wrong, in words for the person: the server's message, the
 * connection sentence when no response came, or one of the app's own
 * sentences. A native module's exception text ("…UnexpectedException… (at
 * Promise.swift:56)"; those errors carry a `code`) is never shown:
 * `fallback` says it instead.
 */
export function failureText(cause: unknown, fallback = CONNECTION): string {
  if (isNetworkError(cause)) return CONNECTION;
  if (!(cause instanceof Error) || !cause.message) return fallback;
  if (cause instanceof ApiError) return cause.message;
  return "code" in cause ? fallback : cause.message;
}
export type NotificationDetailFailure = "not_found" | "unsupported_server" | "transient";

/**
 * Distinguishes the three ways loading a notification detail can fail:
 *
 * - `not_found` — a modern server confirmed the notification is gone (404
 *   with the structured `not_found` code), so the deleted-item UX applies;
 * - `unsupported_server` — an older or self-hosted server without the inbox
 *   routes at all (a bare 404 with no code), so the caller should fall back
 *   to the legacy inbox instead of a dead-end "not found" screen;
 * - `transient` — anything else (network, 5xx, auth), worth retrying.
 */
export function classifyNotificationDetailFailure(error: unknown): NotificationDetailFailure {
  if (error instanceof ApiError && error.status === 404) {
    return error.code === "not_found" ? "not_found" : "unsupported_server";
  }
  return "transient";
}
