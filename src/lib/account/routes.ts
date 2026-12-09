export const MAX_ACCOUNT_SLOTS = 5;

export function isAccountSlot(slot: number): boolean {
  return Number.isInteger(slot) && slot >= 0 && slot < MAX_ACCOUNT_SLOTS;
}

export function parseAccountSlot(value: string): number | null {
  if (!/^(0|[1-9]\d*)$/.test(value)) return null;
  const slot = Number(value);
  return isAccountSlot(slot) ? slot : null;
}

export function accountSlotPath(slot: number, route = ""): string {
  if (!isAccountSlot(slot)) throw new Error("Invalid account slot");
  if (!route) return `/u/${slot}`;
  return `/u/${slot}${route.startsWith("/") ? route : `/${route}`}`;
}

export function accountApiPath(slot: number, pathname: string): string {
  if (!isAccountSlot(slot)) throw new Error("Invalid account slot");
  const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return `/api/u/${slot}${normalized}`;
}

export function isAccountRoute(route: string) {
  return ["/apps", "/apps/new", "/settings/profile", "/settings/security", "/settings/devices", "/help", "/about"].includes(route) || /^\/apps\/[\w-]{1,200}:[\w-]{1,200}$/.test(route);
}

/** Resolve only portal pages under /u/{slot}/...; authentication and unknown URLs stay server-owned. */
export function parseAccountUrl(pathname: string, basePath = ""): { slot: number; route: string } | null {
  const prefix = `${basePath}/u/`;
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const slot = parseAccountSlot(rest.slice(0, slash));
  if (slot === null) return null;
  try {
    const route = `/${decodeAccountSegments(rest.slice(slash + 1).split("/")).join("/")}`;
    return isAccountRoute(route) ? { slot, route } : null;
  } catch { return null; }
}

/** Resolve only portal pages; authentication and unknown URLs stay server-owned. */
export function accountRoute(pathname: string, basePath = "", expectedSlot?: number): string | null {
  const parsed = parseAccountUrl(pathname, basePath);
  if (!parsed) return null;
  if (expectedSlot !== undefined && parsed.slot !== expectedSlot) return null;
  return parsed.route;
}

/** Next's catch-all parameters may retain percent-encoded reserved characters. */
export function decodeAccountSegments(path: string[]) {
  return path.map(segment => {
    const value = decodeURIComponent(segment);
    if (!value || value.length > 2048 || value === "." || value === ".." || /[\/\\\u0000-\u001f\u007f]/.test(value)) throw new Error("Invalid account route");
    return value;
  });
}
