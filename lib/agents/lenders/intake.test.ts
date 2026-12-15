import { describe, expect, it } from "vitest";
import { combineReads, emptyIntake, INTAKE_FIELDS, parseLoanDescription, sanitizeIntake, setFields, STATE_OPTIONS, toDealProfile, workedOutRatios, type IntakeProfile } from "./intake";

/** Only the fields the parser set, for compact expectations. */
const read = (text: string) => {
  const { profile, found } = parseLoanDescription(text);
  return { set: Object.fromEntries(Object.entries(profile).filter(([, v]) => v !== null)), found };
};
const worked = (text: string) => workedOutRatios(parseLoanDescription(text).profile);
const $ = (dollars: number) => dollars * 100;

describe("parseLoanDescription", () => {
  it("reads the example from the brief", () => {
    const r = read("$4.2M bridge on a 60-unit multifamily in Phoenix, 70% LTV, 1.25 DSCR, needs to close in 30 days, non-recourse");
    expect(r.set).toEqual({ program: "PRIVATE_BRIDGE", loanAmountCents: $(4_200_000), propertyState: "AZ", assetClass: "MULTIFAMILY", ltvPct: 70, dscr: 1.25, requiresNonRecourse: true, targetCloseDays: 30 });
    expect(r.found).toEqual(["program", "loanAmountCents", "propertyState", "assetClass", "ltvPct", "dscr", "requiresNonRecourse", "targetCloseDays"]);
  });

  it.each([
    ["$4.2M bridge", 4_200_000],
    ["a 4.2 million bridge", 4_200_000],
    ["need $850k", 850_000],
    ["loan of 4,200,000", 4_200_000],
    ["loan of 3.5mm", 3_500_000],
    ["3.5MM loan", 3_500_000],
    ["loan request 4200000", 4_200_000],
    ["$1.2B portfolio loan", 1_200_000_000],
    ["a 4.2 million dollar request", 4_200_000],
    ["Phoenix, AZ $4,200,000", 4_200_000],
  ])("reads the loan amount in %s", (text, dollars) => {
    expect(parseLoanDescription(text).profile.loanAmountCents).toBe($(dollars));
  });

  it("reads the loan apart from the purchase price or value, which LTV is worked out from", () => {
    expect(read("Purchase price $6,000,000, loan of $4.2 million").set).toEqual({ loanAmountCents: $(4_200_000), propertyValueCents: $(6_000_000) });
    expect(worked("Purchase price $6,000,000, loan of $4.2 million")).toEqual({ ltvPct: 70, ltcPct: null });
    expect(read("loan $4.2M on a $6M purchase").set).toEqual({ loanAmountCents: $(4_200_000), propertyValueCents: $(6_000_000) });
    expect(read("Loan amount: $4.2M; appraised value $6M").set).toEqual({ loanAmountCents: $(4_200_000), propertyValueCents: $(6_000_000) });
    // The parser reports only what is stated; the ratio is worked out at match time.
    expect(read("Loan amount: $4.2M; appraised value $6M").set.ltvPct).toBeUndefined();
    // A stated LTV wins over the worked-out one.
    expect(read("$6M value and loan of 5MM, 70% LTV").set).toEqual({ loanAmountCents: $(5_000_000), propertyValueCents: $(6_000_000), ltvPct: 70 });
    expect(worked("$6M value and loan of 5MM, 70% LTV").ltvPct).toBeNull();
    // LTC from a stated total cost.
    expect(read("$18M total project cost, $12M construction loan").set).toEqual({ program: "CONSTRUCTION", loanAmountCents: $(12_000_000), totalCostCents: $(18_000_000) });
    expect(worked("$18M total project cost, $12M construction loan")).toEqual({ ltvPct: null, ltcPct: 66.67 });
  });

  it.each([
    // A price or the property itself is not the loan when no request is stated.
    ["Client needs financing for a $10M apartment purchase in Dallas, 75% LTV", { loanAmountCents: null, propertyValueCents: $(10_000_000), ltvPct: 75 }],
    ["Bridge for a $7.5M hotel acquisition", { loanAmountCents: null, propertyValueCents: $(7_500_000) }],
    ["Need a bridge loan on a $5M multifamily", { loanAmountCents: null, propertyValueCents: null }],
    // Existing or maturing debt is not the request.
    ["Refinance: existing $3M loan matures in 60 days, requesting $5M cash-out refi", { loanAmountCents: $(5_000_000) }],
    ["Pay off the current $3M loan with a $4M bridge", { loanAmountCents: $(4_000_000) }],
    ["existing loan of $3M, need $5M bridge", { loanAmountCents: $(5_000_000) }],
    // ...but "existing" elsewhere in the clause does not make the figure existing debt.
    ["Refi of an existing hotel for $5M", { loanAmountCents: $(5_000_000) }],
    // A renovation or capex budget is not the loan, nor the total cost.
    ["Property needs $500k of renovations; looking for a $4M bridge", { loanAmountCents: $(4_000_000), totalCostCents: null }],
    ["$750k capex budget, $6M bridge", { loanAmountCents: $(6_000_000), totalCostCents: null }],
    // Reference numbers and areas are not money.
    ["Loan #4500123: $3M bridge in Texas", { loanAmountCents: $(3_000_000) }],
    ["File no. 4500123, $3M bridge", { loanAmountCents: $(3_000_000) }],
    ["Bank financing for a 150,000-square-foot industrial building in Ohio", { loanAmountCents: null }],
    ["Bank loan for a 120,000-sf warehouse in Texas", { loanAmountCents: null }],
    ["Bank loan on a 45,000 SF retail center", { loanAmountCents: null }],
  ] as const)("reads the requested loan, not another figure, in %j", (text, expected) => {
    expect(parseLoanDescription(text).profile).toMatchObject(expected);
  });

  it("never takes a sponsor's net worth, liquidity or cash for the property value", () => {
    const r = parseLoanDescription("Sponsor net worth $25M, need $8M bridge on a multifamily in Dallas").profile;
    expect(r).toMatchObject({ loanAmountCents: $(8_000_000), propertyValueCents: null, ltvPct: null });
    expect(workedOutRatios(r).ltvPct).toBeNull();
    expect(read("Apartment building worth $10M, need $6.5M").set).toMatchObject({ loanAmountCents: $(6_500_000) });
    expect(read("Apartment building worth $10M, need $6.5M").set.propertyValueCents).toBeUndefined();
    expect(read("Sponsor has $2M in liquidity").set).toEqual({});
    expect(read("$3M post-close liquidity, $5M cash on hand, liquid assets of $1M, $4M bridge").set).toEqual({ program: "PRIVATE_BRIDGE", loanAmountCents: $(4_000_000) });
    expect(read("Guarantor with a net worth of $25M").set).toEqual({});
  });

  it.each([
    ["appraised at $8M, $5M bridge", 8_000_000],
    ["as-is value of $8M, $5M bridge", 8_000_000],
    ["valued at $8M, $5M bridge", 8_000_000],
    ["$5M bridge, purchase price $8M", 8_000_000],
  ])("reads the property value or price from %j", (text, dollars) => {
    expect(parseLoanDescription(text).profile).toMatchObject({ loanAmountCents: $(5_000_000), propertyValueCents: $(dollars) });
  });

  it("works out LTV from the requested loan, not the existing debt", () => {
    const p = parseLoanDescription("Bridge refi: existing $3M loan matures, requesting $5M, appraised at $8M").profile;
    expect(p).toMatchObject({ program: "PRIVATE_BRIDGE", loanAmountCents: $(5_000_000), propertyValueCents: $(8_000_000) });
    expect(workedOutRatios(p).ltvPct).toBe(62.5);
  });

  it("works out LTC from the total cost, not hard costs", () => {
    const p = parseLoanDescription("$12M construction loan, hard costs $15M, total project cost $20M").profile;
    expect(p).toMatchObject({ loanAmountCents: $(12_000_000), totalCostCents: $(20_000_000) });
    expect(workedOutRatios(p).ltcPct).toBe(60);
    expect(read("$12M construction loan, hard costs of $15M").set.totalCostCents).toBeUndefined();
  });

  it("never reads income, equity or a value alone as the loan", () => {
    expect(read("$350k NOI, need $4M bridge").set).toMatchObject({ loanAmountCents: $(4_000_000) });
    expect(read("property appraised at $6M").set).toEqual({ propertyValueCents: $(6_000_000) });
    expect(read("$2M of equity in the deal").set).toEqual({});
    expect(read("Value-add $4M bridge").set).toEqual({ program: "PRIVATE_BRIDGE", loanAmountCents: $(4_000_000) });
  });

  it("does not read unit counts, percentages, multiples, areas or durations as dollars", () => {
    expect(read("60-unit multifamily, 120 keys, 45,000 sf, 30 days, 75%, 1.25x").set.loanAmountCents).toBeUndefined();
    expect(read("built in 1985, zip 85004").set).toEqual({});
  });

  it("drops loan amounts outside $50k–$2B", () => {
    expect(read("loan of $10,000").set).toEqual({});
    expect(read("a $2.5 billion portfolio loan").set).toEqual({});
    expect(read("loan of $50,000").set).toEqual({ loanAmountCents: $(50_000) });
  });

  it.each([
    ["in Texas", "TX"],
    ["in west virginia", "WV"],
    ["Washington, DC office", "DC"],
    ["Seattle, Washington", "WA"],
    ["Denver, CO", "CO"],
    ["located in PA", "PA"],
    ["Orlando FL", "FL"],
    ["in Phoenix", "AZ"],
    ["Salt Lake City apartments", "UT"],
    ["St. Louis", "MO"],
    ["Dallas multifamily in California", "CA"],
  ])("reads the state from %s", (text, code) => {
    expect(parseLoanDescription(text).profile.propertyState).toBe(code);
  });

  it.each([
    "Kansas City apartments",
    "Portland retail",
    "Columbus office",
    "a VA loan on apartments",
    "OK, here is the deal",
    "AL/MC facility",
  ])("leaves the state empty for an ambiguous mention: %s", (text) => {
    expect(parseLoanDescription(text).profile.propertyState).toBeNull();
  });

  it.each([
    // The property's location beats a sponsor or entity mention, and CRE abbreviations are not states.
    ["120-unit IL/AL community in Texas, HUD 232", "TX"],
    ["Single-asset Delaware LLC owns a 200-unit apartment complex in Phoenix, $20M agency refi", "AZ"],
    ["Apartments in LA, $5M bridge", "CA"],
    ["The property is in LA County", "CA"],
    ["Retail on Michigan Avenue in Chicago, $6M bank loan", "IL"],
    ["California-based sponsor buying a 90-unit apartment building in Nevada", "NV"],
    ["Texas-based sponsor buying a hotel in Oklahoma City", "OK"],
    ["$5M 24 MO BRIDGE ON A HOTEL IN TEXAS", "TX"],
    ["Sponsor based in Texas, property in Ohio", "OH"],
    ["Delaware statutory trust buying a retail center in Georgia", "GA"],
    ["IL and AL units in Indiana", "IN"],
    ["Shreveport, LA", "LA"],
    ["St. Louis, MO", "MO"],
    ["Kansas City, MO apartments", "MO"],
    ["Portland, OR retail", "OR"],
    ["Ann Arbor, MI office", "MI"],
    ["L.A. multifamily, $5M bridge", "CA"],
  ])("reads the property's state from %j", (text, code) => {
    expect(parseLoanDescription(text).profile.propertyState).toBe(code);
  });

  it.each(["Borrower is a single-asset Delaware LLC", "Plaza de la Reina retail", "LA", "120-unit IL/AL community", "$5M 24 MO bridge", "Sponsor is a Texas investor group", "Office on Michigan Ave"])(
    "reads no state from a sponsor, entity, street or abbreviation: %j",
    (text) => {
      expect(parseLoanDescription(text).profile.propertyState).toBeNull();
    },
  );

  it("prefers a named state over a city", () => {
    expect(
      parseLoanDescription("Indianapolis-based sponsor buying in Arkansas").profile.propertyState,
    ).toBe("AR");
  });

  it.each([
    ["70% LTV", "ltvPct", 70],
    ["LTV 65%", "ltvPct", 65],
    ["LTV of 72.5", "ltvPct", 72.5],
    ["loan-to-value of 72.5%", "ltvPct", 72.5],
    ["75% LTC", "ltcPct", 75],
    ["loan to cost 80%", "ltcPct", 80],
    ["9.5% debt yield", "debtYieldPct", 9.5],
    ["debt yield of 8", "debtYieldPct", 8],
    ["10% DY", "debtYieldPct", 10],
    ["1.25 DSCR", "dscr", 1.25],
    ["1.25x DSCR", "dscr", 1.25],
    ["DSCR of 1.35x", "dscr", 1.35],
    ["debt service coverage ratio 1.4", "dscr", 1.4],
    ["1.30x coverage", "dscr", 1.3],
    ["at 1.2x", "dscr", 1.2],
  ] as const)("reads %s", (text, field, value) => {
    expect(parseLoanDescription(text).profile[field]).toBe(value);
  });

  it("drops ratios outside their ranges", () => {
    expect(read("LTV 120%").set).toEqual({});
    expect(read("debt yield 60%").set).toEqual({});
    expect(read("DSCR 7.5").set).toEqual({});
    // A coverage figure next to "LTV" with no percent sign is not an LTV.
    expect(read("DSCR 1.25 LTV").set).toEqual({ dscr: 1.25 });
    // A fraction is not a percent.
    expect(read("LTV 0.65, $3M bridge").set).toEqual({ program: "PRIVATE_BRIDGE", loanAmountCents: $(3_000_000) });
    expect(read("debt yield of 0.09").set).toEqual({});
  });

  it.each([
    ["HUD 232 refinance", "HUD_232"],
    ["HUD-232 loan", "HUD_232"],
    ["232/223(f) refi", "HUD_232"],
    ["skilled nursing facility", "HUD_232"],
    ["assisted living in Ohio", "HUD_232"],
    ["HUD 223(f) refi on a nursing home", "HUD_232"],
    ["221(d)(4) new construction", "HUD_MULTIFAMILY"],
    ["HUD 223(f) on apartments", "HUD_MULTIFAMILY"],
    ["HUD multifamily refi", "HUD_MULTIFAMILY"],
    ["SBA 7(a) for a car wash", "SBA_7A"],
    ["SBA 7a", "SBA_7A"],
    ["SBA 504 for an owner-user", "SBA_504"],
    ["hotel CMBS", "HOTEL_CMBS"],
    ["PIP bridge on a hotel", "PIP_BRIDGE"],
    ["property improvement plan financing", "PIP_BRIDGE"],
    ["agency loan", "AGENCY"],
    ["Fannie DUS", "AGENCY"],
    ["Freddie Optigo SBL", "AGENCY"],
    ["bank loan", "BANK_LIFE_CO"],
    ["life co execution", "BANK_LIFE_CO"],
    ["life company", "BANK_LIFE_CO"],
    ["bridge loan", "PRIVATE_BRIDGE"],
    ["bridge-to-HUD on a memory care", "PRIVATE_BRIDGE"],
    ["hard money", "HARD_MONEY"],
    ["fix and flip", "HARD_MONEY"],
    ["ground-up construction", "CONSTRUCTION"],
    ["construction loan", "CONSTRUCTION"],
    ["hard money bridge", "HARD_MONEY"],
    ["$4.2M bridge on an assisted living", "PRIVATE_BRIDGE"],
  ] as const)("maps %s to %s", (text, program) => {
    expect(parseLoanDescription(text).profile.program).toBe(program);
  });

  it.each([
    // The requested product, not existing debt, an exit or the building's history.
    ["Bridge loan to take out the construction loan on a new 150-unit multifamily in Dallas", "PRIVATE_BRIDGE"],
    ["Refinancing a maturing CMBS loan on an office building with a bank loan", "BANK_LIFE_CO"],
    ["Bridge loan with an agency takeout, 100 units in Atlanta", "PRIVATE_BRIDGE"],
    ["Bridge with an exit to agency on a 100-unit multifamily", "PRIVATE_BRIDGE"],
    ["Bank loan to pay off the existing hard money loan", "BANK_LIFE_CO"],
    ["Agency refi to pay off a maturing bridge loan", "AGENCY"],
    ["conduit loan on a 200-key hotel", "HOTEL_CMBS"],
    ["Former bank branch, retail, $3M", null],
    // CMBS outside hospitality is not a program the matcher has.
    ["CMBS loan on an office building", null],
  ] as const)("reads the requested program from %j", (text, program) => {
    expect(parseLoanDescription(text).profile.program).toBe(program);
  });

  it("reads the asset class of the property today, not what it was", () => {
    expect(parseLoanDescription("Former bank branch, retail, $3M").profile.assetClass).toBe("COMMERCIAL");
    expect(parseLoanDescription("Formerly a hotel, now 80 apartments").profile.assetClass).toBe("MULTIFAMILY");
  });

  it("leaves the program empty when no loan type is named", () => {
    expect(parseLoanDescription("$5M on apartments in Dallas").profile.program).toBeNull();
    // Plain "SBA" could be 7(a) or 504: not guessed.
    expect(parseLoanDescription("SBA loan for a hotel").profile.program).toBeNull();
  });

  it.each([
    ["60-unit multifamily", "MULTIFAMILY"],
    ["garden apartments", "MULTIFAMILY"],
    ["120-key hotel", "HOSPITALITY"],
    ["a motel", "HOSPITALITY"],
    ["skilled nursing", "SENIOR_LIVING"],
    ["memory care", "SENIOR_LIVING"],
    ["HUD 232", "SENIOR_LIVING"],
    ["office building", "COMMERCIAL"],
    ["self-storage", "COMMERCIAL"],
    ["retail strip center", "COMMERCIAL"],
    ["industrial warehouse", "COMMERCIAL"],
  ] as const)("maps %s to the %s asset class", (text, asset) => {
    expect(parseLoanDescription(text).profile.assetClass).toBe(asset);
  });

  it("reads lien position, recourse and time to close", () => {
    expect(read("second lien").set).toEqual({ lienPosition: "second" });
    expect(read("2nd position").set).toEqual({ lienPosition: "second" });
    expect(read("first lien").set).toEqual({ lienPosition: "first" });
    expect(read("non-recourse").set).toEqual({ requiresNonRecourse: true });
    expect(read("nonrecourse please").set).toEqual({ requiresNonRecourse: true });
    expect(read("recourse is fine").set).toEqual({ requiresNonRecourse: false });
    expect(read("full recourse").set).toEqual({ requiresNonRecourse: false });
    expect(read("needs to close in 30 days").set).toEqual({ targetCloseDays: 30 });
    expect(read("close in 3 weeks").set).toEqual({ targetCloseDays: 21 });
    expect(read("closing in 2 months").set).toEqual({ targetCloseDays: 60 });
    expect(read("30-day close").set).toEqual({ targetCloseDays: 30 });
    expect(read("closing in thirty days").set).toEqual({ targetCloseDays: 30 });
    expect(read("fund within 45 days").set).toEqual({ targetCloseDays: 45 });
  });

  it.each([
    ["Non-recourse not required, sponsor will sign a guarantee", false],
    ["Borrower does not need non-recourse, $4M bridge", false],
    ["doesn't need non-recourse", false],
    ["no need for non-recourse", false],
    ["Agency refi in Atlanta, sponsor is fine with recourse", false],
    ["recourse is ok", false],
    ["needs non-recourse; the sponsor won't sign a guarantee", true],
    ["non-recourse with standard carve-outs", true],
  ] as const)("reads recourse, negations included, from %j", (text, needsNonRecourse) => {
    expect(parseLoanDescription(text).profile.requiresNonRecourse).toBe(needsNonRecourse);
  });

  it.each([
    // A leverage range reads as its higher end, whichever side the name is on.
    ["LTV 60-65%", "ltvPct", 65],
    ["60-65% LTV", "ltvPct", 65],
    ["LTV of 60 to 65%", "ltvPct", 65],
    ["60% to 65% LTV", "ltvPct", 65],
    ["LTC 70-75%", "ltcPct", 75],
    ["LTV 60-65 and DSCR 1.2", "ltvPct", 65],
    // A coverage range reads as its lower end.
    ["DSCR 1.20-1.25x", "dscr", 1.2],
    ["1.25-1.30x DSCR", "dscr", 1.25],
    ["debt yield 8-9%", "debtYieldPct", 8],
    ["DSCR of at least 1.25", "dscr", 1.25],
    ["DSCR above 1.2x", "dscr", 1.2],
    ["minimum DSCR of 1.3", "dscr", 1.3],
    ["LTV no more than 70%", "ltvPct", 70],
    ["LTV not to exceed 65%", "ltvPct", 65],
    ["debt yield of at least 9%", "debtYieldPct", 9],
  ] as const)("reads %j", (text, field, value) => {
    expect(parseLoanDescription(text).profile[field]).toBe(value);
  });

  it("reads LTC against the total project cost, not hard costs", () => {
    expect(worked("$12M construction loan, hard costs $15M, total project cost $20M").ltcPct).toBe(60);
  });

  it("does not read an equity multiple as a DSCR", () => {
    expect(read("1.8x equity multiple, $4M bridge").set).toEqual({ program: "PRIVATE_BRIDGE", loanAmountCents: $(4_000_000) });
    expect(parseLoanDescription("targeting a 2.1x multiple on equity, 1.3x DSCR").profile.dscr).toBe(1.3);
  });

  it.each([
    "Sponsor closed on the property 6 months ago and now needs a $4M bridge refi",
    "Looking for bridge funding, 24 month term",
    "bought it 2 years ago, funded the renovation 3 months later",
    "need a 36 month loan with 12 months interest only",
    "closing costs paid, 5 year term",
  ])("does not read a past event or the loan term as time to close: %j", (text) => {
    expect(parseLoanDescription(text).profile.targetCloseDays).toBeNull();
  });

  it.each([
    ["$6M bridge to pay off the existing second lien", null],
    ["the existing first mortgage of $3M matures, need a $5M bridge", null],
    ["second lien behind the existing first mortgage", "second"],
    ["$2M second lien", "second"],
  ] as const)("reads the lien position of the requested loan from %j", (text, lien) => {
    expect(parseLoanDescription(text).profile.lienPosition).toBe(lien);
  });

  it.each(["", "   ", "Something about a loan with no details", "needs to close by end of month", "call me back tomorrow", "60 units, 3 stories, built 1990"])(
    "leaves every field empty for %j",
    (text) => {
      expect(read(text)).toEqual({ set: {}, found: [] });
    },
  );

  it("reads masked text without guessing what was masked", () => {
    expect(read("SSN [REDACTED:ssn], acct [REDACTED:account_number], $3M bridge").set).toEqual({ program: "PRIVATE_BRIDGE", loanAmountCents: $(3_000_000) });
  });

  it("is deterministic", () => {
    const text = "PIP bridge on a 150-key hotel in Orlando FL, $9M, second lien";
    expect(parseLoanDescription(text)).toEqual(parseLoanDescription(text));
  });
});

describe("sanitizeIntake", () => {
  it("keeps values in range and drops the rest", () => {
    const ok = sanitizeIntake({ program: "AGENCY", loanAmountCents: $(4_200_000), propertyValueCents: $(6_000_000), totalCostCents: $(20_000_000_000), propertyState: "tx", assetClass: "MULTIFAMILY", ltvPct: 70.456, ltcPct: 100, dscr: 1.25, debtYieldPct: 50, lienPosition: "second", requiresNonRecourse: false, targetCloseDays: 29.6 });
    expect(ok).toEqual({ program: "AGENCY", loanAmountCents: $(4_200_000), propertyValueCents: $(6_000_000), totalCostCents: $(20_000_000_000), propertyState: "TX", assetClass: "MULTIFAMILY", ltvPct: 70.46, ltcPct: 100, dscr: 1.25, debtYieldPct: 50, lienPosition: "second", requiresNonRecourse: false, targetCloseDays: 30 });
    const bad = sanitizeIntake({ program: "MEZZ", loanAmountCents: $(49_999), propertyValueCents: $(49_999), totalCostCents: $(20_000_000_001), propertyState: "ZZ", assetClass: "LAND", ltvPct: 0, ltcPct: 100.01, dscr: 5.01, debtYieldPct: -1, lienPosition: "third", requiresNonRecourse: "yes", targetCloseDays: 731 });
    expect(bad).toEqual(emptyIntake());
    expect(sanitizeIntake({ loanAmountCents: $(2_000_000_001) }).loanAmountCents).toBeNull();
    expect(sanitizeIntake({ loanAmountCents: Number.NaN, ltvPct: Number.POSITIVE_INFINITY, targetCloseDays: 0 })).toEqual(emptyIntake());
  });

  it("refuses a fraction where a percent belongs, and keeps realistic floors", () => {
    // 0.7 is not a 0.7% LTV: it is refused, not converted.
    expect(sanitizeIntake({ ltvPct: 0.7, ltcPct: 0.8, debtYieldPct: 0.09 })).toEqual(emptyIntake());
    expect(sanitizeIntake({ ltvPct: 1, ltcPct: 1, debtYieldPct: 1 })).toEqual(emptyIntake());
    expect(sanitizeIntake({ ltvPct: 4.99, ltcPct: 4.99 })).toEqual(emptyIntake());
    expect(sanitizeIntake({ ltvPct: 5, ltcPct: 5, debtYieldPct: 1.01 })).toMatchObject({ ltvPct: 5, ltcPct: 5, debtYieldPct: 1.01 });
    // DSCR is a multiple: 0.9x is a real (weak) coverage.
    expect(sanitizeIntake({ dscr: 0.9 }).dscr).toBe(0.9);
  });
});

describe("setFields", () => {
  it("lists the fields that are set, in field order", () => {
    expect(setFields({ ...emptyIntake(), requiresNonRecourse: true, program: "PRIVATE_BRIDGE", ltvPct: 70, loanAmountCents: $(4_000_000) })).toEqual(["program", "loanAmountCents", "ltvPct", "requiresNonRecourse"]);
    expect(setFields(emptyIntake())).toEqual([]);
  });
});

describe("combineReads", () => {
  const rules: IntakeProfile = { ...emptyIntake(), program: "PRIVATE_BRIDGE", propertyState: "LA", loanAmountCents: $(2_000_000), dscr: 1.4 };
  const current: IntakeProfile = { ...emptyIntake(), program: "PRIVATE_BRIDGE", propertyState: "CA", loanAmountCents: $(5_000_000) };

  it("uses the rules alone when there is no AI read", () => {
    expect(combineReads({ current: null, rules, ai: null })).toEqual(rules);
    // A follow-up read by the rules alone lays its values over the current ones.
    expect(combineReads({ current, rules, ai: null })).toEqual({ ...current, propertyState: "LA", loanAmountCents: $(2_000_000), dscr: 1.4 });
  });

  it("takes every value the AI sets, and the rules only where it says null", () => {
    const ai: IntakeProfile = { ...emptyIntake(), program: "AGENCY", propertyState: "CA" };
    expect(combineReads({ current: null, rules, ai })).toEqual({ ...rules, program: "AGENCY", propertyState: "CA" });
  });

  it("on a follow-up, keeps a current value the AI left null; the rules fill only an empty field", () => {
    const ai: IntakeProfile = { ...emptyIntake(), propertyState: "CA" };
    expect(combineReads({ current, rules, ai })).toEqual({ ...current, dscr: 1.4 });
  });

  it("works out ratios only from a value or cost the AI read, when it ran", () => {
    const withValue: IntakeProfile = { ...rules, propertyValueCents: $(25_000_000), totalCostCents: $(30_000_000) };
    expect(combineReads({ current: null, rules: withValue, ai: null })).toMatchObject({ propertyValueCents: $(25_000_000), totalCostCents: $(30_000_000) });
    expect(combineReads({ current: null, rules: withValue, ai: emptyIntake() })).toMatchObject({ propertyValueCents: null, totalCostCents: null });
    expect(combineReads({ current: null, rules: withValue, ai: { ...emptyIntake(), propertyValueCents: $(8_000_000) } }).propertyValueCents).toBe($(8_000_000));
    // On a follow-up the current figures stay unless the AI changes them.
    expect(combineReads({ current: { ...current, propertyValueCents: $(8_000_000) }, rules: withValue, ai: emptyIntake() }).propertyValueCents).toBe($(8_000_000));
  });
});

describe("workedOutRatios", () => {
  const p: IntakeProfile = { ...emptyIntake(), loanAmountCents: $(5_000_000), propertyValueCents: $(8_000_000), totalCostCents: $(10_000_000) };
  it("works out LTV and LTC from the loan, the value and the total cost when they are not stated", () => {
    expect(workedOutRatios(p)).toEqual({ ltvPct: 62.5, ltcPct: 50 });
    expect(workedOutRatios({ ...p, ltvPct: 70, ltcPct: 55 })).toEqual({ ltvPct: null, ltcPct: null });
  });
  it("follows the loan amount, so a corrected loan never leaves a stale ratio", () => {
    expect(workedOutRatios({ ...p, loanAmountCents: $(6_000_000) })).toEqual({ ltvPct: 75, ltcPct: 60 });
    expect(workedOutRatios({ ...p, loanAmountCents: null })).toEqual({ ltvPct: null, ltcPct: null });
  });
  it("gives nothing when the result is out of range", () => {
    expect(workedOutRatios({ ...p, loanAmountCents: $(9_000_000), totalCostCents: null })).toEqual({ ltvPct: null, ltcPct: null }); // over 100%
    expect(workedOutRatios({ ...p, propertyValueCents: $(200_000_000) })).toMatchObject({ ltvPct: null }); // under 5%
  });
});

describe("toDealProfile", () => {
  it("uses a worked-out LTV and LTC where none is stated", () => {
    const p: IntakeProfile = { ...emptyIntake(), program: "PRIVATE_BRIDGE", loanAmountCents: $(5_000_000), propertyValueCents: $(8_000_000), totalCostCents: $(10_000_000) };
    expect(toDealProfile(p)).toMatchObject({ loanAmountCents: $(5_000_000), ltvPct: 62.5, ltcPct: 50 });
    expect(toDealProfile({ ...p, ltvPct: 70 })).toMatchObject({ ltvPct: 70, ltcPct: 50 });
  });

  it("needs a program, and fills the desk's defaults for lien and recourse", () => {
    expect(toDealProfile(emptyIntake())).toBeNull();
    expect(toDealProfile({ ...emptyIntake(), program: "AGENCY", propertyState: "TX" })).toEqual({
      dealId: null,
      program: "AGENCY",
      loanAmountCents: null,
      propertyState: "TX",
      assetClass: null,
      ltvPct: null,
      ltcPct: null,
      dscr: null,
      debtYieldPct: null,
      lienPosition: "first",
      requiresNonRecourse: false,
      targetCloseDays: null,
      franchise: null,
    });
  });
});

describe("STATE_OPTIONS", () => {
  it("lists the states, DC and territories by name, once each", () => {
    expect(STATE_OPTIONS.length).toBe(54);
    expect(new Set(STATE_OPTIONS.map((o) => o.value)).size).toBe(54);
    expect(STATE_OPTIONS[0]).toEqual({ value: "AL", label: "Alabama" });
    expect(STATE_OPTIONS.find((o) => o.value === "DC")).toEqual({ value: "DC", label: "District of Columbia" });
    expect(INTAKE_FIELDS.length).toBe(13);
  });
});
