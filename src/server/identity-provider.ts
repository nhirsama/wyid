import { Code, ConnectError } from "@connectrpc/connect";
import type { PendingSession } from "./session";
import { AuthError } from "./errors";
import { zitadel } from "./zitadel/service";

type IntentRef = { idpIntentId: string; idpIntentToken: string };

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

/**
 * Link an unlinked external identity to a local user ONLY after full ownership
 * of the target local account (primary auth + any required MFA/email/password
 * checks) has been proven. Never auto-link by username or email without proof.
 */
export async function linkVerifiedIdentityProvider(pending: PendingSession, userId: string, userOrganizationId?: string) {
  if (!pending.idpIntentId || !pending.idpIntentToken) {
    throw new AuthError("身份提供方关联请求已过期，请重新开始。");
  }
  const { provider, result, organizationId } = await inspectIdentityProvider(pending, {
    idpIntentId: pending.idpIntentId,
    idpIntentToken: pending.idpIntentToken,
  });
  if (!provider.linkingAllowed) {
    throw new AuthError("此身份提供方当前未开启账号关联。");
  }
  if (organizationId && userOrganizationId && organizationId !== userOrganizationId) {
    throw new AuthError("当前账号不属于本次登录要求的组织，无法关联。");
  }
  const info = result.idpInformation;
  if (!info?.userId) {
    throw new AuthError("身份提供方未返回有效的用户标识，请重新开始。");
  }
  if (result.userId) {
    if (result.userId === userId) return;
    throw new AuthError("此第三方账号已关联到其他账号，无法重复绑定。");
  }
  try {
    await zitadel.addIdpLink(userId, {
      idpId: provider.id,
      userId: info.userId,
      userName: info.userName || result.addHumanUser?.email?.email || info.userId,
    });
  } catch (error) {
    if (error instanceof ConnectError && error.code === Code.AlreadyExists) {
      const existing = await zitadel.listIdpLinks(userId).catch(() => []);
      if (existing.some(link => link.idpId === provider.id && link.userId === info.userId)) return;
      throw new AuthError("此第三方账号已关联到其他账号，无法重复绑定。");
    }
    throw error;
  }
}
