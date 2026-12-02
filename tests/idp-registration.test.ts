import { beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { AddHumanUserRequestSchema } from "@zitadel/proto/zitadel/user/v2/user_service_pb.js";
import { UserSchema } from "@zitadel/proto/zitadel/user/v2/user_pb.js";
import { usernamePattern } from "@/lib/auth";

const mocks = vi.hoisted(() => ({
  addHumanUser: vi.fn(),
  listUsers: vi.fn(),
  addIDPLink: vi.fn(),
}));

vi.mock("@/server/zitadel/sdk", () => ({
  getClients: () => ({
    user: {
      addHumanUser: mocks.addHumanUser,
      listUsers: mocks.listUsers,
      addIDPLink: mocks.addIDPLink,
    },
  }),
}));

import { normalizeIdpUsername, prepareIdpRegistration, zitadel } from "@/server/zitadel/service";
import { tryAutoLinkIdentityProvider } from "@/server/identity-provider";

beforeEach(() => {
  vi.resetAllMocks();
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

describe("IDP auto-linking obeys ZITADEL options", () => {
  const verifiedUser = create(UserSchema, {
    userId: "existing-user",
    username: "alice",
    type: { case: "human", value: { email: { email: "alice@gmail.com", isVerified: true } } },
  });

  it("auto-links by verified email when linkingAllowed and autoLinking=email", async () => {
    mocks.listUsers.mockResolvedValue({ result: [verifiedUser] });
    const linked = await tryAutoLinkIdentityProvider(
      { id: "idp-google", name: "Google", type: "google", creationAllowed: true, autoCreation: true, linkingAllowed: true, autoLinking: "email" },
      {
        userId: "",
        idpInformation: { idpId: "idp-google", userId: "google-sub", userName: "alice@gmail.com" },
        addHumanUser: create(AddHumanUserRequestSchema, {
          username: "alice@gmail.com",
          email: { email: "alice@gmail.com", verification: { case: "isVerified", value: true } },
        }),
      } as never,
      "org-1",
    );
    expect(linked).toBe("existing-user");
    expect(mocks.addIDPLink).toHaveBeenCalledWith({
      userId: "existing-user",
      idpLink: { idpId: "idp-google", userId: "google-sub", userName: "alice@gmail.com" },
    });
  });

  it("refuses email auto-linking when the external email is not verified", async () => {
    const linked = await tryAutoLinkIdentityProvider(
      { id: "idp-google", name: "Google", type: "google", creationAllowed: true, autoCreation: true, linkingAllowed: true, autoLinking: "email" },
      {
        userId: "",
        idpInformation: { idpId: "idp-google", userId: "google-sub", userName: "alice@gmail.com" },
        addHumanUser: create(AddHumanUserRequestSchema, {
          username: "alice@gmail.com",
          email: { email: "alice@gmail.com", verification: { case: "isVerified", value: false } },
        }),
      } as never,
      "org-1",
    );
    expect(linked).toBe("");
    expect(mocks.listUsers).not.toHaveBeenCalled();
    expect(mocks.addIDPLink).not.toHaveBeenCalled();
  });

  it("auto-links by normalized username when linkingAllowed and autoLinking=username", async () => {
    mocks.listUsers.mockResolvedValueOnce({ result: [] }).mockResolvedValueOnce({ result: [verifiedUser] });
    const linked = await tryAutoLinkIdentityProvider(
      { id: "idp-gh", name: "GitHub", type: "github", creationAllowed: true, autoCreation: true, linkingAllowed: true, autoLinking: "username" },
      {
        userId: "",
        idpInformation: { idpId: "idp-gh", userId: "gh-1", userName: "alice@gmail.com" },
        addHumanUser: create(AddHumanUserRequestSchema, { username: "alice@gmail.com" }),
      } as never,
      "org-1",
    );
    expect(linked).toBe("existing-user");
    expect(mocks.addIDPLink).toHaveBeenCalledTimes(1);
  });

  it("does not auto-link when linkingAllowed is false", async () => {
    const linked = await tryAutoLinkIdentityProvider(
      { id: "idp-google", name: "Google", type: "google", creationAllowed: true, autoCreation: true, linkingAllowed: false, autoLinking: "email" },
      {
        userId: "",
        idpInformation: { idpId: "idp-google", userId: "google-sub", userName: "alice@gmail.com" },
        addHumanUser: create(AddHumanUserRequestSchema, {
          email: { email: "alice@gmail.com", verification: { case: "isVerified", value: true } },
        }),
      } as never,
      "org-1",
    );
    expect(linked).toBe("");
    expect(mocks.addIDPLink).not.toHaveBeenCalled();
  });
});
