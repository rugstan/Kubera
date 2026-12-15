"use server";

import { redirect } from "next/navigation";
import { auditQuietly } from "@/lib/auth/audit";
import { requestFingerprint, staffForMutation, verifyStepUpTotp, writeSessionCookie } from "@/lib/auth/dal";
import { limited } from "@/lib/auth/flows";
import { PASSWORD_PROBLEM_MESSAGES, checkPassword } from "@/lib/auth/password-policy";
import { isAuthError } from "@/lib/auth/provider";
import { SECURITY_PATH, withoutPasswordSetup } from "@/lib/auth/session";
import { isValidUsername, normalizeUsername } from "@/lib/auth/username";

// /settings/security: every staff member chooses their own username and sets
// or changes their own password. Both actions re-authenticate the caller and
// only ever change the caller's own account; the username is written with the
// service role (staff cannot update profiles.username themselves, see the
// migration 20261105170000_int_profile_usernames.sql).
//
// A password change needs a fresh code from the authenticator app on the same
// form, verified like /mfa. The password goes from the form to the identity
// provider and nowhere else: not into a log line, an audit row, a URL or the
// state sent back to the browser.

const MIN = 60_000;
/** Far beyond bcrypt's 72 bytes: anything longer is refused before the policy runs. */
const PASSWORD_MAX_CHARS = 1024;

type Denied = "signed_out" | "mfa" | "unavailable";
const deniedReason = (reason: string): Denied => (reason === "mfa_required" ? "mfa" : reason === "unavailable" ? "unavailable" : "signed_out");

// --- Username ---------------------------------------------------------------------------

export type UsernameState = {
  error?: "invalid" | "taken" | "unsupported" | "rate_limited" | "failed" | Denied;
  /** What was typed, so the field keeps it after an error. */
  username?: string;
};

export async function saveUsernameAction(_prev: UsernameState, formData: FormData): Promise<UsernameState> {
  const raw = formData.get("username");
  const username = normalizeUsername(typeof raw === "string" ? raw.slice(0, 200) : "");
  const keep = { username };

  const auth = await staffForMutation({ allowPasswordSetup: true });
  if (!auth.ok) return { ...keep, error: deniedReason(auth.reason) };
  const { principal, services } = auth.ctx;

  if (!isValidUsername(username)) return { ...keep, error: "invalid" };
  if (await limited(`settings:username:${principal.userId}`, 10, 15 * MIN)) return { ...keep, error: "rate_limited" };

  let previous: string | null = null;
  try {
    const current = await services.directory.usernameOf(principal.userId);
    if (!current.supported) return { ...keep, error: "unsupported" };
    previous = current.username;
    if (previous !== username) {
      const result = await services.directory.setUsername(principal.userId, username);
      if (!result.ok) return { ...keep, error: result.reason };
    }
  } catch (err) {
    console.error("[settings/security] could not save the username:", err instanceof Error ? err.message : err);
    return { ...keep, error: "failed" };
  }
  if (previous === username) redirect(`${SECURITY_PATH}?saved=username`);

  await auditQuietly(services.audit, {
    actorId: principal.userId,
    actorLabel: principal.displayName,
    action: "auth.username_changed",
    targetType: "profile",
    targetId: principal.userId,
    detail: { previous, username },
    ...(await requestFingerprint()),
  });
  redirect(`${SECURITY_PATH}?saved=username`);
}

// --- Password ---------------------------------------------------------------------------

export type PasswordState = {
  error?: "policy" | "code" | "totp" | "no_factor" | "same_password" | "reauthentication_needed" | "rate_limited" | "failed" | Denied;
  /** Plain-English reasons the password was refused (policy errors only). */
  messages?: string[];
};

export async function savePasswordAction(_prev: PasswordState, formData: FormData): Promise<PasswordState> {
  const rawPassword = formData.get("password");
  const rawCode = formData.get("code");
  // NFC, so the same characters typed on another keyboard or device (which
  // may send a decomposed form) match at sign-in, which normalizes the same way.
  const password = (typeof rawPassword === "string" ? rawPassword : "").normalize("NFC");
  const code = typeof rawCode === "string" ? rawCode.trim() : "";

  const auth = await staffForMutation({ allowPasswordSetup: true });
  if (!auth.ok) return { error: deniedReason(auth.reason) };
  const { principal, services } = auth.ctx;
  const setup = auth.ctx.passwordSetup === true;

  if (password.length > PASSWORD_MAX_CHARS) return { error: "policy", messages: [PASSWORD_PROBLEM_MESSAGES.too_long] };
  let username: string | null;
  try {
    username = (await services.directory.usernameOf(principal.userId)).username;
  } catch (err) {
    // Without the username the policy cannot be checked in full: refuse rather than skip the rule.
    console.error("[settings/security] could not read the username:", err instanceof Error ? err.message : err);
    return { error: "unavailable" };
  }
  const check = checkPassword(password, { username, email: principal.email });
  if (!check.ok) return { error: "policy", messages: check.messages };
  if (!/^\d{6}$/.test(code)) return { error: "code" };
  // Counted only for attempts that reach the authenticator check.
  if (await limited(`settings:password:${principal.userId}`, 5, 15 * MIN)) return { error: "rate_limited" };

  const fp = await requestFingerprint();
  const step = await verifyStepUpTotp(code);
  if (!step.ok) {
    if (step.reason === "signed_out") return { error: "signed_out" };
    if (step.reason === "no_factor") return { error: "no_factor" };
    await auditQuietly(services.audit, { actorId: principal.userId, actorLabel: principal.displayName, action: "auth.mfa_failed", detail: { purpose: "password_change" }, ...fp });
    return { error: "totp" };
  }

  try {
    await services.provider.updatePassword(step.stored, password);
  } catch (err) {
    if (!isAuthError(err)) throw err;
    if (err.code === "weak_password") return { error: "policy", messages: ["The sign-in service refused that password as too weak. Choose a longer one."] };
    if (err.code === "same_password") return { error: "same_password" };
    if (err.code === "reauthentication_needed") return { error: "reauthentication_needed" };
    if (err.code === "rate_limited") return { error: "rate_limited" };
    console.error("[settings/security] password change failed:", err.code);
    return { error: "failed" };
  }

  // The session no longer needs to be confined to this page.
  if (setup) await writeSessionCookie(withoutPasswordSetup(step.stored));
  await auditQuietly(services.audit, {
    actorId: principal.userId,
    actorLabel: principal.displayName,
    action: "auth.password_changed",
    targetType: "profile",
    targetId: principal.userId,
    detail: { via: setup ? "email_code" : "settings" },
    ...fp,
  });
  redirect(`${SECURITY_PATH}?saved=password`);
}
