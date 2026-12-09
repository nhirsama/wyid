import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthFactorState } from "@zitadel/proto/zitadel/user/v2/user_pb.js";
import { identityFixture } from "./fixtures/account";

const mocks = vi.hoisted(() => ({
  identity: vi.fn(),
  listIdpLinks: vi.fn(),
  startIdp: vi.fn(),
  retrieveIdp: vi.fn(),
  addIdpLink: vi.fn(),
  removeIdpLink: vi.fn(),
  listPasskeys: vi.fn(),
  readGrant: vi.fn(),
  writeGrant: vi.fn(),
}));

vi.mock("@/server/account/identity", async importOriginal => ({
  ...await importOriginal<typeof import("@/server/account/identity")>(),
  accountIdentity: mocks.identity,
}));
vi.mock("@/server/zitadel/service", () => ({
  zitadel: {
    listIdpLinks: mocks.listIdpLinks,
    startIdp: mocks.startIdp,
    retrieveIdp: mocks.retrieveIdp,
    addIdpLink: mocks.addIdpLink,
    removeIdpLink: mocks.removeIdpLink,
  },
}));
vi.mock("@/server/zitadel/sdk", () => ({
  getClients: () => ({ user: { listPasskeys: mocks.listPasskeys } }),
}));
vi.mock("@/server/session", () => ({
  readIdpLinkGrant: mocks.readGrant,
  writeIdpLinkGrant: mocks.writeGrant,
}));

import { completeAccountIdpLink, listAccountIdentityProviders, removeAccountIdpLink, startAccountIdpLink } from "@/server/account/idps";

const google = { id: "idp-google", name: "Google", type: "google" as const, creationAllowed: true, autoCreation: true, linkingAllowed: true, autoLinking: "unspecified" as const };
const github = { id: "idp-github", name: "GitHub", type: "github" as const, creationAllowed: true, autoCreation: true, linkingAllowed: false, autoLinking: "unspecified" as const };

function identityWithProviders(passwordless = false) {
  const identity = identityFixture();
  identity.state.policy.identityProviders = [google, github];
  if (passwordless) {
    identity.state.session.factors!.password = undefined;
    identity.state.session.factors!.intent = { $typeName: "zitadel.session.v2.IntentFactor", verifiedAt: { $typeName: "google.protobuf.Timestamp", seconds: BigInt(Math.floor(Date.now() / 1000)), nanos: 0 } };
    if (identity.state.user.type.case === "human") identity.state.user.type.value.passwordChanged = undefined;
  }
  return identity;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.listPasskeys.mockResolvedValue({ result: [] });
});

describe("account identity provider linking and unlinking", () => {
  it("lists active providers and linked accounts including orphan links", async () => {
    const identity = identityWithProviders();
    mocks.listIdpLinks.mockResolvedValue([
      { idpId: "idp-google", userId: "g-1", userName: "alice@gmail.com" },
      { idpId: "idp-legacy", userId: "legacy-1", userName: "legacy-user" },
    ]);
    const result = await listAccountIdentityProviders(identity);
    expect(result.providers).toEqual([
      { id: "idp-google", name: "Google", type: "google", linkingAllowed: true },
      { id: "idp-github", name: "GitHub", type: "github", linkingAllowed: false },
    ]);
    expect(result.links).toEqual([
      { idpId: "idp-google", idpName: "Google", idpType: "google", linkedUserId: "g-1", userName: "alice@gmail.com" },
      { idpId: "idp-legacy", idpName: "第三方账号", idpType: "unspecified", linkedUserId: "legacy-1", userName: "legacy-user" },
    ]);
    expect(result.canUnlink).toBe(true);
  });

  it("starts linking only for active providers with linkingAllowed enabled", async () => {
    const identity = identityWithProviders();
    await expect(startAccountIdpLink(identity, "missing")).rejects.toMatchObject({ status: 404, code: "idp_unavailable" });
    await expect(startAccountIdpLink(identity, "idp-github")).rejects.toMatchObject({ status: 403, code: "idp_linking_disabled" });

    mocks.startIdp.mockResolvedValue({ nextStep: { case: "authUrl", value: "https://accounts.google.com/o/oauth2/auth" } });
    const started = await startAccountIdpLink(identity, "idp-google");
    expect(started).toEqual({ url: "https://accounts.google.com/o/oauth2/auth" });
    expect(mocks.startIdp).toHaveBeenCalledWith("idp-google", expect.any(String), "/idp/link/callback", "org");
    expect(mocks.writeGrant).toHaveBeenCalledWith(expect.objectContaining({
      slot: 0,
      idpId: "idp-google",
      organizationId: "org",
      userId: "user",
      sessionId: "session",
    }));
  });

  it("completes linking for the bound session and rejects cross-account conflicts", async () => {
    const state = "00000000-0000-4000-8000-000000000000";
    const identity = identityWithProviders();
    mocks.identity.mockResolvedValue(identity);
    mocks.readGrant.mockResolvedValue({ slot: 0, state, idpId: "idp-google", organizationId: "org", userId: "user", sessionId: "session", createdAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 });
    mocks.retrieveIdp.mockResolvedValue({ userId: "", idpInformation: { idpId: "idp-google", userId: "g-1", userName: "alice@gmail.com" } });

    expect(await completeAccountIdpLink({ state, idpIntentId: "intent-1", idpIntentToken: "tok-1" })).toBe("linked");
    expect(mocks.identity).toHaveBeenCalledWith(0);
    expect(mocks.addIdpLink).toHaveBeenCalledWith("user", { idpId: "idp-google", userId: "g-1", userName: "alice@gmail.com" });

    mocks.retrieveIdp.mockResolvedValueOnce({ userId: "user", idpInformation: { idpId: "idp-google", userId: "g-1", userName: "alice@gmail.com" } });
    expect(await completeAccountIdpLink({ state, idpIntentId: "intent-1", idpIntentToken: "tok-1" })).toBe("already_linked");

    mocks.retrieveIdp.mockResolvedValueOnce({ userId: "other-user", idpInformation: { idpId: "idp-google", userId: "g-1", userName: "alice@gmail.com" } });
    expect(await completeAccountIdpLink({ state, idpIntentId: "intent-1", idpIntentToken: "tok-1" })).toBe("in_use");

    mocks.readGrant.mockResolvedValueOnce({ slot: 0, state, idpId: "idp-google", organizationId: "org", userId: "user", sessionId: "other-session", createdAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 });
    expect(await completeAccountIdpLink({ state, idpIntentId: "intent-1", idpIntentToken: "tok-1" })).toBe("failed");

    mocks.readGrant.mockResolvedValueOnce({ slot: 2, state, idpId: "idp-google", organizationId: "org", userId: "user", sessionId: "session", createdAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 });
    expect(await completeAccountIdpLink({ state, idpIntentId: "intent-1", idpIntentToken: "tok-1" })).toBe("failed");
  });

  it("blocks unlinking the sole login method on a passwordless account without passkeys", async () => {
    const passwordless = identityWithProviders(true);
    mocks.listIdpLinks.mockResolvedValue([{ idpId: "idp-google", userId: "g-1", userName: "alice@gmail.com" }]);

    const listed = await listAccountIdentityProviders(passwordless);
    expect(listed.canUnlink).toBe(false);

    await expect(removeAccountIdpLink(passwordless, { idpId: "idp-google", linkedUserId: "g-1" })).rejects.toMatchObject({ status: 400, code: "last_login_method" });
    expect(mocks.removeIdpLink).not.toHaveBeenCalled();

    mocks.listPasskeys.mockResolvedValueOnce({ result: [{ id: "pk-1", state: AuthFactorState.READY }] });
    expect(await removeAccountIdpLink(passwordless, { idpId: "idp-google", linkedUserId: "g-1" })).toEqual({ removed: true });
    expect(mocks.removeIdpLink).toHaveBeenCalledWith("user", "idp-google", "g-1");
  });

  it("requires recent authentication before starting or removing an IDP link", async () => {
    const stale = identityWithProviders();
    stale.state.session.factors!.password!.verifiedAt = { $typeName: "google.protobuf.Timestamp", seconds: BigInt(Math.floor((Date.now() - 11 * 60_000) / 1000)), nanos: 0 };
    await expect(startAccountIdpLink(stale, "idp-google")).rejects.toMatchObject({ status: 403, code: "reauthentication_required" });
    await expect(removeAccountIdpLink(stale, { idpId: "idp-google", linkedUserId: "g-1" })).rejects.toMatchObject({ status: 403, code: "reauthentication_required" });
    expect(mocks.startIdp).not.toHaveBeenCalled();
    expect(mocks.removeIdpLink).not.toHaveBeenCalled();
  });
});
