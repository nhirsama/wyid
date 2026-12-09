import { describe, expect, it } from "vitest";
import { accountApiPath, accountRoute, accountSlotPath, decodeAccountSegments, isAccountRoute, parseAccountSlot, parseAccountUrl } from "@/lib/account/routes";

describe("shared portal navigation boundary", () => {
  it.each(["", "/id", "/account/login-ui", "/u"])("resolves only portal pages under BASE_PATH=%s", basePath => {
    for (const slot of [0, 1, 4]) {
      for (const route of ["/apps", "/apps/new", "/settings/profile", "/settings/security", "/settings/devices", "/help", "/about", "/apps/project:app"]) {
        expect(isAccountRoute(route)).toBe(true);
        expect(accountRoute(`${basePath}/u/${slot}${route}`, basePath)).toBe(route);
        expect(accountRoute(`${basePath}/u/${slot}${route}`, basePath, slot)).toBe(route);
        expect(parseAccountUrl(`${basePath}/u/${slot}${route}`, basePath)).toEqual({ slot, route });
      }
    }
    expect(accountRoute(`${basePath}/u/0/apps/project%3Aapp`, basePath)).toBe("/apps/project:app");
    expect(accountRoute(`${basePath}/u/1/apps`, basePath, 0)).toBeNull();
    for (const route of ["/login", "/u/0", "/account/apps", "/u/5/apps", "/u/00/apps", "/u/-1/apps", "/u/abc/apps", "/u/0/settings/unknown", "/u/0/apps/project%253Aapp", "/u/0/apps/%2e%2e", "/u/0/apps/%ZZ", "/u/0/apps/project%2Fapp", "/users/0/help"]) {
      expect(accountRoute(`${basePath}${route}`, basePath)).toBeNull();
    }
  });
  it("does not intercept URLs outside the configured subpath", () => {
    expect(accountRoute("/u/0/apps", "/id")).toBeNull();
    expect(accountRoute("/identity/u/0/apps", "/id")).toBeNull();
  });
  it("validates canonical slots within the five-account limit", () => {
    for (const valid of ["0", "1", "2", "3", "4"]) expect(parseAccountSlot(valid)).toBe(Number(valid));
    for (const invalid of ["", "-1", "5", "00", "01", "1.5", "abc", " 0"]) expect(parseAccountSlot(invalid)).toBeNull();
    expect(accountSlotPath(0)).toBe("/u/0");
    expect(accountSlotPath(2, "/apps")).toBe("/u/2/apps");
    expect(accountApiPath(3, "/me")).toBe("/api/u/3/me");
    expect(() => accountSlotPath(5)).toThrow();
    expect(() => accountApiPath(-1, "/me")).toThrow();
  });
});

describe("native application IDs in catch-all routes", () => {
  it.each(["project:app", "project%3Aapp"])("normalizes a native resource pair exactly once: %s", id => {
    expect(decodeAccountSegments(["apps", id])).toEqual(["apps", "project:app"]);
  });
  it.each(["%2Fapps", "%5Capps", "%00", "%0A", "%ZZ", ".", "..", "%2e%2e"])("rejects unsafe segments: %s", value => {
    expect(() => decodeAccountSegments(["apps", value])).toThrow();
  });
  it("does not recursively decode double-encoded resource IDs", () => {
    expect(decodeAccountSegments(["apps", "project%253Aapp"])).toEqual(["apps", "project%3Aapp"]);
  });
});
