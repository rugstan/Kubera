// POST /api/qualify only says yes once the lead is stored. A failed insert is
// retried once; if it still fails, or there is no database, the visitor gets a
// 503 asking them to call or email, Sentry gets the failure with a scrubbed
// intake, and nothing downstream (consent, alerts, CRM push) runs for a lead
// that does not exist.
//
// The route chooses the lead id, so a request that timed out after it
// committed is found by looking the id up, and a retry can never store the
// lead twice (the database answers 23505 on leads_pkey).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What one insert request does on the server and what reaches the route:
 * - "ok": stored, answered
 * - "error": refused before storing (an outage), answered with an error
 * - "throw": never reached the database (the request failed)
 * - "commit-throw": stored, then the answer was lost (timeout, dropped connection)
 * A row whose id is already stored is refused with 23505 on leads_pkey, as Postgres does.
 */
type InsertOutcome = "ok" | "error" | "throw" | "commit-throw";

const state = vi.hoisted(() => ({
  configured: true,
  outcomes: [] as ("ok" | "error" | "throw" | "commit-throw")[],
  /** Whether each lookup by id answers ("ok") or fails ("fail"); default answers. */
  lookups: [] as ("ok" | "fail")[],
  attempts: 0,
  lookupCalls: 0,
  leads: [] as Record<string, unknown>[],
  afterCallbacks: [] as (() => Promise<void> | void)[],
  captured: [] as { error: unknown; context: Record<string, unknown> }[],
  pushLead: vi.fn(async (..._args: unknown[]) => ({ personId: "person-1", opportunityId: "opp-1" })),
}));

vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => ({
  captureException: (error: unknown, context: Record<string, unknown>) => {
    state.captured.push({ error, context });
    return "event-id";
  },
}));
vi.mock("@/lib/site", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/site")>();
  return { ...actual, site: { ...actual.site, phone: "(415) 555-0100", email: "deals@corincommercial.com" } };
});
vi.mock("@/lib/supabase/server", () => {
  const aborted = () => new DOMException("Supabase request timed out after 10000 ms", "AbortError");
  const db = {
    from: () => ({
      insert: (row: Record<string, unknown>) => ({
        select: () => ({
          single: async () => {
            const outcome: InsertOutcome = state.outcomes[state.attempts++] ?? "ok";
            if (outcome === "throw") throw new TypeError("fetch failed");
            if (outcome === "error") return { data: null, error: { code: "57P01", message: "terminating connection due to administrator command" } };
            // leads.id defaults to gen_random_uuid() when the insert sends none.
            const duplicate = row.id !== undefined && state.leads.some((l) => l.id === row.id);
            if (!duplicate) state.leads.push({ ...row, id: row.id ?? crypto.randomUUID() });
            if (outcome === "commit-throw") throw aborted();
            return duplicate
              ? { data: null, error: { code: "23505", message: 'duplicate key value violates unique constraint "leads_pkey"' } }
              : { data: { id: state.leads.at(-1)!.id }, error: null };
          },
        }),
      }),
      select: () => ({
        eq: (_col: string, id: unknown) => ({
          maybeSingle: async () => {
            const mode = state.lookups[state.lookupCalls++] ?? "ok";
            if (mode === "fail") throw aborted();
            const found = state.leads.find((l) => l.id === id);
            return { data: found ? { id: found.id } : null, error: null };
          },
        }),
      }),
      update: () => ({ eq: async () => ({ error: null }) }),
    }),
  };
  return { supabaseAdmin: () => (state.configured ? db : null), DOCUMENT_BUCKET: "deal-documents" };
});
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (fn: () => Promise<void> | void) => {
    state.afterCallbacks.push(fn);
  },
}));
vi.mock("@/lib/crm/twenty", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/crm/twenty")>()),
  pushLead: state.pushLead,
  twentyConfigured: () => true,
}));
vi.mock("@/lib/rates", async () => {
  const { FALLBACK_BENCHMARKS } = await import("@/lib/sizing/assumptions");
  return { getMarketSnapshot: async () => ({ benchmarks: FALLBACK_BENCHMARKS, items: [], asOf: "2026-10-30", live: false }) };
});

const { MemoryRateLimiter, setRateLimiter } = await import("@/lib/ratelimit");
const { FakeTurnstileVerifier } = await import("@/lib/turnstile/fake");
const { setTurnstileVerifier } = await import("@/lib/turnstile");
const { MemoryConsentLedger, setConsentLedger } = await import("@/lib/consent/ledger");
const { CURRENT_CONSENT } = await import("@/lib/consent/texts");
const { MemoryPrivacyDb } = await import("@/lib/privacy/fake");
const { MemoryObjectStorage } = await import("@/lib/privacy/storage");
const { setPrivacyServices } = await import("@/lib/privacy/server");
const { mapServerFailure } = await import("@/components/forms/server-errors");

const qualify = await import("./route");

const ORIGIN = "https://corincommercial.com";
let turnstile: InstanceType<typeof FakeTurnstileVerifier>;
let ledger: InstanceType<typeof MemoryConsentLedger>;
let ip = 0;
let token = 0;

const fullBody = {
  intake: {
    assetType: "ASSISTED_LIVING",
    transaction: "REFINANCE",
    loanAmount: 2_500_000,
    noi: 420_000,
    value: 3_400_000,
    unitCount: 58,
    source: "express",
    creditBand: "700_739",
    notes: "Call Pat on 415-555-0199 or pat@example.com about the HUD refi.",
  },
  contact: { firstName: "Pat", lastName: "Lee", email: "pat@example.com", phone: "415-555-0100", company: "Lee Holdings", consent: true },
  consentMeta: { textVersion: CURRENT_CONSENT.qualifier, page: "/express" },
};

const quickBody = {
  kind: "quick",
  quick: { assetType: "OFFICE", transaction: "PURCHASE", loanAmount: 4_500_000, timelineDays: 90, notes: "Owner is Pat Lee, pat@example.com.", slug: "office-loans" },
  contact: { firstName: "Pat", lastName: "Lee", email: "pat@example.com", phone: "415-555-0100", company: "Lee Holdings", consent: true },
  consentMeta: { textVersion: CURRENT_CONSENT.qualifier, page: "/financing/office-loans" },
};

function request(body: unknown) {
  return new Request(`${ORIGIN}/api/qualify`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
      "user-agent": "vitest",
      "x-forwarded-for": `203.0.113.${++ip % 250}`,
      "x-turnstile-token": turnstile.issue(`s${++token}`, "qualify"),
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  state.configured = true;
  state.outcomes = [];
  state.lookups = [];
  state.attempts = 0;
  state.lookupCalls = 0;
  state.leads.length = 0;
  state.afterCallbacks.length = 0;
  state.captured.length = 0;
  state.pushLead.mockClear();
  vi.stubEnv("JEV_API_URL", "");
  vi.stubEnv("LEAD_TOKEN_SECRET", "test-secret-test-secret");
  setRateLimiter(new MemoryRateLimiter());
  turnstile = new FakeTurnstileVerifier();
  setTurnstileVerifier(turnstile);
  ledger = new MemoryConsentLedger();
  setConsentLedger(ledger);
  const privacyDb = new MemoryPrivacyDb();
  setPrivacyServices({
    requests: privacyDb,
    subjects: privacyDb,
    retention: privacyDb,
    storage: new MemoryObjectStorage(),
    legalHolds: privacyDb,
    verifyLeadToken: () => false,
    leadEmail: async () => null,
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setRateLimiter(undefined);
  setTurnstileVerifier(undefined);
  setConsentLedger(undefined);
  setPrivacyServices(undefined);
});

/** Asserts the 503 the visitor gets and that nothing ran for the unsaved lead. */
async function expectNotSaved(res: Response, opts: { rowsLeft?: number } = {}) {
  expect(state.leads).toHaveLength(opts.rowsLeft ?? 0);
  expect(res.status).toBe(503);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const body = await res.json();
  expect(body.reason).toBe("lead_not_saved");
  expect(body.error).toMatch(/couldn't save your request/i);
  expect(body.error).toContain("(415) 555-0100");
  expect(body.error).toContain("deals@corincommercial.com");
  expect(body).not.toHaveProperty("leadId");
  expect(body).not.toHaveProperty("result");
  // No consent row, alert, decision log or CRM push for a lead that does not exist.
  expect(ledger.events).toHaveLength(0);
  expect(state.afterCallbacks).toHaveLength(0);
  expect(state.pushLead).not.toHaveBeenCalled();
}

describe("POST /api/qualify when the lead cannot be stored", () => {
  it("retries a failed insert once and answers 200 when the retry stores the lead", async () => {
    state.outcomes = ["error", "ok"];
    const res = await qualify.POST(request(fullBody));
    expect(res.status).toBe(200);
    expect(state.attempts).toBe(2);
    expect(state.leads).toHaveLength(1);
    expect((await res.json()).leadId).toBe(state.leads[0]!.id);
    expect(state.captured).toHaveLength(0);
    expect(ledger.events).toHaveLength(1);
    expect(state.afterCallbacks.length).toBeGreaterThan(0);
  });

  it("retries an insert that never reached the database the same way", async () => {
    state.outcomes = ["throw", "ok"];
    const res = await qualify.POST(request(fullBody));
    expect(res.status).toBe(200);
    expect(state.attempts).toBe(2);
    expect(state.leads).toHaveLength(1);
  });

  it("a first attempt that committed and then timed out is one lead and a 200, without a second insert", async () => {
    state.outcomes = ["commit-throw"];
    const res = await qualify.POST(request(fullBody));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(state.leads).toHaveLength(1);
    expect(body.leadId).toBe(state.leads[0]!.id);
    expect(state.attempts).toBe(1);
    // A stored lead gets everything a stored lead gets.
    expect(ledger.events).toEqual([expect.objectContaining({ leadId: body.leadId })]);
    expect(state.afterCallbacks.length).toBeGreaterThan(0);
    expect(state.captured).toHaveLength(0);
  });

  it("when the lookup after a lost answer fails too, the retry hits the stored row (23505) and it is still one lead and a 200", async () => {
    state.outcomes = ["commit-throw", "ok"];
    state.lookups = ["fail"];
    const res = await qualify.POST(request(fullBody));
    expect(res.status).toBe(200);
    expect(state.attempts).toBe(2);
    expect(state.leads).toHaveLength(1);
    expect((await res.json()).leadId).toBe(state.leads[0]!.id);
  });

  it("both attempts committing and timing out is one lead and a 200, not a 503", async () => {
    state.outcomes = ["commit-throw", "commit-throw"];
    state.lookups = ["fail", "ok"];
    const res = await qualify.POST(request(fullBody));
    expect(res.status).toBe(200);
    expect(state.attempts).toBe(2);
    expect(state.leads).toHaveLength(1);
    expect((await res.json()).leadId).toBe(state.leads[0]!.id);
    expect(ledger.events).toHaveLength(1);
    expect(state.captured).toHaveLength(0);
  });

  it("every insert carries the same route-chosen id, so a retry cannot add a row", async () => {
    state.outcomes = ["commit-throw", "commit-throw"];
    state.lookups = ["fail", "fail"];
    // Neither answer nor either lookup arrived: the route cannot know, so it says 503,
    // but the database still holds exactly one row, and Sentry gets its id to find it.
    await expectNotSaved(await qualify.POST(request(fullBody)), { rowsLeft: 1 });
    expect(state.leads).toHaveLength(1);
    expect((state.captured[0]!.context.extra as { leadId: string }).leadId).toBe(state.leads[0]!.id);
  });

  it("answers 503 with a call-or-email message when nothing was stored, and reports a scrubbed intake to Sentry", async () => {
    state.outcomes = ["error", "throw"];
    const res = await qualify.POST(request(fullBody));
    await expectNotSaved(res);
    expect(state.attempts).toBe(2);
    // Each failed attempt was checked against the database before giving up.
    expect(state.lookupCalls).toBe(2);

    expect(state.captured).toHaveLength(1);
    const { error, context } = state.captured[0]!;
    expect(String(error)).toMatch(/lead not saved/);
    expect(context.tags).toEqual({ route: "api/qualify", form: "full" });
    const lead = (context.extra as { lead: Record<string, unknown> }).lead;
    // The deal shape survives so staff can recognise the caller...
    expect(lead).toMatchObject({ assetType: "ASSISTED_LIVING", transaction: "REFINANCE", loanAmount: 2_500_000, source: "express" });
    // ...but no contact details, free text or credit band leave the server.
    expect(lead.notes).toBe("[redacted]");
    expect(lead.creditBand).toBeUndefined();
    const sent = JSON.stringify(context);
    for (const secret of ["pat@example.com", "415-555-0100", "415-555-0199", "Lee Holdings", "Pat", "700_739"]) expect(sent).not.toContain(secret);
  });

  it("answers 503 for the financing-page form too", async () => {
    state.outcomes = ["error", "error"];
    await expectNotSaved(await qualify.POST(request(quickBody)));
    expect(state.captured[0]!.context.tags).toEqual({ route: "api/qualify", form: "quick" });
    expect((state.captured[0]!.context.extra as { lead: Record<string, unknown> }).lead).toMatchObject({ assetType: "OFFICE", source: "financing_page", notes: "[redacted]" });
  });

  it("answers 503 when there is no database at all", async () => {
    state.configured = false;
    await expectNotSaved(await qualify.POST(request(fullBody)));
    expect(state.attempts).toBe(0);
    expect(String(state.captured[0]!.error)).toMatch(/not configured/);
  });

  it("is shown to the visitor as a plain message with the phone number and email", async () => {
    state.outcomes = ["error", "error"];
    const res = await qualify.POST(request(quickBody));
    // What LeadForm and Qualifier pass to postJson.
    const failure = mapServerFailure(res.status, await res.json(), { contactEmail: "deals@corincommercial.com", contactPhone: "(415) 555-0100" });
    expect(failure.kind).toBe("server");
    expect(failure.message).toBe(
      "We couldn't save your request just now, so it has not reached us. Please call us at (415) 555-0100 or email deals@corincommercial.com, or try again in a few minutes.",
    );
  });
});
