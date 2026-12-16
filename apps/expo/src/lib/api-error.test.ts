import { describe, expect, it, vi } from "vitest";
import {
  ApiError,
  apiErrorFromBody,
  classifyNotificationDetailFailure,
  failureText,
  isNetworkError,
  settleWithin,
} from "./api-error";

describe("apiErrorFromBody", () => {
  it("carries the structured message and code from a modern server", () => {
    const error = apiErrorFromBody(404, { error: "Notification not found", code: "not_found" });
    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toBe("Notification not found");
    expect(error.status).toBe(404);
    expect(error.code).toBe("not_found");
  });

  it("leaves code undefined for bare responses from old servers", () => {
    // Old servers 404 unknown routes with text/plain, so the parsed body is null.
    expect(apiErrorFromBody(404, null)).toMatchObject({
      message: "Request failed (404)",
      status: 404,
      code: undefined,
    });
    // A JSON error without a code (or with a malformed one) is treated the same.
    expect(apiErrorFromBody(404, { error: "Not Found" }).code).toBeUndefined();
    expect(apiErrorFromBody(404, { error: "Not Found", code: 7 }).code).toBeUndefined();
    expect(apiErrorFromBody(403, { nonsense: true }).message).toBe("Request failed (403)");
  });

  it("gives a gateway's error page a sentence instead of a status code", () => {
    // The tunnel answers 502 with HTML while the server restarts.
    expect(apiErrorFromBody(502, null)).toMatchObject({
      message: "Sidetone isn’t responding. Try again in a moment.",
      status: 502,
    });
    expect(apiErrorFromBody(500, { error: "Database is locked" }).message).toBe(
      "Database is locked",
    );
  });
});

describe("settleWithin", () => {
  it("passes on what the work settles with", async () => {
    await expect(settleWithin(Promise.resolve("ok"), 1000)).resolves.toBe("ok");
    const refused = new ApiError("Nope", 400);
    await expect(settleWithin(Promise.reject(refused), 1000)).rejects.toBe(refused);
  });

  it("fails like a lost connection when the work never settles", async () => {
    vi.useFakeTimers();
    try {
      let cancelled = false;
      const stalled = settleWithin(new Promise<string>(() => {}), 30_000, () => {
        cancelled = true;
      });
      const outcome = stalled.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(30_000);
      const error = await outcome;
      expect(cancelled).toBe(true);
      expect(isNetworkError(error)).toBe(true);
      expect(failureText(error)).toBe("Check your connection, then try again.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves no timer behind once the work settles", async () => {
    vi.useFakeTimers();
    try {
      await settleWithin(Promise.resolve(1), 30_000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("classifyNotificationDetailFailure", () => {
  it("treats a coded 404 as a confirmed missing notification", () => {
    const error = new ApiError("Notification not found", 404, "not_found");
    expect(classifyNotificationDetailFailure(error)).toBe("not_found");
  });

  it("treats an uncoded 404 as a server without the inbox routes", () => {
    expect(classifyNotificationDetailFailure(new ApiError("Request failed (404)", 404))).toBe(
      "unsupported_server",
    );
    expect(classifyNotificationDetailFailure(new ApiError("Not Found", 404, "other_code"))).toBe(
      "unsupported_server",
    );
  });

  it("classifies everything else as transient and retryable", () => {
    expect(classifyNotificationDetailFailure(new ApiError("Server error", 500))).toBe("transient");
    expect(classifyNotificationDetailFailure(new ApiError("Unauthorized", 401))).toBe("transient");
    expect(classifyNotificationDetailFailure(new TypeError("Network request failed"))).toBe(
      "transient",
    );
    expect(classifyNotificationDetailFailure(undefined)).toBe("transient");
  });
});

describe("isNetworkError", () => {
  it("recognises Expo fetch failures that never got a response", () => {
    const timedOut = new Error(
      "fetch failed: UnexpectedException: The request timed out. (at ExpoModulesCore/Promise.swift:56)",
    );
    const offline = new Error(
      "fetch failed: UnexpectedException: The Internet connection appears to be offline. (at ExpoModulesCore/Promise.swift:56)",
    );
    expect(isNetworkError(timedOut)).toBe(true);
    expect(isNetworkError(offline)).toBe(true);
  });

  it("still recognises React Native's fetch failure", () => {
    expect(isNetworkError(new TypeError("Network request failed"))).toBe(true);
    expect(isNetworkError(new Error("The network connection was lost."))).toBe(true);
  });

  it("leaves server answers and other errors alone", () => {
    expect(isNetworkError(new ApiError("Pending invite limit reached", 409))).toBe(false);
    expect(isNetworkError(new ApiError("Request failed (502)", 502))).toBe(false);
    expect(isNetworkError(new Error("Could not open the share sheet"))).toBe(false);
    expect(isNetworkError(undefined)).toBe(false);
  });
});

describe("failureText", () => {
  const fallback = "Couldn’t join this team.";

  it("says to check the connection when no response came", () => {
    const lost = new Error("fetch failed: UnexpectedException: The request timed out.");
    expect(failureText(lost)).toBe("Check your connection, then try again.");
    expect(failureText(lost, fallback)).toBe("Check your connection, then try again.");
  });

  it("shows the server's message and the app's own sentences", () => {
    expect(failureText(new ApiError("This invite has expired.", 410), fallback)).toBe(
      "This invite has expired.",
    );
    expect(failureText(new Error("This app is no longer available."), fallback)).toBe(
      "This app is no longer available.",
    );
  });

  it("never shows a native module's exception text", () => {
    const native = Object.assign(
      new Error(
        "Error encountered while fetching Expo token: Error: fetch failed: UnexpectedException: The request timed out. (at Promise.swift:56).",
      ),
      { code: "ERR_NOTIFICATIONS_NETWORK_ERROR" },
    );
    expect(failureText(native, fallback)).toBe(fallback);
    expect(failureText(native)).toBe("Check your connection, then try again.");
  });

  it("falls back when there is nothing to show", () => {
    expect(failureText(undefined, fallback)).toBe(fallback);
    expect(failureText(new Error(""), fallback)).toBe(fallback);
    expect(failureText("nope")).toBe("Check your connection, then try again.");
  });
});
