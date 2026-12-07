import { headers } from "next/headers";
import { AuthError } from "./errors";

type WindowEntry = { count: number; resetAt: number };
type RateLimitOptions = {
  /** Maximum attempts per target key within windowMs (when targetKey is provided). */
  limit?: number;
  windowMs?: number;
  /** Maximum attempts per client IP within ipWindowMs (when inside an HTTP request). */
  ipLimit?: number;
  ipWindowMs?: number;
};

const MAX_BUCKETS = 10_000;
const buckets = new Map<string, WindowEntry>();

function pruneExpired(now: number) {
  for (const [key, entry] of buckets) {
    if (entry.resetAt <= now) buckets.delete(key);
  }
}

function consume(key: string, limit: number, windowMs: number, now: number): boolean {
  const existing = buckets.get(key);
  if (existing && existing.resetAt > now) {
    if (existing.count >= limit) return false;
    existing.count += 1;
    return true;
  }
  if (existing) buckets.delete(key);
  if (buckets.size >= MAX_BUCKETS) {
    pruneExpired(now);
    if (buckets.size >= MAX_BUCKETS) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }
  }
  buckets.set(key, { count: 1, resetAt: now + windowMs });
  return true;
}

export function clientIpFromHeaders(headerStore: Pick<Headers, "get">): string {
  const realIp = headerStore.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 128);
  const forwarded = headerStore.get("x-forwarded-for");
  if (forwarded) {
    // Behind a single reverse proxy, the rightmost entry is added by the proxy
    // and cannot be forged by the client sending a spoofed prefix.
    const parts = forwarded.split(",").map(part => part.trim()).filter(Boolean);
    const rightmost = parts.at(-1);
    if (rightmost) return rightmost.slice(0, 128);
  }
  return "local";
}

async function currentClientIp(): Promise<string | undefined> {
  try {
    return clientIpFromHeaders(await headers());
  } catch {
    // Outside a Next.js HTTP request context (e.g., direct unit tests).
    return undefined;
  }
}

export async function enforceRateLimit(action: string, targetKey: string | undefined, options: RateLimitOptions) {
  const now = Date.now();
  const normalizedTarget = targetKey?.trim().toLowerCase().slice(0, 320);
  if (normalizedTarget && options.limit && options.windowMs) {
    if (!consume(`${action}:target:${normalizedTarget}`, options.limit, options.windowMs, now)) {
      throw new AuthError("请求过于频繁，请稍后再试。");
    }
  }
  if (options.ipLimit && options.ipWindowMs) {
    const ip = await currentClientIp();
    if (ip && !consume(`${action}:ip:${ip}`, options.ipLimit, options.ipWindowMs, now)) {
      throw new AuthError("请求过于频繁，请稍后再试。");
    }
  }
}

export function resetRateLimits() {
  buckets.clear();
}
