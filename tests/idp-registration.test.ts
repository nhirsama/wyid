import { beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { AddHumanUserRequestSchema } from "@zitadel/proto/zitadel/user/v2/user_service_pb.js";
import { usernamePattern } from "@/lib/auth";

const mocks = vi.hoisted(() => ({
  addHumanUser: vi.fn(),
  listUsers: vi.fn(),
  addIDPLink: vi.fn(),
  listIDPLinks: vi.fn(),
  retrieveIdentityProviderIntent: vi.fn(),
  getLoginSettings: vi.fn(),
  getPasswordComplexitySettings: vi.fn(),
  getActiveIdentityProviders: vi.fn(),
}));

vi.mock("@/server/config", () => ({ getConfig: () => ({ appUrl: "https://login.example.com", organizationId: "org-1" }) }));
vi.mock("@/server/zitadel/sdk", () => ({
  getClients: () => ({
    user: {
      addHumanUser: mocks.addHumanUser,
      listUsers: mocks.listUsers,
      addIDPLink: mocks.addIDPLink,
      listIDPLinks: mocks.listIDPLinks,
      retrieveIdentityProviderIntent: mocks.retrieveIdentityProviderIntent,
    },
    settings: {
      getLoginSettings: mocks.getLoginSettings,
      getPasswordComplexitySettings: mocks.getPasswordComplexitySettings,
      getActiveIdentityProviders: mocks.getActiveIdentityProviders,
    },
  }),
  getOrganizationClients: () => ({
    user: {
      retrieveIdentityProviderIntent: mocks.retrieveIdentityProviderIntent,
    },
  }),
}));

import { normalizeIdpUsername, prepareIdpRegistration, zitadel } from "@/server/zitadel/service";
import { linkVerifiedIdentityProvider } from "@/server/identity-provider";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getLoginSettings.mockResolvedValue({ settings: { allowExternalIdp: true, allowUsernamePassword: true, secondFactors: [], multiFactors: [] } });
  mocks.getPasswordComplexitySettings.mockResolvedValue({ settings: { minLength: 8n } });
  mocks.getActiveIdentityProviders.mockResolvedValue({
    identityProviders: [{ id: "idp-gh", name: "GitHub", options: { isLinkingAllowed: true, isCreationAllowed: true } }],
  });
  mocks.retrieveIdentityProviderIntent.mockResolvedValue({
    userId: "",
    idpInformation: { idpId: "idp-gh", userId: "gh-1", userName: "octocat" },
    addHumanUser: create(AddHumanUserRequestSchema, { username: "octocat", email: { email: "octocat@example.com" } }),
  });
  mocks.listIDPLinks.mockResolvedValue({ result: [] });
});

describe("IDP username normalization and registration preparation", () => {
  it("strips the email domain and normalizes characters to match the site username rule", () => {
    expect(normalizeIdpUsername("alice@gmail.com")).toBe("alice");
    expect(normalizeIdpUsername("alice.smith+dev@gmail.com")).toBe("alice-smith-dev");
    expect(normalizeIdpUsername("octo_cat")).toBe("octo-cat");
    expect(normalizeIdpUsername("valid-User-01")).toBe("valid-User-01");
    expect(normalizeIdpUsername("", "bob.lee@example.org")).toBe("bob-lee");
    expect(normalizeIdpUsername("___@example.com")).toMatch(/^user-[0-9a-f]{8}$/);
    expect(normalizeIdpUsername("alice.smith@gmail.com")).toMatch(usernamePattern);
  });

  it("fills missing profile fields and preserves IDP links and email", () => {
    const request = create(AddHumanUserRequestSchema, {
      username: "octocat@users.noreply.github.com",
      email: { email: "octocat@example.com", verification: { case: "isVerified", value: true } },
      profile: { givenName: "", familyName: "", displayName: "Octo Cat" },
      idpLinks: [{ idpId: "idp-gh", userId: "12345", userName: "octocat" }],
    });
    const prepared = prepareIdpRegistration(request);
    expect(prepared.username).toBe("octocat");
    expect(prepared.profile?.displayName).toBe("Octo Cat");
    expect(prepared.profile?.givenName).toBe("Octo Cat");
    expect(prepared.profile?.familyName).toBe("Octo Cat");
    expect(prepared.profile?.nickName).toBe("Octo Cat");
    expect(prepared.email?.email).toBe("octocat@example.com");
    expect(prepared.idpLinks).toHaveLength(1);
    expect(prepared.idpLinks[0]?.idpId).toBe("idp-gh");
  });

  it("retries with a random suffix if the normalized username already exists", async () => {
    mocks.addHumanUser
      .mockRejectedValueOnce(new ConnectError("already exists", Code.AlreadyExists))
      .mockResolvedValueOnce({ userId: "created-user" });
    const request = create(AddHumanUserRequestSchema, {
      username: "alice@gmail.com",
      email: { email: "alice@gmail.com", verification: { case: "isVerified", value: true } },
    });
    const result = await zitadel.registerIdpUser(request);
    expect(result.userId).toBe("created-user");
    expect(mocks.addHumanUser).toHaveBeenCalledTimes(2);
    expect(mocks.addHumanUser.mock.calls[0][0].username).toBe("alice");
    expect(mocks.addHumanUser.mock.calls[1][0].username).toMatch(/^alice-[0-9a-f]{6}$/);
  });
});

describe("verified IDP linking requires ownership and live policy checks", () => {
  const pending = {
    sessionId: "session-id",
    sessionToken: "session-token",
    idpState: "00000000-0000-4000-8000-000000000000",
    idpId: "idp-gh",
    idpOrganizationId: "org-1",
    idpIntentId: "intent-id",
    idpIntentToken: "intent-token",
    idpLinkPending: true,
  };

  it("links the verified local user when provider linking is enabled and organizations match", async () => {
    await linkVerifiedIdentityProvider(pending, "verified-user", "org-1");
    expect(mocks.addIDPLink).toHaveBeenCalledExactlyOnceWith({
      userId: "verified-user",
      idpLink: { idpId: "idp-gh", userId: "gh-1", userName: "octocat" },
    });
  });

  it("rejects linking when linkingAllowed is disabled", async () => {
    mocks.getActiveIdentityProviders.mockResolvedValue({
      identityProviders: [{ id: "idp-gh", name: "GitHub", options: { isLinkingAllowed: false, isCreationAllowed: true } }],
    });
    await expect(linkVerifiedIdentityProvider(pending, "verified-user", "org-1")).rejects.toThrow("未开启账号关联");
    expect(mocks.addIDPLink).not.toHaveBeenCalled();
  });

  it("rejects cross-organization linking", async () => {
    await expect(linkVerifiedIdentityProvider(pending, "verified-user", "other-org")).rejects.toThrow("不属于本次登录要求的组织");
    expect(mocks.addIDPLink).not.toHaveBeenCalled();
  });

  it("rejects external identities already linked to a different user", async () => {
    mocks.retrieveIdentityProviderIntent.mockResolvedValue({
      userId: "another-user",
      idpInformation: { idpId: "idp-gh", userId: "gh-1", userName: "octocat" },
    });
    await expect(linkVerifiedIdentityProvider(pending, "verified-user", "org-1")).rejects.toThrow("已关联到其他账号");
    expect(mocks.addIDPLink).not.toHaveBeenCalled();
  });

  it("handles AlreadyExists cleanly for same user vs other user", async () => {
    mocks.addIDPLink.mockRejectedValueOnce(new ConnectError("exists", Code.AlreadyExists));
    mocks.listIDPLinks.mockResolvedValueOnce({ result: [{ idpId: "idp-gh", userId: "gh-1" }] });
    await expect(linkVerifiedIdentityProvider(pending, "verified-user", "org-1")).resolves.toBeUndefined();

    mocks.addIDPLink.mockRejectedValueOnce(new ConnectError("exists", Code.AlreadyExists));
    mocks.listIDPLinks.mockResolvedValueOnce({ result: [] });
    await expect(linkVerifiedIdentityProvider(pending, "verified-user", "org-1")).rejects.toThrow("已关联到其他账号");
  });
});
