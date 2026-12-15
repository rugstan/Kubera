// The documents list names each file's deal by looking deals up by lead id,
// up to 500 ids. Sent as one `.in()` list the URL is too long for the API
// gateway, and the error was ignored, so every row lost its deal name.
import { describe, expect, it, vi } from "vitest";
import type { StaffContext } from "@/lib/auth/dal";
import { fakePostgrest } from "@/lib/supabase/fake-postgrest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ supabaseAdmin: () => null, DOCUMENT_BUCKET: "deal-documents" }));

const { listDocuments } = await import("./data");

const leadId = (i: number) => `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const dealId = (i: number) => `20000000-0000-4000-8000-${String(i).padStart(12, "0")}`;

function tables(count: number) {
  return {
    documents: Array.from({ length: count }, (_, i) => ({
      id: `30000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      created_at: new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString(),
      kind: "rent_roll",
      file_name: `rent-roll-${i}.pdf`,
      content_type: "application/pdf",
      lead_id: leadId(i),
      storage_path: `${leadId(i)}/rent-roll-${i}.pdf`,
      scan_status: "clean",
    })),
    deals: Array.from({ length: count }, (_, i) => ({ id: dealId(i), name: `Deal ${i}`, lead_id: leadId(i) })),
  };
}

function ctx(db: ReturnType<typeof fakePostgrest>["db"]): StaffContext {
  return { accessToken: "token", principal: {} as StaffContext["principal"], services: { mode: "supabase", userClient: () => db } as unknown as StaffContext["services"] };
}

describe("listDocuments", () => {
  it("names the deal of all 500 documents, looking deals up 100 lead ids at a time", async () => {
    const { db, requests } = fakePostgrest(tables(500), { maxInList: 150 });
    const docs = await listDocuments(ctx(db));
    expect(docs).toHaveLength(500);
    expect(docs.every((d) => d.dealName === `Deal ${Number(d.fileName.match(/\d+/)![0])}`)).toBe(true);
    const dealLookups = requests.filter((r) => r.table === "deals");
    expect(dealLookups.map((r) => r.inLists)).toEqual(Array.from({ length: 5 }, () => [100]));
  });

  it("fails the page when a deal lookup fails instead of dropping the deal names", async () => {
    const { db } = fakePostgrest(tables(250), { fail: (r) => (r.table === "deals" ? "permission denied for table deals" : null) });
    await expect(listDocuments(ctx(db))).rejects.toThrow("deal lookup failed: permission denied for table deals");
  });

  it("filters by deal with one lookup and no lead-id list", async () => {
    const { db, requests } = fakePostgrest(tables(20));
    const docs = await listDocuments(ctx(db), { dealId: dealId(7) });
    expect(docs.map((d) => d.dealName)).toEqual(["Deal 7"]);
    expect(requests.filter((r) => r.table === "deals")).toHaveLength(1);
  });
});
