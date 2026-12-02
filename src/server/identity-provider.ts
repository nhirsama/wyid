import type { IdentityProviderInfo } from "@/lib/idp";
import type { PendingSession } from "./session";
import { AuthError } from "./errors";
import { normalizeIdpUsername, zitadel } from "./zitadel/service";

type IntentRef = { idpIntentId: string; idpIntentToken: string };
type RetrievedIntent = Awaited<ReturnType<typeof zitadel.retrieveIdp>>;

/** Revalidate the selected provider and retrieve intent data at every boundary. */
export async function inspectIdentityProvider(pending: PendingSession, intent: IntentRef) {
  // Old flow cookies without a provider/organization binding must restart.
  if (!pending.idpId || pending.idpOrganizationId === undefined) throw new AuthError("身份提供方登录请求已过期，请重新开始。");
  const organizationId = await zitadel.organizationForAuth(pending.authRequestId);
  if ((organizationId || "") !== pending.idpOrganizationId) throw new AuthError("登录请求的组织已变化，请重新开始身份提供方登录。");
  const policy = await zitadel.policy(organizationId);
  const provider = policy.identityProviders.find(item => item.id === pending.idpId);
  if (!provider) throw new AuthError("此登录方式当前不可用，请重新选择登录方式。");
  const result = await zitadel.retrieveIdp(intent.idpIntentId, intent.idpIntentToken, organizationId);
  if (result.idpInformation?.idpId !== provider.id) throw new AuthError("身份提供方与本次登录请求不匹配，请重新开始。");
  return { policy, provider, result, organizationId };
}

/** Auto-link an unlinked external identity only when ZITADEL enables auto-linking and a single verified local user matches. */
export async function tryAutoLinkIdentityProvider(provider: IdentityProviderInfo, result: RetrievedIntent, organizationId?: string) {
  if (!provider.linkingAllowed || !provider.autoLinking || provider.autoLinking === "unspecified") return "";
  const info = result.idpInformation;
  if (!info?.userId) return "";
  if (provider.autoLinking === "email") {
    const email = result.addHumanUser?.email;
    const address = email?.email?.trim();
    if (!address || email?.verification?.case !== "isVerified" || email.verification.value !== true) return "";
    const matched = await zitadel.findUserByEmail(address, organizationId);
    if (!matched || matched.type.case !== "human" || matched.type.value.email?.isVerified !== true) return "";
    await zitadel.addIdpLink(matched.userId, { idpId: provider.id, userId: info.userId, userName: info.userName || address });
    return matched.userId;
  }
  if (provider.autoLinking === "username") {
    const raw = result.addHumanUser?.username?.trim() || info.userName?.trim();
    if (!raw) return "";
    let matched = await zitadel.findUser(raw, organizationId);
    if (!matched && raw.includes("@")) {
      matched = await zitadel.findUser(normalizeIdpUsername(raw), organizationId);
    }
    if (!matched || matched.type.case !== "human") return "";
    await zitadel.addIdpLink(matched.userId, { idpId: provider.id, userId: info.userId, userName: info.userName || raw });
    return matched.userId;
  }
  return "";
}
