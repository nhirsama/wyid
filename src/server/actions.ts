"use server";

import { z } from "zod";
import { randomBytes } from "node:crypto";
import type { JsonObject } from "@bufbuild/protobuf";
import { UserVerificationRequirement } from "@zitadel/proto/zitadel/session/v2/challenge_pb.js";
import { accountSlotPath, isAccountSlot } from "@/lib/account/routes";
import { authLink, canRegisterWithPassword, factorSchema, forgotPasswordSchema, loginSchema, loginNameSchema, passwordHint, passwordMeetsPolicy, registerSchema, resetPasswordSchema, verifyEmailSchema, verifyTotpSchema, type ActionResult, type AuthContext, type ChallengeResult, type Factor, type PasskeyChallengeResult } from "@/lib/auth";
import { AuthError, actionError } from "./errors";
import { clearAuthenticatedSession, clearPendingSession, readAuthenticatedSession, readPendingSession, writeAuthenticatedSession, writePendingSession, type PendingSession } from "./session";
import { getConfig } from "./config";
import { currentSessionUserAgent, readDeviceFingerprint } from "./device-agent";
import { zitadel, type CreateSessionOptions, type SessionRef } from "./zitadel/service";
import { authenticationExpiresAt, canReuseAuthentication, inspectAuthentication, requiresFreshLogin, type AuthenticationState } from "./authentication";
import { ErrorReason, Prompt, type AuthRequest } from "@zitadel/proto/zitadel/oidc/v2/authorization_pb.js";
import { redirectToApp } from "./redirect";
import { consentToken, matchesConsentToken } from "./consent";
import { readPasskeyAccount, writePasskeyAccount } from "./passkey-account";
import { classifyCallbackError } from "./zitadel/errors";
import { inspectIdentityProvider, linkVerifiedIdentityProvider } from "./identity-provider";
import { enforceRateLimit } from "./rate-limit";

const contextSchema = z.object({ authRequestId: z.string().min(1).max(1024).optional(), userId: z.string().min(1).max(1024).optional(), orgId: z.string().min(1).max(1024).optional(), loginHint: z.string().trim().max(320).optional() });
function context(raw: AuthContext) { return contextSchema.parse(raw); }
const keyMethodSchema = z.literal("u2f");
const otpMethodSchema = z.enum(["otpEmail", "otpSms"]);

async function pendingFor(ctx: ReturnType<typeof context>) {
  const pending = await readPendingSession();
  if (!pending || pending.authRequestId !== ctx.authRequestId || !pending.sessionId || !pending.sessionToken || (ctx.userId && pending.userId !== ctx.userId)) {
    throw new AuthError("此登录会话已失效，请重新登录。");
  }
  if (pending.mfaStartedAt === undefined) {
    const initialized = { ...pending, mfaStartedAt: Date.now() };
    await writePendingSession(initialized);
    return initialized;
  }
  return pending;
}
async function inspectPending(pending: PendingSession) {
  return inspectAuthentication(pending, pending.userId);
}
// Persist every rotated token before further remote reads, including reads that may fail.
async function saveUpdated(pending: PendingSession, result: SessionRef, patch: Partial<PendingSession> = {}) {
  const updated = { ...pending, sessionId: result.sessionId, sessionToken: result.sessionToken, ...patch };
  await writePendingSession(updated);
  return updated;
}
async function deferAuthentication(pending: PendingSession, state: AuthenticationState): Promise<ActionResult> {
  const slot = pending.slot ?? 0;
  await clearAuthenticatedSession(slot);
  await writePendingSession({ ...pending, slot, userId: state.userId, methods: state.methods, needsEnrollment: state.needsEnrollment });
  return { ok: true, redirect: authLink("/verify", pending) };
}
async function sessionOptions(lifetimeMs?: number): Promise<CreateSessionOptions | undefined> {
  const userAgent = await currentSessionUserAgent();
  const validLifetime = lifetimeMs !== undefined && Number.isFinite(lifetimeMs) && lifetimeMs > 0 ? lifetimeMs : undefined;
  if (!userAgent && validLifetime === undefined) return undefined;
  return { ...(userAgent ? { userAgent } : {}), ...(validLifetime !== undefined ? { lifetimeMs: validLifetime } : {}) };
}
async function deleteStaleSession(ref?: { sessionId?: string; sessionToken?: string } | null, keepSessionId?: string) {
  if (!ref?.sessionId || !ref.sessionToken || ref.sessionId === keepSessionId) return;
  try { await zitadel.deleteSession({ sessionId: ref.sessionId, sessionToken: ref.sessionToken }); }
  catch { /* A stale or already expired session must not block a new login. */ }
}
async function cleanupReplacedSessions(keepSessionId?: string, slot = 0) {
  const [previousPending, previousAuth] = await Promise.all([readPendingSession(), readAuthenticatedSession(slot)]);
  await deleteStaleSession(previousPending, keepSessionId);
  if (previousAuth?.sessionId !== previousPending?.sessionId) await deleteStaleSession(previousAuth, keepSessionId);
}
async function rememberAuthentication(pending: PendingSession, state: AuthenticationState) {
  const slot = pending.slot ?? 0;
  const expiresAt = authenticationExpiresAt(state);
  // A successful upstream callback may finish right at the deadline. Do not
  // turn an already consumed authorization into an error just to cache it.
  if (expiresAt !== undefined && expiresAt <= Date.now()) await clearAuthenticatedSession(slot);
  else await writeAuthenticatedSession({ sessionId: pending.sessionId, sessionToken: pending.sessionToken, userId: state.userId, mfaStartedAt: pending.mfaStartedAt, expiresAt }, slot);
  const fingerprintId = state.session.userAgent?.fingerprintId || await readDeviceFingerprint();
  if (fingerprintId) {
    try { await zitadel.revokeDeviceSessions(state.userId, fingerprintId, pending.sessionId); }
    catch { /* Best-effort same-device deduplication. */ }
  }
  return slot;
}
async function callback(pending: PendingSession, state: AuthenticationState, request: AuthRequest): Promise<ActionResult> {
  if (!pending.authRequestId) throw new AuthError("登录会话缺少授权请求。");
  let url: string;
  try {
    url = await zitadel.callback(pending.authRequestId, { sessionId: pending.sessionId, sessionToken: pending.sessionToken });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    const failure = classifyCallbackError(error);
    // These failures cannot be repaired by MFA. In particular, never consume
    // an already handled request again, even when prompt=none was requested.
    if (failure === "request-handled" || failure === "request-missing") throw error;
    if (failure === "session-invalid" || failure === "organization-mismatch") {
      if (!request.prompt.includes(Prompt.NONE)) throw error;
      const url = await zitadel.deny(request.id, failure === "session-invalid" ? ErrorReason.LOGIN_REQUIRED : ErrorReason.ACCESS_DENIED);
      await clearPendingSession();
      return { ok: true, redirect: url };
    }
    if (code !== 9) throw error;
    // A policy may have changed since the first inspection. Only current
    // native state can require another step; status 9 alone never forces MFA.
    let latest: AuthenticationState;
    try { latest = await inspectPending(pending); }
    catch { throw error; }
    if (latest.step === "complete") throw error;
    if (request.prompt.includes(Prompt.NONE)) {
      const url = await zitadel.deny(request.id, ErrorReason.INTERACTION_REQUIRED);
      await clearPendingSession();
      return { ok: true, redirect: url };
    }
    return await deferAuthentication(pending, latest);
  }
  await rememberAuthentication(pending, state);
  await clearPendingSession();
  return { ok: true, redirect: url };
}
async function finish(pending: PendingSession, state: AuthenticationState): Promise<ActionResult> {
  if (state.step !== "complete") return await deferAuthentication(pending, state);
  if (pending.idpLinkPending) {
    await linkVerifiedIdentityProvider(pending, state.userId, state.user.details?.resourceOwner);
    pending = {
      ...pending,
      idpLinkPending: undefined,
      idpState: undefined,
      idpId: undefined,
      idpOrganizationId: undefined,
      idpIntentId: undefined,
      idpIntentToken: undefined,
    };
    await writePendingSession(pending);
  }
  if (!pending.authRequestId) {
    const slot = await rememberAuthentication(pending, state);
    await clearPendingSession();
    return { ok: true, redirect: accountSlotPath(slot) };
  }
  const request = await zitadel.authRequest(pending.authRequestId);
  if (request.prompt.includes(Prompt.CONSENT) || !await zitadel.canSkipConsent(request.clientId)) {
    if (request.prompt.includes(Prompt.NONE)) {
      const url = await zitadel.deny(request.id, ErrorReason.CONSENT_REQUIRED);
      await clearPendingSession();
      return { ok: true, redirect: url };
    }
    await rememberAuthentication(pending, state);
    await writePendingSession({ ...pending, authRequestId: request.id, methods: [], userId: state.userId, needsEnrollment: false });
    return { ok: true, redirect: authLink("/consent", { authRequestId: request.id }) };
  }
  return await callback(pending, state, request);
}
async function finishOrFactor(pending: PendingSession): Promise<ActionResult> {
  pending = { ...pending, mfaStartedAt: pending.mfaStartedAt ?? Date.now() };
  await writePendingSession(pending);
  return finish(pending, await inspectPending(pending));
}
export async function decideConsent(raw: unknown): Promise<ActionResult> {
  try {
    const input = z.object({ authRequestId: z.string().min(1).max(1024), consentToken: z.string().min(1).max(128), allow: z.boolean() }).parse(raw);
    const pending = await pendingFor({ authRequestId: input.authRequestId });
    if (!pending.userId) throw new AuthError("授权会话已过期，请返回应用重新登录。");
    const request = await zitadel.authRequest(input.authRequestId);
    if (!matchesConsentToken(consentToken(request, pending, getConfig().sessionSecret), input.consentToken)) throw new AuthError("授权请求或登录账号已变化，请重新确认。");
    if (!input.allow || request.prompt.includes(Prompt.NONE)) {
      const url = await zitadel.deny(request.id, input.allow ? ErrorReason.CONSENT_REQUIRED : ErrorReason.ACCESS_DENIED);
      await clearPendingSession();
      return { ok: true, redirect: url };
    }
    const state = await inspectPending(pending);
    if (state.step !== "complete") return await deferAuthentication(pending, state);
    return await callback(pending, state, request);
  } catch (error) { return actionError(error); }
}
type PrimaryLoginInput = { loginName: string; password: string; passkey?: false } | { passkey: true; loginName?: string; userId?: string; chooseAccount?: boolean };
async function beginLogin(input: PrimaryLoginInput, ctx: ReturnType<typeof context>): Promise<PasskeyChallengeResult> {
  const auth = ctx.authRequestId ? await zitadel.authRequest(ctx.authRequestId) : undefined;
  if (auth?.prompt.includes(Prompt.NONE)) return { ok: true, redirect: await zitadel.deny(auth.id, ErrorReason.LOGIN_REQUIRED) };
  const policy = await zitadel.policy(await zitadel.organizationForAuth(ctx.authRequestId));
  if (input.passkey && !policy.passkey) throw new AuthError("此组织未启用通行密钥登录。");
  if (!input.passkey && !policy.password) throw new AuthError("此组织未启用密码登录，请使用可用的其他登录方式。");
  let search: { case: "userId" | "loginName"; value: string };
  if (input.passkey) {
    const hint = auth?.loginHint || ctx.loginHint;
    const validHint = hint && loginNameSchema.safeParse(hint).success ? loginNameSchema.parse(hint) : undefined;
    const loginName = input.loginName || validHint;
    const remembered = !input.chooseAccount && !input.userId && !loginName ? await readPasskeyAccount() : null;
    const userId = input.userId || remembered?.userId;
    if (input.chooseAccount || (!userId && !loginName)) {
      // The Session API requires a user before it can issue a signed challenge.
      // Discover only an account hint here; never create or authenticate a
      // session from this assertion. The next challenge is verified by ZITADEL.
      // Discoverable credentials protected by credProtect are hidden without
      // user verification when no credential ID list is supplied.
      return { ok: true, discoverUser: true, options: {
        challenge: randomBytes(32).toString("base64url"), rpId: new URL(getConfig().appUrl).hostname,
        userVerification: "required", timeout: 60_000,
      } };
    }
    search = userId ? { case: "userId", value: userId } : { case: "loginName", value: loginName! };
  } else search = { case: "loginName", value: input.loginName };
  await enforceRateLimit(input.passkey ? "passkey-login" : "password-login", undefined, { ipLimit: 30, ipWindowMs: 300_000 });
  const mfaStartedAt = Date.now();
  const options = await sessionOptions(input.passkey ? policy.multiFactorLifetimeMs : policy.passwordLifetimeMs);
  let created: Awaited<ReturnType<typeof zitadel.createSession>>;
  try {
    if (input.passkey) {
      const challenges = { webAuthN: { domain: new URL(getConfig().appUrl).hostname, userVerificationRequirement: UserVerificationRequirement.REQUIRED } };
      created = options ? await zitadel.createSession({ user: { search } }, challenges, options) : await zitadel.createSession({ user: { search } }, challenges);
    } else {
      const checks = { user: { search }, password: { password: input.password } };
      created = options ? await zitadel.createSession(checks, undefined, options) : await zitadel.createSession(checks);
    }
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    // Only a rejected password/account check is a credentials error, not a
    // failed policy/session read or an unavailable authentication service.
    if (!input.passkey && (code === 5 || code === 16)) return { ...actionError(error), message: "账号或密码错误" };
    if (input.passkey && (code === 5 || code === 9 || code === 16)) return { ...actionError(error), message: "无法使用通行密钥登录，请检查账号或确认已登记通行密钥。" };
    throw error;
  }
  const passkeyChallengeOptions = input.passkey ? created.challenges?.webAuthN?.publicKeyCredentialRequestOptions : undefined;
  if (input.passkey && !passkeyChallengeOptions) {
    await deleteStaleSession(created);
    throw new AuthError("无法使用通行密钥登录，请检查账号或确认已登记通行密钥。");
  }
  const slot = 0;
  await cleanupReplacedSessions(created.sessionId, slot);
  await clearAuthenticatedSession(slot);
  const pending = { slot, sessionId: created.sessionId, sessionToken: created.sessionToken, authRequestId: auth?.id, mfaStartedAt };
  if (input.passkey) {
    await writePendingSession({ ...pending, passkeyPending: true });
    return { ok: true, options: passkeyChallengeOptions as Record<string, unknown> };
  }
  return await finishOrFactor(pending);
}
export async function login(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try { return await beginLogin(loginSchema.parse(raw), context(rawContext)); }
  catch (error) { return actionError(error); }
}
export async function startPasskey(raw: unknown, rawContext: AuthContext): Promise<PasskeyChallengeResult> {
  try {
    const input = z.object({ loginName: loginNameSchema.optional(), userId: z.string().min(1).max(1024).optional(), chooseAccount: z.boolean().optional() }).parse(raw);
    return await beginLogin({ ...input, passkey: true }, context(rawContext));
  }
  catch (error) { return actionError(error); }
}
export async function finishPasskey(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const assertion = z.record(z.string(), z.unknown()).parse(raw);
    const pending = await pendingFor(context(rawContext));
    if (!pending.passkeyPending) throw new AuthError("通行密钥登录已过期，请重新开始。");
    const updated = await saveUpdated(pending, await zitadel.verifyWebAuthn(pending, assertion as JsonObject), { passkeyPending: false });
    // The primary passkey ceremony must prove user verification, not just possession.
    const state = await inspectPending(updated);
    if (!state.session.factors?.webAuthN?.userVerified || !state.session.factors.webAuthN.verifiedAt) throw new AuthError("请使用支持用户验证的通行密钥重新登录。");
    await writePasskeyAccount(state.userId);
    return await finish(updated, state);
  } catch (error) { return actionError(error); }
}
async function factorState(pending: PendingSession, method: Factor, enrollment: boolean) {
  const state = await inspectPending(pending);
  if (state.step !== "mfa" || !state.methods.includes(method) || state.needsEnrollment !== enrollment) {
    throw new AuthError(enrollment ? "此账号当前不能绑定新的验证方式，请先完成已有方式的验证。" : "此登录会话或验证方式已失效，请重新选择验证方式。");
  }
  return state;
}
export async function verifyFactor(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const input = z.object({ method: z.enum(["totp", "otpEmail", "otpSms"]), code: z.string().trim().min(1).max(256) }).parse(raw);
    if (input.method === "totp") verifyTotpSchema.parse(input);
    const pending = await pendingFor(context(rawContext));
    await factorState(pending, input.method, false);
    if (input.method !== "totp" && pending.challengeMethod !== input.method) throw new AuthError("请先发送验证码。");
    const updated = await saveUpdated(pending, await zitadel.verifyFactor(pending, input.method, input.code), { challengeMethod: undefined });
    return await finishOrFactor(updated);
  } catch (error) { return actionError(error); }
}
export async function beginFactor(raw: unknown, rawContext: AuthContext): Promise<ChallengeResult> {
  try {
    const { method } = z.object({ method: factorSchema }).parse(raw);
    const pending = await pendingFor(context(rawContext));
    await factorState(pending, method, false);
    if (method === "totp") return { ok: true };
    const result = await zitadel.challenge(pending, method);
    await saveUpdated(pending, result, { challengeMethod: method });
    const options = result.challenges?.webAuthN?.publicKeyCredentialRequestOptions as Record<string, unknown> | undefined;
    if (method === "u2f" && !options) throw new AuthError("ZITADEL 未返回安全密钥验证请求，请重新开始。");
    return { ok: true, options, message: method === "otpSms" ? "短信验证码已发送。" : method === "otpEmail" ? "邮件验证码已发送。" : undefined };
  } catch (error) { return actionError(error); }
}
export async function finishWebAuthnFactor(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const assertion = z.record(z.string(), z.unknown()).parse(raw);
    const pending = await pendingFor(context(rawContext));
    const method = keyMethodSchema.parse(pending.challengeMethod);
    await factorState(pending, method, false);
    const updated = await saveUpdated(pending, await zitadel.verifyWebAuthn(pending, assertion as JsonObject), { challengeMethod: undefined });
    return await finishOrFactor(updated);
  } catch (error) { return actionError(error); }
}
export async function startTotpEnrollment(rawContext: AuthContext): Promise<ChallengeResult> {
  try {
    const pending = await pendingFor(context(rawContext));
    const state = await factorState(pending, "totp", true);
    const result = await zitadel.enrollTotp(state.userId);
    await writePendingSession({ ...pending, userId: state.userId, totpEnrollmentStarted: true });
    return { ok: true, uri: result.uri, secret: result.secret };
  } catch (error) { return actionError(error); }
}
export async function finishTotpEnrollment(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const { code } = verifyTotpSchema.parse(raw);
    const pending = await pendingFor(context(rawContext));
    if (!pending.totpEnrollmentStarted) throw new AuthError("请先开始验证器设置。");
    const state = await inspectPending(pending);
    if (state.step !== "mfa" || !state.methods.includes("totp")) throw new AuthError("此账号当前不需要验证器设置，请继续身份验证。");
    // Once registration succeeded, retries only repeat the native session check.
    if (state.needsEnrollment) await zitadel.confirmTotp(state.userId, code);
    const updated = await saveUpdated(pending, await zitadel.verifyFactor(pending, "totp", code), { totpEnrollmentStarted: false });
    return await finishOrFactor(updated);
  } catch (error) { return actionError(error); }
}
export async function startKeyEnrollment(raw: unknown, rawContext: AuthContext): Promise<ChallengeResult> {
  try {
    const { method } = z.object({ method: keyMethodSchema }).parse(raw);
    const pending = await pendingFor(context(rawContext));
    const state = await factorState(pending, method, true);
    const result = await zitadel.startKeyEnrollment(state.userId);
    await writePendingSession({ ...pending, userId: state.userId, keyEnrollment: { method, id: result.id, expiresAt: Date.now() + 300_000 } });
    return { ok: true, options: result.options };
  } catch (error) { return actionError(error); }
}
export async function finishKeyEnrollment(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const input = z.object({ method: keyMethodSchema, name: z.string().trim().min(1).max(100), credential: z.record(z.string(), z.unknown()) }).parse(raw);
    const pending = await pendingFor(context(rawContext));
    const state = await factorState(pending, input.method, true);
    const enrollment = pending.keyEnrollment;
    if (!enrollment || enrollment.method !== input.method || enrollment.expiresAt < Date.now()) throw new AuthError("安全密钥绑定请求已过期，请重新开始。");
    await zitadel.finishKeyEnrollment(state.userId, enrollment.id, input.credential as JsonObject, input.name);
    const updated = { ...pending, keyEnrollment: undefined };
    await writePendingSession(updated);
    // Binding a credential does not authenticate the session. A new assertion follows.
    return await finishOrFactor(updated);
  } catch (error) { return actionError(error); }
}
export async function enrollOtpFactor(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const { method } = z.object({ method: otpMethodSchema }).parse(raw);
    const pending = await pendingFor(context(rawContext));
    const state = await factorState(pending, method, true);
    await zitadel.enrollOtp(state.userId, method);
    return await finishOrFactor(pending);
  } catch (error) { return actionError(error); }
}
export async function setEnrollmentPhone(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const { phone } = z.object({ phone: z.string().trim().regex(/^\+[1-9]\d{1,14}$/, "请输入包含国家区号的手机号码，例如 +8613800138000。") }).parse(raw);
    const pending = await pendingFor(context(rawContext));
    const state = await factorState(pending, "otpSms", true);
    await zitadel.setEnrollmentPhone(state.userId, phone);
    return { ok: true, message: "手机验证短信已发送，请输入验证码。" };
  } catch (error) { return actionError(error); }
}
export async function verifyEnrollmentPhone(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const { code } = verifyEmailSchema.parse(raw);
    const pending = await pendingFor(context(rawContext));
    const state = await factorState(pending, "otpSms", true);
    await zitadel.verifyEnrollmentPhone(state.userId, code);
    return { ok: true, message: "手机号码已验证，请继续启用短信验证。" };
  } catch (error) { return actionError(error); }
}
export async function changeLoginPassword(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const input = z.object({ password: z.string().min(1).max(1024), confirmPassword: z.string().min(1).max(1024) })
      .refine(value => value.password === value.confirmPassword).parse(raw);
    const pending = await pendingFor(context(rawContext));
    const state = await inspectPending(pending);
    if (state.step !== "password-change") throw new AuthError("此登录会话不需要修改密码。");
    if (!passwordMeetsPolicy(input.password, state.policy.passwordPolicy)) throw new AuthError(passwordPolicyMessage(state.policy.passwordPolicy));
    await zitadel.changePassword(state.userId, input.password);
    const updated = await saveUpdated(pending, await zitadel.updateSession(pending, { password: { password: input.password } }));
    return await finishOrFactor(updated);
  } catch (error) { return actionError(error); }
}
export async function verifyLoginEmail(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const { code } = verifyEmailSchema.parse(raw);
    const pending = await pendingFor(context(rawContext));
    const state = await inspectPending(pending);
    if (state.step !== "verify-email") throw new AuthError("此登录会话不需要验证邮箱。");
    await zitadel.verifyEmail(state.userId, code);
    return await finishOrFactor(pending);
  } catch (error) { return actionError(error); }
}
export async function resendLoginEmail(rawContext: AuthContext): Promise<ActionResult> {
  try {
    const pending = await pendingFor(context(rawContext));
    const state = await inspectPending(pending);
    if (state.step !== "verify-email") throw new AuthError("此登录会话不需要验证邮箱。");
    await enforceRateLimit("resend-email", state.userId, { limit: 1, windowMs: 60_000, ipLimit: 10, ipWindowMs: 600_000 });
    await zitadel.sendEmailCode(state.userId, pending.authRequestId);
    return { ok: true, message: "验证邮件已重新发送。" };
  } catch (error) { return actionError(error); }
}
export async function resumeAuthentication(rawContext: AuthContext): Promise<ActionResult> {
  try {
    const ctx = context(rawContext);
    const pending = await pendingFor(ctx);
    return await finishOrFactor(pending);
  } catch (error) { return actionError(error); }
}
/** POST-only continuation: rendering /login never writes cookies or consumes OIDC requests. */
export async function resumeLogin(rawContext: AuthContext): Promise<ActionResult> {
  try {
    const ctx = context(rawContext);
    const request = ctx.authRequestId ? await zitadel.authRequest(ctx.authRequestId) : undefined;
    const slot = 0;
    async function loginRequired(): Promise<ActionResult> {
      await clearAuthenticatedSession(slot);
      return { ok: true, redirect: request?.prompt.includes(Prompt.NONE)
        ? await zitadel.deny(request.id, ErrorReason.LOGIN_REQUIRED) : authLink("/login", ctx) };
    }
    const session = await readAuthenticatedSession(slot);
    if (!session || requiresFreshLogin(request)) return await loginRequired();
    // Do not inherit the cookie's flow boundary when inspecting a new login.
    const pending: PendingSession = { slot, sessionId: session.sessionId, sessionToken: session.sessionToken, userId: session.userId, authRequestId: request?.id };
    let state: AuthenticationState;
    try { state = await inspectPending(pending); }
    catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (error instanceof AuthError || code === 5 || code === 16) return await loginRequired();
      // A temporary service failure is not proof of expiry; retain the cookie
      // for a retry, but never authorize without a successful live inspection.
      throw error;
    }
    if (!canReuseAuthentication(state, request)) return await loginRequired();
    const factors = state.session.factors;
    const previousChecks = [factors?.webAuthN?.verifiedAt, factors?.totp?.verifiedAt, factors?.otpEmail?.verifiedAt, factors?.otpSms?.verifiedAt]
      .flatMap(at => at ? [Number(at.seconds) * 1000 + at.nanos / 1_000_000] : []).filter(Number.isFinite);
    // Strictly newer than existing proof, even in the same millisecond or with
    // slight upstream clock skew. A zero lifetime always needs a new MFA check.
    pending.mfaStartedAt = Math.max(Date.now(), ...previousChecks) + 1;
    if (request?.prompt.includes(Prompt.NONE) && state.step !== "complete") {
      return { ok: true, redirect: await zitadel.deny(request.id, ErrorReason.INTERACTION_REQUIRED) };
    }
    return await finish(pending, state);
  } catch (error) { return actionError(error); }
}
export async function resumeAccountAuthentication(rawSlot?: number | FormData) {
  const slot = typeof rawSlot === "number" && isAccountSlot(rawSlot) ? rawSlot : 0;
  const session = await readAuthenticatedSession(slot);
  if (!session) redirectToApp("/login");
  await clearAuthenticatedSession(slot);
  const result = await finishOrFactor({ ...session, slot, mfaStartedAt: Date.now() });
  if (result.ok && result.redirect) redirectToApp(result.redirect);
  redirectToApp("/login");
}
export async function register(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const input = registerSchema.parse(raw); const ctx = context(rawContext);
    await enforceRateLimit("register", undefined, { ipLimit: 10, ipWindowMs: 600_000 });
    const organizationId = await zitadel.organizationForAuth(ctx.authRequestId);
    const policy = await zitadel.policy(organizationId);
    // Re-read the live policy on submission; hiding the link is not sufficient
    // if an administrator disables signup after the form has been opened.
    if (!canRegisterWithPassword(policy)) throw new AuthError("当前未开放密码账号注册。");
    if (!passwordMeetsPolicy(input.password, policy.passwordPolicy)) throw new AuthError(passwordPolicyMessage(policy.passwordPolicy));
    const userId = await zitadel.register(input, organizationId, ctx.authRequestId);
    // Replace any previous login flow with a narrow unauthenticated email-verification
    // binding so resendEmail can only act for the browser that initiated registration.
    await writePendingSession({ authRequestId: ctx.authRequestId, sessionId: "", sessionToken: "", userId });
    return { ok: true, message: "账号已创建。验证邮件已发送，请打开邮件中的链接完成验证。", redirect: `/verify-email?userId=${encodeURIComponent(userId)}${ctx.authRequestId ? `&authRequest=${encodeURIComponent(ctx.authRequestId)}` : ""}` };
  } catch (error) { return actionError(error); }
}
export async function requestPasswordReset(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const input = forgotPasswordSchema.parse(raw); const ctx = context(rawContext);
    await enforceRateLimit("password-reset-request", input.loginName, { limit: 3, windowMs: 600_000, ipLimit: 15, ipWindowMs: 600_000 });
    const organizationId = await zitadel.organizationForAuth(ctx.authRequestId);
    const policy = await zitadel.policy(organizationId);
    if (!policy.passwordReset) throw new AuthError("此组织未开放密码重置。");
    const user = await zitadel.findUser(input.loginName, organizationId);
    // Keep the response identical whether the user exists, to avoid exposing registered accounts.
    if (user?.type.case === "human" && user.type.value.email?.isVerified) await zitadel.requestPasswordReset(user.userId, ctx.authRequestId);
    return { ok: true, message: "如果账号存在且邮箱已验证，重置邮件将很快送达。" };
  } catch (error) { return actionError(error); }
}
export async function resetPassword(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const input = resetPasswordSchema.parse(raw); const ctx = context(rawContext);
    if (!ctx.userId) throw new AuthError("重置链接缺少账号标识，请重新打开重置邮件。");
    await enforceRateLimit("password-reset-confirm", undefined, { ipLimit: 15, ipWindowMs: 600_000 });
    let organizationId: string | undefined;
    try {
      organizationId = await zitadel.organizationForUser(ctx.userId);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code === 5 || error instanceof AuthError) {
        // Fall back to the request/default organization so policy validation
        // behaves identically for missing or non-human userIds.
        organizationId = ctx.orgId && /^[A-Za-z0-9_-]{1,128}$/.test(ctx.orgId)
          ? ctx.orgId
          : await zitadel.organizationForAuth(ctx.authRequestId);
      } else {
        throw error;
      }
    }
    const policy = await zitadel.policy(organizationId);
    if (!policy.passwordReset) throw new AuthError("此组织未开放密码重置。");
    if (!passwordMeetsPolicy(input.password, policy.passwordPolicy)) throw new AuthError(passwordPolicyMessage(policy.passwordPolicy));
    try {
      await zitadel.resetPassword(ctx.userId, input.password, input.code);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code === 5 || code === 9 || code === 16) return { ...actionError(error), message: "重置验证码无效或已过期，请重新获取重置邮件。" };
      throw error;
    }
    return { ok: true, message: "密码已更新。" };
  } catch (error) { return actionError(error); }
}
function passwordPolicyMessage(policy: { minLength: number; uppercase: boolean; lowercase: boolean; number: boolean; symbol: boolean }) {
  return `密码不符合要求：${passwordHint(policy)}。`;
}
export async function verifyEmail(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const input = verifyEmailSchema.parse(raw);
    const ctx = context(rawContext);
    if (!ctx.userId) throw new AuthError("验证链接缺少账号标识。");
    await enforceRateLimit("verify-email", undefined, { ipLimit: 20, ipWindowMs: 600_000 });
    await zitadel.verifyEmail(ctx.userId, input.code);
    const pending = await readPendingSession();
    if (pending?.userId === ctx.userId && pending.authRequestId === ctx.authRequestId && pending.sessionId && pending.sessionToken) return await finishOrFactor(pending);
    if (pending?.userId === ctx.userId && !pending.sessionId) await clearPendingSession();
    return { ok: true, message: "邮箱已验证。" };
  }
  catch (error) { return actionError(error); }
}
export async function resendEmail(rawContext: AuthContext): Promise<ActionResult> {
  try {
    const ctx = context(rawContext);
    if (!ctx.userId) throw new AuthError("验证链接缺少账号标识。");
    const pending = await readPendingSession();
    if (!pending || pending.userId !== ctx.userId || (pending.authRequestId && ctx.authRequestId && pending.authRequestId !== ctx.authRequestId)) {
      throw new AuthError("验证会话已过期，请重新登录后获取验证邮件。");
    }
    await enforceRateLimit("resend-email", ctx.userId, { limit: 1, windowMs: 60_000, ipLimit: 10, ipWindowMs: 600_000 });
    await zitadel.sendEmailCode(ctx.userId, ctx.authRequestId);
    return { ok: true, message: "验证邮件已重新发送。" };
  }
  catch (error) { return actionError(error); }
}
export async function chooseIdentityProvider(raw: unknown, rawContext: AuthContext): Promise<ActionResult> {
  try {
    const { id } = z.object({ id: z.string().min(1).max(1024) }).parse(raw); const ctx = context(rawContext);
    const organizationId = await zitadel.organizationForAuth(ctx.authRequestId);
    const policy = await zitadel.policy(organizationId);
    if (!policy.identityProviders.some(item => item.id === id)) throw new AuthError("此登录方式当前不可用。");
    const state = crypto.randomUUID();
    const response = await zitadel.startIdp(id, state, "/idp/callback", organizationId);
    const next = response.nextStep;
    let result: ActionResult;
    if (next.case === "authUrl") result = { ok: true, redirect: next.value };
    else if (next.case === "formData") result = { ok: true, form: { action: new URL(next.value.url).toString(), fields: next.value.fields } };
    else throw new AuthError("身份提供方没有返回可用的登录地址。");
    const slot = 0;
    await cleanupReplacedSessions(undefined, slot);
    await clearAuthenticatedSession(slot);
    await writePendingSession({ slot, authRequestId: ctx.authRequestId, sessionId: "", sessionToken: "", methods: [], userId: "", idpState: state, idpId: id, idpOrganizationId: organizationId || "" });
    return result;
  } catch (error) { return actionError(error); }
}

export async function logout(rawSlot?: number | FormData) {
  const slot = typeof rawSlot === "number" && isAccountSlot(rawSlot) ? rawSlot : 0;
  const session = await readAuthenticatedSession(slot);
  try {
    if (session) await zitadel.deleteSession(session);
  } catch {
    // Always remove the local credential even if ZITADEL has already expired the session.
  }
  await clearAuthenticatedSession(slot);
  await clearPendingSession();
  redirectToApp("/login");
}
export async function completeIdentityProvider(raw: unknown): Promise<ActionResult> {
  try {
    const input = z.object({ idpIntentId: z.string().min(1).max(1024), idpIntentToken: z.string().min(1).max(4096), state: z.string().uuid() }).parse(raw);
    const pending = await readPendingSession();
    if (!pending?.idpState || pending.idpState !== input.state) throw new AuthError("身份提供方登录状态无效，请重新开始。");
    const { policy, provider, result, organizationId } = await inspectIdentityProvider(pending, input);
    let userId = result.userId;
    const canCreate = Boolean(result.addHumanUser && provider.creationAllowed);
    const canLink = Boolean(provider.linkingAllowed && policy.password && result.idpInformation?.userId);
    if (!userId && canCreate && provider.autoCreation) userId = (await zitadel.registerIdpUser(result.addHumanUser!, organizationId)).userId;
    else if (!userId && (canCreate || canLink)) {
      await writePendingSession({ ...pending, idpIntentId: input.idpIntentId, idpIntentToken: input.idpIntentToken });
      return { ok: true, redirect: `/idp/confirm?state=${encodeURIComponent(input.state)}` };
    }
    if (!userId) throw new AuthError("此身份提供方尚未关联账号，且当前组织不允许自动创建账号。");
    const mfaStartedAt = Date.now();
    const checks = { user: { search: { case: "userId" as const, value: userId } }, idpIntent: { idpIntentId: input.idpIntentId, idpIntentToken: input.idpIntentToken } };
    const options = await sessionOptions(policy.externalLoginLifetimeMs);
    const session = options ? await zitadel.createSession(checks, undefined, options) : await zitadel.createSession(checks);
    const slot = pending.slot ?? 0;
    await deleteStaleSession(await readAuthenticatedSession(slot), session.sessionId);
    return await finishOrFactor({ ...session, slot, authRequestId: pending.authRequestId, mfaStartedAt });
  } catch (error) { return actionError(error); }
}
export async function linkIdentityProviderAccount(raw: unknown): Promise<ActionResult> {
  try {
    const input = loginSchema.extend({ state: z.string().uuid() }).parse(raw);
    await enforceRateLimit("password-login", undefined, { ipLimit: 30, ipWindowMs: 300_000 });
    const pending = await readPendingSession();
    if (!pending || pending.idpState !== input.state || !pending.idpIntentId || !pending.idpIntentToken) {
      throw new AuthError("身份提供方关联请求已过期，请重新开始。");
    }
    const { policy, provider, result, organizationId } = await inspectIdentityProvider(pending, {
      idpIntentId: pending.idpIntentId,
      idpIntentToken: pending.idpIntentToken,
    });
    if (!provider.linkingAllowed) throw new AuthError("此身份提供方当前未开启账号关联。");
    if (!policy.password) throw new AuthError("此组织未启用密码登录，请先登录账号后再在账号设置中关联。");
    if (!result.idpInformation?.userId) throw new AuthError("身份提供方未返回有效的用户标识，请重新开始。");
    if (result.userId) throw new AuthError("此第三方账号已关联，请刷新页面后继续登录。");
    const mfaStartedAt = Date.now();
    const options = await sessionOptions(policy.passwordLifetimeMs);
    let created: Awaited<ReturnType<typeof zitadel.createSession>>;
    try {
      const checks = { user: { search: { case: "loginName" as const, value: input.loginName } }, password: { password: input.password } };
      created = options ? await zitadel.createSession(checks, undefined, options) : await zitadel.createSession(checks);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code === 5 || code === 16) return { ...actionError(error), message: "账号或密码错误" };
      throw error;
    }
    const linkedPending: PendingSession = {
      ...pending,
      sessionId: created.sessionId,
      sessionToken: created.sessionToken,
      userId: undefined,
      mfaStartedAt,
      idpLinkPending: true,
    };
    let state: AuthenticationState;
    try {
      state = await inspectPending(linkedPending);
    } catch (error) {
      await deleteStaleSession(created);
      throw error;
    }
    if (organizationId && state.user.details?.resourceOwner && state.user.details.resourceOwner !== organizationId) {
      await deleteStaleSession(created);
      throw new AuthError("当前账号不属于本次登录要求的组织，无法关联。");
    }
    const slot = pending.slot ?? 0;
    await cleanupReplacedSessions(created.sessionId, slot);
    await clearAuthenticatedSession(slot);
    await writePendingSession({ ...linkedPending, slot, userId: state.userId });
    // Link executes inside finish() ONLY once state.step === "complete"
    // (after any required MFA, email verification, or password change).
    return await finish({ ...linkedPending, slot, userId: state.userId }, state);
  } catch (error) { return actionError(error); }
}
export async function confirmIdentityProviderRegistration(raw: unknown): Promise<ActionResult> {
  try {
    const { state } = z.object({ state: z.string().uuid() }).parse(raw);
    const pending = await readPendingSession();
    if (!pending || pending.idpState !== state || !pending.idpIntentId || !pending.idpIntentToken) throw new AuthError("身份提供方注册请求已过期，请重新开始。");
    const { policy, provider, result, organizationId } = await inspectIdentityProvider(pending, { idpIntentId: pending.idpIntentId, idpIntentToken: pending.idpIntentToken });
    let userId = result.userId;
    if (!userId) {
      if (!provider.creationAllowed) throw new AuthError("此身份提供方当前不允许创建账号，请重新选择登录方式。");
      if (!result.addHumanUser) throw new AuthError("身份提供方注册资料已失效，请重新开始。");
      userId = (await zitadel.registerIdpUser(result.addHumanUser, organizationId)).userId;
      if (!userId) throw new AuthError("创建账号失败，请重新检查身份提供方返回资料。");
    }
    const mfaStartedAt = Date.now();
    const checks = { user: { search: { case: "userId" as const, value: userId } }, idpIntent: { idpIntentId: pending.idpIntentId, idpIntentToken: pending.idpIntentToken } };
    const options = await sessionOptions(policy.externalLoginLifetimeMs);
    const session = options ? await zitadel.createSession(checks, undefined, options) : await zitadel.createSession(checks);
    const slot = pending.slot ?? 0;
    await deleteStaleSession(await readAuthenticatedSession(slot), session.sessionId);
    return await finishOrFactor({ ...session, slot, authRequestId: pending.authRequestId, mfaStartedAt });
  } catch (error) { return actionError(error); }
}
