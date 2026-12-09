import type { Timestamp } from "@bufbuild/protobuf/wkt";
import { isAccountSlot } from "@/lib/account/routes";
import type { Account, PublicConfig } from "@/lib/account/types";
import { inspectAuthentication, type AuthenticationState } from "@/server/authentication";
import { getConfig } from "@/server/config";
import { readAuthenticatedSession, type AuthenticatedSession } from "@/server/session";
import { AccountError } from "./errors";

export type Identity = { slot: number; ref: AuthenticatedSession; state: AuthenticationState; organizationId: string };

/** High-sensitivity account mutations require a native authentication check within 10 minutes. */
export const STEP_UP_WINDOW_MS = 10 * 60 * 1000;

export function lastAuthenticationAt(session: AuthenticationState["session"]): number | undefined {
  const factors = session.factors;
  const now = Date.now();
  const timestamps = [
    factors?.password?.verifiedAt,
    factors?.intent?.verifiedAt,
    factors?.webAuthN?.verifiedAt,
    factors?.totp?.verifiedAt,
    factors?.otpEmail?.verifiedAt,
    factors?.otpSms?.verifiedAt,
  ]
    .flatMap(value => {
      if (!value) return [];
      const ms = Number(value.seconds) * 1000 + value.nanos / 1_000_000;
      return Number.isFinite(ms) && ms <= now + 5_000 ? [ms] : [];
    });
  return timestamps.length ? Math.max(...timestamps) : undefined;
}

export function assertRecentAuthentication(identity: Identity, windowMs = STEP_UP_WINDOW_MS) {
  const verifiedAt = lastAuthenticationAt(identity.state.session);
  if (verifiedAt === undefined || Date.now() - verifiedAt > windowMs) {
    throw new AccountError(403, "reauthentication_required", "此操作需要近期身份验证，请重新登录后再试。");
  }
}

export async function accountIdentity(slot = 0, allowFactorCheck = false, expectedUserId?: string): Promise<Identity> {
  if (!isAccountSlot(slot)) throw new AccountError(404, "not_found", "请求的功能不存在。");
  const ref = await readAuthenticatedSession(slot);
  if (!ref) throw new AccountError(401, "authentication_required", "登录会话已失效，请重新登录。");
  if (expectedUserId && ref.userId !== expectedUserId) throw new AccountError(409, "account_mismatch", "当前槽位的登录账号已变化，请刷新页面后重试。");
  let state: AuthenticationState;
  try { state = await inspectAuthentication(ref, ref.userId); }
  catch { throw new AccountError(401, "session_expired", "登录会话已失效，请重新登录。"); }
  if (state.step !== "complete" && !(allowFactorCheck && state.step === "mfa")) throw new AccountError(403, "authentication_incomplete", "请先完成账号要求的身份验证。");
  const organizationId = state.user.details?.resourceOwner || getConfig().organizationId;
  if (!organizationId) throw new AccountError(403, "organization_missing", "无法确定账号所属组织。");
  return { slot, ref, state, organizationId };
}

export function userHasPassword(user: AuthenticationState["user"], session?: AuthenticationState["session"]) {
  return user.type.case === "human" && Boolean(user.type.value.passwordChanged || session?.factors?.password?.verifiedAt);
}

export function accountProfile(user: AuthenticationState["user"], session?: AuthenticationState["session"]): Account {
  if (user.type.case !== "human") throw new Error("Expected human account");
  const { profile, email } = user.type.value;
  return { id: user.userId, username: user.username || user.preferredLoginName, displayName: profile?.displayName || user.username, givenName: profile?.givenName || "", familyName: profile?.familyName || "", email: email?.email || "", emailVerified: email?.isVerified === true, preferredLanguage: profile?.preferredLanguage || "zh-CN", avatarUrl: profile?.avatarUrl || undefined, hasPassword: userHasPassword(user, session) };
}

export function issuerOrigin() {
  const config = getConfig();
  const host = config.externalDomain || config.customRequestHeaders.host;
  return host ? `https://${host}` : config.apiUrl;
}
export function accountConfig(state: AuthenticationState): PublicConfig {
  const p = state.policy.passwordPolicy;
  return { configured: true, missing: [], issuer: issuerOrigin(), loginMethods: { password: state.policy.password, registration: state.policy.registration, passkey: state.policy.passkey }, passwordPolicy: { minLength: p.minLength, hasUppercase: p.uppercase, hasLowercase: p.lowercase, hasNumber: p.number, hasSymbol: p.symbol } };
}
export function isoDate(value?: Timestamp) {
  return value ? new Date(Number(value.seconds) * 1000 + value.nanos / 1_000_000).toISOString() : "";
}
