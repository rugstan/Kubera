import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { SupabaseAuthProvider, aalFromJwt, mapPasswordSignInError, mapPasswordUpdateError, mapSupabaseError } from "./supabase-provider";

const jwt = (claims: Record<string, unknown>) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const future = () => Math.floor(Date.now() / 1000) + 3600;

function fakeClient(auth: Record<string, unknown>) {
  return { auth } as unknown as SupabaseClient;
}

describe("aalFromJwt", () => {
  it("reads the assurance level claim and defaults to aal1", () => {
    expect(aalFromJwt(jwt({ aal: "aal2" }))).toBe("aal2");
    expect(aalFromJwt(jwt({ aal: "aal1" }))).toBe("aal1");
    expect(aalFromJwt(jwt({}))).toBe("aal1");
    expect(aalFromJwt("not-a-jwt")).toBe("aal1");
    expect(aalFromJwt("a.%%%.c")).toBe("aal1");
  });
});

describe("mapSupabaseError", () => {
  it.each([
    [{ code: "otp_expired", status: 403 }, "expired"],
    [{ code: "over_email_send_rate_limit", status: 429 }, "rate_limited"],
    [{ code: undefined, status: 429 }, "rate_limited"],
    [{ code: "mfa_verification_failed", status: 422 }, "mfa_failed"],
    [{ code: "invalid_credentials", status: 400 }, "invalid_code"],
    [{ code: "refresh_token_already_used", status: 400 }, "invalid_session"],
    [{ code: "bad_jwt", status: 401 }, "invalid_session"],
    [{ code: "validation_failed", status: 422 }, "invalid_code"],
    [{ code: "unexpected_failure", status: 500 }, "unavailable"],
  ])("%o → %s", (err, code) => {
    expect(mapSupabaseError({ ...err, message: "x" } as never).code).toBe(code);
  });
});

describe("mapPasswordSignInError", () => {
  it.each([
    [{ code: "invalid_credentials", status: 400 }, "invalid_credentials"],
    // Older GoTrue answers {"error":"invalid_grant"} with no error code: a bare 400.
    [{ code: undefined, status: 400 }, "invalid_credentials"],
    [{ code: "invalid_grant", status: 400 }, "invalid_credentials"],
    [{ code: "email_not_confirmed", status: 400 }, "invalid_credentials"],
    [{ code: "user_banned", status: 400 }, "invalid_credentials"],
    [{ code: "validation_failed", status: 422 }, "invalid_credentials"],
    [{ code: undefined, status: 429 }, "rate_limited"],
    [{ code: "over_request_rate_limit", status: 429 }, "rate_limited"],
    [{ code: "email_provider_disabled", status: 422 }, "unavailable"],
    [{ code: "unexpected_failure", status: 500 }, "unavailable"],
    [{ code: undefined, status: 0 }, "unavailable"],
  ])("%o → %s", (err, code) => {
    expect(mapPasswordSignInError({ ...err, message: "x" } as never).code).toBe(code);
  });

  it("never passes GoTrue's wording on for a wrong email or password", () => {
    expect(mapPasswordSignInError({ code: "user_not_found", status: 400, message: "User not found" } as never).message).toBe("Invalid login credentials");
  });
});

describe("mapPasswordUpdateError", () => {
  it.each([
    [{ code: "weak_password", status: 422 }, "weak_password"],
    [{ code: undefined, status: 422 }, "weak_password"],
    [{ code: "same_password", status: 422 }, "same_password"],
    [{ code: "reauthentication_needed", status: 400 }, "reauthentication_needed"],
    [{ code: "over_request_rate_limit", status: 429 }, "rate_limited"],
    [{ code: "session_not_found", status: 403 }, "invalid_session"],
    [{ code: "bad_jwt", status: 401 }, "invalid_session"],
    [{ code: "validation_failed", status: 400 }, "unavailable"],
    [{ code: "unexpected_failure", status: 500 }, "unavailable"],
  ])("%o → %s", (err, code) => {
    expect(mapPasswordUpdateError({ ...err, message: "x" } as never).code).toBe(code);
  });
});

describe("SupabaseAuthProvider", () => {
  it("never creates accounts from the sign-in form and hides unknown emails", async () => {
    const signInWithOtp = vi.fn().mockResolvedValueOnce({ error: null }).mockResolvedValueOnce({ error: { code: "otp_disabled", status: 422, message: "Signups not allowed for otp" } });
    const p = new SupabaseAuthProvider({ url: "https://x.supabase.co", anonKey: "anon" }, () => fakeClient({ signInWithOtp }));
    await p.sendEmailOtp("pat@corin.test", { redirectTo: "https://corincommercial.com/auth/confirm" });
    await expect(p.sendEmailOtp("nobody@corin.test", { redirectTo: "https://corincommercial.com/auth/confirm" })).resolves.toBeUndefined();
    expect(signInWithOtp).toHaveBeenCalledWith({ email: "pat@corin.test", options: { shouldCreateUser: false, emailRedirectTo: "https://corincommercial.com/auth/confirm" } });
  });

  it("swallows the email send limits, which only known accounts reach, so the reset form does not reveal who has an account", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const signInWithOtp = vi
      .fn()
      .mockResolvedValueOnce({ error: { code: "over_email_send_rate_limit", status: 429, message: "For security purposes, you can only request this after 42 seconds." } })
      .mockResolvedValueOnce({ error: { code: "over_email_send_rate_limit", status: 429, message: "Email rate limit exceeded" } })
      .mockResolvedValueOnce({ error: { status: 429, message: "For security purposes, you can only request this once every 60 seconds" } });
    const p = new SupabaseAuthProvider({ url: "u", anonKey: "k" }, () => fakeClient({ signInWithOtp }));
    for (let i = 0; i < 3; i++) await expect(p.sendEmailOtp("pat@corin.test", { redirectTo: "https://x" })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("pat@corin.test");
    warn.mockRestore();
  });

  it("still surfaces a request limit that does not depend on the account, and outages", async () => {
    const signInWithOtp = vi
      .fn()
      .mockResolvedValueOnce({ error: { code: "over_request_rate_limit", status: 429, message: "Request rate limit reached" } })
      .mockResolvedValueOnce({ error: { code: "unexpected_failure", status: 500, message: "boom" } });
    const p = new SupabaseAuthProvider({ url: "u", anonKey: "k" }, () => fakeClient({ signInWithOtp }));
    await expect(p.sendEmailOtp("pat@corin.test", { redirectTo: "https://x" })).rejects.toMatchObject({ code: "rate_limited" });
    await expect(p.sendEmailOtp("pat@corin.test", { redirectTo: "https://x" })).rejects.toMatchObject({ code: "unavailable" });
  });

  it("maps verified sessions, lower-cases emails and reads aal", async () => {
    const access = jwt({ aal: "aal1" });
    const verifyOtp = vi.fn().mockResolvedValue({
      data: { session: { access_token: access, refresh_token: "rt", expires_at: 2_000_000_000, user: { id: "u1", email: "Pat@Corin.test" } } },
      error: null,
    });
    const p = new SupabaseAuthProvider({ url: "u", anonKey: "k" }, () => fakeClient({ verifyOtp }));
    expect(await p.verifyEmailOtp("pat@corin.test", "123456")).toEqual({ accessToken: access, refreshToken: "rt", expiresAt: 2_000_000_000, user: { id: "u1", email: "pat@corin.test" }, aal: "aal1" });
    expect(verifyOtp).toHaveBeenCalledWith({ email: "pat@corin.test", token: "123456", type: "email" });
    await p.verifyMagicLink("abc123abc123abc123");
    expect(verifyOtp).toHaveBeenLastCalledWith({ token_hash: "abc123abc123abc123", type: "email" });
  });

  it("validates sessions with the Auth server and rejects expired tokens without a call", async () => {
    const getUser = vi.fn().mockResolvedValueOnce({ data: { user: { id: "u1", email: "pat@corin.test" } }, error: null }).mockResolvedValueOnce({ data: { user: null }, error: { message: "bad" } });
    const p = new SupabaseAuthProvider({ url: "u", anonKey: "k" }, () => fakeClient({ getUser }));
    const tokens = { accessToken: jwt({ aal: "aal2" }), refreshToken: "rt", expiresAt: future() };
    expect(await p.getSession(tokens)).toMatchObject({ aal: "aal2", user: { id: "u1" } });
    expect(await p.getSession(tokens)).toBeNull();
    expect(await p.getSession({ ...tokens, expiresAt: 1 })).toBeNull();
    expect(getUser).toHaveBeenCalledTimes(2);
  });

  it("enrolls TOTP after clearing abandoned factors and upgrades on verify", async () => {
    const unenroll = vi.fn().mockResolvedValue({ error: null });
    const listFactors = vi.fn().mockResolvedValue({ data: { all: [{ id: "old", factor_type: "totp", status: "unverified" }, { id: "phone", factor_type: "phone", status: "unverified" }] }, error: null });
    const enroll = vi.fn().mockResolvedValue({ data: { id: "f1", totp: { secret: "S", uri: "otpauth://x", qr_code: "data:image/svg+xml;utf8,<svg/>" } }, error: null });
    const access2 = jwt({ aal: "aal2" });
    const challengeAndVerify = vi.fn().mockResolvedValue({ data: { access_token: access2, refresh_token: "rt2", expires_in: 3600, user: { id: "u1", email: "pat@corin.test" } }, error: null });
    const setSession = vi.fn().mockResolvedValue({ error: null });
    const p = new SupabaseAuthProvider({ url: "u", anonKey: "k" }, () => fakeClient({ setSession, mfa: { listFactors, unenroll, enroll, challengeAndVerify } }));
    const tokens = { accessToken: jwt({ aal: "aal1" }), refreshToken: "rt", expiresAt: future() };
    expect(await p.enrollTotp(tokens, "Corin Commercial")).toEqual({ factorId: "f1", secret: "S", uri: "otpauth://x", qrCode: "data:image/svg+xml;utf8,<svg/>" });
    expect(unenroll).toHaveBeenCalledWith({ factorId: "old" });
    expect(unenroll).toHaveBeenCalledTimes(1);
    expect(await p.verifyTotp(tokens, "f1", " 123456 ")).toMatchObject({ accessToken: access2, refreshToken: "rt2", aal: "aal2" });
    expect(challengeAndVerify).toHaveBeenCalledWith({ factorId: "f1", code: "123456" });
  });

  it("maps a failed TOTP check", async () => {
    const p = new SupabaseAuthProvider({ url: "u", anonKey: "k" }, () =>
      fakeClient({ setSession: vi.fn().mockResolvedValue({ error: null }), mfa: { challengeAndVerify: vi.fn().mockResolvedValue({ data: null, error: { code: "mfa_verification_failed", status: 422, message: "Invalid TOTP code" } }) } }),
    );
    await expect(p.verifyTotp({ accessToken: "a", refreshToken: "r", expiresAt: future() }, "f1", "000000")).rejects.toMatchObject({ code: "mfa_failed" });
  });
});

describe("SupabaseAuthProvider passwords", () => {
  it("signs in with email and password (POST /token?grant_type=password) for an aal1 session", async () => {
    const access = jwt({ aal: "aal1" });
    const signInWithPassword = vi.fn().mockResolvedValue({
      data: { session: { access_token: access, refresh_token: "rt", expires_at: 2_000_000_000, user: { id: "u1", email: "Pat@Corin.test" } }, user: { id: "u1" } },
      error: null,
    });
    const p = new SupabaseAuthProvider({ url: "u", anonKey: "k" }, () => fakeClient({ signInWithPassword }));
    expect(await p.signInWithPassword("pat@corin.test", "harbor lantern okra")).toEqual({
      accessToken: access,
      refreshToken: "rt",
      expiresAt: 2_000_000_000,
      user: { id: "u1", email: "pat@corin.test" },
      aal: "aal1",
    });
    expect(signInWithPassword).toHaveBeenCalledWith({ email: "pat@corin.test", password: "harbor lantern okra" });
  });

  it("answers a wrong password and an unknown email the same way", async () => {
    const signInWithPassword = vi
      .fn()
      .mockResolvedValueOnce({ data: { session: null, user: null }, error: { code: "invalid_credentials", status: 400, message: "Invalid login credentials" } })
      .mockResolvedValueOnce({ data: { session: null, user: null }, error: { code: undefined, status: 400, message: "Invalid login credentials" } })
      .mockResolvedValueOnce({ data: { session: null, user: null }, error: { code: "over_request_rate_limit", status: 429, message: "slow down" } });
    const p = new SupabaseAuthProvider({ url: "u", anonKey: "k" }, () => fakeClient({ signInWithPassword }));
    await expect(p.signInWithPassword("pat@corin.test", "wrong")).rejects.toMatchObject({ code: "invalid_credentials" });
    await expect(p.signInWithPassword("nobody@corin.test", "wrong")).rejects.toMatchObject({ code: "invalid_credentials" });
    await expect(p.signInWithPassword("pat@corin.test", "wrong")).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("updates the password on the signed-in session (PUT /user) and maps refusals", async () => {
    const setSession = vi.fn().mockResolvedValue({ error: null });
    const updateUser = vi
      .fn()
      .mockResolvedValueOnce({ data: { user: { id: "u1" } }, error: null })
      .mockResolvedValueOnce({ data: { user: null }, error: { code: "weak_password", status: 422, message: "Password is known to be weak" } })
      .mockResolvedValueOnce({ data: { user: null }, error: { code: "same_password", status: 422, message: "New password should be different" } });
    const p = new SupabaseAuthProvider({ url: "u", anonKey: "k" }, () => fakeClient({ setSession, updateUser }));
    const tokens = { accessToken: jwt({ aal: "aal2" }), refreshToken: "rt", expiresAt: future() };
    await p.updatePassword(tokens, "harbor lantern okra");
    expect(setSession).toHaveBeenCalledWith({ access_token: tokens.accessToken, refresh_token: "rt" });
    expect(updateUser).toHaveBeenCalledWith({ password: "harbor lantern okra" });
    await expect(p.updatePassword(tokens, "password")).rejects.toMatchObject({ code: "weak_password" });
    await expect(p.updatePassword(tokens, "harbor lantern okra")).rejects.toMatchObject({ code: "same_password" });
  });

  it("refuses a password change on a session the server no longer accepts", async () => {
    const p = new SupabaseAuthProvider({ url: "u", anonKey: "k" }, () =>
      fakeClient({ setSession: vi.fn().mockResolvedValue({ error: { code: "session_not_found", status: 403, message: "Session not found" } }), updateUser: vi.fn() }),
    );
    await expect(p.updatePassword({ accessToken: "a", refreshToken: "r", expiresAt: future() }, "harbor lantern okra")).rejects.toMatchObject({ code: "invalid_session" });
  });
});
