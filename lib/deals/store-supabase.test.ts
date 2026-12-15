// SupabaseDealDeskStore's slim lender reads against a fake PostgREST client:
// listLenderOptions asks for five columns (not the ~42-column panel row) and
// pages through every lender; getLenderByName reads the one row with exactly
// that name, and null when several share it.
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { SupabaseDealDeskStore } = await import("./store-supabase");

type Op = [string, unknown[]];

/** Fake PostgREST client: each table answers its rows, honoring .range(), .eq() and .limit(). */
function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
  const calls: { table: string; ops: Op[] }[] = [];
  const db = {
    from(table: string) {
      const call = { table, ops: [] as Op[] };
      calls.push(call);
      const builder: Record<string, unknown> = new Proxy(
        {},
        {
          get(_t, prop: string) {
            if (prop === "then") {
              let rows = tables[table] ?? [];
              for (const [op, args] of call.ops) if (op === "eq") rows = rows.filter((r) => r[args[0] as string] === args[1]);
              const range = call.ops.find(([op]) => op === "range")?.[1] as [number, number] | undefined;
              if (range) rows = rows.slice(range[0], range[1] + 1);
              const limit = call.ops.find(([op]) => op === "limit")?.[1][0] as number | undefined;
              if (limit !== undefined) rows = rows.slice(0, limit);
              const single = call.ops.some(([op]) => op === "maybeSingle");
              return (resolve: (v: unknown) => void) => resolve({ data: single ? (rows[0] ?? null) : rows, error: null });
            }
            return (...args: unknown[]) => {
              call.ops.push([prop, args]);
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

const id = (i: number) => `20000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const lenderRow = (i: number, over: Record<string, unknown> = {}) => ({
  id: id(i),
  name: `Lender ${String(i).padStart(4, "0")}`,
  programs: ["HUD_232"],
  loan_types: ["hud_fha"],
  active: i % 2 === 0,
  category: "UNKNOWN",
  min_loan_cents: "100000000",
  max_loan_cents: null,
  fee_split_value: "0",
  contact_info_version: 1,
  submission_email: null,
  general_email: null,
  ...over,
});

describe("SupabaseDealDeskStore.listLenderOptions", () => {
  it("selects only the slim columns and pages through every lender", async () => {
    const rows = Array.from({ length: 1_384 }, (_, i) => lenderRow(i + 1));
    const { db, calls } = fakeDb({ lender_panel: rows });
    const options = await new SupabaseDealDeskStore(db).listLenderOptions();
    expect(options).toHaveLength(1_384);
    expect(options[1]).toEqual({ id: id(2), name: "Lender 0002", programs: ["HUD_232"], loanTypes: ["hud_fha"], active: true });
    expect(calls.every((c) => c.table === "lender_panel")).toBe(true);
    for (const c of calls) {
      expect(c.ops.find(([op]) => op === "select")?.[1]).toEqual(["id, name, programs, loan_types, active"]);
      expect(c.ops.filter(([op]) => op === "order").map(([, a]) => a[0])).toEqual(["name", "id"]);
    }
    expect(calls.map((c) => c.ops.find(([op]) => op === "range")?.[1])).toEqual([
      [0, 999],
      [1000, 1999],
      [1384, 2383],
    ]);
  });

  it("filters to active lenders on request", async () => {
    const { db, calls } = fakeDb({ lender_panel: [lenderRow(1), lenderRow(2)] });
    expect((await new SupabaseDealDeskStore(db).listLenderOptions({ activeOnly: true })).map((o) => o.id)).toEqual([id(2)]);
    expect(calls[0]!.ops).toContainEqual(["eq", ["active", true]]);
  });
});

describe("SupabaseDealDeskStore.getLenderByName", () => {
  it("reads the one row with exactly that name, with its active contacts for the recipient", async () => {
    const { db, calls } = fakeDb({
      lender_panel: [lenderRow(7, { name: "First Bank", submission_email: "deals@first.example" }), lenderRow(9, { name: "Other Bank" })],
      lender_contacts: [{ id: "c1", lender_id: id(7), full_name: "Kim Park", email: "kim@first.example", is_primary: true, status: "active" }],
    });
    const store = new SupabaseDealDeskStore(db);
    expect(await store.getLenderByName("First Bank")).toMatchObject({ id: id(7), name: "First Bank", contactEmail: "kim@first.example", contactName: "Kim Park", minLoanCents: 100_000_000 });
    const read = calls.find((c) => c.table === "lender_panel")!;
    expect(read.ops).toEqual(expect.arrayContaining([["eq", ["name", "First Bank"]], ["order", ["id"]], ["limit", [2]]]));
    expect(await store.getLenderByName("No Such Lender")).toBeNull();
  });

  it("returns null when two rows share the name", async () => {
    const { db } = fakeDb({ lender_panel: [lenderRow(7, { name: "First Bank" }), lenderRow(8, { name: "First Bank" })], lender_contacts: [] });
    expect(await new SupabaseDealDeskStore(db).getLenderByName("First Bank")).toBeNull();
  });
});

describe("SupabaseDealDeskStore.updateLender with expectedUpdatedAt", () => {
  it("adds the updated_at condition to the update and reports a missed row as a concurrent change", async () => {
    const stamp = "2026-12-01T10:00:00.123456+00:00";
    const { db, calls } = fakeDb({ lender_panel: [lenderRow(3, { updated_at: stamp })], lender_contacts: [] });
    const store = new SupabaseDealDeskStore(db);
    expect(await store.updateLender(id(3), { appetiteNotes: "x" }, "broker:ana", new Date(), { expectedUpdatedAt: stamp })).toMatchObject({ id: id(3) });
    expect(calls[0]!.ops).toEqual(expect.arrayContaining([["eq", ["id", id(3)]], ["eq", ["updated_at", stamp]]]));
    await expect(store.updateLender(id(3), { appetiteNotes: "y" }, "broker:ana", new Date(), { expectedUpdatedAt: "2026-11-01T00:00:00+00:00" })).rejects.toThrow(/modified concurrently/);
    // Without the option: no condition, and a missing row is "not found".
    await expect(store.updateLender(id(4), { appetiteNotes: "z" }, "broker:ana", new Date())).rejects.toThrow(/not found/);
    expect(calls.at(-1)!.ops.filter(([op]) => op === "eq")).toEqual([["eq", ["id", id(4)]]]);
  });
});
