// The pipeline's MLDS column reads deal_disclosure_status for up to 1,000 deal
// ids. Sent as one `.in()` list that is about 37 KB of URL, which the API
// gateway refuses, and the column silently went blank.
import { describe, expect, it, vi } from "vitest";
import { fakePostgrest } from "@/lib/supabase/fake-postgrest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ supabaseAdmin: () => null, DOCUMENT_BUCKET: "deal-documents" }));
vi.mock("@/lib/approvals/server", () => ({ getApprovalService: async () => null }));

const { mldsByDeal } = await import("./data");

const ids = Array.from({ length: 1_000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
const statuses = ["required", "generated", "sent", "signed", "held_for_counsel", "not_required"];
const view = ids.map((deal_id, i) => ({ deal_id, mlds_status: statuses[i % statuses.length] }));

describe("pipeline MLDS lookup", () => {
  it("asks for 1,000 deals in chunks of 100 and returns every status", async () => {
    // The gateway refuses a request whose `.in()` list is longer than 150 ids.
    const { db, requests } = fakePostgrest({ deal_disclosure_status: view }, { maxInList: 150 });
    const out = await mldsByDeal(db, ids);
    expect(requests.map((r) => r.inLists)).toEqual(Array.from({ length: 10 }, () => [100]));
    // Unknown statuses (not_required) are left out, as before.
    expect(out.size).toBe(view.filter((r) => r.mlds_status !== "not_required").length);
    expect(out.get(ids[0]!)).toBe("required");
    expect(out.get(ids[999]!)).toBe(statuses[999 % statuses.length]);
  });

  it("shows nothing rather than a partial column when a chunk fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let n = 0;
    const { db } = fakePostgrest({ deal_disclosure_status: view }, { fail: () => (++n === 3 ? "connection reset" : null) });
    expect((await mldsByDeal(db, ids)).size).toBe(0);
    expect(console.error).toHaveBeenCalledWith("[pipeline] MLDS status lookup failed:", "connection reset");
    vi.restoreAllMocks();
  });

  it("makes no request without ids", async () => {
    const { db, requests } = fakePostgrest({});
    expect((await mldsByDeal(db, [])).size).toBe(0);
    expect(requests).toHaveLength(0);
  });
});
