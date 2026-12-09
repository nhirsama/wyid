import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({ complete: vi.fn(), readGrant: vi.fn(), clearGrant: vi.fn() }));
vi.mock("@/server/account/idps", () => ({ completeAccountIdpLink: mocks.complete }));
vi.mock("@/server/session", () => ({ readIdpLinkGrant: mocks.readGrant, clearIdpLinkGrant: mocks.clearGrant }));
vi.mock("@/server/config", () => ({ getConfig: () => ({ appUrl: "https://login.example.com" }) }));

import { GET } from "@/app/idp/link/callback/route";

const state = "00000000-0000-4000-8000-000000000000";
const callback = (query = "") => new NextRequest(`https://login.example.com/auth/idp/link/callback?state=${state}${query}`);

beforeEach(() => {
  vi.resetAllMocks();
  mocks.readGrant.mockResolvedValue({ slot: 0, state });
  vi.stubEnv("BASE_PATH", "/auth");
});
afterEach(() => vi.unstubAllEnvs());

describe("account IDP link callback route", () => {
  it.each([
    "&id=intent-1&token=token-1",
    "&idp_intent_id=intent-1&idp_intent_token=token-1",
    "&idpIntentId=intent-1&idpIntentToken=token-1",
  ])("completes the callback (%s) and returns to security settings under BASE_PATH", async query => {
    mocks.complete.mockResolvedValue("linked");
    const response = await GET(callback(query));
    expect(response.headers.get("location")).toBe("https://login.example.com/auth/u/0/settings/security?idpLink=linked");
    expect(mocks.complete).toHaveBeenCalledWith({ state, idpIntentId: "intent-1", idpIntentToken: "token-1" });
    expect(mocks.clearGrant).toHaveBeenCalledTimes(1);
  });

  it("returns to the grant's slot security settings", async () => {
    mocks.readGrant.mockResolvedValue({ slot: 2, state });
    mocks.complete.mockResolvedValue("linked");
    const response = await GET(callback("&id=intent-1&token=token-1"));
    expect(response.headers.get("location")).toBe("https://login.example.com/auth/u/2/settings/security?idpLink=linked");
  });

  it("clears the matching grant and returns failed when failed=1", async () => {
    const response = await GET(callback("&failed=1"));
    expect(response.headers.get("location")).toBe("https://login.example.com/auth/u/0/settings/security?idpLink=failed");
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.clearGrant).toHaveBeenCalledTimes(1);
  });

  it("does not clear a different tab's link grant on mismatched state", async () => {
    mocks.readGrant.mockResolvedValue({ slot: 0, state: "11111111-1111-4111-8111-111111111111" });
    const response = await GET(callback("&idp_intent_id=intent-1&idp_intent_token=token-1"));
    expect(response.headers.get("location")).toBe("https://login.example.com/auth/u/0/settings/security?idpLink=failed");
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(mocks.clearGrant).not.toHaveBeenCalled();
  });
});
