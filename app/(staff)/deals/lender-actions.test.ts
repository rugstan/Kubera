// Lender server actions (lending profile, contact info, contacts, account numbers and the
// reveal) against the in-memory demo desks in fake-auth mode: permissions,
// UUID checks, fixed messages with the forms' field labels, and no account
// number in any URL, form state or log. The detail-page forms (contact info,
// contacts, account numbers) return their state instead of redirecting, so a
// validation error keeps what the user typed.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryAuditSink } from "@/lib/auth/audit";
import type { PiiKeyring } from "@/lib/privacy/crypto";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), refresh: vi.fn(), cacheLife: vi.fn(), cacheTag: vi.fn() }));

class Redirect extends Error {
  constructor(readonly url: string) {
    super(`redirect:${url}`);
  }
}
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirect(url);
  },
  notFound: () => {
    throw new Error("not found");
  },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ getAll: () => [], get: () => undefined, set: () => undefined, delete: () => undefined }),
  headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "203.0.113.9" }),
}));

type Principal = { userId: string; email: string; displayName: string; staffRoles: string[]; profile: { dreLicenseNumber: string | null; dreLicenseType: string | null } };
const signedIn = vi.fn<() => Promise<Principal | null>>();
vi.mock("@/lib/auth/staff", () => ({
  signedInStaff: () => signedIn(),
  primaryStaffRole: (p: Principal) => p.staffRoles[0],
  staffDreLicense: (p: Principal) => p.profile.dreLicenseNumber,
}));

const who = {
  analyst: { userId: "u-analyst", email: "analyst@corin.test", displayName: "Analyst", staffRoles: ["analyst"], profile: { dreLicenseNumber: null, dreLicenseType: null } },
  broker: { userId: "u-broker", email: "broker@corin.test", displayName: "Broker", staffRoles: ["broker"], profile: { dreLicenseNumber: "01234567", dreLicenseType: "broker" } },
  officer: { userId: "u-officer", email: "officer@corin.test", displayName: "Officer", staffRoles: ["broker"], profile: { dreLicenseNumber: "07654321", dreLicenseType: "broker_officer" } },
  admin: { userId: "u-admin", email: "admin@corin.test", displayName: "Admin", staffRoles: ["admin"], profile: { dreLicenseNumber: null, dreLicenseType: null } },
} satisfies Record<string, Principal>;

let actions: typeof import("./actions");
let demo: typeof import("@/lib/deals/demo");
let auth: typeof import("@/lib/auth/server");
let ratelimit: typeof import("@/lib/ratelimit");
let crypto: typeof import("@/lib/privacy/crypto");
let clock = Date.parse("2026-11-10T18:00:00.000Z");

beforeAll(async () => {
  process.env.AUTH_PROVIDER = "fake";
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  actions = await import("./actions");
  demo = await import("@/lib/deals/demo");
  auth = await import("@/lib/auth/server");
  ratelimit = await import("@/lib/ratelimit");
  crypto = await import("@/lib/privacy/crypto");
});

beforeEach(() => {
  signedIn.mockReset();
  signedIn.mockResolvedValue(who.broker);
  clock += 86_400_000; // a fresh rate-limit window per test
  ratelimit.setRateLimiter(new ratelimit.MemoryRateLimiter(() => clock));
  audit().events.length = 0;
});

afterEach(() => {
  demo.resetDemoDesks();
  crypto.setPiiKeyring(undefined);
  ratelimit.setRateLimiter(undefined);
});

const BANK = "20000000-0000-4000-8000-000000000001";
const FUND = "20000000-0000-4000-8000-000000000002";
const ACCOUNT = "30000000-0000-4000-8000-000000000001";
const store = () => demo.demoDesks()!.deals;
const audit = () => auth.authServices()!.audit as MemoryAuditSink;

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

/** Runs an action and returns the redirect target as a URL. */
async function call(fn: () => Promise<never>): Promise<URL> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof Redirect) return new URL(err.url, "http://localhost");
    throw err;
  }
  throw new Error("expected a redirect");
}

const as = (p: Principal) => signedIn.mockResolvedValue(p);

type FormState = import("./actions").DirectoryFormState;
/** Runs a detail-page form action (DirectoryForm): it returns its state and must never redirect. */
async function submit(fn: (prev: FormState, f: FormData) => Promise<FormState>, fields: Record<string, string>): Promise<FormState> {
  const state = await fn({}, form(fields));
  expect(typeof state.at).toBe("number");
  expect(Boolean(state.error) !== Boolean(state.notice)).toBe(true);
  return state;
}

describe("write actions", () => {
  it("refuse an analyst and change nothing", async () => {
    as(who.analyst);
    const before = JSON.stringify({ l: [...store().lenders.values()], c: [...store().lenderContacts.values()], a: [...store().lenderAccounts.values()] });
    const contact = [...store().lenderContacts.values()].find((c) => c.lenderId === BANK)!;
    const urls = [
      await call(() => actions.lenderContactOpAction(form({ lenderId: BANK, contactId: contact.id, recordVersion: "1", op: "mark_left" }))),
      await call(() => actions.deleteLenderAccountAction(form({ lenderId: BANK, accountId: ACCOUNT }))),
    ];
    for (const u of urls) {
      expect(u.pathname).toBe(`/lenders/${BANK}`);
      expect(u.searchParams.get("error")).toMatch(/needs write access/);
    }
    const states = [
      await submit(actions.saveLenderContactInfoAction, { lenderId: BANK, contactInfoVersion: "1", mainPhone: "(310) 555-0142" }),
      await submit(actions.addLenderContactAction, { lenderId: BANK, fullName: "Riley Chen" }),
      await submit(actions.addLenderAccountAction, { lenderId: BANK, kind: "broker_id", accountNumber: "BRK-12345678" }),
      await submit(actions.updateLenderAccountAction, { lenderId: BANK, accountId: ACCOUNT, recordVersion: "1", label: "Changed" }),
    ];
    for (const st of states) expect(st.error).toMatch(/needs write access/);
    expect(JSON.stringify({ l: [...store().lenders.values()], c: [...store().lenderContacts.values()], a: [...store().lenderAccounts.values()] })).toBe(before);
  });
});

describe("revealLenderAccountAction", () => {
  const reveal = (fields: Record<string, string> = { lenderId: BANK, accountId: ACCOUNT }) => actions.revealLenderAccountAction({}, form(fields));

  it("refuses a broker who is not the designated officer and audits the denial", async () => {
    as(who.broker);
    const r = await reveal();
    expect(r).toEqual({ error: "Only an administrator or the designated officer can reveal account numbers." });
    expect(audit().events).toHaveLength(1);
    expect(audit().events[0]).toMatchObject({ action: "lender.account_reveal_denied", actorId: "u-broker", targetId: ACCOUNT, detail: { reason: "permission" } });
  });

  it("reveals to an admin and to the designated officer after recording the reveal", async () => {
    for (const p of [who.admin, who.officer]) {
      as(p);
      audit().events.length = 0;
      const r = await reveal();
      expect(r.value).toBe("DEMO-BRK-48210937");
      expect(r.label).toBe("Broker ID");
      expect(typeof r.nonce).toBe("number");
      expect(audit().events).toHaveLength(1);
      expect(audit().events[0]).toMatchObject({ action: "lender.account_reveal", actorId: p.userId, targetType: "lender_account", targetId: ACCOUNT, userAgent: "vitest", detail: { lenderId: BANK, kind: "broker_id" } });
      expect(audit().events[0]!.ipHash).toMatch(/^[0-9a-f]+$/);
      expect(JSON.stringify(audit().events)).not.toContain("48210937");
    }
  });

  it("finds nothing for a non-UUID id or an account under another lender", async () => {
    as(who.admin);
    for (const fields of [{ lenderId: "bank", accountId: ACCOUNT }, { lenderId: BANK, accountId: "1" }, { lenderId: FUND, accountId: ACCOUNT }]) {
      const r = await reveal(fields);
      expect(r).toEqual({ error: "Account number not found." });
    }
  });

  it("stops the 11th reveal within 10 minutes", async () => {
    as(who.admin);
    for (let i = 0; i < 10; i++) expect((await reveal()).value).toBe("DEMO-BRK-48210937");
    expect(await reveal()).toEqual({ error: "Too many reveals. Wait a few minutes and try again." });
  });

  it("reveals nothing when the audit trail fails", async () => {
    as(who.admin);
    audit().failNext = true;
    expect(await reveal()).toEqual({ error: "The audit trail is unavailable, so nothing was revealed. Try again." });
  });

  it("asks a signed-out user to sign in", async () => {
    signedIn.mockResolvedValue(null);
    expect(await reveal()).toEqual({ error: "Sign in again to reveal account numbers." });
  });
});

describe("account numbers", () => {
  it("cannot be saved without a key, while contacts still save", async () => {
    as(who.broker);
    (demo.demoDesks()! as { keyring: PiiKeyring | null }).keyring = null;
    crypto.setPiiKeyring(null);
    const before = store().lenderAccounts.size;
    const u = await submit(actions.addLenderAccountAction, { lenderId: BANK, kind: "client_account", label: "Servicing account", accountNumber: "SVC-0099887766" });
    expect(u.error).toBe("Account numbers cannot be saved: encryption (PII_ENCRYPTION_KEY) is not configured on this server. Contacts and contact info still save.");
    expect(store().lenderAccounts.size).toBe(before);
    const c = await submit(actions.addLenderContactAction, { lenderId: BANK, fullName: "Riley Chen (demo)", email: "riley@bank.example" });
    expect(c.notice).toBe("Contact added.");
  });

  it("refuse an account number typed into the label, storing nothing and echoing nothing", async () => {
    as(who.broker);
    const before = JSON.stringify([...store().lenderAccounts.values()]);
    for (const label of ["Acct 000123456789", "SSN 123-45-6789", "Card 4111 1111 1111 1111", "pw: Summer2026!"]) {
      const u = await submit(actions.addLenderAccountAction, { lenderId: BANK, kind: "other", label, accountNumber: "CORIN-1" });
      expect(u.error, label).toBe("Label: Put the number itself in Account number: a label cannot hold an account, card or Social Security number or a password.");
      // `at` is the response timestamp in ms; its digits can contain "4111" or "6789" by chance.
      const { at: _at, ...echoed } = u as typeof u & { at?: number };
      expect(JSON.stringify(echoed)).not.toMatch(/000123456789|6789|4111|Summer/);
    }
    const u = await submit(actions.updateLenderAccountAction, { lenderId: BANK, accountId: ACCOUNT, recordVersion: "1", label: "Acct 000123456789" });
    expect(u.error).toMatch(/^Label: .*a label cannot hold/);
    expect(JSON.stringify([...store().lenderAccounts.values()])).toBe(before);
    expect((await store().listLenderAccounts(BANK)).map((a) => a.label)).not.toContain("Acct 000123456789");
  });

  it("never put the number in the redirect URL or a log, and store it sealed", async () => {
    as(who.broker);
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    try {
      const u = await submit(actions.addLenderAccountAction, { lenderId: BANK, kind: "client_account", label: "Servicing account", accountNumber: "SVC-0099887766" });
      expect(u.notice).toBe("Account number saved.");
      expect(JSON.stringify(u)).not.toContain("0099887766");
      expect(JSON.stringify(u)).not.toContain("SVC");
      const bad = await submit(actions.addLenderAccountAction, { lenderId: BANK, kind: "broker_id", label: "Second", accountNumber: "123-45-6789" });
      expect(bad.error).toBe("Account number: This looks like a card number or SSN; Corin does not store those");
      expect(JSON.stringify(bad)).not.toContain("6789");
      for (const s of spies) for (const args of s.mock.calls) expect(JSON.stringify(args)).not.toMatch(/0099887766|SVC-/);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    const saved = [...store().lenderAccounts.values()].find((a) => a.label === "Servicing account")!;
    expect(crypto.isEncrypted(saved.numberEnc)).toBe(true);
    expect(saved.numberLast4).toBe("7766");
  });
});

describe("contacts", () => {
  it("refuse a password in the notes with the fixed message and keep the value out of the URL", async () => {
    as(who.broker);
    const u = await submit(actions.addLenderContactAction, { lenderId: BANK, fullName: "Riley Chen", notes: "password: x" });
    expect(u.error).toBe("Notes: remove account numbers, passwords and bank details. Put lender account numbers under Account numbers; keep passwords in the password manager.");
    const v = await submit(actions.addLenderContactAction, { lenderId: BANK, fullName: "Riley Chen", notes: "portal password: hunter2" });
    expect(JSON.stringify(v)).not.toContain("hunter2");
  });

  it("refuse making another lender's contact primary", async () => {
    as(who.broker);
    const fundContact = [...store().lenderContacts.values()].find((c) => c.lenderId === FUND)!;
    const before = JSON.stringify([...store().lenderContacts.values()]);
    const u = await call(() => actions.lenderContactOpAction(form({ lenderId: BANK, contactId: fundContact.id, recordVersion: String(fundContact.recordVersion), op: "make_primary" })));
    expect(u.searchParams.get("error")).toBeTruthy();
    expect(JSON.stringify([...store().lenderContacts.values()])).toBe(before);
    expect((await store().getLender(BANK))!.contactEmail).toBe("lending@bank.example");
    expect((await store().getLender(FUND))!.contactEmail).toBe("deals@fund.example");
  });

  it("refuse a stale record version", async () => {
    as(who.broker);
    const c = [...store().lenderContacts.values()].find((x) => x.lenderId === BANK && x.isPrimary)!;
    const u = await submit(actions.updateLenderContactAction, { lenderId: BANK, contactId: c.id, recordVersion: String(c.recordVersion + 3), fullName: "Changed", email: c.email ?? "" });
    expect(u.error).toMatch(/modified concurrently; reload/);
    expect(store().lenderContacts.get(c.id)!.fullName).toBe(c.fullName);
  });

  it("save the contact info, then the contact op notices are fixed strings", async () => {
    as(who.broker);
    const bad = await submit(actions.saveLenderContactInfoAction, { lenderId: BANK, contactInfoVersion: "1", mainPhone: "call me", websiteUrl: "http://bank.example" });
    expect(bad.error).toBe("Main phone: Enter a phone number like (310) 555-0100 or +44 20 7946 0000; put an extension in Ext.; Website: Enter a full https:// address with no username, password or port");
    expect(bad.error).not.toMatch(/mainPhone|websiteUrl|call me/);
    expect((await store().getLender(BANK))!.contactInfoVersion).toBe(1);
    const u = await submit(actions.saveLenderContactInfoAction, { lenderId: BANK, contactInfoVersion: "1", mainPhone: "(310) 555-0142", websiteUrl: "https://bank.example/lending", submissionEmail: "submissions@bank.example" });
    expect(u.notice).toBe("Contact info saved.");
    expect((await store().getLender(BANK))!).toMatchObject({ mainPhone: "+13105550142", websiteUrl: "https://bank.example/lending", contactInfoVersion: 2 });
    const underwriter = [...store().lenderContacts.values()].find((c) => c.lenderId === BANK && !c.isPrimary)!;
    const p = await call(() => actions.lenderContactOpAction(form({ lenderId: BANK, contactId: underwriter.id, recordVersion: "1", op: "make_primary" })));
    expect(p.searchParams.get("notice")).toBe("Primary contact set.");
    expect((await store().getLender(BANK))!.contactEmail).toBe("underwriting@bank.example");
    const bogus = await call(() => actions.lenderContactOpAction(form({ lenderId: BANK, contactId: underwriter.id, recordVersion: "2", op: "promote" })));
    expect(bogus.searchParams.get("error")).toBe("Unknown contact action");
  });
});

describe("lenderAction", () => {
  it("accepts only verify and toggle, and only UUID lender ids", async () => {
    as(who.broker);
    const u = await call(() => actions.lenderAction(form({ lenderId: BANK, op: "bogus" })));
    expect(u.searchParams.get("error")).toBe("Unknown lender action");
    expect((await store().getLender(BANK))!.active).toBe(true);
    const missing = await call(() => actions.lenderAction(form({ lenderId: BANK, op: "" })));
    expect(missing.searchParams.get("error")).toBe("Unknown lender action");
    const bad = await call(() => actions.lenderAction(form({ lenderId: "not-a-uuid", op: "toggle" })));
    expect(bad.pathname).toBe("/lenders");
    expect(bad.searchParams.get("error")).toBeTruthy();
    const back = await call(() => actions.lenderAction(form({ lenderId: BANK, op: "verify", back: "detail" })));
    expect(back.pathname).toBe(`/lenders/${BANK}`);
    expect(back.searchParams.get("notice")).toBe("Verification date updated.");
  });
});

describe("saveLenderAction", () => {
  const lenderForm = (extra: Record<string, string>) => {
    const f = form({ name: "Harbor Bridge Capital", category: "CFL_LICENSEE", feeSplitKind: "none", ...extra });
    f.append("programs", "PRIVATE_BRIDGE");
    return f;
  };

  it("adds the lender with its primary contact and lands on the new lender's page", async () => {
    as(who.broker);
    const u = await call(() => actions.saveLenderAction(lenderForm({ contactName: "Jordan Park", contactEmail: "Jordan@Harbor.example" })));
    expect(u.pathname).toMatch(/^\/lenders\/[0-9a-f-]{36}$/);
    expect(u.searchParams.get("notice")).toMatch(/^Lender added\./);
    const l = (await store().getLender(u.pathname.split("/").pop()!))!;
    expect(l).toMatchObject({ primaryContactName: "Jordan Park", contactEmail: "jordan@harbor.example", contactName: "Jordan Park", submissionEmail: null });
  });

  it("refuses a name another lender already has, trimmed and in any case, and adds nothing", async () => {
    as(who.broker);
    const count = store().lenders.size;
    const u = await call(() => actions.saveLenderAction(lenderForm({ name: "  example community BANK (demo) " })));
    expect(u.pathname).toBe("/lenders/new");
    expect(u.searchParams.get("error")).toBe("Name: another lender is already called “Example Community Bank (demo)”. Use a different name, or edit that lender instead.");
    expect(store().lenders.size).toBe(count);
  });

  it("files an email without a name as the submission inbox, and validates before inserting", async () => {
    as(who.broker);
    const u = await call(() => actions.saveLenderAction(lenderForm({ contactEmail: "deals@harbor.example" })));
    const l = (await store().getLender(u.pathname.split("/").pop()!))!;
    expect(l).toMatchObject({ submissionEmail: "deals@harbor.example", primaryContactId: null, contactEmail: "deals@harbor.example" });
    const count = store().lenders.size;
    const bad = await call(() => actions.saveLenderAction(lenderForm({ contactName: "Jordan Park", contactEmail: "not an email" })));
    expect(bad.pathname).toBe("/lenders/new");
    expect(bad.searchParams.get("error")).toMatch(/email/i);
    expect(store().lenders.size).toBe(count);
  });
});

describe("loan types", () => {
  const lenderForm = (extra: Record<string, string>, loanTypes: string[] = [], programs: string[] = ["PRIVATE_BRIDGE", "HARD_MONEY"]) => {
    const f = form({ name: "Harbor Bridge Capital", category: "CFL_LICENSEE", feeSplitKind: "none", ...extra });
    for (const p of programs) f.append("programs", p);
    for (const t of loanTypes) f.append("loanTypes", t);
    return f;
  };
  const typesForm = (fields: Record<string, string>, loanTypes: string[] = []) => {
    const f = form(fields);
    for (const t of loanTypes) f.append("loanTypes", t);
    return f;
  };

  it("fills in the loan types of a new lender when none are ticked", async () => {
    as(who.broker);
    const u = await call(() => actions.saveLenderAction(lenderForm({ appetiteNotes: "DSCR rental take-outs" })));
    expect(u.searchParams.get("notice")).toContain("filled in from its programs and notes");
    expect((await store().getLender(u.pathname.split("/").pop()!))!.loanTypes).toEqual(["bridge", "private_money", "dscr"]);
  });

  it("stores ticked loan types, and refuses unknown ones without inserting", async () => {
    as(who.broker);
    const u = await call(() => actions.saveLenderAction(lenderForm({}, ["hotel"])));
    expect(u.searchParams.get("notice")).toBe("Lender added. Next: add its credit box, then contact info, contacts and account numbers below.");
    expect((await store().getLender(u.pathname.split("/").pop()!))!.loanTypes).toEqual(["hotel"]);
    const count = store().lenders.size;
    const bad = await call(() => actions.saveLenderAction(lenderForm({}, ["bogus"])));
    expect(bad.pathname).toBe("/lenders/new");
    expect(bad.searchParams.get("error")).toMatch(/^Loan types: /);
    expect(store().lenders.size).toBe(count);
  });

  it("saves, refuses stale and unknown edits, and applies the suggestions", async () => {
    const was = (await store().getLender(FUND))!.loanTypes.join(",");
    as(who.analyst);
    const denied = await call(() => actions.saveLenderLoanTypesAction(typesForm({ lenderId: FUND, op: "save", loanTypesWas: was }, ["dscr"])));
    expect(denied.searchParams.get("error")).toMatch(/write access/);
    expect((await store().getLender(FUND))!.loanTypes.join(",")).toBe(was);

    as(who.broker);
    const saved = await call(() => actions.saveLenderLoanTypesAction(typesForm({ lenderId: FUND, op: "save", loanTypesWas: was }, ["dscr", "bridge"])));
    expect(saved.pathname).toBe(`/lenders/${FUND}`);
    expect(saved.searchParams.get("notice")).toBe("Loan types saved.");
    expect((await store().getLender(FUND))!.loanTypes).toEqual(["bridge", "dscr"]);

    const stale = await call(() => actions.saveLenderLoanTypesAction(typesForm({ lenderId: FUND, op: "save", loanTypesWas: was }, ["hotel"])));
    expect(stale.searchParams.get("error")).toMatch(/modified concurrently; reload/);

    await store().updateLender(BANK, { loanTypes: ["hotel"] }, "x", new Date());
    const suggest = await call(() => actions.saveLenderLoanTypesAction(typesForm({ lenderId: BANK, op: "suggest", loanTypesWas: "hotel" })));
    expect(suggest.searchParams.get("notice")).toBe("Loan types set from the suggestions.");
    expect((await store().getLender(BANK))!.loanTypes).toEqual(["construction", "sba", "hud_fha", "agency", "bank"]);

    const unknown = await call(() => actions.saveLenderLoanTypesAction(typesForm({ lenderId: BANK, op: "delete", loanTypesWas: "" })));
    expect(unknown.searchParams.get("error")).toBe("Unknown loan type action");
    const badId = await call(() => actions.saveLenderLoanTypesAction(typesForm({ lenderId: "bank", op: "save", loanTypesWas: "" })));
    expect(badId.searchParams.get("error")).toBeTruthy();
  });

  it("returns a row action to the same filtered view, whitelisting the query", async () => {
    as(who.broker);
    const u = await call(() => actions.lenderAction(form({ lenderId: BANK, op: "verify", listQuery: "type=dscr&type=nope&evil=https://x.example&sort=added" })));
    expect(`${u.pathname}${u.search}`).toMatch(/^\/lenders\?type=dscr&sort=added&notice=/);
    expect(u.href).not.toContain("evil");
    expect(u.href).not.toContain("x.example");
    const back = await call(() => actions.lenderAction(form({ lenderId: BANK, op: "verify", back: "detail", listQuery: "type=dscr" })));
    expect(`${back.pathname}`).toBe(`/lenders/${BANK}`);
    const abs = await call(() => actions.lenderAction(form({ lenderId: BANK, op: "verify", listQuery: "//evil.example/x" })));
    expect(abs.pathname).toBe("/lenders");
    expect(abs.host).toBe("localhost");
  });
});

describe("saveLenderProfileAction", () => {
  const DSCR = "20000000-0000-4000-8000-000000000003";
  /** The profile form as the lender page renders it (FUND, Sample Private Fund, unless another id is given), with `over` typed on top. */
  const profileForm = async (over: Record<string, string> = {}, programs: string[] = ["PRIVATE_BRIDGE", "HARD_MONEY"], lenderId = FUND) => {
    const l = (await store().getLender(lenderId))!;
    const f = form({
      lenderId,
      updatedAt: l.updatedAt,
      name: l.name,
      category: l.category,
      categoryEvidenceRef: l.categoryEvidenceRef ?? "",
      minLoan: "250,000",
      maxLoan: "25,000,000",
      states: "",
      assetTypes: "",
      appetiteNotes: "",
      feeSplitKind: "none",
      feeSplitValue: "",
      feeAgreementRef: "",
      ...over,
    });
    for (const p of programs) f.append("programs", p);
    return f;
  };
  const save = async (f: FormData) => {
    const state = await actions.saveLenderProfileAction({}, f);
    expect(typeof state.at).toBe("number");
    return state;
  };

  it("lets a broker set category, evidence, programs, size, states and fee split, leaving loan types and contact info alone", async () => {
    as(who.broker);
    const before = (await store().getLender(FUND))!;
    const f = await profileForm({ category: "CFL_LICENSEE", categoryEvidenceRef: "CFL 60DBO-12345", minLoan: "500,000", maxLoan: "30,000,000", states: "ca, nv", assetTypes: "multifamily, hotel", feeSplitKind: "percent_of_loan", feeSplitValue: "0.5", feeAgreementRef: "vault://agreements/fund.pdf", brokerFriendly: "on" }, ["PRIVATE_BRIDGE", "CONSTRUCTION"]);
    const st = await save(f);
    expect(st).toMatchObject({ notice: "Lending profile saved." });
    const after = (await store().getLender(FUND))!;
    expect(after).toMatchObject({
      category: "CFL_LICENSEE",
      categoryEvidenceRef: "CFL 60DBO-12345",
      programs: ["PRIVATE_BRIDGE", "CONSTRUCTION"],
      minLoanCents: 50_000_000,
      maxLoanCents: 3_000_000_000,
      states: ["CA", "NV"],
      assetTypes: ["multifamily", "hotel"],
      feeSplitKind: "percent_of_loan",
      feeSplitValue: 0.5,
      feeAgreementRef: "vault://agreements/fund.pdf",
      brokerFriendly: true,
      updatedBy: "staff:broker@corin.test",
    });
    expect(after.updatedAt).not.toBe(before.updatedAt);
    // Not part of this form: loan types, active, verification, contact info.
    expect(after).toMatchObject({ loanTypes: before.loanTypes, active: before.active, verifiedAt: before.verifiedAt, websiteUrl: before.websiteUrl, contactInfoVersion: before.contactInfoVersion });
  });

  it("marks the appetite verified today only when asked", async () => {
    as(who.broker);
    const st = await save(await profileForm({ verifiedNow: "on" }));
    expect(st.notice).toBe("Lending profile saved and marked verified today.");
    const l = (await store().getLender(FUND))!;
    expect(Date.now() - Date.parse(l.verifiedAt!)).toBeLessThan(60_000);
    expect(l.verifiedBy).toBe("staff:broker@corin.test");
  });

  it("refuses an analyst and changes nothing", async () => {
    as(who.analyst);
    const before = JSON.stringify(await store().getLender(FUND));
    const st = await save(await profileForm({ name: "Renamed Fund" }));
    expect(st.error).toMatch(/needs write access/);
    expect(JSON.stringify(await store().getLender(FUND))).toBe(before);
  });

  it("refuses a stale form: someone changed the lender after the page was rendered", async () => {
    as(who.broker);
    const f = await profileForm({ appetiteNotes: "Mine" });
    await store().updateLender(FUND, { appetiteNotes: "Theirs" }, "staff:other@corin.test", new Date(Date.now() + 5_000));
    const st = await save(f);
    expect(st.error).toBe("Someone else changed this lender. Reload and try again.");
    expect((await store().getLender(FUND))!.appetiteNotes).toBe("Theirs");
    // No updatedAt at all is refused the same way.
    f.set("updatedAt", "");
    expect((await save(f)).error).toBe("Someone else changed this lender. Reload and try again.");
  });

  it("names refused fields by their labels and saves nothing", async () => {
    as(who.broker);
    const before = JSON.stringify(await store().getLender(FUND));
    expect((await save(await profileForm({}, ["PRIVATE_BRIDGE", "BOGUS"]))).error).toMatch(/^Programs: /);
    expect((await save(await profileForm({ minLoan: "9,000,000", maxLoan: "1,000,000" }))).error).toBe("Maximum loan: Maximum loan is below the minimum");
    expect((await save(await profileForm({ feeSplitKind: "percent_of_lender_fee", feeSplitValue: "50" }))).error).toBe("Fee / correspondent agreement ref: A fee split needs the signed fee / correspondent agreement on file");
    expect((await save(await profileForm({ minLoan: "two million" }))).error).toBe("Minimum loan: enter a dollar amount, for example 2,500,000");
    expect((await save(await profileForm({ category: "BANKISH" }))).error).toMatch(/^Lender category: /);
    expect(JSON.stringify(await store().getLender(FUND))).toBe(before);
  });

  it("saves a lender loaded with no deal program (as some directory lenders were), keeping its programs empty", async () => {
    as(who.broker);
    expect((await store().getLender(DSCR))!.programs).toEqual([]);
    const st = await save(await profileForm({ category: "CFL_LICENSEE", categoryEvidenceRef: "CFL 60DBO-99999", minLoan: "100,000", maxLoan: "3,000,000" }, [], DSCR));
    expect(st).toMatchObject({ notice: "Lending profile saved." });
    expect(await store().getLender(DSCR)).toMatchObject({ programs: [], category: "CFL_LICENSEE", categoryEvidenceRef: "CFL 60DBO-99999" });
    // Adding a lender still needs a program.
    const f = form({ name: "No Program Capital", category: "CFL_LICENSEE", feeSplitKind: "none" });
    const add = await call(() => actions.saveLenderAction(f));
    expect(add.pathname).toBe("/lenders/new");
    expect(add.searchParams.get("error")).toBe("Programs: Pick at least one program");
  });

  it("refuses a rename to another lender's name (trimmed, any case), and lets a lender re-case its own", async () => {
    as(who.broker);
    const bankBefore = JSON.stringify(await store().getLender(BANK));
    const clash = await save(await profileForm({ name: "  sample PRIVATE fund (demo) " }, ["SBA_504"], BANK));
    expect(clash.error).toBe("Name: another lender is already called “Sample Private Fund (demo)”. Use a different name, or edit that lender instead.");
    expect(JSON.stringify(await store().getLender(BANK))).toBe(bankBefore);
    expect((await save(await profileForm({ name: "SAMPLE Private Fund (demo)" }))).notice).toBe("Lending profile saved.");
    expect((await store().getLender(FUND))!.name).toBe("SAMPLE Private Fund (demo)");
    expect((await save(await profileForm({ name: "Sample Private Fund II (demo)" }))).notice).toBe("Lending profile saved.");
  });

  it("refuses an id that is not a UUID or not a lender", async () => {
    as(who.broker);
    const f = await profileForm();
    f.set("lenderId", "fund");
    expect((await save(f)).error).toBe("Not found");
    f.set("lenderId", "20000000-0000-4000-8000-000000000999");
    expect((await save(f)).error).toBe("Lender not found");
  });
});

describe("saveLenderAction from a /partners registration (fromBox)", () => {
  const PARTNER = "40000000-0000-4000-8000-000000000001";
  const boxes = () => demo.demoDesks()!.lenderStore;
  const registrationBox = (over: Record<string, unknown> = {}) =>
    boxes().insertBox(
      {
        label: "Harbor Bridge Capital · Debt fund (registration)",
        programs: ["PRIVATE_BRIDGE"],
        assetClasses: [],
        states: ["CA"],
        minLoanCents: 50_000_000,
        maxLoanCents: 2_000_000_000,
        maxLtvPct: 70,
        maxLtcPct: null,
        minDscr: null,
        minDebtYieldPct: null,
        lienPositions: ["first"],
        recourse: null,
        maxTermMonths: null,
        maxAmortizationMonths: null,
        maxIoMonths: null,
        rateMinPct: null,
        rateMaxPct: null,
        originationFeePct: null,
        brokerCompensationPct: 1,
        typicalCloseDays: null,
        franchiseRequirements: null,
        notes: "Imported from the /partners registration.",
        lenderId: null,
        partnerId: PARTNER,
        source: "partner_registration",
        status: "pending_review",
        verifiedAt: null,
        verifiedBy: null,
        reviewedAt: null,
        reviewedBy: null,
        reviewNote: null,
        ...over,
      },
      "import",
      new Date(),
    );
  const fromForm = (fromBox: string) => {
    const f = form({ name: "Harbor Bridge Capital", category: "CFL_LICENSEE", feeSplitKind: "none", states: "CA", minLoan: "500,000", maxLoan: "20,000,000", fromBox });
    f.append("programs", "PRIVATE_BRIDGE");
    return f;
  };

  it("creates the lender with the registration's partner id and links its box, which stays pending review", async () => {
    as(who.broker);
    const box = await registrationBox();
    const u = await call(() => actions.saveLenderAction(fromForm(box.id)));
    const id = u.pathname.split("/").pop()!;
    expect(u.pathname).toBe(`/lenders/${id}`);
    expect(u.searchParams.get("notice")).toBe("Lender added from the /partners registration. Its credit box is linked below and waits for broker review.");
    expect(await store().getLender(id)).toMatchObject({ name: "Harbor Bridge Capital", partnerId: PARTNER });
    const linked = (await boxes().getBox(box.id))!;
    expect(linked).toMatchObject({ lenderId: id, status: "pending_review", reviewedAt: null, maxLtvPct: 70, notes: "Imported from the /partners registration.", recordVersion: 2 });
  });

  it("refuses a box that is already linked or is not a registration, and adds nothing", async () => {
    as(who.broker);
    const count = store().lenders.size;
    const linked = await registrationBox({ lenderId: BANK, partnerId: "40000000-0000-4000-8000-000000000002" });
    const taken = await call(() => actions.saveLenderAction(fromForm(linked.id)));
    expect(`${taken.pathname}?fromBox=${taken.searchParams.get("fromBox")}`).toBe(`/lenders/new?fromBox=${linked.id}`);
    expect(taken.searchParams.get("error")).toBe("That registration's credit box is already linked to a lender");
    const staffBox = await registrationBox({ lenderId: BANK, partnerId: null, source: "staff" });
    expect((await call(() => actions.saveLenderAction(fromForm(staffBox.id)))).searchParams.get("error")).toBe("Registration box not found");
    const bogus = await call(() => actions.saveLenderAction(fromForm("https://evil.example/")));
    expect(bogus.pathname).toBe("/lenders/new");
    expect(bogus.searchParams.get("fromBox")).toBeNull();
    expect(bogus.searchParams.get("error")).toBe("Registration box not found");
    expect(store().lenders.size).toBe(count);
  });
});
