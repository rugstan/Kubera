import { describe, expect, it } from "vitest";
import { FakeAuthProvider } from "./fake-provider";
import { AuthError } from "./provider";
import { totp } from "./totp";

const REDIRECT = "https://corincommercial.com/auth/confirm";

function setup(start = 1_800_000_000_000) {
  let now = start;
  const provider = new FakeAuthProvider({ now: () => now });
  const user = provider.addUser({ email: "Pat@Corin.test" });
  return { provider, user, advance: (ms: number) => (now += ms), now: () => now };
}

async function signIn(p: FakeAuthProvider, email = "pat@corin.test") {
  await p.sendEmailOtp(email, { redirectTo: REDIRECT });
  return p.verifyEmailOtp(email, p.lastEmailFor(email)!.code);
}

describe("FakeAuthProvider email sign-in", () => {
  it("issues an aal1 session for the emailed code, once", async () => {
    const { provider, user } = setup();
    await provider.sendEmailOtp("pat@corin.test", { redirectTo: REDIRECT });
    const mail = provider.lastEmailFor("PAT@corin.test")!;
    expect(mail.code).toMatch(/^\d{6}$/);
    expect(mail.magicLink).toMatch(/^https:\/\/corincommercial\.com\/auth\/confirm\?token_hash=[0-9a-f]+&type=email$/);
    const s = await provider.verifyEmailOtp("pat@corin.test", mail.code);
    expect(s).toMatchObject({ user: { id: user.id, email: "pat@corin.test" }, aal: "aal1" });
    await expect(provider.verifyEmailOtp("pat@corin.test", mail.code)).rejects.toMatchObject({ code: "invalid_code" });
  });

  it("sends nothing (and says nothing) for unknown addresses", async () => {
    const { provider } = setup();
    await expect(provider.sendEmailOtp("nobody@corin.test", { redirectTo: REDIRECT })).resolves.toBeUndefined();
    expect(provider.outbox).toHaveLength(0);
    await expect(provider.verifyEmailOtp("nobody@corin.test", "123456")).rejects.toBeInstanceOf(AuthError);
  });

  it("expires codes and burns them after too many wrong attempts", async () => {
    const { provider, advance } = setup();
    await provider.sendEmailOtp("pat@corin.test", { redirectTo: REDIRECT });
    const code = provider.lastEmailFor("pat@corin.test")!.code;
    advance(11 * 60_000);
    await expect(provider.verifyEmailOtp("pat@corin.test", code)).rejects.toMatchObject({ code: "expired" });

    await provider.sendEmailOtp("pat@corin.test", { redirectTo: REDIRECT });
    const fresh = provider.lastEmailFor("pat@corin.test")!.code;
    const wrong = fresh === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) await expect(provider.verifyEmailOtp("pat@corin.test", wrong)).rejects.toMatchObject({ code: "invalid_code" });
    await expect(provider.verifyEmailOtp("pat@corin.test", fresh)).rejects.toMatchObject({ code: "invalid_code" });
  });

  it("accepts the magic link once", async () => {
    const { provider } = setup();
    await provider.sendEmailOtp("pat@corin.test", { redirectTo: REDIRECT });
    const hash = new URL(provider.lastEmailFor("pat@corin.test")!.magicLink).searchParams.get("token_hash")!;
    await expect(provider.verifyMagicLink(hash)).resolves.toMatchObject({ aal: "aal1" });
    await expect(provider.verifyMagicLink(hash)).rejects.toMatchObject({ code: "invalid_code" });
  });
});

describe("FakeAuthProvider sessions", () => {
  it("validates, expires and rotates sessions", async () => {
    const { provider, advance } = setup();
    const s = await signIn(provider);
    expect(await provider.getSession(s)).toMatchObject({ aal: "aal1" });
    expect(await provider.getSession({ ...s, accessToken: "forged" })).toBeNull();

    const r = await provider.refresh(s.refreshToken);
    expect(await provider.getSession(s)).toBeNull();
    expect(await provider.getSession(r)).not.toBeNull();
    await expect(provider.refresh(s.refreshToken)).rejects.toMatchObject({ code: "invalid_session" });

    advance(3_601_000);
    expect(await provider.getSession(r)).toBeNull();
  });

  it("signs out by revoking the session", async () => {
    const { provider } = setup();
    const s = await signIn(provider);
    await provider.signOut(s);
    expect(await provider.getSession(s)).toBeNull();
    await expect(provider.refresh(s.refreshToken)).rejects.toBeInstanceOf(AuthError);
  });
});

describe("FakeAuthProvider TOTP", () => {
  it("enrolls a factor and upgrades the session to aal2 on a valid code", async () => {
    const { provider, now } = setup();
    const s = await signIn(provider);
    expect(await provider.listTotpFactors(s)).toEqual([]);
    const enrollment = await provider.enrollTotp(s, "Authenticator");
    expect(enrollment.uri).toContain(`secret=${enrollment.secret}`);
    expect(await provider.listTotpFactors(s)).toEqual([{ id: enrollment.factorId, status: "unverified", friendlyName: "Authenticator" }]);

    await expect(provider.verifyTotp(s, enrollment.factorId, "000000")).rejects.toMatchObject({ code: "mfa_failed" });
    const upgraded = await provider.verifyTotp(s, enrollment.factorId, totp(enrollment.secret, now()));
    expect(upgraded.aal).toBe("aal2");
    expect(await provider.getSession(s)).toBeNull();
    expect(await provider.listTotpFactors(upgraded)).toEqual([{ id: enrollment.factorId, status: "verified", friendlyName: "Authenticator" }]);
    // A refresh keeps the assurance level.
    expect((await provider.refresh(upgraded.refreshToken)).aal).toBe("aal2");
  });

  it("replaces abandoned unverified factors and rejects unknown factor ids", async () => {
    const { provider } = setup();
    const s = await signIn(provider);
    await provider.enrollTotp(s, "Authenticator");
    const second = await provider.enrollTotp(s, "Authenticator");
    expect((await provider.listTotpFactors(s)).map((f) => f.id)).toEqual([second.factorId]);
    await expect(provider.verifyTotp(s, "not-a-factor", "123456")).rejects.toMatchObject({ code: "mfa_failed" });
    await expect(provider.enrollTotp({ ...s, accessToken: "forged" }, "x")).rejects.toMatchObject({ code: "invalid_session" });
  });
});

describe("FakeAuthProvider passwords", () => {
  function withPassword(start = 1_800_000_000_000) {
    const provider = new FakeAuthProvider({ now: () => start });
    const user = provider.addUser({ email: "Pat@Corin.test", password: "harbor lantern okra" });
    provider.addUser({ email: "new@corin.test" });
    return { provider, user };
  }

  it("signs in with the right password for an aal1 session", async () => {
    const { provider, user } = withPassword();
    expect(await provider.signInWithPassword("PAT@corin.test", "harbor lantern okra")).toMatchObject({ user: { id: user.id, email: "pat@corin.test" }, aal: "aal1" });
  });

  it("answers a wrong password, an unknown email and an account without a password the same way", async () => {
    const { provider } = withPassword();
    for (const [email, pw] of [
      ["pat@corin.test", "Harbor lantern okra"],
      ["nobody@corin.test", "harbor lantern okra"],
      ["new@corin.test", ""],
      ["new@corin.test", "anything at all"],
    ] as const) {
      await expect(provider.signInWithPassword(email, pw)).rejects.toMatchObject({ code: "invalid_credentials", message: "Invalid login credentials" });
    }
  });

  it("changes the password, keeps the current session and signs the others out", async () => {
    const { provider } = withPassword();
    const here = await provider.signInWithPassword("pat@corin.test", "harbor lantern okra");
    const elsewhere = await provider.signInWithPassword("pat@corin.test", "harbor lantern okra");
    await provider.updatePassword(here, "tidepool ledger quince");
    expect(await provider.getSession(here)).not.toBeNull();
    expect(await provider.getSession(elsewhere)).toBeNull();
    await expect(provider.refresh(elsewhere.refreshToken)).rejects.toMatchObject({ code: "invalid_session" });
    await expect(provider.signInWithPassword("pat@corin.test", "harbor lantern okra")).rejects.toMatchObject({ code: "invalid_credentials" });
    await expect(provider.signInWithPassword("pat@corin.test", "tidepool ledger quince")).resolves.toMatchObject({ aal: "aal1" });
  });

  it("sets a first password after an email-code sign-in and voids outstanding codes", async () => {
    const { provider } = withPassword();
    await provider.sendEmailOtp("new@corin.test", { redirectTo: REDIRECT });
    const s = await provider.verifyEmailOtp("new@corin.test", provider.lastEmailFor("new@corin.test")!.code);
    await provider.sendEmailOtp("new@corin.test", { redirectTo: REDIRECT });
    const pending = provider.lastEmailFor("new@corin.test")!.code;
    await provider.updatePassword(s, "tidepool ledger quince");
    await expect(provider.verifyEmailOtp("new@corin.test", pending)).rejects.toMatchObject({ code: "invalid_code" });
    await expect(provider.signInWithPassword("new@corin.test", "tidepool ledger quince")).resolves.toMatchObject({ aal: "aal1" });
  });

  it("refuses the same password, very short ones and invalid sessions, like GoTrue", async () => {
    const { provider } = withPassword();
    const s = await provider.signInWithPassword("pat@corin.test", "harbor lantern okra");
    await expect(provider.updatePassword(s, "harbor lantern okra")).rejects.toMatchObject({ code: "same_password" });
    await expect(provider.updatePassword(s, "12345")).rejects.toMatchObject({ code: "weak_password" });
    await expect(provider.updatePassword({ ...s, accessToken: "forged" }, "tidepool ledger quince")).rejects.toMatchObject({ code: "invalid_session" });
  });
});
