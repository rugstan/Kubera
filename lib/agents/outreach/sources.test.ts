// The outreach sweep's sources used to read one deal, project or lead at a
// time (up to ~900 sequential queries every five minutes). They now read in a
// few chunked batches. This test keeps the original implementation verbatim
// (legacyComposeSources below, from lib/agents/outreach/sources.ts before the
// change) and runs both against the same Supabase-shaped fixture, through the
// real Supabase stores and a PostgREST fake with the server's limits, then
// through a full sweep: what the chasers receive and send must be identical.
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { conditionFromRow, conditionToRow, fileFromRow, itemFromRow, itemToRow, supabaseChecklistStore } from "@/lib/checklists/supabase";
import { MemoryChecklistStore, type ChecklistStore } from "@/lib/checklists/store";
import type { ChecklistItemFile, DealChecklistItem } from "@/lib/checklists/types";
import type { Condition } from "@/lib/checklists/conditions";
import { toRow } from "@/lib/construction/rows";
import { MemoryConstructionStore, type ConstructionStore } from "@/lib/construction/store";
import { REPORT_TYPES, type ConstructionProject, type ConstructionReport, type ReportStatus } from "@/lib/construction/types";
import type { DealDeskStore } from "@/lib/deals/store";
import type { Deal } from "@/lib/deals/types";
import { SupabaseLeadSource, type LeadRecord, type LeadSource } from "@/lib/notify/leads";
import { fakePostgrest, type FakeRequest } from "@/lib/supabase/fake-postgrest";
import { SPEED_TIERS } from "./speed-to-lead";
import { runOutreachSweep } from "./sweep";
import { DAY, DAYTIME, makeCondition, makeHarness, makeItem } from "./testing";
import type { DealOutreachContext, OutreachSources, VendorOrderContext } from "./sources";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ supabaseAdmin: () => null, DOCUMENT_BUCKET: "deal-documents" }));

const { composeSources, supabaseHotLeads } = await import("./sources");
const { SupabaseConstructionStore } = await import("@/lib/construction/store-supabase");

// --- The implementation before the change, verbatim ------------------------------

const VENDOR_STATUSES: ReadonlySet<string> = new Set(["ordered", "in_progress", "revision_requested"]);
const MAX_DEALS = 300;

type LegacyDeps = {
  checklists: ChecklistStore;
  deals: Pick<DealDeskStore, "listDeals">;
  construction?: Pick<ConstructionStore, "listProjects" | "listReports"> | null;
  leads: LeadSource;
  hotLeadIds?: (sinceIso: string) => Promise<string[]>;
};

function legacyComposeSources(d: LegacyDeps): OutreachSources {
  return {
    async activeDeals() {
      const deals = (await d.deals.listDeals({ openOnly: true, limit: MAX_DEALS })).filter((x) => x.status === "active");
      const out: DealOutreachContext[] = [];
      for (const deal of deals) {
        const items = await d.checklists.itemsForDeal(deal.id);
        if (items.length === 0) continue;
        const [conditions, files] = await Promise.all([d.checklists.conditionsForDeal(deal.id), d.checklists.filesForDeal(deal.id)]);
        out.push({
          deal: { id: deal.id, title: deal.title, stage: deal.stage, status: deal.status, leadId: deal.leadId, closedOn: deal.closedOn, stageEnteredAt: deal.stageEnteredAt, propertyAddress: deal.propertyAddress },
          items,
          conditions,
          uploadsInFlight: new Set(files.filter((f) => f.status === "pending_upload" || f.status === "scanning").map((f) => f.itemId)),
        });
      }
      return out;
    },
    async vendorOrders() {
      if (!d.construction) return [];
      const out: VendorOrderContext[] = [];
      for (const project of await d.construction.listProjects()) {
        if (project.phase !== "pre_closing") continue;
        for (const report of await d.construction.listReports(project.id)) {
          if (VENDOR_STATUSES.has(report.status)) out.push({ project, report });
        }
      }
      return out;
    },
    async hotLeads(sinceIso) {
      if (!d.hotLeadIds) return [];
      const leads: LeadRecord[] = [];
      for (const id of await d.hotLeadIds(sinceIso)) {
        const lead = await d.leads.get(id);
        if (lead) leads.push(lead);
      }
      return leads;
    },
    lead: (id) => d.leads.get(id),
  };
}

function legacySupabaseHotLeadIds(db: SupabaseClient): (sinceIso: string) => Promise<string[]> {
  return async (sinceIso) => {
    const { data, error } = await db
      .from("leads")
      .select("id")
      .in("urgency_tier", [...SPEED_TIERS])
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: true })
      .limit(100);
    if (error) throw new Error(`hot lead lookup failed: ${error.message}`);
    return (data ?? []).map((r) => String(r.id));
  };
}

// --- Fixture: 260 deals, 130 construction projects, 300 leads -------------------

const at = (msAgo: number) => new Date(DAYTIME.getTime() - msAgo).toISOString();
const id = (kind: number, i: number) => `${String(kind).padStart(8, "0")}-0000-4000-8000-${String(i).padStart(12, "0")}`;
const PRE = ["document_reminder_email@1", "document_reminder_sms@1", "closing_nudge_email@1", "vendor_nudge_email@1"];
const REPORT_CYCLE: ReportStatus[] = ["ordered", "in_progress", "revision_requested", "delivered", "accepted", "not_ordered"];
const FILE_CYCLE: ChecklistItemFile["status"][] = ["pending_upload", "scanning", "uploaded", "rejected", "uploaded"];

type Contact = { phone: string; email: string };

function buildFixture() {
  const deals: Deal[] = [];
  const contacts: Contact[] = [];
  const leads: Record<string, unknown>[] = [];
  const items: Record<string, unknown>[] = [];
  const conditions: Record<string, unknown>[] = [];
  const files: Record<string, unknown>[] = [];
  const projects: Record<string, unknown>[] = [];
  const reports: Record<string, unknown>[] = [];

  const lead = (i: number, tier: string, createdMsAgo: number) => {
    const contact = { phone: `+1415555${String(i).padStart(4, "0")}`, email: `lead${i}@example.com` };
    contacts.push(contact);
    leads.push({ id: id(1, i), created_at: at(createdMsAgo), urgency_tier: tier, primary_program: "HUD_232_223F", loan_amount: 4_000_000 + i * 1_000, intake: { assetType: "ASSISTED_LIVING" }, contact: { firstName: `Lead${i}`, ...contact, consent: true } });
  };

  for (let i = 0; i < 260; i++) {
    const closing = i % 4 === 0;
    const dealId = id(2, i);
    if (i % 13 !== 0) lead(i, "TIER_3_NURTURE", 30 * DAY + i * 1_000);
    deals.push({
      id: dealId,
      title: `Deal ${i}`,
      stage: closing ? "closing" : "application",
      status: i % 11 === 0 ? "on_hold" : "active",
      leadId: i % 13 === 0 ? null : id(1, i),
      closedOn: null,
      stageEnteredAt: at((2 + (i % 10)) * DAY),
      propertyAddress: `${i} Sample St, Fresno CA`,
    } as Deal);
    if (i % 7 === 0) continue; // no checklist
    const count = 1 + (i % 4);
    // Inserted in reverse sort order, so ordering is the reader's job.
    for (let k = count - 1; k >= 0; k--) {
      const item: DealChecklistItem = makeItem(
        { id: id(3, i * 10 + k), dealId, checklistId: id(4, i), sortOrder: k * 10, title: `Document ${k} for deal ${i}`, stage: closing ? "pre_closing" : "application", status: (["requested", "rejected", "requested", "accepted"] as const)[k % 4] },
        new Date(DAYTIME.getTime() - (3 + k + (i % 5)) * DAY),
      );
      items.push({ id: item.id, checklist_id: item.checklistId, version: item.version, created_at: item.createdAt, updated_at: item.updatedAt, ...itemToRow(item) });
      if (k === 0 && i % 2 === 0) {
        files.push({ id: id(5, i), item_id: item.id, deal_id: dealId, storage_path: `${dealId}/f${i}.pdf`, document_id: null, file_name: `f${i}.pdf`, content_type: "application/pdf", size_bytes: 1000, status: FILE_CYCLE[i % FILE_CYCLE.length], uploaded_by: "borrower", reject_reason: null, created_at: at(DAY + i), uploaded_at: null });
      }
    }
    if (i % 3 === 0) {
      for (let k = 1; k >= 0; k--) {
        const c: Condition = makeCondition({ id: id(6, i * 10 + k), dealId, description: `Condition ${k} for deal ${i}`, createdAt: at((5 - k) * DAY), updatedAt: at((5 - k) * DAY) });
        conditions.push({ id: c.id, version: c.version, created_at: c.createdAt, updated_at: c.updatedAt, ...conditionToRow(c) });
      }
    }
  }

  for (let i = 0; i < 130; i++) {
    const project: ConstructionProject = {
      id: id(7, i),
      createdAt: at(60 * DAY - i * 60_000),
      updatedAt: at(DAY),
      dealId: id(2, i),
      leadId: null,
      name: `Project ${i}`,
      program: "construction" as ConstructionProject["program"],
      assetType: "MULTIFAMILY" as ConstructionProject["assetType"],
      phase: i % 3 === 0 ? "under_construction" : "pre_closing",
      propertyAddress: null,
      city: "Fresno",
      state: "CA",
      zip: null,
      units: 40,
      seismicZone: false,
      newConstruction: true,
      generalContractorName: null,
      generalContractorLicense: null,
      notes: null,
    };
    projects.push(toRow(project));
    for (let k = (i % 4) - 1; k >= 0; k--) {
      const report: ConstructionReport = {
        id: id(8, i * 10 + k),
        createdAt: at((20 - k) * DAY),
        updatedAt: at((20 - k) * DAY),
        projectId: project.id,
        reportType: "pcna",
        status: REPORT_CYCLE[(i + k) % REPORT_CYCLE.length]!,
        vendorName: `Vendor ${i}`,
        vendorEmail: `orders${i}@vendor.example`,
        vendorReference: `V-${i}-${k}`,
        orderedAt: at((20 - k) * DAY),
        dueAt: new Date(DAYTIME.getTime() + DAY).toISOString(),
        deliveredAt: null,
        acceptedAt: null,
        documentId: null,
        approvalId: null,
        orderAttempt: 0,
        notes: null,
      };
      reports.push(toRow(report));
    }
  }

  // Hot and cold leads in and around the sweep's 30-minute window.
  for (let i = 1_000; i < 1_040; i++) lead(i, (["TIER_1_INSTITUTIONAL_HOT", "TIER_2_QUALIFIED_MIDMARKET", "TIER_3_NURTURE"] as const)[i % 3]!, (i - 1_000) * 60_000 + 5_000);

  return { deals, contacts, tables: { leads, deal_checklist_items: items, conditions, checklist_item_files: files, construction_projects: projects, construction_reports: reports } };
}

const fixture = buildFixture();

function wire(kind: "legacy" | "batched") {
  // Supabase's limits: max-rows 1,000 per response, and a long `.in()` URL is refused.
  const { db, requests } = fakePostgrest(structuredClone(fixture.tables), { maxRows: 1_000, maxInList: 150 });
  const deals = { listDeals: async () => structuredClone(fixture.deals) };
  const common = { checklists: supabaseChecklistStore(db), deals, construction: new SupabaseConstructionStore(db), leads: new SupabaseLeadSource(db) };
  const sources = kind === "legacy" ? legacyComposeSources({ ...common, hotLeadIds: legacySupabaseHotLeadIds(db) }) : composeSources({ ...common, hotLeads: supabaseHotLeads(db) });
  return { sources, requests };
}

const since = at(30 * 60_000);
const count = (requests: FakeRequest[], table: string) => requests.filter((r) => r.table === table).length;

describe("outreach sources: batched reads match the per-record reads", () => {
  it("returns the same active deals, checklist state, conditions and in-flight uploads", async () => {
    const legacy = wire("legacy");
    const batched = wire("batched");
    const before = await legacy.sources.activeDeals();
    const after = await batched.sources.activeDeals();
    // The fixture exercises the cases: on-hold deals and deals without a checklist are skipped, some uploads are in flight.
    expect(before.length).toBeGreaterThan(150);
    expect(before.some((d) => d.uploadsInFlight.size > 0)).toBe(true);
    expect(before.some((d) => d.conditions.length > 0)).toBe(true);
    expect(after).toEqual(before);
    expect(after.map((d) => [...d.uploadsInFlight].sort())).toEqual(before.map((d) => [...d.uploadsInFlight].sort()));

    // One query per active deal (and two more per deal with a checklist) became a few chunked reads:
    // 100 ids per request, and each chunk ends with the empty page that proves it read everything.
    const active = fixture.deals.filter((d) => d.status === "active").length;
    expect(count(legacy.requests, "deal_checklist_items")).toBe(active);
    expect(count(batched.requests, "deal_checklist_items")).toBe(2 * Math.ceil(active / 100));
    expect(count(legacy.requests, "conditions")).toBe(before.length);
    expect(count(legacy.requests, "checklist_item_files")).toBe(before.length);
    expect(count(batched.requests, "conditions")).toBe(2 * Math.ceil(before.length / 100));
    // Only in-flight files are read, so a chunk with none stops at its first (empty) page.
    expect(count(batched.requests, "checklist_item_files")).toBeLessThanOrEqual(2 * Math.ceil(before.length / 100));
    expect(batched.requests.every((r) => r.inLists.every((n) => n <= 100))).toBe(true);
  });

  it("returns the same vendor orders", async () => {
    const legacy = wire("legacy");
    const batched = wire("batched");
    const before = await legacy.sources.vendorOrders();
    expect(before.length).toBeGreaterThan(20);
    expect(await batched.sources.vendorOrders()).toEqual(before);
    expect(count(legacy.requests, "construction_reports")).toBe(fixture.tables.construction_projects.filter((p) => p.phase === "pre_closing").length);
    expect(count(batched.requests, "construction_reports")).toBe(2);
  });

  it("returns the same hot leads, oldest first, from one query", async () => {
    const legacy = wire("legacy");
    const batched = wire("batched");
    const before = await legacy.sources.hotLeads(since);
    expect(before.length).toBeGreaterThan(5);
    expect(before.every((l) => (SPEED_TIERS as readonly string[]).includes(l.tier ?? ""))).toBe(true);
    expect(await batched.sources.hotLeads(since)).toEqual(before);
    expect(count(legacy.requests, "leads")).toBe(1 + before.length);
    expect(count(batched.requests, "leads")).toBe(1);
  });

  it("drives a full sweep to the same chaser decisions and messages", async () => {
    const run = async (kind: "legacy" | "batched") => {
      const h = makeHarness({ preApproved: PRE });
      for (const c of fixture.contacts) h.grant(c);
      const { sources } = wire(kind);
      const summary = await runOutreachSweep({ sender: h.sender, store: h.store, sources, escalation: h.escalation, audit: h.audit, now: h.now });
      const strip = <T extends { providerMessageId: string }>({ providerMessageId: _id, ...rest }: T) => rest;
      return {
        summary,
        email: h.email.sent.map(strip),
        sms: h.sms.sent.map(strip),
        escalations: h.escalation.items,
        // Message ids are generated per run.
        audit: h.audit.events.map((e) => ({ ...e, messageId: e.messageId ? "generated" : e.messageId })),
      };
    };
    const before = await run("legacy");
    const after = await run("batched");
    // Every chaser had work to do.
    expect(before.summary.speedToLead.sent).toBeGreaterThan(0);
    expect(before.summary.documents.sent).toBeGreaterThan(0);
    expect(before.summary.closing.sent).toBeGreaterThan(0);
    expect(before.summary.vendors.sent).toBeGreaterThan(0);
    expect(after.summary).toEqual(before.summary);
    expect(after.email).toEqual(before.email);
    expect(after.sms).toEqual(before.sms);
    expect(after.escalations).toEqual(before.escalations);
    expect(after.audit).toEqual(before.audit);
  });

  it("fails like the per-record reads when the database errors", async () => {
    const { db } = fakePostgrest(structuredClone(fixture.tables), { fail: (r) => (r.table === "conditions" ? "permission denied" : null) });
    const sources = composeSources({ checklists: supabaseChecklistStore(db), deals: { listDeals: async () => fixture.deals }, leads: new SupabaseLeadSource(db) });
    await expect(sources.activeDeals()).rejects.toThrow(/condition list failed: permission denied/);
  });
});

describe("in-memory batch readers (no database configured)", () => {
  it("return what the per-deal and per-project readers return", async () => {
    const store = new MemoryChecklistStore();
    for (const r of fixture.tables.deal_checklist_items) store.items.set(String(r.id), itemFromRow(r));
    for (const r of fixture.tables.checklist_item_files) store.files.set(String(r.id), fileFromRow(r));
    for (const r of fixture.tables.conditions) store.conditions.set(String(r.id), conditionFromRow(r));
    const ids = fixture.deals.map((d) => d.id);
    const items = await store.itemsForDeals(ids);
    const conditions = await store.conditionsForDeals(ids);
    const inFlight = await store.filesForDeals(ids, { statuses: ["pending_upload", "scanning"] });
    expect([...items.keys()]).toEqual(ids);
    for (const dealId of ids) {
      expect(items.get(dealId)).toEqual(await store.itemsForDeal(dealId));
      expect(conditions.get(dealId)).toEqual(await store.conditionsForDeal(dealId));
      expect(inFlight.get(dealId)).toEqual((await store.filesForDeal(dealId)).filter((f) => f.status === "pending_upload" || f.status === "scanning"));
    }

    const construction = new MemoryConstructionStore();
    const projects = [];
    for (let i = 0; i < 5; i++) {
      const project = await construction.insertProject({ dealId: null, leadId: null, name: `P${i}`, program: "construction" as ConstructionProject["program"], assetType: "MULTIFAMILY" as ConstructionProject["assetType"], propertyAddress: null, city: null, state: null, zip: null, units: null, seismicZone: false, newConstruction: true, generalContractorName: null, generalContractorLicense: null, notes: null }, DAYTIME);
      // One report of each type per project.
      for (let k = 0; k < i; k++) await construction.insertReport({ projectId: project.id, reportType: REPORT_TYPES[k]!, status: REPORT_CYCLE[k]! }, new Date(DAYTIME.getTime() + k * 1_000));
      projects.push(project);
    }
    const byProject = await construction.listReportsForProjects(projects.map((p) => p.id));
    for (const p of projects) expect(byProject.get(p.id)).toEqual(await construction.listReports(p.id));
  });
});
