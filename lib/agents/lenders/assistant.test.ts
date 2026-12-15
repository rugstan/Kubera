import { describe, expect, it, vi } from "vitest";
import { createGateway } from "@/lib/ai/gateway";
import { FakeModelProvider } from "@/lib/ai/gateway/fake";
import { checkUnit } from "@/lib/ai/guardrails";
import { MemoryTracer } from "@/lib/langfuse";
import { contactView, intakeFromForm, parseDollars, prepareText, runAssistant, type AssistantDeps } from "./assistant";
import { AI_INCOMPLETE_NOTICE, AI_OFF_NOTICE, FIELD_QUESTIONS, RATE_LIMIT_NOTICE } from "./assistant-view";
import { emptyIntake, INTAKE_FIELDS } from "./intake";
import { creditBox, NOW, panelLender } from "./test-fixtures";

const BRIEF = "$4.2M bridge on a 60-unit multifamily in Phoenix, 70% LTV, 1.25 DSCR, needs to close in 30 days, non-recourse";

const fund = panelLender({ id: "fund", name: "Sample Private Fund", programs: ["PRIVATE_BRIDGE", "HARD_MONEY"], contactName: null, primaryContactName: null, contactEmail: "deals@fund.example", mainPhone: "+16025550100", mainPhoneExt: "12" });
const bank = panelLender({ id: "bank", name: "Example Community Bank", programs: ["PRIVATE_BRIDGE", "AGENCY"], states: ["CA"], contactEmail: null, generalEmail: "lending@bank.example" });
const boxes = [
  creditBox({ id: "fund-box", lenderId: "fund", label: "Fund bridge desk", programs: ["PRIVATE_BRIDGE"], assetClasses: [], states: [], minLoanCents: 100_000_000, maxLoanCents: 2_500_000_000, maxLtvPct: 75, minDscr: 1.2, recourse: "non_recourse", typicalCloseDays: 30 }),
  creditBox({ id: "bank-box", lenderId: "bank", label: "Bank bridge (CA)", programs: ["PRIVATE_BRIDGE"], assetClasses: [], states: ["CA"], minLoanCents: 100_000_000, maxLoanCents: 2_500_000_000, maxLtvPct: 80, minDscr: 1.1, recourse: "full", typicalCloseDays: 45 }),
];

function deps(over: Partial<AssistantDeps> = {}): AssistantDeps {
  return {
    boxes: { listBoxes: async (o) => boxes.filter((b) => !o?.status || b.status === o.status) },
    lenders: async () => [fund, bank],
    now: () => NOW,
    gateway: null,
    allowAi: async () => true,
    ...over,
  };
}

function aiGateway(answer: Record<string, unknown>) {
  const anthropic = new FakeModelProvider("anthropic", () => ({ text: JSON.stringify(answer) }));
  return { anthropic, gateway: createGateway({ providers: { anthropic }, tracer: new MemoryTracer() }) };
}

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
  debtYieldPct: 9,
  lienPosition: "first",
  requiresNonRecourse: true,
  targetCloseDays: 30,
  missing: ["lienPosition"],
};

describe("runAssistant: read", () => {
  it("uses the rules alone when the AI is off, and says so", async () => {
    const { result, aiFallback } = await runAssistant({ mode: "read", description: BRIEF }, deps());
    expect(aiFallback).toBe("no_gateway");
    expect(result.notice).toBe(AI_OFF_NOTICE);
    expect(result.aiUsed).toBe(false);
    expect(result.profile).toMatchObject({ program: "PRIVATE_BRIDGE", loanAmountCents: 420_000_000, propertyState: "AZ", ltvPct: 70, dscr: 1.25, requiresNonRecourse: true, targetCloseDays: 30 });
    expect(result.match?.ranked.map((r) => r.name)).toEqual(["Sample Private Fund"]);
    expect(result.match?.notAFit).toEqual([expect.objectContaining({ name: "Example Community Bank", boxLabel: "Bank bridge (CA)", failures: expect.arrayContaining([expect.stringMatching(/AZ/)]) })]);
    expect(result.match?.programLabel).toBe("Private bridge");
  });

  it("takes the AI's answer for every field it sets, and the rules only where it says null", async () => {
    // The rules read 1.25 DSCR and 30 days; the AI reads 1.3, adds a debt yield and leaves the close date null.
    const { gateway } = aiGateway({ ...AI_ANSWER, dscr: 1.3, debtYieldPct: 9, targetCloseDays: null });
    const { result } = await runAssistant({ mode: "read", description: BRIEF }, deps({ gateway }));
    expect(result.aiUsed).toBe(true);
    expect(result.notice).toBeNull();
    expect(result.profile.dscr).toBe(1.3); // the AI overrides the rules
    expect(result.profile.debtYieldPct).toBe(9); // only the AI read it
    expect(result.profile.targetCloseDays).toBe(30); // the AI said null, so the rules fill it
    expect(result.found).toEqual(expect.arrayContaining(["dscr", "debtYieldPct", "targetCloseDays"]));
  });

  it("asks about the fields the AI names, and nothing when the AI is off", async () => {
    const { gateway } = aiGateway({ ...AI_ANSWER, missing: ["propertyState", "Would Walker & Dunlop take it?", "targetCloseDays"] });
    expect((await runAssistant({ mode: "read", description: BRIEF }, deps({ gateway }))).result.askAbout).toEqual(["propertyState", "targetCloseDays"]);
    expect((await runAssistant({ mode: "read", description: BRIEF }, deps())).result.askAbout).toEqual([]);
  });

  it("keeps the rules values where the AI output is out of range", async () => {
    const { gateway } = aiGateway({ ...AI_ANSWER, ltvPct: 170, program: "NOT_A_PROGRAM", missing: [] });
    const { result } = await runAssistant({ mode: "read", description: BRIEF }, deps({ gateway }));
    expect(result.profile).toMatchObject({ ltvPct: 70, program: "PRIVATE_BRIDGE" });
  });

  it("never lets an AI fraction replace the percent the text states", async () => {
    const { gateway } = aiGateway({ ...AI_ANSWER, ltvPct: 0.7, debtYieldPct: 0.09 });
    const { result } = await runAssistant({ mode: "read", description: "$4.2M bridge in Phoenix, 70% LTV, 9% debt yield" }, deps({ gateway }));
    expect(result.profile).toMatchObject({ ltvPct: 70, debtYieldPct: 9 });
  });

  describe("a worked-out LTV follows the final loan amount and value", () => {
    const REFI = "Bridge refi: existing $3M loan matures, requesting $5M, appraised at $8M";

    it("works it out from the AI's loan and value, never from the existing debt", async () => {
      const { gateway } = aiGateway({ ...AI_ANSWER, loanAmount: 5_000_000, propertyValue: 8_000_000, ltvPct: null, propertyState: null, assetClass: null, dscr: null, requiresNonRecourse: null, targetCloseDays: null });
      const { result } = await runAssistant({ mode: "read", description: REFI }, deps({ gateway }));
      expect(result.profile).toMatchObject({ loanAmountCents: 500_000_000, propertyValueCents: 800_000_000, ltvPct: null });
      expect(result.workedOut).toEqual({ ltvPct: 62.5, ltcPct: null });
      expect(result.match?.ranked.flatMap((r) => r.reasons)).toEqual(expect.arrayContaining(["LTV 62.5% within 75%"]));
    });

    it("works out nothing when the AI read no value, whatever the rules read", async () => {
      const { gateway } = aiGateway({ ...AI_ANSWER, loanAmount: 5_000_000, propertyValue: null, ltvPct: null });
      const { result } = await runAssistant({ mode: "read", description: REFI }, deps({ gateway }));
      expect(result.profile.loanAmountCents).toBe(500_000_000);
      expect(result.profile.propertyValueCents).toBeNull();
      expect(result.workedOut).toEqual({ ltvPct: null, ltcPct: null });
    });

    it("does not invent an LTV from a sponsor's net worth when the AI reads none", async () => {
      const { gateway } = aiGateway({ ...AI_ANSWER, loanAmount: 8_000_000, propertyState: "TX", ltvPct: null, propertyValue: null, dscr: null, requiresNonRecourse: null, targetCloseDays: null });
      const { result } = await runAssistant({ mode: "read", description: "Sponsor net worth $25M, need $8M bridge on a multifamily in Dallas" }, deps({ gateway }));
      expect(result.profile.ltvPct).toBeNull();
      expect(result.workedOut.ltvPct).toBeNull();
      expect(result.match?.untested).toContain("LTV");
    });

    it("does not invent an LTV from a sponsor's net worth with the AI off", async () => {
      const { result } = await runAssistant({ mode: "read", description: "Sponsor net worth $25M, need $8M bridge on a multifamily in Dallas" }, deps());
      expect(result.profile).toMatchObject({ loanAmountCents: 800_000_000, propertyValueCents: null, ltvPct: null });
      expect(result.workedOut.ltvPct).toBeNull();
      expect(result.match?.untested).toContain("LTV");
    });

    it("works it out from the requested loan with the AI off", async () => {
      const { result } = await runAssistant({ mode: "read", description: REFI }, deps());
      expect(result.profile.loanAmountCents).toBe(500_000_000);
      expect(result.workedOut.ltvPct).toBe(62.5);
    });

    it("recomputes on an update when the loan is corrected, so the ratio is never stale", async () => {
      const current = { ...emptyIntake(), program: "PRIVATE_BRIDGE" as const, loanAmountCents: 300_000_000, propertyValueCents: 800_000_000 };
      const before = await runAssistant({ mode: "update", current }, deps());
      expect(before.result.workedOut.ltvPct).toBe(37.5);
      const after = await runAssistant({ mode: "update", current: { ...current, loanAmountCents: 500_000_000 } }, deps());
      expect(after.result.workedOut.ltvPct).toBe(62.5);
      expect(after.result.profile.ltvPct).toBeNull(); // the field stays blank: the ratio is worked out, not stated
    });
  });

  it("falls back to the rules on a refusal, quietly", async () => {
    const anthropic = new FakeModelProvider("anthropic", { stopReason: "refusal", text: "" });
    const { result, aiFallback } = await runAssistant({ mode: "read", description: BRIEF }, deps({ gateway: createGateway({ providers: { anthropic }, tracer: new MemoryTracer() }) }));
    expect(aiFallback).toBe("model_refused");
    // The AI is on; it did not finish this read.
    expect(result.notice).toBe(AI_INCOMPLETE_NOTICE);
    expect(result.profile.program).toBe("PRIVATE_BRIDGE");
  });

  it("says the AI read did not finish after a timeout or a bad answer, and that it is off only when it is", async () => {
    const slow = new FakeModelProvider("anthropic", () => new Promise(() => {}));
    const timedOut = await runAssistant({ mode: "read", description: BRIEF }, deps({ gateway: createGateway({ providers: { anthropic: slow }, tracer: new MemoryTracer() }), timeoutMs: 20 }));
    expect([timedOut.aiFallback, timedOut.result.notice]).toEqual(["timeout", AI_INCOMPLETE_NOTICE]);
    const garbled = new FakeModelProvider("anthropic", { text: "{not json" });
    const invalid = await runAssistant({ mode: "read", description: BRIEF }, deps({ gateway: createGateway({ providers: { anthropic: garbled }, tracer: new MemoryTracer() }) }));
    expect([invalid.aiFallback, invalid.result.notice]).toEqual(["model_output_invalid", AI_INCOMPLETE_NOTICE]);
    const noKey = createGateway({ providers: { anthropic: new FakeModelProvider("anthropic", {}, false) }, tracer: new MemoryTracer() });
    const off = await runAssistant({ mode: "read", description: BRIEF }, deps({ gateway: noKey }));
    expect([off.aiFallback, off.result.notice]).toEqual(["model_unavailable", AI_OFF_NOTICE]);
    expect(AI_INCOMPLETE_NOTICE).toBe("The AI read didn't finish, so this used simple text rules. Check the fields below.");
  });

  it("skips the AI past the rate limit, with a friendly message, and never calls the model", async () => {
    const { gateway, anthropic } = aiGateway(AI_ANSWER);
    const { result, aiFallback } = await runAssistant({ mode: "read", description: BRIEF }, deps({ gateway, allowAi: async () => false }));
    expect(aiFallback).toBe("rate_limited");
    expect(result.notice).toBe(RATE_LIMIT_NOTICE);
    expect(anthropic.requests).toHaveLength(0);
    expect(result.match?.ranked).toHaveLength(1);
  });

  it("does not count the rate limit when the AI is off", async () => {
    const allowAi = vi.fn(async () => true);
    await runAssistant({ mode: "read", description: BRIEF }, deps({ allowAi }));
    const noKey = createGateway({ providers: { anthropic: new FakeModelProvider("anthropic", {}, false) }, tracer: new MemoryTracer() });
    await runAssistant({ mode: "read", description: BRIEF }, deps({ gateway: noKey, allowAi }));
    expect(allowAi).not.toHaveBeenCalled();
  });

  it("masks restricted values before the rules or the model see them", async () => {
    const { gateway, anthropic } = aiGateway(AI_ANSWER);
    const { readText } = await runAssistant({ mode: "read", description: `${BRIEF}. Guarantor SSN 123-45-6789` }, deps({ gateway }));
    expect(readText).toContain("[REDACTED:ssn]");
    expect(readText).not.toContain("123-45-6789");
    expect(JSON.stringify(anthropic.requests[0]!.messages)).not.toContain("123-45-6789");
  });

  it("asks for a program instead of ranking when none is known", async () => {
    const { result } = await runAssistant({ mode: "read", description: "$3M loan in Texas, 65% LTV" }, deps());
    expect(result.profile.program).toBeNull();
    expect(result.match).toBeNull();
  });

  it("labels the static fallback when no approved box covers the program", async () => {
    const { result } = await runAssistant({ mode: "read", description: "HUD 232 refinance of a skilled nursing facility in California, $12M" }, deps());
    expect(result.match?.usedFallback).toBe(true);
    expect(result.match?.ranked).toEqual([]);
    expect(result.match?.fallback.length).toBeGreaterThan(0);
    for (const f of result.match!.fallback) expect(f.reason).toMatch(/^Static routing table/);
  });
});

describe("runAssistant: refine and update", () => {
  const current = { ...emptyIntake(), program: "PRIVATE_BRIDGE" as const, loanAmountCents: 420_000_000, propertyState: "AZ", ltvPct: 70 };

  it("applies a follow-up on top of the current fields with the rules", async () => {
    const { result } = await runAssistant({ mode: "refine", followUp: "Actually it's in California at 78% LTV", current }, deps());
    expect(result.profile).toMatchObject({ program: "PRIVATE_BRIDGE", loanAmountCents: 420_000_000, propertyState: "CA", ltvPct: 78 });
    expect(result.found).toEqual(["propertyState", "ltvPct"]);
  });

  it("sends the current fields to the AI on a follow-up", async () => {
    const { gateway, anthropic } = aiGateway({ ...AI_ANSWER, propertyState: "CA" });
    const { result } = await runAssistant({ mode: "refine", followUp: "move it to LA", current }, deps({ gateway }));
    expect(String(anthropic.requests[0]!.messages[0]!.content)).toContain("<current_profile>");
    expect(result.profile.propertyState).toBe("CA");
    expect(result.found).toContain("propertyState");
    expect(result.found).not.toContain("program"); // unchanged by the follow-up
  });

  describe("when the AI keeps a current value, a rules misread of the follow-up never replaces it", () => {
    const agreed = { ...emptyIntake(), program: "PRIVATE_BRIDGE" as const, propertyState: "CA", loanAmountCents: 500_000_000 };
    // The AI was given the current fields and echoes them back unchanged.
    const echo = { ...Object.fromEntries(Object.keys(AI_ANSWER).map((k) => [k, null])), program: "PRIVATE_BRIDGE", propertyState: "CA", loanAmount: 5_000_000, missing: [] };

    it.each([
      ["The property is in LA County", { propertyState: "CA" }],
      ["Borrower is a single-asset Delaware LLC", { propertyState: "CA" }],
      ["Sponsor has $2M in liquidity", { loanAmountCents: 500_000_000 }],
    ])("%s", async (followUp, kept) => {
      const { gateway } = aiGateway(echo);
      const { result } = await runAssistant({ mode: "refine", followUp, current: agreed }, deps({ gateway }));
      expect(result.aiUsed).toBe(true);
      expect(result.profile).toMatchObject({ ...agreed, ...kept });
      expect(result.found).toEqual([]);
    });
  });

  it("on a follow-up, keeps a current value the AI left null, and lets the rules fill only an empty field", async () => {
    const { gateway } = aiGateway({ ...Object.fromEntries(Object.keys(AI_ANSWER).map((k) => [k, null])), program: "PRIVATE_BRIDGE", missing: [] });
    const { result } = await runAssistant({ mode: "refine", followUp: "DSCR 1.4 and LTV 75%", current }, deps({ gateway }));
    expect(result.profile.ltvPct).toBe(70); // current kept, though the rules read 75
    expect(result.profile.dscr).toBe(1.4); // empty before, so the rules may fill it
    expect(result.profile.loanAmountCents).toBe(420_000_000);
    expect(result.found).toEqual(["dscr"]);
  });

  it("lets the AI change a current value on a follow-up", async () => {
    const { gateway } = aiGateway({ ...AI_ANSWER, ltvPct: 78, propertyState: "AZ", missing: [] });
    const { result } = await runAssistant({ mode: "refine", followUp: "LTV is 78% now", current }, deps({ gateway }));
    expect(result.profile.ltvPct).toBe(78);
    expect(result.found).toContain("ltvPct");
    expect(result.found).not.toContain("propertyState");
  });

  it("re-runs only the matcher on an update", async () => {
    const { gateway, anthropic } = aiGateway(AI_ANSWER);
    const allowAi = vi.fn(async () => true);
    const { result } = await runAssistant({ mode: "update", current: { ...current, ltvPct: 80 } }, deps({ gateway, allowAi }));
    expect(anthropic.requests).toHaveLength(0);
    expect(allowAi).not.toHaveBeenCalled();
    expect(result.notice).toBeNull();
    expect(result.match?.ranked).toEqual([]);
    expect(result.match?.notAFit.find((n) => n.name === "Sample Private Fund")?.failures).toEqual(expect.arrayContaining([expect.stringMatching(/LTV 80% exceeds the 75% maximum/)]));
  });
});

describe("contacts", () => {
  it("shows the main phone as a tel: link and the submission or general email", () => {
    expect(contactView(fund)).toEqual({ name: null, phone: { href: "tel:+16025550100;ext=12", label: expect.stringContaining("ext. 12") }, email: "deals@fund.example" });
    expect(contactView(bank).email).toBe("lending@bank.example");
  });
});

describe("the understood form", () => {
  const form = (values: Record<string, string>) => (name: string) => values[name] ?? null;

  it("reads blank fields as not stated", () => {
    expect(intakeFromForm(form({})).profile).toEqual(emptyIntake());
  });

  it("reads every field", () => {
    const { profile, fieldErrors } = intakeFromForm(
      form({ program: "AGENCY", loanAmount: "$4,200,000", propertyValue: "6m", totalCost: "", propertyState: "OH", assetClass: "MULTIFAMILY", ltvPct: "72.5%", ltcPct: "", dscr: "1.30x", debtYieldPct: "8", lienPosition: "second", requiresNonRecourse: "on", targetCloseDays: "45" }),
    );
    expect(fieldErrors).toEqual({});
    expect(profile).toEqual({ program: "AGENCY", loanAmountCents: 420_000_000, propertyValueCents: 600_000_000, totalCostCents: null, propertyState: "OH", assetClass: "MULTIFAMILY", ltvPct: 72.5, ltcPct: null, dscr: 1.3, debtYieldPct: 8, lienPosition: "second", requiresNonRecourse: true, targetCloseDays: 45 });
  });

  it("drops out-of-range or malformed values with a message", () => {
    const { profile, fieldErrors } = intakeFromForm(form({ program: "NOPE", loanAmount: "lots", propertyValue: "10", totalCost: "$30 billion", ltvPct: "140", dscr: "-1", targetCloseDays: "0", propertyState: "ZZ" }));
    expect(profile).toEqual(emptyIntake());
    expect(Object.keys(fieldErrors).sort()).toEqual(["dscr", "loanAmountCents", "ltvPct", "propertyValueCents", "targetCloseDays", "totalCostCents"]);
    expect(fieldErrors.propertyValueCents).toBe("Enter a value or price between $50,000 and $20 billion.");
    expect(fieldErrors.ltvPct).toBe("LTV must be between 5 and 100%.");
  });

  it("asks for a percent when a fraction is typed", () => {
    const { profile, fieldErrors } = intakeFromForm(form({ ltvPct: "0.75", ltcPct: ".8", debtYieldPct: "0.09", dscr: "0.95" }));
    expect(profile).toEqual({ ...emptyIntake(), dscr: 0.95 });
    expect(fieldErrors).toEqual({ ltvPct: "Enter a percent, like 70 (not 0.70).", ltcPct: "Enter a percent, like 70 (not 0.70).", debtYieldPct: "Enter a percent, like 9 (not 0.09)." });
    expect(intakeFromForm(form({ ltvPct: "3" })).fieldErrors.ltvPct).toBe("LTV must be between 5 and 100%.");
  });

  it("parses dollar shorthand", () => {
    expect(parseDollars("4.2m")).toBe(4_200_000);
    expect(parseDollars("$850k")).toBe(850_000);
    expect(parseDollars("1,250,000")).toBe(1_250_000);
    expect(parseDollars("four million")).toBeNaN();
  });

  it("caps and masks typed text", () => {
    expect(prepareText(`  ${"a".repeat(5_000)}`)).toHaveLength(2_000);
    expect(prepareText("acct SSN 123-45-6789")).toBe("acct SSN [REDACTED:ssn]");
  });

  it.each([1_985, 1_990, 1_994, 1_997, 1_999])("masks a number the 2,000-character cap cuts through (SSN at %i)", (at) => {
    const text = prepareText(`${"a ".repeat(at / 2)}SSN 123-45-6789 and account 000123456789 then more text`);
    expect(text.length).toBeLessThanOrEqual(2_000);
    expect(text).not.toMatch(/123|0001/);
    expect(prepareText(`${"b ".repeat(at / 2)}${"x".repeat(at % 2)}Guarantor 123456789`)).not.toMatch(/\d{3}/);
  });
});

describe("FIELD_QUESTIONS", () => {
  it("has one fixed question per field, with no lending commitment", () => {
    expect(Object.keys(FIELD_QUESTIONS).sort()).toEqual([...INTAKE_FIELDS].sort());
    for (const q of Object.values(FIELD_QUESTIONS)) {
      expect(q).toMatch(/\?$/);
      expect(checkUnit(q)).toEqual([]);
    }
  });
});
