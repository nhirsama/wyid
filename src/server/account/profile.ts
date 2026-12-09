import { Code, ConnectError } from "@connectrpc/connect";
import { passwordHint, passwordMeetsPolicy } from "@/lib/auth";
import { siteUrl } from "@/lib/paths";
import { getConfig, zitadelRequestHeaders } from "@/server/config";
import { clearAccountGrant, clearAuthenticatedSession, clearPendingSession, writePendingSession } from "@/server/session";
import { getClients, getUserClients } from "@/server/zitadel/sdk";
import { zitadel } from "@/server/zitadel/service";
import { AccountError, assert } from "./errors";
import { persistRotation } from "./factors";
import { accountProfile, assertRecentAuthentication, userHasPassword, type Identity } from "./identity";

export async function updateProfile(identity: Identity, input: { displayName: string; preferredLanguage: string }) {
  assert(identity.state.user.type.case === "human", 400, "human_required", "此账号无法修改个人资料。");
  try { new Intl.Locale(input.preferredLanguage); }
  catch { assert(false, 400, "invalid_language", "通知语言格式无效。"); }
  const profile = identity.state.user.type.value.profile;
  const givenName = profile?.givenName || input.displayName;
  const familyName = profile?.familyName || input.displayName;
  await getUserClients(identity.ref.sessionToken, identity.organizationId).user.updateHumanUser({ userId: identity.ref.userId, profile: { givenName, familyName, nickName: input.displayName, gender: profile?.gender, displayName: input.displayName, preferredLanguage: input.preferredLanguage } });
  return { account: accountProfile(await zitadel.user(identity.ref.userId), identity.state.session) };
}
export async function updateUsername(identity: Identity, input: { username: string }) {
  assert(identity.state.user.type.case === "human", 400, "human_required", "此账号无法修改用户名。");
  const currentUsername = identity.state.user.username || identity.state.user.preferredLoginName;
  assert(input.username !== currentUsername, 400, "username_unchanged", "新用户名不能与当前用户名相同。");
  try {
    await getUserClients(identity.ref.sessionToken, identity.organizationId).user.updateHumanUser({ userId: identity.ref.userId, username: input.username });
  } catch (error) {
    if (error instanceof ConnectError && error.code === Code.AlreadyExists) {
      throw new AccountError(409, "username_taken", "该用户名已被占用，请更换其他用户名。");
    }
    throw error;
  }
  let requiresRelogin = false;
  try {
    await zitadel.session(identity.ref);
  } catch {
    requiresRelogin = true;
    await Promise.all([clearAuthenticatedSession(identity.slot), clearPendingSession(), clearAccountGrant()]);
  }
  return { account: accountProfile(await zitadel.user(identity.ref.userId), identity.state.session), requiresRelogin };
}
export async function updateEmail(identity: Identity, input: { email: string; password?: string }) {
  if (userHasPassword(identity.state.user, identity.state.session)) {
    assert(input.password, 400, "password_required", "请输入当前登录密码。");
    await persistRotation(identity, await zitadel.updateSession(identity.ref, { password: { password: input.password } }));
  } else {
    assertRecentAuthentication(identity);
  }
  const url = `${siteUrl("/verify-email", getConfig().appUrl)}?userID={{.UserID}}&code={{.Code}}&orgID={{.OrgID}}`;
  await getUserClients(identity.ref.sessionToken, identity.organizationId).user.setEmail({ userId: identity.ref.userId, email: input.email, verification: { case: "sendCode", value: { urlTemplate: url } } });
  // Reuse the current project's email-verification flow, not a second login system.
  await writePendingSession({ slot: identity.slot, sessionId: identity.ref.sessionId, sessionToken: identity.ref.sessionToken, userId: identity.ref.userId, mfaStartedAt: identity.ref.mfaStartedAt });
  return { userId: identity.ref.userId, account: accountProfile(await zitadel.user(identity.ref.userId), identity.state.session) };
}
export async function updatePassword(identity: Identity, input: { currentPassword?: string; password: string }) {
  assert(passwordMeetsPolicy(input.password, identity.state.policy.passwordPolicy), 400, "password_policy", `密码不符合要求：${passwordHint(identity.state.policy.passwordPolicy)}。`);
  if (userHasPassword(identity.state.user, identity.state.session)) {
    assert(input.currentPassword, 400, "current_password_required", "请输入当前密码。");
    await getUserClients(identity.ref.sessionToken, identity.organizationId).user.setPassword({ userId: identity.ref.userId, newPassword: { password: input.password, changeRequired: false }, verification: { case: "currentPassword", value: input.currentPassword } });
  } else {
    assertRecentAuthentication(identity);
    await getClients().user.setPassword({ userId: identity.ref.userId, newPassword: { password: input.password, changeRequired: false } });
  }
  return { updated: true, account: { ...accountProfile(await zitadel.user(identity.ref.userId), identity.state.session), hasPassword: true } };
}
export async function uploadAvatar(identity: Identity, file: File) {
  const config = getConfig();
  const form = new FormData(); form.append("file", file);
  const response = await fetch(`${config.apiUrl}/assets/v1/users/me/avatar`, { method: "POST", headers: { ...zitadelRequestHeaders(config), Authorization: `Bearer ${identity.ref.sessionToken}` }, body: form, signal: AbortSignal.timeout(15_000), redirect: "error", cache: "no-store" });
  assert(response.ok, 502, "avatar_upload_failed", "头像上传失败，请确认图片格式后重试。");
  await response.body?.cancel();
  return { account: accountProfile(await zitadel.user(identity.ref.userId), identity.state.session) };
}
export async function removeAvatar(identity: Identity) {
  await getUserClients(identity.ref.sessionToken, identity.organizationId).auth.removeMyAvatar({});
  return { account: accountProfile(await zitadel.user(identity.ref.userId), identity.state.session) };
}
