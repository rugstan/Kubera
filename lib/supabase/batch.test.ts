import { describe, expect, it } from "vitest";
import { IN_CHUNK_SIZE, chunk, selectAllPages } from "./batch";
import { fakePostgrest } from "./fake-postgrest";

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
