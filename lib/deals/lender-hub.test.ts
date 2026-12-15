import { describe, expect, it } from "vitest";
import { NOW, creditBox, panelLender } from "@/lib/agents/lenders/test-fixtures";
import type { CreditBox } from "@/lib/agents/lenders/types";
import { boxCountLabel, boxCountsByLender, boxDefaultsFromLender, lenderDefaultsFromBox, lenderGoLive, lenderNameClash, lenderNameKey, profileBoxConflicts } from "./lender-hub";

const DAY = 86_400_000;
const box = (over: Partial<CreditBox>) => creditBox({ label: "HUD West", status: "approved", programs: ["HUD_232"], states: [], minLoanCents: null, maxLoanCents: null, ...over });

describe("profileBoxConflicts", () => {
  const lender = panelLender({ programs: ["HUD_232", "HUD_MULTIFAMILY"], minLoanCents: 200_000_000, maxLoanCents: 5_000_000_000, states: ["CA", "NV"] });
  const texts = (l: Parameters<typeof profileBoxConflicts>[0], boxes: Parameters<typeof profileBoxConflicts>[1]) => profileBoxConflicts(l, boxes).map((c) => c.text);

  it("is empty when every live box sits inside the profile", () => {
    expect(texts(lender, [box({ minLoanCents: 200_000_000, maxLoanCents: 5_000_000_000, states: ["CA"] }), box({ label: "Pending", status: "pending_review", minLoanCents: 300_000_000, maxLoanCents: 900_000_000, states: ["NV", "CA"] })])).toEqual([]);
    expect(texts(lender, [])).toEqual([]);
  });

  it("names a program the profile does not list", () => {
    expect(texts(lender, [box({ programs: ["HUD_232", "SBA_504", "SBA_7A"], minLoanCents: 200_000_000, maxLoanCents: 5_000_000_000, states: ["CA"] })])).toEqual(["“HUD West” lists SBA 504 and SBA 7(a), which the lending profile does not."]);
  });

  it("names a box that starts below the minimum or goes above the maximum", () => {
    expect(texts(lender, [box({ minLoanCents: 100_000_000, maxLoanCents: 6_000_000_000, states: ["CA"] })])).toEqual([
      "“HUD West” starts at $1,000,000.00, below the profile's minimum of $2,000,000.00.",
      "“HUD West” goes up to $60,000,000.00, above the profile's maximum of $50,000,000.00.",
    ]);
  });

  it("treats a box's open end as unbounded, so it reaches past a lender's limit", () => {
    const fiveTo25 = panelLender({ programs: ["HUD_232"], minLoanCents: 500_000_000, maxLoanCents: 2_500_000_000, states: [] });
    // "From $30M, no max" against a $5M–$25M lender.
    expect(texts(fiveTo25, [box({ minLoanCents: 3_000_000_000, maxLoanCents: null })])).toEqual(["“HUD West” states no maximum loan, but the profile's maximum is $25,000,000.00."]);
    // "Up to $2M" against a $5M minimum.
    expect(texts(fiveTo25, [box({ minLoanCents: null, maxLoanCents: 200_000_000 })])).toEqual(["“HUD West” states no minimum loan, but the profile's minimum is $5,000,000.00."]);
    // No size limits at all is outside a bounded lender, as a nationwide box is outside a lender that lists states.
    expect(texts(fiveTo25, [box({ minLoanCents: null, maxLoanCents: null })])).toEqual([
      "“HUD West” states no minimum loan, but the profile's minimum is $5,000,000.00.",
      "“HUD West” states no maximum loan, but the profile's maximum is $25,000,000.00.",
    ]);
    // A lender bounded on one side only is compared on that side only.
    expect(texts(panelLender({ programs: ["HUD_232"], minLoanCents: 500_000_000, maxLoanCents: null, states: [] }), [box({ minLoanCents: 600_000_000, maxLoanCents: null })])).toEqual([]);
  });

  it("does not limit a box where the lender leaves its range or states open", () => {
    const open = panelLender({ programs: ["HUD_232"], minLoanCents: null, maxLoanCents: null, states: [] });
    expect(texts(open, [box({ minLoanCents: 1, maxLoanCents: 999_999_999_900 }), box({ minLoanCents: null, maxLoanCents: null, states: ["TX"] })])).toEqual([]);
  });

  it("flags a nationwide box, or states outside the profile's, when the profile names states", () => {
    const inside = { minLoanCents: 200_000_000, maxLoanCents: 5_000_000_000 };
    expect(texts(lender, [box({ ...inside, states: [] })])).toEqual(["“HUD West” is nationwide, but the profile lends only in CA and NV."]);
    expect(texts(lender, [box({ ...inside, states: ["AZ", "CA", "OR"] })])).toEqual(["“HUD West” names AZ and OR, which the profile's states do not include."]);
  });

  it("ignores rejected and retired boxes", () => {
    const wild = { programs: ["SBA_504" as const], minLoanCents: 1, maxLoanCents: 5_000_000_000, states: [] };
    expect(texts(lender, [box({ ...wild, status: "rejected" }), box({ ...wild, status: "retired" })])).toEqual([]);
    expect(texts(lender, [box({ ...wild, status: "pending_review", states: ["CA"] })])).toHaveLength(2);
  });

  it("gives every sentence a unique key, even for two boxes with the same label and id", () => {
    const twin = box({ minLoanCents: null, maxLoanCents: null, states: [] });
    const keys = profileBoxConflicts(lender, [twin, twin]).map((c) => c.key);
    expect(keys).toHaveLength(6);
    expect(new Set(keys).size).toBe(6);
  });
});

describe("lenderNameKey and lenderNameClash", () => {
  const lenders = [
    { id: "a", name: "Sample Private Fund (demo)" },
    { id: "b", name: "Example  Community Bank" },
  ];

  it("compares names trimmed, case-insensitive and with runs of spaces as one", () => {
    expect(lenderNameKey("  Example   COMMUNITY bank ")).toBe("example community bank");
    expect(lenderNameClash(" sample private fund (DEMO) ", lenders)).toEqual(lenders[0]);
    expect(lenderNameClash("Example Community Bank", lenders)).toEqual(lenders[1]);
    expect(lenderNameClash("Sample Private Fund II", lenders)).toBeNull();
  });

  it("lets a lender keep or re-case its own name", () => {
    expect(lenderNameClash("SAMPLE PRIVATE FUND (demo)", lenders, "a")).toBeNull();
    expect(lenderNameClash("Sample Private Fund (demo)", lenders, "b")).toEqual(lenders[0]);
  });
});

describe("lenderGoLive", () => {
  const ready = panelLender({ active: true, category: "STATE_BANK", categoryEvidenceRef: "DFPI 1234", verifiedAt: new Date(NOW.getTime() - 10 * DAY).toISOString(), contactEmail: "deals@bank.example" });
  const met = (items: ReturnType<typeof lenderGoLive>) => Object.fromEntries(items.map((i) => [i.key, i.met]));

  it("passes all five for an active, evidenced, freshly verified lender with an email and an approved box", () => {
    const items = lenderGoLive(ready, [box({})], NOW);
    expect(items.map((i) => i.key)).toEqual(["active", "category", "verified", "email", "box"]);
    expect(items.every((i) => i.met && i.detail === null)).toBe(true);
  });

  it("says why each item is unmet and where to fix it", () => {
    const items = lenderGoLive({ active: false, category: "UNKNOWN", categoryEvidenceRef: null, verifiedAt: null, contactEmail: null }, [], NOW);
    expect(met(items)).toEqual({ active: false, category: false, verified: false, email: false, box: false });
    expect(items.map((i) => [i.key, i.href, i.detail])).toEqual([
      ["active", "#lender-status", "Inactive: reactivate it at the top of the page."],
      ["category", "#profile", "The category is unknown."],
      ["verified", "#profile", "Never verified."],
      ["email", "#contact-info", "Add a submission inbox or a primary contact with an email."],
      ["box", "#credit-boxes", "No credit box yet."],
    ]);
  });

  it("needs evidence for a known category", () => {
    expect(met(lenderGoLive({ ...ready, categoryEvidenceRef: "  " }, [box({})], NOW)).category).toBe(false);
    expect(lenderGoLive({ ...ready, categoryEvidenceRef: null }, [box({})], NOW)[1]!.detail).toBe("No charter or license reference is on file.");
  });

  it("is stale past 180 days", () => {
    const at = (days: number) => met(lenderGoLive({ ...ready, verifiedAt: new Date(NOW.getTime() - days * DAY).toISOString() }, [box({})], NOW)).verified;
    expect(at(180)).toBe(true);
    expect(at(181)).toBe(false);
    expect(lenderGoLive({ ...ready, verifiedAt: new Date(NOW.getTime() - 181 * DAY).toISOString() }, [], NOW)[2]!.detail).toBe("Last verified 181 days ago.");
  });

  it("counts only approved boxes, and says how many are waiting", () => {
    const items = lenderGoLive(ready, [box({ status: "pending_review" }), box({ status: "pending_review" }), box({ status: "rejected" })], NOW);
    expect(items[4]).toMatchObject({ met: false, detail: "2 waiting for broker review." });
  });
});

describe("boxCountsByLender and boxCountLabel", () => {
  const boxes = [
    box({ lenderId: "a", status: "approved" }),
    box({ lenderId: "a", status: "pending_review" }),
    box({ lenderId: "a", status: "pending_review" }),
    box({ lenderId: "b", status: "retired" }),
    box({ lenderId: null, status: "pending_review" }),
  ];

  it("groups boxes by linked lender and leaves unlinked boxes out", () => {
    const counts = boxCountsByLender(boxes);
    expect([...counts.keys()]).toEqual(["a", "b"]);
    expect(counts.get("a")).toEqual({ approved: 1, pending: 2, other: 0 });
    expect(counts.get("b")).toEqual({ approved: 0, pending: 0, other: 1 });
  });

  it("labels the list cell", () => {
    const counts = boxCountsByLender(boxes);
    expect(boxCountLabel(counts.get("a"))).toBe("1 approved · 2 in review");
    expect(boxCountLabel({ approved: 2, pending: 0, other: 3 })).toBe("2 approved");
    expect(boxCountLabel(counts.get("b"))).toBe("1 rejected or retired");
    expect(boxCountLabel(undefined)).toBe("No box");
  });
});

describe("boxDefaultsFromLender", () => {
  it("copies the lender's id, programs, states and size, and nothing else", () => {
    const lender = panelLender({ id: "l-9", programs: ["SBA_504"], states: ["CA"], minLoanCents: 100, maxLoanCents: 900 });
    const d = boxDefaultsFromLender(lender);
    expect(d).toEqual({ lenderId: "l-9", programs: ["SBA_504"], states: ["CA"], minLoanCents: 100, maxLoanCents: 900 });
    d.programs.push("SBA_7A");
    expect(lender.programs).toEqual(["SBA_504"]);
  });
});

describe("lenderDefaultsFromBox", () => {
  const reg = box({ label: "Harbor Bridge Capital · Debt fund (registration)", programs: ["PRIVATE_BRIDGE", "PIP_BRIDGE"], states: ["CA"], minLoanCents: 50_000_000, maxLoanCents: null });

  it("takes the organization's name, and the box's programs, states and size", () => {
    expect(lenderDefaultsFromBox(reg, "  Harbor Bridge Capital LLC ")).toEqual({ name: "Harbor Bridge Capital LLC", programs: ["PRIVATE_BRIDGE", "PIP_BRIDGE"], states: ["CA"], minLoanCents: 50_000_000, maxLoanCents: null });
  });

  it("falls back to the box label before its first separator", () => {
    expect(lenderDefaultsFromBox(reg, null).name).toBe("Harbor Bridge Capital");
    expect(lenderDefaultsFromBox({ ...reg, label: "Plain label" }, "").name).toBe("Plain label");
  });
});
