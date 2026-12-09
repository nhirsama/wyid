import { Code, ConnectError } from "@connectrpc/connect";
import { AuthFactorState } from "@zitadel/proto/zitadel/user/v2/user_pb.js";
import type { IdentityProvidersResponse } from "@/lib/account/types";
import { identityProviderLabel } from "@/lib/idp";
import { readIdpLinkGrant, writeIdpLinkGrant } from "@/server/session";
import { getClients } from "@/server/zitadel/sdk";
import { zitadel } from "@/server/zitadel/service";
import { AccountError, assert } from "./errors";
import { accountIdentity, assertRecentAuthentication, userHasPassword, type Identity } from "./identity";

async function hasOtherLoginMethod(identity: Identity, linkCount: number) {
  if (linkCount > 1) return true;
  if (identity.state.policy.password && userHasPassword(identity.state.user, identity.state.session)) return true;
  if (identity.state.policy.passkey) {
    const passkeys = await getClients().user.listPasskeys({ userId: identity.ref.userId });
    if (passkeys.result.some(key => key.state === AuthFactorState.READY)) return true;
  }
  return false;
}

export async function listAccountIdentityProviders(identity: Identity): Promise<IdentityProvidersResponse> {
  const links = await zitadel.listIdpLinks(identity.ref.userId);
  const activeProviders = identity.state.policy.identityProviders;
  const providersById = new Map(activeProviders.map(provider => [provider.id, provider]));
  const canUnlink = await hasOtherLoginMethod(identity, links.length);
  return {
    providers: activeProviders.map(provider => ({
      id: provider.id,
      name: identityProviderLabel(provider),
      type: provider.type || "unspecified",
      linkingAllowed: Boolean(provider.linkingAllowed),
    })),
    links: links.map(link => {
      const provider = providersById.get(link.idpId);
      return {
        idpId: link.idpId,
        idpName: provider ? identityProviderLabel(provider) : "第三方账号",
        idpType: provider?.type || "unspecified",
        linkedUserId: link.userId,
        userName: link.userName,
      };
    }),
    canUnlink,
  };
}

export async function startAccountIdpLink(identity: Identity, idpId: string): Promise<{ url?: string; form?: { action: string; fields: Record<string, string> } }> {
  assertRecentAuthentication(identity);
  const provider = identity.state.policy.identityProviders.find(item => item.id === idpId);
  assert(provider, 404, "idp_unavailable", "此身份提供者当前不可用。");
  assert(provider.linkingAllowed, 403, "idp_linking_disabled", "此身份提供者未开启账号关联。");
  const state = crypto.randomUUID();
  const response = await zitadel.startIdp(provider.id, state, "/idp/link/callback", identity.organizationId);
  const next = response.nextStep;
  let result: { url?: string; form?: { action: string; fields: Record<string, string> } };
  if (next.case === "authUrl") result = { url: next.value };
  else if (next.case === "formData") result = { form: { action: new URL(next.value.url).toString(), fields: next.value.fields } };
  else throw new AccountError(502, "idp_start_failed", "身份提供者未返回可用的授权地址。");
  const now = Date.now();
  await writeIdpLinkGrant({
    slot: identity.slot,
    state,
    idpId: provider.id,
    organizationId: identity.organizationId,
    userId: identity.ref.userId,
    sessionId: identity.ref.sessionId,
    createdAt: now,
    expiresAt: now + 600_000,
  });
  return result;
}

export type AccountIdpLinkStatus = "linked" | "already_linked" | "in_use" | "disabled" | "failed";

export async function completeAccountIdpLink(input: { state: string; idpIntentId: string; idpIntentToken: string }): Promise<AccountIdpLinkStatus> {
  if (!input.state || !input.idpIntentId || !input.idpIntentToken) return "failed";
  const grant = await readIdpLinkGrant();
  if (!grant || grant.state !== input.state) return "failed";
  let identity: Identity;
  try { identity = await accountIdentity(grant.slot); }
  catch { return "failed"; }
  if (grant.slot !== identity.slot || grant.userId !== identity.ref.userId || grant.sessionId !== identity.ref.sessionId || grant.organizationId !== identity.organizationId) return "failed";
  const provider = identity.state.policy.identityProviders.find(item => item.id === grant.idpId);
  if (!provider || !provider.linkingAllowed) return "disabled";
  const retrieved = await zitadel.retrieveIdp(input.idpIntentId, input.idpIntentToken, identity.organizationId);
  const info = retrieved.idpInformation;
  if (!info || info.idpId !== provider.id || !info.userId) return "failed";
  if (retrieved.userId) {
    return retrieved.userId === identity.ref.userId ? "already_linked" : "in_use";
  }
  try {
    await zitadel.addIdpLink(identity.ref.userId, {
      idpId: provider.id,
      userId: info.userId,
      userName: info.userName || retrieved.addHumanUser?.email?.email || info.userId,
    });
    return "linked";
  } catch (error) {
    if (error instanceof ConnectError && error.code === Code.AlreadyExists) {
      const existing = await zitadel.listIdpLinks(identity.ref.userId).catch(() => []);
      return existing.some(link => link.idpId === provider.id && link.userId === info.userId) ? "already_linked" : "in_use";
    }
    throw error;
  }
}

export async function removeAccountIdpLink(identity: Identity, input: { idpId: string; linkedUserId: string }) {
  assertRecentAuthentication(identity);
  const links = await zitadel.listIdpLinks(identity.ref.userId);
  assert(links.some(link => link.idpId === input.idpId && link.userId === input.linkedUserId), 404, "idp_link_not_found", "未找到此关联账号，请刷新后重试。");
  assert(await hasOtherLoginMethod(identity, links.length), 400, "last_login_method", "至少需要保留一种登录方式，请先设置密码、通行密钥或其他第三方账号后再解绑。");
  await zitadel.removeIdpLink(identity.ref.userId, input.idpId, input.linkedUserId);
  return { removed: true };
}
