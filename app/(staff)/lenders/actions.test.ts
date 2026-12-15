// Credit-box server actions against the in-memory demo desks in fake-auth
// mode: a box added from a lender's page (prefilled, back=lender) is saved
// pending review exactly like any other and returns only to that lender's
// Credit boxes section, and approval on the box page still runs every check.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
} satisfies Record<string, Principal>;

let actions: typeof import("./actions");
let demo: typeof import("@/lib/deals/demo");

beforeAll(async () => {
  process.env.AUTH_PROVIDER = "fake";
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  actions = await import("./actions");
  demo = await import("@/lib/deals/demo");
}, 30_000);

beforeEach(() => {
  signedIn.mockReset();
  signedIn.mockResolvedValue(who.broker);
});

afterEach(() => demo.resetDemoDesks());

const BANK = "20000000-0000-4000-8000-000000000001";
const FUND = "20000000-0000-4000-8000-000000000002";
const DSCR = "20000000-0000-4000-8000-000000000003";
const boxes = () => demo.demoDesks()!.lenderStore;
const lenders = () => demo.demoDesks()!.deals;

/** The new-box form as /lenders/boxes/new?lender=<id> renders it: the lender's programs, states and size prefilled. */
const boxForm = (fields: Record<string, string>, programs: string[] = ["SBA_504"]) => {
  const f = new FormData();
  for (const [k, v] of Object.entries({ label: "SBA 504 hotels (test)", states: "CA", minLoan: "1,000,000", maxLoan: "20,000,000", maxLtvPct: "75", ...fields })) f.set(k, v);
  for (const p of programs) f.append("programs", p);
  return f;
};

async function call(fn: () => Promise<never>): Promise<URL> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof Redirect) return new URL(err.url, "http://localhost");
    throw err;
  }
  throw new Error("expected a redirect");
}

describe("saveBoxAction from a lender page (back=lender)", () => {
  it("saves the box pending review and returns to that lender's Credit boxes section", async () => {
    const u = await call(() => actions.saveBoxAction(boxForm({ lenderId: BANK, back: "lender" })));
    expect(`${u.pathname}${u.hash}`).toBe(`/lenders/${BANK}#credit-boxes`);
    expect(u.searchParams.get("notice")).toBe("Saved. The box is waiting for broker review before matching uses it.");
    expect(u.searchParams.get("at")).toBe("credit-boxes");
    const saved = (await boxes().listBoxes({ lenderId: BANK })).find((b) => b.label === "SBA 504 hotels (test)")!;
    expect(saved).toMatchObject({ status: "pending_review", source: "staff", lenderId: BANK, programs: ["SBA_504"], states: ["CA"], reviewedAt: null, reviewedBy: null });
    expect(await boxes().listBoxes({ status: "approved" })).toEqual([]);
  });

  it("goes back to the lender the box was saved under", async () => {
    // The lender picker was changed on the form: the return path follows the saved box, not the page it came from.
    const u = await call(() => actions.saveBoxAction(boxForm({ lenderId: FUND, back: "lender" }, ["PRIVATE_BRIDGE"])));
    expect(u.pathname).toBe(`/lenders/${FUND}`);
    expect(u.host).toBe("localhost");
  });

  it("on a refusal, returns to the prefilled form only for a UUID lender, and never to a URL from the form", async () => {
    const missing = await call(() => actions.saveBoxAction(boxForm({ lenderId: BANK, back: "lender", label: "" })));
    expect(`${missing.pathname}?lender=${missing.searchParams.get("lender")}`).toBe(`/lenders/boxes/new?lender=${BANK}`);
    expect(missing.searchParams.get("error")).toMatch(/label/);
    const evil = await call(() => actions.saveBoxAction(boxForm({ lenderId: "https://evil.example/x", back: "lender" })));
    expect(evil.host).toBe("localhost");
    expect(evil.pathname).toBe("/lenders/boxes/new");
    expect(evil.searchParams.get("lender")).toBeNull();
    expect(evil.searchParams.get("error")).toBe("Panel lender not found");
    const unknown = await call(() => actions.saveBoxAction(boxForm({ lenderId: "20000000-0000-4000-8000-000000000999", back: "lender" })));
    expect(unknown.searchParams.get("error")).toBe("Panel lender not found");
    expect(await boxes().listBoxes()).toEqual([]);
  });

  it("without back=lender, opens the saved box as before", async () => {
    const u = await call(() => actions.saveBoxAction(boxForm({ lenderId: BANK })));
    expect(u.pathname).toMatch(/^\/lenders\/boxes\/[0-9a-f-]{36}$/);
    expect(u.hash).toBe("");
  });

  it("refuses an analyst and saves nothing", async () => {
    signedIn.mockResolvedValue(who.analyst);
    const u = await call(() => actions.saveBoxAction(boxForm({ lenderId: BANK, back: "lender" })));
    expect(u.pathname).toBe("/lenders/boxes/new");
    expect(u.searchParams.get("error")).toMatch(/write access/);
    expect(await boxes().listBoxes()).toEqual([]);
  });

  it("sends an edited approved box back to review, and to its lender's page", async () => {
    await call(() => actions.saveBoxAction(boxForm({ lenderId: BANK, back: "lender" })));
    const box = (await boxes().listBoxes({ lenderId: BANK }))[0]!;
    const approve = new FormData();
    for (const [k, v] of Object.entries({ boxId: box.id, recordVersion: String(box.recordVersion), op: "approve", back: "box" })) approve.set(k, v);
    expect((await call(() => actions.reviewBoxAction(approve))).searchParams.get("notice")).toMatch(/approved\.$/);
    const approved = (await boxes().getBox(box.id))!;
    const u = await call(() => actions.saveBoxAction(boxForm({ boxId: box.id, recordVersion: String(approved.recordVersion), lenderId: BANK, back: "lender", maxLtvPct: "70" })));
    expect(u.pathname).toBe(`/lenders/${BANK}`);
    expect(await boxes().getBox(box.id)).toMatchObject({ status: "pending_review", maxLtvPct: 70, reviewNote: "Terms edited after approval; re-review." });
  });
});

describe("approving a box on its page still runs every check", () => {
  const review = async (boxId: string, extra: Record<string, string> = {}) => {
    const box = (await boxes().getBox(boxId))!;
    const f = new FormData();
    for (const [k, v] of Object.entries({ boxId, recordVersion: String(box.recordVersion), op: "approve", back: "box", ...extra })) f.set(k, v);
    return call(() => actions.reviewBoxAction(f));
  };
  const insert = (over: Record<string, unknown>) =>
    boxes().insertBox(
      {
        label: "Check box",
        programs: ["PRIVATE_BRIDGE"],
        assetClasses: [],
        states: [],
        minLoanCents: null,
        maxLoanCents: null,
        maxLtvPct: null,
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
        brokerCompensationPct: null,
        typicalCloseDays: null,
        franchiseRequirements: null,
        notes: null,
        lenderId: null,
        partnerId: null,
        source: "staff",
        status: "pending_review",
        verifiedAt: null,
        verifiedBy: null,
        reviewedAt: null,
        reviewedBy: null,
        reviewNote: null,
        ...over,
      },
      "test",
      new Date(),
    );

  it("refuses an inactive lender", async () => {
    await lenders().updateLender(DSCR, { programs: ["PRIVATE_BRIDGE"] }, "test", new Date());
    const box = await insert({ lenderId: DSCR });
    const u = await review(box.id);
    expect(u.pathname).toBe(`/lenders/boxes/${box.id}`);
    expect(u.searchParams.get("error")).toBe("Sample DSCR Lender (demo) is inactive on the panel");
    expect((await boxes().getBox(box.id))!.status).toBe("pending_review");
  });

  it("refuses a program the lender's profile does not list", async () => {
    const box = await insert({ lenderId: FUND, programs: ["SBA_504"] });
    const u = await review(box.id);
    expect(u.searchParams.get("error")).toMatch(/^Sample Private Fund \(demo\)'s lending profile does not list SBA_504; update the lender's lending profile first$/);
    expect((await boxes().getBox(box.id))!.status).toBe("pending_review");
  });

  it("refuses an unlinked registration box until it is linked", async () => {
    const box = await insert({ lenderId: null, partnerId: "partner-1", source: "partner_registration" });
    const u = await review(box.id);
    expect(u.searchParams.get("error")).toBe("Link the box to a panel lender before approving it");
    expect((await boxes().getBox(box.id))!).toMatchObject({ status: "pending_review", lenderId: null });
    const linked = await review(box.id, { lenderId: FUND });
    expect(linked.searchParams.get("notice")).toBe("Check box: approved.");
    expect((await boxes().getBox(box.id))!).toMatchObject({ status: "approved", lenderId: FUND, reviewedBy: "staff:broker@corin.test" });
  });
});
