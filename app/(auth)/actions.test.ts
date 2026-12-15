// The sign-in server actions against the fake provider and an in-memory
// directory, audit sink and rate limiter: one generic answer for every kind of
// failed password sign-in, the rate limits, borrowers sent to the portal,
// username sign-in (and a database without the username column), the reset
// path's password-setup session, and no password in an audit row or log line.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const jar = new Map<string, string>();
let clientIp = "203.0.113.9";
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string, opts: { maxAge: number }) => {
      if (opts.maxAge === 0) jar.delete(name);
      else jar.set(name, value);
    },
  }),
  headers: async () => new Headers({ "x-forwarded-for": clientIp, "user-agent": "vitest" }),
}));
vi.mock("next/server", () => ({ connection: async () => undefined }));

class RedirectError extends Error {
  constructor(readonly to: string) {
    super(`NEXT_REDIRECT ${to}`);
  }
}
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new RedirectError(to);
  },
}));

const actions = await import("./actions");
const { MemoryAuditSink } = await import("@/lib/auth/audit");
const { MemoryDirectory, resetUsernameWarning } = await import("@/lib/auth/directory");
const { FakeAuthProvider } = await import("@/lib/auth/fake-provider");
const { AuthError } = await import("@/lib/auth/provider");
const { setAuthServices, sessionSigningKey } = await import("@/lib/auth/server");
const { SESSION_COOKIE, LOGIN_COOKIE, decodeSession } = await import("@/lib/auth/session");
const { identifierKey, PORTAL_USE_LINK, FAILED_SIGN_IN_MIN_MS, failedSignInTiming } = await import("@/lib/auth/flows");
const { createHash, createHmac } = await import("node:crypto");
const { setRateLimiter, MemoryRateLimiter } = await import("@/lib/ratelimit");
const { totp } = await import("@/lib/auth/totp");
type AuthServicesT = import("@/lib/auth/server").AuthServices;
type Role = import("@/lib/auth/types").Role;

const PASSWORD = "copper kettle harbor 42";
const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

let provider: InstanceType<typeof FakeAuthProvider>;
let directory: InstanceType<typeof MemoryDirectory>;
let audit: InstanceType<typeof MemoryAuditSink>;
let services: AuthServicesT;
let logged: string[];

function addPerson(email: string, roles: Role[], opts: { username?: string; password?: string | null; totp?: boolean } = {}) {
  const u = provider.addUser({ email, totpSecret: opts.totp === false ? undefined : SECRET, password: opts.password === null ? undefined : (opts.password ?? PASSWORD) });
  directory.set(
    { id: u.id, email, fullName: email.split("@")[0]!, title: null, active: true, dreLicenseNumber: null, dreLicenseType: null, dreLicenseExpiresOn: null, dreLicenseVerifiedAt: null },
    roles,
    opts.username,
  );
  return u;
}

function useServices(dir: InstanceType<typeof MemoryDirectory>) {
  directory = dir;
  services = { mode: "fake", provider, directory, audit, userClient: () => null };
  setAuthServices(services);
}

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof RedirectError) return err.to;
    throw err;
  }
  throw new Error("expected a redirect");
}

const signIn = (identifier: string, password: string, next = "") => actions.signInWithPasswordAction({}, form({ identifier, password, next }));
const stored = () => decodeSession(jar.get(SESSION_COOKIE), sessionSigningKey());
const failures = () => audit.events.filter((e) => e.action === "auth.sign_in_failed");

beforeEach(() => {
  jar.clear();
  clientIp = "203.0.113.9";
  provider = new FakeAuthProvider();
  audit = new MemoryAuditSink();
  useServices(new MemoryDirectory());
  setRateLimiter(new MemoryRateLimiter());
  failedSignInTiming.minMs = 0;
  resetUsernameWarning();
  addPerson("pat@corin.test", ["broker"], { username: "pat.lee" });
  addPerson("borrower@corin.test", ["borrower"]);
  addPerson("new@corin.test", ["analyst"], { password: null });
  logged = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  }
});

afterEach(() => {
  // Whatever happened in the test, the password never reached a log line or an audit row.
  expect(logged.join("\n")).not.toContain(PASSWORD);
  expect(JSON.stringify(audit.events)).not.toContain(PASSWORD);
  expect(JSON.stringify(audit.events)).not.toContain("wrong horse battery");
  vi.restoreAllMocks();
  setAuthServices(undefined);
  setRateLimiter(undefined);
});

describe("signInWithPasswordAction", () => {
  it("signs staff in with email and password, then sends them to the authenticator step", async () => {
    expect(await redirectOf(signIn("pat@corin.test", PASSWORD))).toBe("/mfa?next=%2Fpipeline");
    expect(stored()).toMatchObject({ accessToken: expect.any(String) });
    expect(stored()?.passwordSetup).toBeUndefined();
    expect(audit.events.find((e) => e.action === "auth.sign_in")?.detail).toMatchObject({ aal: "aal1", method: "password" });
  });

  it("accepts the username instead of the email, in any case and with spaces around it", async () => {
    expect(await redirectOf(signIn("  Pat.Lee ", PASSWORD))).toBe("/mfa?next=%2Fpipeline");
    expect(stored()).not.toBeNull();
  });

  it("keeps a safe next page and drops an unsafe one", async () => {
    expect(await redirectOf(signIn("pat@corin.test", PASSWORD, "/deals/42"))).toBe("/mfa?next=%2Fdeals%2F42");
    jar.clear();
    expect(await redirectOf(signIn("pat@corin.test", PASSWORD, "https://evil.example/"))).toBe("/mfa?next=%2Fpipeline");
  });

  it("gives the same answer for a wrong password, an unknown username, an unknown email and an account with no password", async () => {
    const answers = [
      await signIn("pat@corin.test", "wrong horse battery"),
      await signIn("pat.lee", "wrong horse battery"),
      await signIn("nobody.here", PASSWORD),
      await signIn("nobody@corin.test", PASSWORD),
      await signIn("new@corin.test", PASSWORD),
    ];
    expect(answers.map((a) => a.error)).toEqual(["invalid", "invalid", "invalid", "invalid", "invalid"]);
    expect(answers.map((a) => a.identifier)).toEqual(["pat@corin.test", "pat.lee", "nobody.here", "nobody@corin.test", "new@corin.test"]);
    for (const a of answers) expect(Object.keys(a).sort()).toEqual(["error", "identifier"]);
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });

  it("compares passwords in Unicode NFC, whichever form the device typed", async () => {
    const nfc = "caf\u00e9 ledger canyon 17";
    addPerson("cafe@corin.test", ["broker"], { password: nfc });
    expect(await redirectOf(signIn("cafe@corin.test", nfc.normalize("NFD")))).toBe("/mfa?next=%2Fpipeline");
  });

  it("refuses empty fields and absurdly long passwords without calling the provider", async () => {
    const spy = vi.spyOn(provider, "signInWithPassword");
    expect((await signIn("", PASSWORD)).error).toBe("invalid");
    expect((await signIn("pat@corin.test", "")).error).toBe("invalid");
    expect((await signIn("pat@corin.test", "x".repeat(1025))).error).toBe("invalid");
    expect(spy).not.toHaveBeenCalled();
  });

  it("audits a failure for a known account with a keyed hash of what was typed, never the name itself", async () => {
    await signIn("pat@corin.test", "wrong horse battery");
    await signIn("Pat.Lee", "wrong horse battery");
    const [byEmail, byUsername] = failures();
    expect(byEmail).toMatchObject({ actorId: null, actorLabel: "Password sign-in", detail: { method: "password", reason: "invalid_credentials", identifier: identifierKey("pat@corin.test") } });
    expect(byUsername?.detail).toMatchObject({ identifier: identifierKey("pat.lee") });
    expect(JSON.stringify(failures())).not.toMatch(/pat@corin\.test|pat\.lee/i);
    expect(byEmail?.ipHash).toEqual(expect.any(String));
  });

  it("records nothing about what was typed when it matches no account (it may be a password typed into the wrong field)", async () => {
    await signIn("nobody.here", PASSWORD);
    await signIn("nobody@corin.test", PASSWORD);
    await signIn("copper kettle harbor 99", PASSWORD);
    await signIn("new.hire", "");
    expect(failures()).toHaveLength(4);
    for (const row of failures()) expect(row.detail).toEqual({ method: "password", reason: "invalid_credentials" });
  });

  it("limits attempts per identifier: the sixth try in 15 minutes is refused even with the right password", async () => {
    for (let i = 0; i < 5; i++) expect((await signIn("pat@corin.test", "wrong horse battery")).error).toBe("invalid");
    expect((await signIn("pat@corin.test", PASSWORD)).error).toBe("rate_limited");
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });

  it("keeps a username and its email on separate counts, so the limit does not tie one to the other", async () => {
    for (let i = 0; i < 3; i++) expect((await signIn("pat@corin.test", "wrong horse battery")).error).toBe("invalid");
    for (let i = 0; i < 3; i++) expect((await signIn("pat.lee", "wrong horse battery")).error).toBe("invalid");
    for (let i = 0; i < 2; i++) await signIn("pat@corin.test", "wrong horse battery");
    expect((await signIn("pat@corin.test", PASSWORD)).error).toBe("rate_limited");
    expect(await redirectOf(signIn("pat.lee", PASSWORD))).toBe("/mfa?next=%2Fpipeline");
  });

  it("counts only failures: a correct password does not use up the budget", async () => {
    for (let i = 0; i < 6; i++) expect(await redirectOf(signIn("pat@corin.test", PASSWORD))).toBe("/mfa?next=%2Fpipeline");
    for (let i = 0; i < 4; i++) expect((await signIn("pat@corin.test", "wrong horse battery")).error).toBe("invalid");
    expect(await redirectOf(signIn("pat@corin.test", PASSWORD))).toBe("/mfa?next=%2Fpipeline");
    expect((await signIn("pat@corin.test", "wrong horse battery")).error).toBe("invalid");
    expect((await signIn("pat@corin.test", PASSWORD)).error).toBe("rate_limited");
  });

  it("audits a refusal by the app's own limits, without the identifier", async () => {
    for (let i = 0; i < 5; i++) await signIn("nobody.here", "wrong horse battery");
    expect((await signIn("nobody.here", "wrong horse battery")).error).toBe("rate_limited");
    const row = failures().at(-1);
    expect(row?.detail).toEqual({ method: "password", reason: "rate_limited" });
    expect(row?.ipHash).toEqual(expect.any(String));
  });

  it("takes at least FAILED_SIGN_IN_MIN_MS to answer any failure, so timing does not tell known accounts from unknown ones", async () => {
    failedSignInTiming.minMs = FAILED_SIGN_IN_MIN_MS;
    const timed = async (identifier: string, password: string) => {
      const t0 = performance.now();
      const answer = await signIn(identifier, password);
      return { error: answer.error, ms: performance.now() - t0 };
    };
    for (const [identifier, password] of [
      ["nobody.here", PASSWORD],
      ["nobody@corin.test", PASSWORD],
      ["pat.lee", "wrong horse battery"],
      ["", ""],
    ] as const) {
      const { error, ms } = await timed(identifier, password);
      expect(error).toBe("invalid");
      expect(ms).toBeGreaterThanOrEqual(FAILED_SIGN_IN_MIN_MS - 5);
    }
    const t0 = performance.now();
    await redirectOf(signIn("pat.lee", PASSWORD));
    expect(performance.now() - t0).toBeLessThan(FAILED_SIGN_IN_MIN_MS);
  });

  it("limits attempts per address: the eleventh try in 15 minutes is refused", async () => {
    for (let i = 0; i < 10; i++) expect((await signIn(`guess${i}@corin.test`, "wrong horse battery")).error).toBe("invalid");
    expect((await signIn("pat@corin.test", PASSWORD)).error).toBe("rate_limited");
  });

  it("keys the per-address limit on an IPv6 client's /64, so rotating addresses inside it does not help", async () => {
    for (let i = 0; i < 10; i++) {
      clientIp = `2001:db8:1:2::${(i + 1).toString(16)}`;
      expect((await signIn(`guess${i}@corin.test`, "wrong horse battery")).error).toBe("invalid");
    }
    clientIp = "2001:db8:1:2:ffff:ffff:ffff:ffff";
    expect((await signIn("pat@corin.test", PASSWORD)).error).toBe("rate_limited");
    clientIp = "2001:db8:9:9::1";
    expect(await redirectOf(signIn("pat@corin.test", PASSWORD))).toBe("/mfa?next=%2Fpipeline");
  });

  it("maps a provider rate limit and an outage to their own messages", async () => {
    vi.spyOn(provider, "signInWithPassword").mockRejectedValueOnce(new AuthError("rate_limited", "Too many requests"));
    expect((await signIn("pat@corin.test", PASSWORD)).error).toBe("rate_limited");
    vi.spyOn(provider, "signInWithPassword").mockRejectedValueOnce(new AuthError("unavailable", "down"));
    expect((await signIn("pat@corin.test", PASSWORD)).error).toBe("unavailable");
    expect(failures().map((e) => e.detail?.reason)).toEqual(["rate_limited", "unavailable"]);
  });

  it("answers unavailable when the username lookup fails", async () => {
    vi.spyOn(directory, "lookupLogin").mockRejectedValueOnce(new Error("db down"));
    expect((await signIn("pat.lee", PASSWORD)).error).toBe("unavailable");
  });

  it("signs a borrower straight out again and sends them to the portal", async () => {
    expect(await redirectOf(signIn("borrower@corin.test", PASSWORD))).toBe(PORTAL_USE_LINK);
    expect(jar.has(SESSION_COOKIE)).toBe(false);
    expect(audit.events.find((e) => e.action === "auth.access_denied")?.detail).toMatchObject({ reason: "not_staff" });
  });

  it("before the username migration: usernames are not found, email and password still work", async () => {
    useServices(new MemoryDirectory({ usernames: false }));
    addPerson("pat@corin.test", ["broker"], { username: "pat.lee" });
    expect((await signIn("pat.lee", PASSWORD)).error).toBe("invalid");
    expect(await redirectOf(signIn("pat@corin.test", PASSWORD))).toBe("/mfa?next=%2Fpipeline");
  });

  it("is unavailable when sign-in is not configured", async () => {
    setAuthServices(null);
    expect((await signIn("pat@corin.test", PASSWORD)).error).toBe("unavailable");
  });
});

describe("identifierKey", () => {
  it("is an HMAC under the server's session secret, not a plain hash anyone can recompute from a list of names", () => {
    const key = identifierKey("pat@corin.test");
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(identifierKey("  PAT@corin.test ")).toBe(key);
    expect(key).not.toBe(createHash("sha256").update("pat@corin.test").digest("hex").slice(0, 32));
    expect(key).toBe(createHmac("sha256", sessionSigningKey()).update("corin:login-identifier:pat@corin.test").digest("hex").slice(0, 32));
  });
});

describe("the reset path (emailed code)", () => {
  it("sends a code, then marks the session so it only opens the password form", async () => {
    expect(await redirectOf(actions.sendResetCodeAction(form({ email: "New@corin.test" })))).toBe("/login/verify");
    expect(jar.has(LOGIN_COOKIE)).toBe(true);
    const code = provider.lastEmailFor("new@corin.test")!.code;
    expect(await redirectOf(actions.verifyCodeAction(form({ code })))).toBe(`/mfa?next=${encodeURIComponent("/settings/security?setup=1#password")}`);
    expect(stored()?.passwordSetup).toBe(true);
    expect(audit.events.find((e) => e.action === "auth.sign_in")?.detail).toMatchObject({ method: "email_code" });
  });

  it("answers unknown emails exactly like known ones", async () => {
    expect(await redirectOf(actions.sendResetCodeAction(form({ email: "nobody@corin.test" })))).toBe("/login/verify");
    expect(provider.lastEmailFor("nobody@corin.test")).toBeUndefined();
  });

  it("sends errors back to the reset page", async () => {
    expect(await redirectOf(actions.sendResetCodeAction(form({ email: "not an email" })))).toBe("/login/reset?error=email");
    expect(await redirectOf(actions.verifyCodeAction(form({ code: "123456" })))).toBe("/login/reset?error=expired");
    expect(await redirectOf(actions.confirmLinkAction(form({ token_hash: "short" })))).toBe("/login/reset?error=link");
  });

  it("a magic link also leads to the password form", async () => {
    await provider.sendEmailOtp("new@corin.test", { redirectTo: "https://corincommercial.com/auth/confirm" });
    const tokenHash = new URL(provider.lastEmailFor("new@corin.test")!.magicLink).searchParams.get("token_hash")!;
    expect(await redirectOf(actions.confirmLinkAction(form({ token_hash: tokenHash, next: "/deals/1" })))).toBe(
      `/mfa?next=${encodeURIComponent("/settings/security?setup=1#password")}`,
    );
    expect(stored()?.passwordSetup).toBe(true);
  });
});

describe("setting up an authenticator", () => {
  // An account with a password and no verified factor: a new hire created with
  // a password, or someone whose lost factor an administrator removed.
  beforeEach(() => {
    addPerson("nofactor@corin.test", ["broker"], { totp: false });
  });

  it("a password alone cannot start authenticator setup", async () => {
    expect(await redirectOf(signIn("nofactor@corin.test", PASSWORD))).toBe("/mfa?next=%2Fpipeline");
    const enroll = await actions.startEnrollmentAction();
    expect(enroll).toEqual({ status: "error", message: expect.stringContaining("Set up or reset your password") });
    expect(await provider.listTotpFactors(stored()!)).toEqual([]);
  });

  it("a password alone cannot verify a factor enrolled some other way", async () => {
    await redirectOf(signIn("nofactor@corin.test", PASSWORD));
    // As if the access token had been taken from the cookie and used against the identity provider directly.
    const e = await provider.enrollTotp(stored()!, "Elsewhere");
    const answer = await actions.verifyMfaAction({}, form({ factorId: e.factorId, code: totp(e.secret, Date.now()), next: "/pipeline" }));
    expect(answer).toEqual({ error: expect.stringContaining("Set up or reset your password") });
    expect(stored()?.accessToken).toBeTruthy();
    expect((await provider.getSession(stored()!))?.aal).toBe("aal1");
    expect(audit.events.some((ev) => ev.action === "auth.mfa_enrolled")).toBe(false);
  });

  it("the emailed code (proof of the mailbox) can set one up", async () => {
    await redirectOf(actions.sendResetCodeAction(form({ email: "nofactor@corin.test" })));
    await redirectOf(actions.verifyCodeAction(form({ code: provider.lastEmailFor("nofactor@corin.test")!.code })));
    const enroll = await actions.startEnrollmentAction();
    if (enroll.status !== "enrolling") throw new Error(`expected enrollment, got ${JSON.stringify(enroll)}`);
    expect(await redirectOf(actions.verifyMfaAction({}, form({ factorId: enroll.factorId, code: totp(enroll.secret, Date.now()), next: "/settings/security?setup=1#password" })))).toBe(
      "/settings/security?setup=1#password",
    );
    expect(stored()?.passwordSetup).toBe(true);
    expect(audit.events.some((ev) => ev.action === "auth.mfa_enrolled")).toBe(true);
  });

  it("a password still opens the challenge for an authenticator that is already set up", async () => {
    await redirectOf(signIn("pat@corin.test", PASSWORD));
    const [factor] = await provider.listTotpFactors(stored()!);
    expect(await redirectOf(actions.verifyMfaAction({}, form({ factorId: factor!.id, code: totp(SECRET, Date.now()), next: "/pipeline" })))).toBe("/pipeline");
  });
});
