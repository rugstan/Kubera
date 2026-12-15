// /settings/security server actions against the fake provider: a password
// change needs the policy and a fresh authenticator code, clears the
// password-setup mark, and never writes the password anywhere but the
// provider; usernames are validated, unique and audited.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string, opts: { maxAge: number }) => {
      if (opts.maxAge === 0) jar.delete(name);
      else jar.set(name, value);
    },
  }),
  headers: async () => new Headers({ "x-forwarded-for": "203.0.113.9", "user-agent": "vitest" }),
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
const { MemoryDirectory } = await import("@/lib/auth/directory");
const { FakeAuthProvider } = await import("@/lib/auth/fake-provider");
const { PASSWORD_PROBLEM_MESSAGES } = await import("@/lib/auth/password-policy");
const { setAuthServices, sessionSigningKey } = await import("@/lib/auth/server");
const { SESSION_COOKIE, decodeSession, encodeSession, toStored } = await import("@/lib/auth/session");
const { totp } = await import("@/lib/auth/totp");
const { requireStaff } = await import("@/lib/auth/dal");
const { setRateLimiter, MemoryRateLimiter } = await import("@/lib/ratelimit");

const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const OLD = "copper kettle harbor 42";
const NEW = "violet ledger canyon 17";

let provider: InstanceType<typeof FakeAuthProvider>;
let directory: InstanceType<typeof MemoryDirectory>;
let audit: InstanceType<typeof MemoryAuditSink>;
let userId: string;
let logged: string[];

function setup(opts: { usernames?: boolean } = {}) {
  provider = new FakeAuthProvider();
  directory = new MemoryDirectory({ usernames: opts.usernames ?? true });
  audit = new MemoryAuditSink();
  setAuthServices({ mode: "fake", provider, directory, audit, userClient: () => null });
  const profile = (id: string, email: string) => ({
    id,
    email,
    fullName: "Pat Lee",
    title: null,
    active: true,
    dreLicenseNumber: null,
    dreLicenseType: null,
    dreLicenseExpiresOn: null,
    dreLicenseVerifiedAt: null,
  });
  userId = provider.addUser({ email: "pat@corin.test", totpSecret: SECRET, password: OLD }).id;
  directory.set(profile(userId, "pat@corin.test"), ["broker"], "pat.lee");
  const other = provider.addUser({ email: "sam@corin.test", totpSecret: SECRET, password: OLD }).id;
  directory.set(profile(other, "sam@corin.test"), ["analyst"], "sam");
}

/** An MFA-verified session for pat, optionally marked as a password-setup session. */
async function signIn(opts: { passwordSetup?: boolean; aal2?: boolean } = {}) {
  let s = await provider.signInWithPassword("pat@corin.test", OLD);
  if (opts.aal2 ?? true) {
    const [factor] = await provider.listTotpFactors(s);
    s = await provider.verifyTotp(s, factor!.id, totp(SECRET, Date.now()));
  }
  jar.set(SESSION_COOKIE, encodeSession({ ...toStored(s, Math.floor(Date.now() / 1000)), ...(opts.passwordSetup ? { passwordSetup: true as const } : {}) }, sessionSigningKey()));
}

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

async function outcome<T>(p: Promise<T>): Promise<T | { redirect: string }> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof RedirectError) return { redirect: err.to };
    throw err;
  }
}

const savePassword = (password: string, code = totp(SECRET, Date.now())) => outcome(actions.savePasswordAction({}, form({ password, code, account: "pat@corin.test" })));
const saveUsername = (username: string) => outcome(actions.saveUsernameAction({}, form({ username })));
const stored = () => decodeSession(jar.get(SESSION_COOKIE), sessionSigningKey());
const canSignInWith = (password: string) =>
  provider.signInWithPassword("pat@corin.test", password).then(
    () => true,
    () => false,
  );

beforeEach(() => {
  jar.clear();
  setup();
  setRateLimiter(new MemoryRateLimiter());
  logged = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  }
});

afterEach(() => {
  for (const secret of [NEW, OLD]) {
    expect(logged.join("\n")).not.toContain(secret);
    expect(JSON.stringify(audit.events)).not.toContain(secret);
  }
  vi.restoreAllMocks();
  setAuthServices(undefined);
  setRateLimiter(undefined);
});

describe("savePasswordAction", () => {
  it("changes the password with a fresh authenticator code and audits the change", async () => {
    await signIn();
    expect(await savePassword(NEW)).toEqual({ redirect: "/settings/security?saved=password" });
    expect(await canSignInWith(NEW)).toBe(true);
    expect(await canSignInWith(OLD)).toBe(false);
    const row = audit.events.find((e) => e.action === "auth.password_changed");
    expect(row).toMatchObject({ actorId: userId, targetId: userId, detail: { via: "settings" } });
  });

  it("finishes a password-setup session: the mark is cleared so the rest of the site opens", async () => {
    await signIn({ passwordSetup: true });
    expect(stored()?.passwordSetup).toBe(true);
    expect(await savePassword(NEW)).toEqual({ redirect: "/settings/security?saved=password" });
    expect(stored()).not.toBeNull();
    expect(stored()?.passwordSetup).toBeUndefined();
    expect(audit.events.find((e) => e.action === "auth.password_changed")?.detail).toEqual({ via: "email_code" });
  });

  it("after a password-setup session saves a password, the staff pages open", async () => {
    await signIn({ passwordSetup: true });
    await expect(requireStaff("/pipeline")).rejects.toMatchObject({ to: expect.stringMatching(/^\/settings\/security/) });
    expect(await savePassword(NEW)).toEqual({ redirect: "/settings/security?saved=password" });
    const ctx = await requireStaff("/pipeline");
    expect(ctx.principal.userId).toBe(userId);
    expect(ctx.passwordSetup).toBeFalsy();
  });

  it("refuses as unavailable when the username cannot be read, rather than skipping the username rule", async () => {
    await signIn();
    vi.spyOn(directory, "usernameOf").mockRejectedValueOnce(new Error("db down"));
    expect(await savePassword("Pat.Lee-is-my-name")).toEqual({ error: "unavailable" });
    expect(await canSignInWith(OLD)).toBe(true);
  });

  it("stores the password in Unicode NFC, so the same characters typed on another device sign in", async () => {
    await signIn();
    const nfd = "cafe\u0301 ledger canyon 17";
    const nfc = nfd.normalize("NFC");
    expect(nfc).not.toBe(nfd);
    expect(await savePassword(nfd)).toEqual({ redirect: "/settings/security?saved=password" });
    expect(await canSignInWith(nfc)).toBe(true);
  });

  it("refuses a password the policy rejects, in plain English, before checking the code", async () => {
    await signIn();
    const verify = vi.spyOn(provider, "verifyTotp");
    expect(await savePassword("short")).toEqual({ error: "policy", messages: [PASSWORD_PROBLEM_MESSAGES.too_short] });
    expect(await savePassword("Pat.Lee-is-my-name")).toEqual({ error: "policy", messages: [PASSWORD_PROBLEM_MESSAGES.contains_username, PASSWORD_PROBLEM_MESSAGES.contains_email] });
    expect(await savePassword("x".repeat(2000))).toMatchObject({ error: "policy" });
    expect(verify).not.toHaveBeenCalled();
    expect(await canSignInWith(OLD)).toBe(true);
  });

  it("needs a 6-digit code, and the right one", async () => {
    await signIn();
    expect(await savePassword(NEW, "12345")).toEqual({ error: "code" });
    const wrong = totp(SECRET, Date.now()) === "000000" ? "111111" : "000000";
    expect(await savePassword(NEW, wrong)).toEqual({ error: "totp" });
    expect(audit.events.find((e) => e.action === "auth.mfa_failed")?.detail).toEqual({ purpose: "password_change" });
    expect(await canSignInWith(OLD)).toBe(true);
  });

  it("limits wrong codes: the sixth try in 15 minutes is refused", async () => {
    await signIn();
    const wrong = totp(SECRET, Date.now()) === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) expect(await savePassword(NEW, wrong)).toEqual({ error: "totp" });
    expect(await savePassword(NEW)).toEqual({ error: "rate_limited" });
  });

  it("says so when the new password is the current one", async () => {
    await signIn();
    expect(await savePassword(OLD)).toEqual({ error: "same_password" });
  });

  it("refuses signed-out visitors and sessions without MFA", async () => {
    expect(await savePassword(NEW)).toEqual({ error: "signed_out" });
    await signIn({ aal2: false });
    expect(await savePassword(NEW)).toEqual({ error: "mfa" });
    expect(await canSignInWith(OLD)).toBe(true);
  });
});

describe("saveUsernameAction", () => {
  it("saves a valid username in lower case and audits old and new", async () => {
    await signIn();
    expect(await saveUsername("  Pat.L-2 ")).toEqual({ redirect: "/settings/security?saved=username" });
    expect(await directory.usernameOf(userId)).toEqual({ supported: true, username: "pat.l-2" });
    expect(await directory.lookupLogin("pat.l-2")).toMatchObject({ email: "pat@corin.test" });
    expect(audit.events.find((e) => e.action === "auth.username_changed")).toMatchObject({ actorId: userId, detail: { previous: "pat.lee", username: "pat.l-2" } });
  });

  it("works from a password-setup session too", async () => {
    await signIn({ passwordSetup: true });
    expect(await saveUsername("pat")).toEqual({ redirect: "/settings/security?saved=username" });
  });

  it("refuses invalid and taken usernames, keeping what was typed", async () => {
    await signIn();
    expect(await saveUsername("pl")).toEqual({ error: "invalid", username: "pl" });
    expect(await saveUsername("pat lee")).toEqual({ error: "invalid", username: "pat lee" });
    expect(await saveUsername("sam")).toEqual({ error: "taken", username: "sam" });
    expect(await directory.usernameOf(userId)).toEqual({ supported: true, username: "pat.lee" });
  });

  it("an unchanged username is not audited again", async () => {
    await signIn();
    expect(await saveUsername("pat.lee")).toEqual({ redirect: "/settings/security?saved=username" });
    expect(audit.events.some((e) => e.action === "auth.username_changed")).toBe(false);
  });

  it("says usernames are not available before the migration", async () => {
    setup({ usernames: false });
    await signIn();
    expect(await saveUsername("pat.lee")).toEqual({ error: "unsupported", username: "pat.lee" });
  });

  it("refuses signed-out visitors", async () => {
    expect(await saveUsername("pat.lee")).toEqual({ error: "signed_out", username: "pat.lee" });
  });
});
