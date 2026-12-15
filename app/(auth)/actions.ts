"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { auditQuietly } from "@/lib/auth/audit";
import { clearSessionCookie, requestFingerprint, requestRateKey, sessionForMutation, writeSessionCookie } from "@/lib/auth/dal";
import { completeSignIn, identifierKey, limited, padFailedSignIn, readPendingLogin, releaseLimit, setPendingLogin } from "@/lib/auth/flows";
import { isAuthError } from "@/lib/auth/provider";
import { authServices } from "@/lib/auth/server";
import { renewStored, safeNextPath } from "@/lib/auth/session";
import { site } from "@/lib/site";

// Sign-in server actions. Each one re-reads the request state itself (never
// trusting hidden fields for identity) and answers unknown accounts exactly
// like known ones, so the forms never reveal who has an account.
//
// Staff sign in with a username or email and a password, then TOTP (/mfa).
// The emailed code and magic link only set or reset a password: they lead
// through TOTP to /settings/security, and that session opens nothing else
// until a password is saved (lib/auth/dal.ts).
//
// Passwords never reach a log line, an audit row or a URL: the sign-in form
// posts to a server action, and a failure is recorded with a keyed hash of
// what was typed only when it matched an account (otherwise it may be a
// password typed into the username field, and nothing of it is kept).

const emailSchema = z.email().max(200);
const codeSchema = z.string().trim().regex(/^\d{6}$/);
const MIN = 60_000;
/** Far beyond bcrypt's 72 bytes: anything longer is not a password anyone set here. */
const PASSWORD_MAX_CHARS = 1024;

function nextFrom(formData: FormData): string {
  const raw = formData.get("next");
  return typeof raw === "string" && raw ? safeNextPath(raw) : "";
}

// --- Username or email + password -------------------------------------------------------

export type PasswordSignInState = {
  error?: "invalid" | "rate_limited" | "unavailable";
  /** What was typed as the username or email, so the form keeps it. Never the password. */
  identifier?: string;
};

export async function signInWithPasswordAction(_prev: PasswordSignInState, formData: FormData): Promise<PasswordSignInState> {
  // A success redirects (throws) straight past the padding; every failure is
  // padded to the same minimum time.
  const startedAt = performance.now();
  const answer = await attemptPasswordSignIn(formData);
  await padFailedSignIn(startedAt);
  return answer;
}

async function attemptPasswordSignIn(formData: FormData): Promise<PasswordSignInState> {
  const next = nextFrom(formData);
  const rawIdentifier = formData.get("identifier");
  const rawPassword = formData.get("password");
  const identifier = typeof rawIdentifier === "string" ? rawIdentifier.trim().slice(0, 200) : "";
  // NFC, as passwords are when set (app/(staff)/settings/security/actions.ts).
  const password = (typeof rawPassword === "string" ? rawPassword : "").normalize("NFC");
  const keep = { identifier };

  const services = authServices();
  if (!services) return { ...keep, error: "unavailable" };

  const fp = await requestFingerprint();
  const idKey = identifierKey(identifier);
  /** `known`: what was typed matched an account, so its keyed hash may be recorded. */
  const failed = (reason: "invalid_credentials" | "rate_limited" | "unavailable", known = false) =>
    auditQuietly(services.audit, {
      actorId: null,
      actorLabel: "Password sign-in",
      action: "auth.sign_in_failed",
      detail: { method: "password", reason, ...(known ? { identifier: idKey } : {}) },
      ...fp,
    });

  // Each attempt is counted up front against the address and against what was
  // typed (a username and its email count separately, so the limit never ties
  // one to the other), and taken back again if the password was right: only
  // failures use up the budget.
  const limits = [
    { key: `auth:password:ip:${await requestRateKey()}`, limit: 10 },
    { key: `auth:password:id:${idKey}`, limit: 5 },
  ];
  for (const l of limits) {
    if (await limited(l.key, l.limit, 15 * MIN)) {
      await failed("rate_limited");
      return { ...keep, error: "rate_limited" };
    }
  }

  if (!identifier || !password || password.length > PASSWORD_MAX_CHARS) {
    await failed("invalid_credentials");
    return { ...keep, error: "invalid" };
  }

  let account: Awaited<ReturnType<typeof services.directory.lookupLogin>>;
  try {
    account = await services.directory.lookupLogin(identifier);
  } catch (err) {
    console.error("[auth] username lookup failed:", err instanceof Error ? err.message : err);
    await failed("unavailable");
    return { ...keep, error: "unavailable" };
  }
  if (!account) {
    await failed("invalid_credentials");
    return { ...keep, error: "invalid" };
  }
  const known = account.userId !== null;

  let destination: string;
  try {
    const session = await services.provider.signInWithPassword(account.email, password);
    for (const l of limits) await releaseLimit(l.key, l.limit, 15 * MIN);
    destination = await completeSignIn(services, session, next);
  } catch (err) {
    if (!isAuthError(err)) throw err;
    const reason = err.code === "invalid_credentials" ? "invalid_credentials" : err.code === "rate_limited" ? "rate_limited" : "unavailable";
    if (reason === "unavailable") console.error("[auth] password sign-in failed:", err.code);
    await failed(reason, known);
    return { ...keep, error: reason === "invalid_credentials" ? "invalid" : reason };
  }
  redirect(destination);
}

// --- Set up or reset a password: emailed code or magic link ---------------------------------

export async function sendResetCodeAction(formData: FormData): Promise<void> {
  const back = (error: string) => `/login/reset?error=${error}`;
  const parsed = emailSchema.safeParse(String(formData.get("email") ?? "").trim().toLowerCase());
  if (!parsed.success) redirect(back("email"));
  const email = parsed.data;

  const services = authServices();
  if (!services) redirect(back("unavailable"));

  if ((await limited(`auth:send:ip:${await requestRateKey()}`, 10, 15 * MIN)) || (await limited(`auth:send:email:${identifierKey(email)}`, 5, 15 * MIN))) {
    redirect(back("rate_limited"));
  }

  try {
    await services.provider.sendEmailOtp(email, { redirectTo: new URL("/auth/confirm", site.siteUrl).toString() });
  } catch (err) {
    redirect(back(isAuthError(err) && err.code === "rate_limited" ? "rate_limited" : "unavailable"));
  }
  await setPendingLogin({ email, next: "", sentAt: Math.floor(Date.now() / 1000) });
  redirect("/login/verify");
}

export async function verifyCodeAction(formData: FormData): Promise<void> {
  const pending = await readPendingLogin();
  if (!pending) redirect("/login/reset?error=expired");
  const code = codeSchema.safeParse(formData.get("code"));
  if (!code.success) redirect("/login/verify?error=code");

  const services = authServices();
  if (!services) redirect("/login/reset?error=unavailable");
  if (await limited(`auth:verify:email:${identifierKey(pending.email)}`, 10, 15 * MIN)) redirect("/login/verify?error=rate_limited");

  let destination: string;
  try {
    const session = await services.provider.verifyEmailOtp(pending.email, code.data);
    destination = await completeSignIn(services, session, pending.next, { passwordSetup: true });
  } catch (err) {
    if (!isAuthError(err)) throw err;
    await auditQuietly(services.audit, { actorId: null, actorLabel: pending.email, action: "auth.sign_in_failed", detail: { method: "email_code", reason: err.code }, ...(await requestFingerprint()) });
    redirect(`/login/verify?error=${err.code === "rate_limited" ? "rate_limited" : err.code === "unavailable" ? "unavailable" : "invalid_code"}`);
  }
  redirect(destination);
}

/** Second step of a magic link: a button press, so mail scanners that prefetch links cannot spend it. */
export async function confirmLinkAction(formData: FormData): Promise<void> {
  const tokenHash = String(formData.get("token_hash") ?? "");
  const next = nextFrom(formData);
  if (!/^[A-Za-z0-9_-]{16,200}$/.test(tokenHash)) redirect("/login/reset?error=link");
  const services = authServices();
  if (!services) redirect("/login/reset?error=unavailable");
  if (await limited(`auth:link:ip:${await requestRateKey()}`, 20, 15 * MIN)) redirect("/login/reset?error=rate_limited");

  let destination: string;
  try {
    const session = await services.provider.verifyMagicLink(tokenHash);
    destination = await completeSignIn(services, session, next, { passwordSetup: true });
  } catch (err) {
    if (!isAuthError(err)) throw err;
    redirect("/login/reset?error=link");
  }
  redirect(destination);
}

export async function signOutAction(): Promise<void> {
  const auth = await sessionForMutation();
  if (auth.ok) {
    await auth.services.provider.signOut(auth.stored);
    await auditQuietly(auth.services.audit, {
      actorId: auth.session.user.id,
      actorLabel: auth.profile?.fullName || auth.session.user.email,
      action: "auth.sign_out",
      ...(await requestFingerprint()),
    });
  }
  await clearSessionCookie();
  redirect("/login?signed_out=1");
}

// --- MFA ----------------------------------------------------------------------------

export type EnrollState =
  | { status: "idle" }
  | { status: "enrolling"; factorId: string; secret: string; uri: string; qrCode?: string }
  | { status: "error"; message: string };

/**
 * A new authenticator may only be bound by a session that proved the mailbox
 * (the emailed code or link, which marks the session). Otherwise a password
 * alone would be enough to attach an attacker's authenticator to any account
 * without one: a new hire, or someone whose lost factor was just removed.
 */
const SETUP_NEEDS_EMAIL = "To set up an authenticator, first confirm your email: use “Set up or reset your password” on the sign-in page.";

async function auditEnrollRefused(auth: Extract<Awaited<ReturnType<typeof sessionForMutation>>, { ok: true }>): Promise<void> {
  await auditQuietly(auth.services.audit, {
    actorId: auth.session.user.id,
    actorLabel: auth.profile?.fullName || auth.session.user.email,
    action: "auth.access_denied",
    detail: { reason: "authenticator_setup_without_email_code" },
    ...(await requestFingerprint()),
  });
}

export async function startEnrollmentAction(): Promise<EnrollState> {
  const auth = await sessionForMutation();
  if (!auth.ok) return { status: "error", message: "Your sign-in expired. Sign in again to set up your authenticator." };
  const existing = await auth.services.provider.listTotpFactors(auth.stored);
  if (existing.some((f) => f.status === "verified")) return { status: "error", message: "An authenticator is already set up. Enter its code instead." };
  if (!auth.stored.passwordSetup) {
    await auditEnrollRefused(auth);
    return { status: "error", message: SETUP_NEEDS_EMAIL };
  }
  try {
    const e = await auth.services.provider.enrollTotp(auth.stored, "Corin Commercial");
    return { status: "enrolling", factorId: e.factorId, secret: e.secret, uri: e.uri, qrCode: e.qrCode };
  } catch {
    return { status: "error", message: "We could not start authenticator setup. Try again in a minute." };
  }
}

export type MfaState = { error?: string };

const factorSchema = z.string().min(1).max(100);

export async function verifyMfaAction(_prev: MfaState, formData: FormData): Promise<MfaState> {
  const auth = await sessionForMutation();
  if (!auth.ok) return { error: "Your sign-in expired. Sign in again." };
  const code = codeSchema.safeParse(formData.get("code"));
  const factorId = factorSchema.safeParse(formData.get("factorId"));
  if (!code.success || !factorId.success) return { error: "Enter the 6-digit code from your authenticator app." };
  if (await limited(`auth:mfa:user:${auth.session.user.id}`, 6, 5 * MIN)) return { error: "Too many attempts. Wait a few minutes and try again." };

  const fp = await requestFingerprint();
  const label = auth.profile?.fullName || auth.session.user.email;
  // The factor must belong to this user: the provider checks it against the session.
  const factors = await auth.services.provider.listTotpFactors(auth.stored);
  const factor = factors.find((f) => f.id === factorId.data);
  if (!factor) return { error: "That authenticator is not set up on your account. Start setup again." };
  if (factor.status !== "verified" && !auth.stored.passwordSetup) {
    await auditEnrollRefused(auth);
    return { error: SETUP_NEEDS_EMAIL };
  }

  let upgraded;
  try {
    upgraded = await auth.services.provider.verifyTotp(auth.stored, factor.id, code.data);
  } catch (err) {
    await auditQuietly(auth.services.audit, { actorId: auth.session.user.id, actorLabel: label, action: "auth.mfa_failed", ...fp });
    return { error: isAuthError(err) && err.code === "invalid_session" ? "Your sign-in expired. Sign in again." : "That code did not match. Check the time on your phone and try the newest code." };
  }
  // The password-setup mark (email-code sign-in) carries over to the aal2 session.
  await writeSessionCookie(renewStored(auth.stored, upgraded));
  await auditQuietly(auth.services.audit, {
    actorId: auth.session.user.id,
    actorLabel: label,
    action: factor.status === "verified" ? "auth.mfa_verified" : "auth.mfa_enrolled",
    ...fp,
  });
  redirect(nextFrom(formData) || "/pipeline");
}
