import type { Timestamp } from "@bufbuild/protobuf/wkt";
import { Prompt, type AuthRequest } from "@zitadel/proto/zitadel/oidc/v2/authorization_pb.js";
import { factorSchema, type Factor, type LoginPolicy } from "@/lib/auth";
import { getConfig } from "./config";
import { AuthError } from "./errors";
import { zitadel, type SessionRef } from "./zitadel/service";

type Session = Awaited<ReturnType<typeof zitadel.session>>;
type User = Awaited<ReturnType<typeof zitadel.user>>;
export type AuthenticationStep = "complete" | "password-change" | "verify-email" | "mfa";
export type AuthenticationState = {
  step: AuthenticationStep;
  userId: string;
  session: Session;
  user: User;
  policy: LoginPolicy;
  methods: Factor[];
  needsEnrollment: boolean;
};

function timestampMs(value: Timestamp) {
  return Number(value.seconds) * 1000 + value.nanos / 1_000_000;
}

/** Only ZITADEL's timestamped session checks are proof, never a cookie flag. */
function checked(factor: { verifiedAt?: Timestamp } | undefined, lifetimeMs?: number, mfaStartedAt?: number) {
  if (!factor?.verifiedAt) return false;
  const now = Date.now();
  const verifiedAt = timestampMs(factor.verifiedAt);
  if (!Number.isFinite(verifiedAt) || verifiedAt > now + 5_000) return false;
  // A zero reuse window requires native proof from this login/step-up flow.
  // The encrypted flow boundary is only a lower bound, never proof by itself.
  // Completed portal visits retain their flow; a new login or reuse/step-up
  // creates a fresh boundary, never inheriting a previous flow's completion.
  if (lifetimeMs === 0) return mfaStartedAt !== undefined && Number.isFinite(mfaStartedAt) && mfaStartedAt >= 0 && mfaStartedAt <= now && verifiedAt >= mfaStartedAt;
  return lifetimeMs === undefined || (Number.isFinite(lifetimeMs) && lifetimeMs >= 0 && now - verifiedAt <= lifetimeMs);
}

export function authenticationStep(session: Session, user: User, policy: LoginPolicy, enrolled: Factor[], requireMfa = false, mfaStartedAt?: number): Pick<AuthenticationState, "step" | "methods" | "needsEnrollment"> {
  const factors = session.factors;
  const password = checked(factors?.password, policy.passwordLifetimeMs, mfaStartedAt);
  const external = checked(factors?.intent, policy.externalLoginLifetimeMs, mfaStartedAt);
  const verifiedKey = factors?.webAuthN?.userVerified === true && checked(factors.webAuthN, policy.multiFactorLifetimeMs, mfaStartedAt);
  if (!password && !external && !(policy.passkey && verifiedKey)) throw new AuthError("请先完成密码、通行密钥或身份提供方验证。");
  if (user.type.case !== "human") throw new AuthError("此账号无法使用网页登录。");
  const complete = { step: "complete" as const, methods: [], needsEnrollment: false };
  if (password && user.type.value.passwordChangeRequired) return { ...complete, step: "password-change" };
  if (user.type.value.email?.isVerified !== true) return { ...complete, step: "verify-email" };

  // A user-verified Passkey supplies both factors in a single ceremony.
  if (verifiedKey && (policy.passkey || policy.userVerifiedKey)) return complete;
  const methods = [...new Set(enrolled.filter(method => factorSchema.safeParse(method).success && policy.factors.includes(method)))];
  const local = password || (policy.passkey && verifiedKey);
  const forced = local ? policy.forceMfa || policy.forceMfaLocalOnly : policy.forceMfa && !policy.forceMfaLocalOnly;
  if (!requireMfa && !forced && methods.length === 0) return complete;
  const verified = methods.some(method => {
    if (method === "u2f") return checked(factors?.webAuthN, factors?.webAuthN?.userVerified ? policy.multiFactorLifetimeMs : policy.secondFactorLifetimeMs, mfaStartedAt);
    return checked(factors?.[method], policy.secondFactorLifetimeMs, mfaStartedAt);
  });
  if (verified) return complete;
  const enrollmentMethods = (["totp", "u2f", "otpEmail", "otpSms"] as Factor[]).filter(method => policy.factors.includes(method));
  if (!methods.length && !enrollmentMethods.length) throw new AuthError("账号策略要求额外验证，但没有可用的验证方式。请联系账号管理员。");
  return { step: "mfa", methods: methods.length ? methods : enrollmentMethods, needsEnrollment: methods.length === 0 };
}

export function requiresFreshLogin(request?: AuthRequest) {
  // select_account asks the user to choose an account; it does not require
  // credentials to be re-entered. This application has one authenticated
  // account cookie, so after the user returns we can continue with that live
  // session. prompt=login/create still require an interactive fresh login.
  return !!request && (request.prompt.some(prompt => [Prompt.LOGIN, Prompt.CREATE].includes(prompt)) ||
    request.maxAge !== undefined && request.maxAge.seconds === 0n && request.maxAge.nanos === 0);
}

/** Reuse requires fresh native primary proof, not just an unexpired cookie. */
export function canReuseAuthentication(state: AuthenticationState, request?: AuthRequest) {
  if (requiresFreshLogin(request) || request?.hintUserId && request.hintUserId !== state.userId) return false;
  if (request?.loginHint) {
    const hint = request.loginHint.trim().toLowerCase();
    const names = [state.session.factors?.user?.loginName, state.user.preferredLoginName, ...state.user.loginNames];
    if (!names.some(name => name?.toLowerCase() === hint)) return false;
  }
  const factors = state.session.factors;
  const maxAge = request?.maxAge;
  const maxAgeMs = maxAge === undefined ? undefined : Number(maxAge.seconds) * 1000 + maxAge.nanos / 1_000_000;
  const fresh = (factor: { verifiedAt?: Timestamp } | undefined, lifetime?: number) => checked(factor, lifetime) && checked(factor, maxAgeMs);
  return fresh(factors?.password, state.policy.passwordLifetimeMs) || fresh(factors?.intent, state.policy.externalLoginLifetimeMs) ||
    state.policy.passkey && factors?.webAuthN?.userVerified === true && fresh(factors.webAuthN, state.policy.multiFactorLifetimeMs);
}

/** Absolute cookie deadline. Reuse never extends native authentication times. */
export function authenticationExpiresAt(state: AuthenticationState): number | undefined {
  const { session, policy } = state;
  const factors = session.factors;
  const deadlines: number[] = [];
  const primary = (factor: { verifiedAt?: Timestamp } | undefined, lifetime?: number) => {
    if (!factor?.verifiedAt || !checked(factor)) return;
    // Zero requires verification in each new flow, but must not immediately
    // destroy the current completed flow or invent a persistence duration.
    if (lifetime === undefined || lifetime === 0) deadlines.push(Infinity);
    else if (Number.isFinite(lifetime) && lifetime > 0) deadlines.push(timestampMs(factor.verifiedAt) + lifetime);
  };
  primary(factors?.password, policy.passwordLifetimeMs);
  primary(factors?.intent, policy.externalLoginLifetimeMs);
  // A passkey-only session expires with multiFactorLifetimeMs; when combined with
  // a valid password or external check, Math.max keeps the longer primary deadline
  // so an expired MFA check prompts for step-up rather than deleting the session.
  if (policy.passkey && factors?.webAuthN?.userVerified) primary(factors.webAuthN, policy.multiFactorLifetimeMs);
  const expiresAt = Math.min(session.expirationDate ? timestampMs(session.expirationDate) : Infinity, deadlines.length ? Math.max(...deadlines) : Infinity);
  return Number.isFinite(expiresAt) ? expiresAt : undefined;
}

/** Shared gate for direct login, OIDC consent/callback, and every account read. */
export async function inspectAuthentication(ref: SessionRef & { mfaStartedAt?: number }, expectedUserId?: string, requireMfa = false): Promise<AuthenticationState> {
  const session = await zitadel.session(ref);
  if (session.expirationDate && (!Number.isFinite(timestampMs(session.expirationDate)) || timestampMs(session.expirationDate) <= Date.now())) throw new AuthError("登录会话已失效，请重新登录。");
  const userId = session.factors?.user?.id;
  if (!userId || (expectedUserId && userId !== expectedUserId)) throw new AuthError("登录账号已变化或会话已失效，请重新登录。");
  const user = await zitadel.user(userId);
  if (user.userId !== userId) throw new AuthError("登录账号与会话不匹配，请重新登录。");
  const [policy, methods] = await Promise.all([
    zitadel.policy(user.details?.resourceOwner || getConfig().organizationId),
    zitadel.methods(userId),
  ]);
  return { ...authenticationStep(session, user, policy, methods, requireMfa, ref.mfaStartedAt), session, user, userId, policy };
}
