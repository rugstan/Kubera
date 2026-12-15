import { describe, expect, it } from "vitest";
import { IN_CHUNK_SIZE, chunk, selectAllPages } from "./batch";
import { fakePostgrest, projectRow } from "./fake-postgrest";

describe("chunk", () => {
  it("splits a list into chunks of at most the given size, in order", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 2)).toEqual([]);
    const ids = Array.from({ length: 250 }, (_, i) => `id-${i}`);
    const parts = chunk(ids);
    expect(parts.map((p) => p.length)).toEqual([IN_CHUNK_SIZE, IN_CHUNK_SIZE, 50]);
    expect(parts.flat()).toEqual(ids);
  });

  it("refuses a size below one", () => {
    expect(() => chunk([1], 0)).toThrow(RangeError);
    expect(() => chunk([1], 1.5)).toThrow(RangeError);
  });
});

describe("selectAllPages", () => {
  const rows = Array.from({ length: 2_345 }, (_, i) => ({ id: String(i).padStart(5, "0") }));

  it("reads every page", async () => {
    const { db, requests } = fakePostgrest({ t: rows });
    const out = await selectAllPages<{ id: string }>("read t", (from, to) => db.from("t").select("id").order("id").range(from, to));
    expect(out).toHaveLength(2_345);
    expect(requests.map((r) => r.range)).toEqual([[0, 999], [1_000, 1_999], [2_000, 2_999], [2_345, 3_344]]);
  });

  it("does not skip rows when the server caps a page below the page size", async () => {
    const { db } = fakePostgrest({ t: rows }, { maxRows: 300 });
    const out = await selectAllPages<{ id: string }>("read t", (from, to) => db.from("t").select("id").order("id").range(from, to));
    expect(out.map((r) => r.id)).toEqual(rows.map((r) => r.id));
  });

  it("raises a database error with what was being read", async () => {
    const { db } = fakePostgrest({ t: rows }, { fail: () => "permission denied" });
    await expect(selectAllPages("read t", (from, to) => db.from("t").select("id").range(from, to))).rejects.toThrow("read t failed: permission denied");
  });
});

describe("fakePostgrest select lists", () => {
  const row = { id: "a", deal_id: "d", status: "open", new_row: { stage: "intake", amount: 5, nested: { k: 1 } } };

  it("returns only the selected columns, so a wrong column list fails the test that uses it", async () => {
    const { db, requests } = fakePostgrest({ t: [row] });
    expect((await db.from("t").select("id")).data).toEqual([{ id: "a" }]);
    expect((await db.from("t").select("id, status").eq("deal_id", "d")).data).toEqual([{ id: "a", status: "open" }]);
    expect((await db.from("t").select("*")).data).toEqual([row]);
    expect((await db.from("t").select()).data).toEqual([row]);
    expect(requests.map((r) => r.select)).toEqual(["id", "id, status", "*", null]);
  });

  it("supports aliases and JSON paths as PostgREST does", () => {
    expect(projectRow(row, "row_id:id, stage:new_row->>stage")).toEqual({ row_id: "a", stage: "intake" });
    // Unaliased paths are named after the last key; ->> is text, -> keeps JSON.
    expect(projectRow(row, "new_row->>amount, new_row->nested")).toEqual({ amount: "5", nested: { k: 1 } });
    expect(projectRow(row, "new_row->>missing")).toEqual({ missing: null });
  });

  it("refuses an unknown column or an embedded resource instead of ignoring it", () => {
    expect(() => projectRow(row, "id, nope")).toThrow('column "nope" does not exist');
    expect(() => projectRow(row, "id, deals(name)")).toThrow("embedded resources are not supported");
  });

  it("projects what an insert hands back", async () => {
    const { db } = fakePostgrest({ t: [] });
    expect((await db.from("t").insert({ id: "b", deal_id: "d", status: "open" }).select("id").single()).data).toEqual({ id: "b" });
  });
});
