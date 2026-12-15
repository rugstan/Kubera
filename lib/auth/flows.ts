import "server-only";
import { cookies } from "next/headers";
import { connection } from "next/server";
import { createHmac } from "node:crypto";
import { rateLimiter } from "@/lib/ratelimit";
import { resolveAuthMode } from "./config";
import { auditQuietly } from "./audit";
import { clearSessionCookie, requestFingerprint, writeSessionCookie } from "./dal";
import { displayName, requiresMfa } from "./policy";
import { sessionSigningKey, type AuthServices } from "./server";
import {
  LOGIN_COOKIE,
  LOGIN_COOKIE_MAX_AGE_SECONDS,
  PASSWORD_SETUP_PATH,
  cookieOptions,
  decodePendingLogin,
  encodePendingLogin,
  safeNextPath,
  toStored,
  type PendingLogin,
} from "./session";
import type { AuthSession } from "./types";

// Sign-in steps shared by the server actions and route handlers in app/(auth).

const nowSeconds = () => Math.floor(Date.now() / 1000);

export const STAFF_HOME = "/pipeline";

/** Where a borrower or partner who tried the staff sign-in is sent: the portal, told to use their secure link. */
export const PORTAL_USE_LINK = "/portal?state=use_link";

/**
 * Key for a typed username or email in rate-limit keys and audit rows, so the
 * name itself is never stored. An HMAC under the session-cookie secret (no
 * new secret): a plain hash could be reversed by hashing a list of likely
 * names, or a password someone typed into the username field.
 */
export function identifierKey(identifier: string): string {
  return createHmac("sha256", sessionSigningKey()).update(`corin:login-identifier:${identifier.trim().toLowerCase()}`).digest("hex").slice(0, 32);
}

export async function limited(key: string, limit: number, windowMs: number): Promise<boolean> {
  // Fake mode (demo accounts, refused in production) skips sign-in limits: the
  // e2e suite signs the same demo broker in many times from one address.
  if (resolveAuthMode().mode === "fake") return false;
  return !(await rateLimiter().limit(key, { limit, windowMs })).success;
}

/**
 * Takes back the attempt `limited` just counted under `key`, for an attempt
 * that should not count (a correct password). Counting first and releasing
 * after, rather than checking and counting only failures, means parallel
 * attempts cannot all slip under the limit. Best effort: a limiter error
 * leaves the attempt counted.
 */
export async function releaseLimit(key: string, limit: number, windowMs: number): Promise<void> {
  if (resolveAuthMode().mode === "fake") return;
  try {
    await rateLimiter().release?.(key, { limit, windowMs });
  } catch (err) {
    console.warn("[auth] rate limit release failed:", err instanceof Error ? err.message : err);
  }
}

/**
 * Every failed password sign-in (unknown username or email, wrong password,
 * refused by a limit, an outage) takes at least this long to answer, so the
 * response time does not tell an unknown identifier (no password check) from
 * a known one (the identity provider's bcrypt check). A floor, not a fixed
 * time: an identity provider slower than this still shows through.
 */
export const FAILED_SIGN_IN_MIN_MS = 600;

/** Tests lower `minMs`; nothing else changes it. */
export const failedSignInTiming = { minMs: FAILED_SIGN_IN_MIN_MS };

export async function padFailedSignIn(startedAt: number): Promise<void> {
  const wait = failedSignInTiming.minMs - (performance.now() - startedAt);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}

export async function setPendingLogin(p: PendingLogin): Promise<void> {
  (await cookies()).set(LOGIN_COOKIE, encodePendingLogin(p), cookieOptions(LOGIN_COOKIE_MAX_AGE_SECONDS));
}

export async function readPendingLogin(): Promise<PendingLogin | null> {
  const value = (await cookies()).get(LOGIN_COOKIE)?.value;
  await connection();
  return decodePendingLogin(value, nowSeconds());
}

export async function clearPendingLogin(): Promise<void> {
  (await cookies()).set(LOGIN_COOKIE, "", cookieOptions(0));
}

/**
 * Stores a fresh aal1 session and decides where the person goes next. /login
 * is staff-only: staff go on to MFA (always); borrower and partner accounts
 * are signed out again and sent to the portal, which they open with the
 * secure link their advisor emails them (the portal does not read this
 * session); anyone without an active profile and role goes to access-denied.
 *
 * `passwordSetup` is for the emailed code and magic link, which now only set
 * or reset a password: the session is marked so it opens the security page
 * and nothing else until a password is saved, and that page is where the
 * person lands after MFA, whatever `next` said.
 */
export async function completeSignIn(services: AuthServices, session: AuthSession, next: string, opts: { passwordSetup?: boolean } = {}): Promise<string> {
  const fp = await requestFingerprint();
  const { profile, roles } = await services.directory.load(session.user.id);
  if (!profile || !profile.active || roles.length === 0) {
    await services.provider.signOut(session);
    await clearSessionCookie();
    await clearPendingLogin();
    await auditQuietly(services.audit, { actorId: profile ? session.user.id : null, actorLabel: session.user.email, action: "auth.access_denied", detail: { reason: !profile ? "no_profile" : !profile.active ? "inactive" : "no_role" }, ...fp });
    return "/access-denied?reason=inactive";
  }
  if (!requiresMfa(roles)) {
    await services.provider.signOut(session);
    await clearSessionCookie();
    await clearPendingLogin();
    await auditQuietly(services.audit, { actorId: session.user.id, actorLabel: displayName(profile), action: "auth.access_denied", detail: { reason: "not_staff", roles }, ...fp });
    return PORTAL_USE_LINK;
  }
  await writeSessionCookie({ ...toStored(session, nowSeconds()), ...(opts.passwordSetup ? { passwordSetup: true as const } : {}) });
  await clearPendingLogin();
  await services.directory.recordSignIn(session.user.id, new Date());
  await auditQuietly(services.audit, {
    actorId: session.user.id,
    actorLabel: displayName(profile),
    action: "auth.sign_in",
    detail: { aal: session.aal, roles, method: opts.passwordSetup ? "email_code" : "password" },
    ...fp,
  });
  const dest = opts.passwordSetup ? PASSWORD_SETUP_PATH : next ? safeNextPath(next, STAFF_HOME) : STAFF_HOME;
  if (session.aal !== "aal2") return `/mfa?next=${encodeURIComponent(dest)}`;
  return dest;
}
