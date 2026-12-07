import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthError } from "@/server/errors";

const mocks = vi.hoisted(() => ({ headers: vi.fn() }));
vi.mock("next/headers", () => ({ headers: mocks.headers }));
import { clientIpFromHeaders, enforceRateLimit, resetRateLimits } from "@/server/rate-limit";

beforeEach(() => {
  vi.resetAllMocks();
  resetRateLimits();
  vi.useFakeTimers();
  mocks.headers.mockResolvedValue(new Headers({ "x-forwarded-for": "198.51.100.1, 203.0.113.5" }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("server-side rate limiting", () => {
  it("extracts x-real-ip first and otherwise uses the rightmost x-forwarded-for hop", () => {
    expect(clientIpFromHeaders(new Headers({ "x-real-ip": "203.0.113.9", "x-forwarded-for": "198.51.100.1" }))).toBe("203.0.113.9");
    expect(clientIpFromHeaders(new Headers({ "x-forwarded-for": "198.51.100.1, 203.0.113.5" }))).toBe("203.0.113.5");
    expect(clientIpFromHeaders(new Headers())).toBe("local");
  });

  it("enforces target and IP windows and resets after window expiration", async () => {
    await enforceRateLimit("resend-email", "User-1", { limit: 1, windowMs: 60_000, ipLimit: 2, ipWindowMs: 60_000 });
    await expect(enforceRateLimit("resend-email", "user-1", { limit: 1, windowMs: 60_000, ipLimit: 2, ipWindowMs: 60_000 }))
      .rejects.toBeInstanceOf(AuthError);

    // Different target still counts toward the same client IP window.
    await enforceRateLimit("resend-email", "user-2", { limit: 1, windowMs: 60_000, ipLimit: 2, ipWindowMs: 60_000 });
    await expect(enforceRateLimit("resend-email", "user-3", { limit: 1, windowMs: 60_000, ipLimit: 2, ipWindowMs: 60_000 }))
      .rejects.toThrow("请求过于频繁");

    vi.advanceTimersByTime(60_000);
    await expect(enforceRateLimit("resend-email", "user-1", { limit: 1, windowMs: 60_000, ipLimit: 2, ipWindowMs: 60_000 }))
      .resolves.toBeUndefined();
  });

  it("still enforces target limits when called outside an HTTP request context", async () => {
    mocks.headers.mockRejectedValue(new Error("no request context"));
    await enforceRateLimit("resend-email", "user-1", { limit: 1, windowMs: 60_000, ipLimit: 1, ipWindowMs: 60_000 });
    await expect(enforceRateLimit("resend-email", "user-1", { limit: 1, windowMs: 60_000, ipLimit: 1, ipWindowMs: 60_000 }))
      .rejects.toThrow("请求过于频繁");
  });
});
