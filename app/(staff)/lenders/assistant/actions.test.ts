// The lender assistant's server action against the in-memory demo desks in
// fake-auth mode, with a fake model gateway: AI available, unavailable,
// refused and rate-limited, plus updates that re-run only the matcher.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RateLimiter } from "@/lib/ratelimit";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), refresh: vi.fn(), cacheLife: vi.fn(), cacheTag: vi.fn() }));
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

const analyst: Principal = { userId: "u-analyst", email: "analyst@corin.test", displayName: "Analyst", staffRoles: ["analyst"], profile: { dreLicenseNumber: null, dreLicenseType: null } };

let actions: typeof import("./actions");
let demo: typeof import("@/lib/deals/demo");
let gw: typeof import("@/lib/ai/gateway");
let fake: typeof import("@/lib/ai/gateway/fake");
let rl: typeof import("@/lib/ratelimit");
let view: typeof import("@/lib/agents/lenders/assistant-view");
let tracer: typeof import("@/lib/langfuse");
let settings: typeof import("@/lib/ai/model-settings");

beforeAll(async () => {
  process.env.AUTH_PROVIDER = "fake";
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  actions = await import("./actions");
  demo = await import("@/lib/deals/demo");
  gw = await import("@/lib/ai/gateway");
  fake = await import("@/lib/ai/gateway/fake");
  rl = await import("@/lib/ratelimit");
  view = await import("@/lib/agents/lenders/assistant-view");
  tracer = await import("@/lib/langfuse");
  settings = await import("@/lib/ai/model-settings");
}, 30_000);

const BANK = "20000000-0000-4000-8000-000000000001";
const FUND = "20000000-0000-4000-8000-000000000002";
const BRIEF = "$4.2M bridge on a 60-unit multifamily in Phoenix, 70% LTV, 1.25 DSCR, needs to close in 30 days, non-recourse";
const NOW = new Date("2026-12-01T17:00:00.000Z");

const AI_ANSWER = {
  program: "PRIVATE_BRIDGE",
  loanAmount: 4_200_000,
  propertyValue: null,
  totalCost: null,
  propertyState: "AZ",
  assetClass: "MULTIFAMILY",
  ltvPct: 70,
  ltcPct: null,
  dscr: 1.25,
  debtYieldPct: 8.5,
  lienPosition: null,
  requiresNonRecourse: true,
  targetCloseDays: 30,
  missing: ["Should Sample Private Fund see it first?", "lienPosition", "targetCloseDays"],
};

let limiterKeys: string[] = [];
function limiter(allow: boolean): RateLimiter {
  return {
    async limit(key, rule) {
      limiterKeys.push(key);
      return { success: allow, limit: rule.limit, remaining: allow ? rule.limit - 1 : 0, reset: Date.now() + rule.windowMs };
    },
  };
}

function useGateway(reply: Record<string, unknown> | null, extra: Record<string, unknown> = {}, configured = true) {
  const anthropic = new fake.FakeModelProvider("anthropic", () => ({ text: reply ? JSON.stringify(reply) : "", ...extra }), configured);
  gw.setModelGateway(gw.createGateway({ providers: { anthropic }, tracer: new tracer.MemoryTracer() }));
  return anthropic;
}

async function seedBoxes() {
  const store = demo.demoDesks()!.lenderStore;
  const base = {
    partnerId: null,
    source: "staff" as const,
    status: "approved" as const,
    assetClasses: [],
    maxLtcPct: null,
    minDebtYieldPct: null,
    lienPositions: ["first" as const],
    maxTermMonths: null,
    maxAmortizationMonths: null,
    maxIoMonths: null,
    rateMinPct: null,
    rateMaxPct: null,
    originationFeePct: null,
    brokerCompensationPct: null,
    franchiseRequirements: null,
    notes: null,
    verifiedAt: NOW.toISOString(),
    verifiedBy: "staff:broker@corin.test",
    reviewedAt: NOW.toISOString(),
    reviewedBy: "staff:broker@corin.test",
    reviewNote: null,
  };
  await store.insertBox({ ...base, lenderId: FUND, label: "Fund bridge desk", programs: ["PRIVATE_BRIDGE"], states: [], minLoanCents: 100_000_000, maxLoanCents: 2_500_000_000, maxLtvPct: 75, minDscr: 1.2, recourse: "non_recourse", typicalCloseDays: 30 }, "test", NOW);
  await store.insertBox({ ...base, lenderId: BANK, label: "Bank bridge (CA only)", programs: ["PRIVATE_BRIDGE"], states: ["CA"], minLoanCents: 100_000_000, maxLoanCents: 2_500_000_000, maxLtvPct: 80, minDscr: 1.1, recourse: "full", typicalCloseDays: 45 }, "test", NOW);
}

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const read = (description: string, prev = view.INITIAL_ASSISTANT_STATE) => actions.lenderAssistantAction(prev, form({ intent: "read", description }));

beforeEach(async () => {
  signedIn.mockReset();
  signedIn.mockResolvedValue(analyst);
  limiterKeys = [];
  rl.setRateLimiter(limiter(true));
  settings.setTaskModelSource(async () => null);
  await seedBoxes();
});

afterEach(() => {
  demo.resetDemoDesks();
  gw.setModelGateway(undefined);
  rl.setRateLimiter(undefined);
  settings.setTaskModelSource(undefined);
});

describe("lenderAssistantAction", () => {
  it("refuses a malformed previous state with the sign-in message, not an error", async () => {
    signedIn.mockResolvedValue(null);
    const s = await actions.lenderAssistantAction(null as unknown as typeof view.INITIAL_ASSISTANT_STATE, form({ intent: "read", description: BRIEF }));
    expect(s).toMatchObject({ seq: 1, error: expect.stringMatching(/Sign in/), result: null });
    signedIn.mockResolvedValue(analyst);
    useGateway(null, {}, false);
    const ok = await actions.lenderAssistantAction(null as unknown as typeof view.INITIAL_ASSISTANT_STATE, form({ intent: "read", description: BRIEF }));
    expect(ok).toMatchObject({ seq: 1, readSeq: 1, error: null });
  });

  it("moves readSeq only on a read, so an update leaves unsaved text in the description box", async () => {
    useGateway(null, {}, false);
    const first = await read(BRIEF);
    expect([first.seq, first.readSeq]).toEqual([1, 1]);
    const updated = await actions.lenderAssistantAction(first, form({ intent: "update", description: first.description, program: "PRIVATE_BRIDGE" }));
    expect([updated.seq, updated.readSeq]).toEqual([2, 1]);
    const refined = await actions.lenderAssistantAction(updated, form({ intent: "refine", description: first.description, program: "PRIVATE_BRIDGE", followUp: "in Texas" }));
    expect([refined.seq, refined.readSeq]).toEqual([3, 1]);
    const again = await read("$3M bridge in Texas", refined);
    expect([again.seq, again.readSeq]).toEqual([4, 4]);
  });

  it("refuses without a staff session", async () => {
    signedIn.mockResolvedValue(null);
    const s = await read(BRIEF);
    expect(s.error).toMatch(/Sign in/);
    expect(s.result).toBeNull();
  });

  it("with the AI available, merges its read, keeps only field names to ask about and ranks from the credit boxes", async () => {
    const anthropic = useGateway(AI_ANSWER);
    const s = await read(BRIEF);
    expect(s.error).toBeNull();
    expect(s.seq).toBe(1);
    expect(s.result?.aiUsed).toBe(true);
    expect(s.result?.notice).toBeNull();
    expect(s.result?.profile).toMatchObject({ program: "PRIVATE_BRIDGE", propertyState: "AZ", debtYieldPct: 8.5 });
    // Only known field names survive; the page words the questions, so the model's text never reaches it.
    expect(s.result?.askAbout).toEqual(["lienPosition", "targetCloseDays"]);
    expect(JSON.stringify(s)).not.toContain("see it first");
    expect(s.result?.match?.ranked.map((r) => [r.name, r.boxLabel])).toEqual([["Sample Private Fund (demo)", "Fund bridge desk"]]);
    expect(s.result?.match?.ranked[0]?.contact.email).toBe("deals@fund.example");
    expect(s.result?.match?.notAFit.map((n) => n.name)).toEqual(["Example Community Bank (demo)"]);
    expect(anthropic.requests).toHaveLength(1);
    expect(limiterKeys).toEqual(["lenders-assistant:u-analyst"]);
    // The model was never shown the panel.
    expect(JSON.stringify(anthropic.requests[0])).not.toMatch(/Sample Private Fund|Example Community Bank/);
  });

  it("with the AI unavailable, uses the text rules and says so in one line", async () => {
    useGateway(null, {}, false);
    const s = await read(BRIEF);
    expect(s.result?.notice).toBe(view.AI_OFF_NOTICE);
    expect(s.result?.aiUsed).toBe(false);
    expect(s.result?.profile).toMatchObject({ program: "PRIVATE_BRIDGE", loanAmountCents: 420_000_000, propertyState: "AZ", ltvPct: 70, dscr: 1.25 });
    expect(s.result?.match?.ranked.map((r) => r.name)).toEqual(["Sample Private Fund (demo)"]);
    expect(limiterKeys).toEqual([]); // nothing counted while the AI is off
  });

  it("when the model refuses, falls back to the rules and says the AI read did not finish", async () => {
    useGateway(AI_ANSWER, { stopReason: "refusal" });
    const s = await read(BRIEF);
    expect(s.result?.notice).toBe(view.AI_INCOMPLETE_NOTICE);
    expect(s.result?.profile.debtYieldPct).toBeNull();
    expect(s.result?.match?.ranked).toHaveLength(1);
  });

  it("past the rate limit, skips the model with a friendly message", async () => {
    const anthropic = useGateway(AI_ANSWER);
    rl.setRateLimiter(limiter(false));
    const s = await read(BRIEF);
    expect(s.result?.notice).toBe(view.RATE_LIMIT_NOTICE);
    expect(anthropic.requests).toHaveLength(0);
    expect(s.result?.match?.ranked).toHaveLength(1);
  });

  it("masks restricted values before the model, and in what it echoes back", async () => {
    const anthropic = useGateway(AI_ANSWER);
    const s = await read(`${BRIEF}. Guarantor SSN 123-45-6789`);
    expect(s.description).toContain("[REDACTED:ssn]");
    expect(s.description).not.toContain("123-45-6789");
    expect(JSON.stringify(anthropic.requests[0]!.messages)).not.toContain("123-45-6789");
  });

  it("reads an example prompt", async () => {
    useGateway(null, {}, false);
    const s = await actions.lenderAssistantAction(view.INITIAL_ASSISTANT_STATE, form({ intent: "read", description: "", example: view.EXAMPLE_PROMPTS[0]!.text }));
    expect(s.description).toBe(view.EXAMPLE_PROMPTS[0]!.text);
    expect(s.result?.profile.program).toBe("PRIVATE_BRIDGE");
  });

  it("asks for a description when none is typed", async () => {
    const s = await read("   ");
    expect(s.error).toMatch(/Describe the loan/);
    expect(s.result).toBeNull();
  });

  it("updates re-run only the matcher with the edited fields", async () => {
    const anthropic = useGateway(AI_ANSWER);
    const fields = { intent: "update", description: BRIEF, program: "PRIVATE_BRIDGE", loanAmount: "4,200,000", propertyState: "AZ", assetClass: "MULTIFAMILY", ltvPct: "80", dscr: "1.25", targetCloseDays: "30", requiresNonRecourse: "on" };
    const s = await actions.lenderAssistantAction({ ...view.INITIAL_ASSISTANT_STATE, seq: 4 }, form(fields));
    expect(s.seq).toBe(5);
    expect(anthropic.requests).toHaveLength(0);
    expect(limiterKeys).toEqual([]);
    expect(s.result?.match?.ranked).toEqual([]);
    expect(s.result?.match?.notAFit.find((n) => n.name === "Sample Private Fund (demo)")?.failures).toContain("LTV 80% exceeds the 75% maximum");
    expect(s.description).toBe(BRIEF);
  });

  it("works out LTV from the loan and value on every update, so a corrected loan never keeps a stale ratio", async () => {
    const fields = { intent: "update", program: "PRIVATE_BRIDGE", loanAmount: "3,000,000", propertyValue: "8,000,000", ltvPct: "" };
    const first = await actions.lenderAssistantAction(view.INITIAL_ASSISTANT_STATE, form(fields));
    expect(first.result?.workedOut.ltvPct).toBe(37.5);
    const second = await actions.lenderAssistantAction(first, form({ ...fields, loanAmount: "5,000,000" }));
    expect(second.result?.workedOut.ltvPct).toBe(62.5);
    expect(second.result?.match?.ranked[0]?.reasons).toContain("LTV 62.5% within 75%");
  });

  it("flags a typed value out of range and leaves it out of the match", async () => {
    const s = await actions.lenderAssistantAction(view.INITIAL_ASSISTANT_STATE, form({ intent: "update", program: "PRIVATE_BRIDGE", ltvPct: "140" }));
    expect(s.result?.fieldErrors.ltvPct).toBe("LTV must be between 5 and 100%.");
    expect(s.result?.profile.ltvPct).toBeNull();
  });

  it("asks for a percent when a fraction is typed, and leaves it out of the match", async () => {
    const s = await actions.lenderAssistantAction(view.INITIAL_ASSISTANT_STATE, form({ intent: "update", program: "PRIVATE_BRIDGE", ltvPct: "0.75" }));
    expect(s.result?.fieldErrors.ltvPct).toBe("Enter a percent, like 70 (not 0.70).");
    expect(s.result?.profile.ltvPct).toBeNull();
  });

  it("applies a follow-up on top of the edited fields", async () => {
    useGateway(null, {}, false);
    const s = await actions.lenderAssistantAction(view.INITIAL_ASSISTANT_STATE, form({ intent: "refine", program: "PRIVATE_BRIDGE", loanAmount: "4200000", propertyState: "AZ", ltvPct: "70", followUp: "it's actually in California" }));
    expect(s.result?.profile).toMatchObject({ propertyState: "CA", ltvPct: 70, loanAmountCents: 420_000_000 });
    expect(s.result?.found).toEqual(["propertyState"]);
  });

  it("an empty follow-up still re-matches the edited fields and says what to do", async () => {
    const s = await actions.lenderAssistantAction(view.INITIAL_ASSISTANT_STATE, form({ intent: "refine", program: "PRIVATE_BRIDGE", followUp: " " }));
    expect(s.error).toMatch(/Type a detail or correction/);
    expect(s.result?.match).not.toBeNull();
  });

  it("asks for a program instead of ranking when none is known", async () => {
    useGateway(null, {}, false);
    const s = await read("$3M loan in Texas at 65% LTV");
    expect(s.result?.match).toBeNull();
    expect(s.result?.profile).toMatchObject({ propertyState: "TX", ltvPct: 65 });
  });
});
