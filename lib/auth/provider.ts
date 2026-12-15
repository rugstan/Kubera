// Identity provider contract. The real implementation is Supabase Auth
// (lib/auth/supabase-provider.ts); tests and the e2e suite use the in-memory
// fake (lib/auth/fake-provider.ts). The app never talks to Supabase Auth
// directly, so the staff pages work identically against either.
//
// Staff sign in with an email (or a username the app resolves to one) and a
// password, then a TOTP code. The emailed code and magic link remain, but only
// to set or reset a password (app/(auth)/login/reset).

import type { AuthSession, AuthTokens, TotpEnrollment, TotpFactor } from "./types";

export type AuthErrorCode =
  | "invalid_code"
  /** Wrong email or password. Never says which. */
  | "invalid_credentials"
  /** The identity provider refused a new password (its own strength rules). */
  | "weak_password"
  /** The new password is the current one. */
  | "same_password"
  /** The provider wants a fresh sign-in before the password changes. */
  | "reauthentication_needed"
  | "expired"
  | "rate_limited"
  | "invalid_session"
  | "mfa_failed"
  | "unavailable";

export class AuthError extends Error {
  constructor(
    readonly code: AuthErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = "AuthError";
  }
}

export function isAuthError(err: unknown): err is AuthError {
  return err instanceof AuthError;
}

export interface AuthProvider {
  readonly name: "supabase" | "fake";
  /**
   * Emails a one-time code and magic link. Never reveals whether the address
   * has an account: unknown addresses resolve silently (no account is created).
   */
  sendEmailOtp(email: string, opts: { redirectTo: string }): Promise<void>;
  /** Exchanges the 6-digit email code for an aal1 session. */
  verifyEmailOtp(email: string, code: string): Promise<AuthSession>;
  /** Exchanges a magic-link token hash for an aal1 session. */
  verifyMagicLink(tokenHash: string): Promise<AuthSession>;
  /**
   * Exchanges an email and password for an aal1 session. A wrong email or a
   * wrong password both fail with invalid_credentials.
   */
  signInWithPassword(email: string, password: string): Promise<AuthSession>;
  /**
   * Sets the signed-in user's password. The session stays valid; the user's
   * other sessions are signed out.
   */
  updatePassword(tokens: AuthTokens, password: string): Promise<void>;
  /** Validates the access token; null when it is invalid or expired. */
  getSession(tokens: AuthTokens): Promise<AuthSession | null>;
  /** Rotates the refresh token (single use) for a fresh session at the same aal. */
  refresh(refreshToken: string): Promise<AuthSession>;
  listTotpFactors(tokens: AuthTokens): Promise<TotpFactor[]>;
  /** Starts TOTP enrollment; the factor stays unverified until the first code checks out. */
  enrollTotp(tokens: AuthTokens, friendlyName: string): Promise<TotpEnrollment>;
  /** Verifies a TOTP code for the factor and returns the upgraded aal2 session. */
  verifyTotp(tokens: AuthTokens, factorId: string, code: string): Promise<AuthSession>;
  /** Revokes the session's refresh token. Best effort. */
  signOut(tokens: AuthTokens): Promise<void>;
}
