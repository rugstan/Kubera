// SupabaseLenderMatchStore.listBoxes reads every credit box, page by page,
// against a fake PostgREST client: the research load alone is 417 boxes, and a
// single capped read used to drop everything past the first 1,000.
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { SupabaseLenderMatchStore } = await import("./store-supabase");

type Op = [string, unknown[]];

/**
 * Fake PostgREST client: answers `table`'s rows in order, honoring .range(),
 * and caps every answer at `maxRows` like a server-side max-rows setting.
 */
function fakeDb(rows: Record<string, unknown>[], maxRows = Infinity) {
  const calls: Op[][] = [];
  const db = {
    from(table: string) {
      const ops: Op[] = [["from", [table]]];
      calls.push(ops);
      const builder: Record<string, unknown> = new Proxy(
        {},
        {
          get(_t, prop: string) {
            if (prop === "then") {
              const range = ops.find(([op]) => op === "range")?.[1] as [number, number] | undefined;
              const page = range ? rows.slice(range[0], Math.min(range[1] + 1, range[0] + maxRows)) : rows.slice(0, maxRows);
              return (resolve: (v: unknown) => void) => resolve({ data: page, error: null });
            }
            return (...args: unknown[]) => {
              ops.push([prop, args]);
              return builder;
            };
          },
        },
      );
      return builder;
    },
  };
  return { db: db as unknown as SupabaseClient, calls };
}

const boxRow = (i: number) => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  label: `Box ${String(i).padStart(5, "0")}`,
  lender_id: null,
  partner_id: `p${i}`,
  source: "partner_registration",
  status: "pending_review",
  programs: ["HUD_232"],
  asset_classes: [],
  states: [],
  min_loan_cents: "100000000",
  max_loan_cents: null,
  max_ltv_pct: "75",
  max_ltc_pct: null,
  min_dscr: "1.25",
  min_debt_yield_pct: null,
  lien_positions: ["first"],
  recourse: null,
  max_term_months: null,
  max_amortization_months: null,
  max_io_months: null,
  rate_min_pct: null,
  rate_max_pct: null,
  origination_fee_pct: null,
  broker_compensation_pct: null,
  typical_close_days: null,
  franchise_requirements: null,
  notes: null,
  verified_at: null,
  verified_by: null,
  reviewed_at: null,
  reviewed_by: null,
  review_note: null,
  record_version: 1,
  created_at: "2026-11-05T00:00:00Z",
  updated_at: "2026-11-05T00:00:00Z",
  updated_by: "seed",
});

describe("SupabaseLenderMatchStore.listBoxes", () => {
  it("reads every box past the first 1,000, in pages that start after what came back", async () => {
    const rows = Array.from({ length: 2_417 }, (_, i) => boxRow(i + 1));
    const { db, calls } = fakeDb(rows);
    const boxes = await new SupabaseLenderMatchStore(db).listBoxes();
    expect(boxes).toHaveLength(2_417);
    expect(new Set(boxes.map((b) => b.id)).size).toBe(2_417);
    expect(boxes.at(-1)).toMatchObject({ label: "Box 02417", minLoanCents: 100_000_000, maxLtvPct: 75, minDscr: 1.25, recordVersion: 1 });
    // Three full or partial pages and one empty read that ends the loop.
    expect(calls.map((ops) => ops.find(([op]) => op === "range")?.[1])).toEqual([
      [0, 999],
      [1000, 1999],
      [2000, 2999],
      [2417, 3416],
    ]);
    // A stable order: label, then id, so rows with the same label never move between pages.
    for (const ops of calls) expect(ops.filter(([op]) => op === "order").map(([, args]) => args[0])).toEqual(["label", "id"]);
  });

  it("does not skip rows when the server returns fewer rows than a page asked for", async () => {
    const rows = Array.from({ length: 1_250 }, (_, i) => boxRow(i + 1));
    const { db } = fakeDb(rows, 400);
    const boxes = await new SupabaseLenderMatchStore(db).listBoxes();
    expect(boxes.map((b) => b.id)).toEqual(rows.map((r) => r.id));
  });

  it("keeps the status and lender filters on every page", async () => {
    const { db, calls } = fakeDb(Array.from({ length: 1_001 }, (_, i) => boxRow(i + 1)));
    await new SupabaseLenderMatchStore(db).listBoxes({ status: "approved", lenderId: "20000000-0000-4000-8000-000000000001" });
    expect(calls).toHaveLength(3);
    for (const ops of calls) {
      expect(ops).toContainEqual(["eq", ["status", "approved"]]);
      expect(ops).toContainEqual(["eq", ["lender_id", "20000000-0000-4000-8000-000000000001"]]);
      expect(ops.some(([op]) => op === "limit")).toBe(false);
    }
  });

  it("returns an empty list for an empty table, after one read", async () => {
    const { db, calls } = fakeDb([]);
    expect(await new SupabaseLenderMatchStore(db).listBoxes()).toEqual([]);
    expect(calls).toHaveLength(1);
  });
});
