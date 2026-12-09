import type { ApiErrorBody } from "./types";
import { accountApiPath, isAccountSlot, parseAccountUrl } from "./routes";
import { withBasePath } from "@/lib/paths";

const basePath = () => (typeof document === "undefined" ? "" : document.documentElement.dataset.basePath || "");
const portalPath = (path: string) => withBasePath(path, basePath());

type AccountApiScope = { slot: number; userId?: string };
let activeScope: AccountApiScope | null = null;

export function setAccountApiScope(scope: AccountApiScope | null) {
  if (typeof window === "undefined") return;
  if (scope && !isAccountSlot(scope.slot)) throw new Error("Invalid account slot");
  if (activeScope?.slot !== scope?.slot || activeScope?.userId !== scope?.userId) reads.clear();
  activeScope = scope ? { slot: scope.slot, userId: scope.userId } : null;
}

function resolveSlot(explicitSlot?: number): number {
  if (explicitSlot !== undefined && isAccountSlot(explicitSlot)) return explicitSlot;
  if (activeScope) return activeScope.slot;
  if (typeof window !== "undefined" && window.location?.pathname) {
    return parseAccountUrl(window.location.pathname, basePath())?.slot ?? 0;
  }
  return 0;
}

type ReadEntry = { value?: unknown; expires: number; pending?: Promise<unknown> };
const reads = new Map<string, ReadEntry>();
const readLifetime = 60_000;
const cacheableRead = (pathname: string) => /^\/apps(?:\/[^/]+)?$/.test(pathname) || ["/me", "/me/methods", "/me/sessions"].includes(pathname);
const cacheKey = (slot: number, pathname: string) => `${slot}:${pathname}`;

/** Private read data stays in this browser document, never in persistent storage. */
export function clearApiCache() { reads.clear(); }
export function cachedApiData<T>(pathname: string, slot?: number): T | null {
  if (typeof window === "undefined") return null;
  const entry = reads.get(cacheKey(resolveSlot(slot), pathname));
  return entry && entry.expires > Date.now() ? (entry.value as T | undefined) ?? null : null;
}
export function readApi<T>(pathname: string, refresh = false, slot?: number): Promise<T> {
  const targetSlot = resolveSlot(slot);
  if (typeof window === "undefined" || !cacheableRead(pathname)) return api<T>(pathname, {}, targetSlot);
  const key = cacheKey(targetSlot, pathname);
  const cached = reads.get(key);
  if (cached?.pending) return cached.pending as Promise<T>;
  if (!refresh && cached && cached.expires > Date.now()) return Promise.resolve(cached.value as T);
  const entry: ReadEntry = { expires: 0 };
  const pending = api<T>(pathname, {}, targetSlot).then(value => {
    // A mutation or sign-out may have invalidated this read while it was running.
    if (reads.get(key) === entry) { entry.value = value; entry.expires = Date.now() + readLifetime; entry.pending = undefined; }
    return value;
  }).catch(error => { if (reads.get(key) === entry) reads.delete(key); throw error; });
  entry.pending = pending;
  if (reads.size >= 100) reads.delete(reads.keys().next().value!);
  reads.set(key, entry);
  return pending;
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public requestId?: string, options?: ErrorOptions) {
    super(requestId ? `${message}（请求编号：${requestId}）` : message, options);
  }
}
export async function api<T>(pathname: string, options: RequestInit = {}, slot?: number): Promise<T> {
  const targetSlot = resolveSlot(slot);
  const mutation = !["GET", "HEAD"].includes((options.method || "GET").toUpperCase());
  if (mutation) clearApiCache();
  let response: Response;
  const scopedUser = activeScope?.slot === targetSlot ? activeScope.userId : undefined;
  try {
    response = await fetch(portalPath(accountApiPath(targetSlot, pathname)), {
      ...options,
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(scopedUser ? { "X-Account-User": scopedUser } : {}),
        ...(options.body && !(options.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
        ...options.headers,
      },
    });
  } catch (cause) {
    throw new ApiError(0, "network_error", "连接失败，请检查网络后重试。", undefined, { cause });
  }
  if (mutation || response.status === 401 || response.status === 409) clearApiCache();
  if (response.status === 204) return undefined as T;
  const requestId = response.headers.get("x-request-id") || undefined;
  let data: unknown;
  try { data = await response.json(); }
  catch (cause) { throw new ApiError(response.ok ? 502 : response.status, "invalid_response", "服务响应异常，请稍后重试。", requestId, { cause }); }
  if (!response.ok) {
    const error = data && typeof data === "object" ? (data as Partial<ApiErrorBody>).error : undefined;
    if (error?.code === "authentication_incomplete" || error?.code === "account_mismatch") clearApiCache();
    throw new ApiError(response.status, typeof error?.code === "string" && error.code ? error.code : "request_failed", typeof error?.message === "string" && error.message.trim() ? error.message : "请求失败，请稍后重试。", typeof error?.requestId === "string" && error.requestId ? error.requestId : requestId);
  }
  if (!data || typeof data !== "object") throw new ApiError(502, "invalid_response", "服务响应异常，请稍后重试。", requestId);
  return data as T;
}
export function post<T>(pathname: string, data: unknown = {}, options: RequestInit = {}, slot?: number) {
  return api<T>(pathname, { ...options, method: "POST", body: JSON.stringify(data) }, slot);
}
