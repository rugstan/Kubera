import type { SupabaseClient } from "@supabase/supabase-js";
import type { Condition } from "@/lib/checklists/conditions";
import type { ChecklistStore } from "@/lib/checklists/store";
import type { DealChecklistItem } from "@/lib/checklists/types";
import type { ConstructionStore } from "@/lib/construction/store";
import type { ConstructionProject, ConstructionReport } from "@/lib/construction/types";
import type { DealDeskStore } from "@/lib/deals/store";
import type { Deal } from "@/lib/deals/types";
import { LEAD_COLUMNS, toLead, type LeadRecord, type LeadSource } from "@/lib/notify/leads";
import { SPEED_TIERS } from "./speed-to-lead";

// What the chasers read. They never write to these records: a chaser only
// looks at checklist state, report orders and leads, and sends messages.

export type DealOutreachContext = {
  deal: Pick<Deal, "id" | "title" | "stage" | "status" | "leadId" | "closedOn" | "stageEnteredAt" | "propertyAddress">;
  items: DealChecklistItem[];
  conditions: Condition[];
  /** Checklist item ids with an upload in progress (reserved or scanning): not nagged. */
  uploadsInFlight: ReadonlySet<string>;
};

export type VendorOrderContext = {
  project: Pick<ConstructionProject, "id" | "name" | "dealId" | "leadId" | "propertyAddress" | "city" | "state" | "phase">;
  report: ConstructionReport;
};

export interface OutreachSources {
  /** Active (not held, won, lost or withdrawn) deals with their checklist state. */
  activeDeals(): Promise<DealOutreachContext[]>;
  /** Third-party report orders that are with a vendor. */
  vendorOrders(): Promise<VendorOrderContext[]>;
  /** Tier-1/2 leads created since `sinceIso`, oldest first. */
  hotLeads(sinceIso: string): Promise<LeadRecord[]>;
  lead(id: string): Promise<LeadRecord | null>;
}

export class MemorySources implements OutreachSources {
  deals: DealOutreachContext[] = [];
  orders: VendorOrderContext[] = [];
  leads: LeadRecord[] = [];

  async activeDeals() {
    return this.deals;
  }
  async vendorOrders() {
    return this.orders;
  }
  async hotLeads(sinceIso: string) {
    return this.leads.filter((l) => (SPEED_TIERS as readonly string[]).includes(l.tier ?? "") && l.createdAt >= sinceIso);
  }
  async lead(id: string) {
    return this.leads.find((l) => l.id === id) ?? null;
  }
}

const VENDOR_STATUSES: ReadonlySet<string> = new Set(["ordered", "in_progress", "revision_requested"]);
const MAX_DEALS = 300;
/** Upload states the document chaser leaves alone (uploadsInFlight). */
const IN_FLIGHT: readonly ("pending_upload" | "scanning")[] = ["pending_upload", "scanning"];

export type ComposedSourceDeps = {
  checklists: Pick<ChecklistStore, "itemsForDeals" | "conditionsForDeals" | "filesForDeals">;
  deals: Pick<DealDeskStore, "listDeals">;
  construction?: Pick<ConstructionStore, "listProjects" | "listReportsForProjects"> | null;
  leads: LeadSource;
  /** Tier-1/2 leads created since a time, oldest first (one database query); omit and hotLeads is empty. */
  hotLeads?: (sinceIso: string) => Promise<LeadRecord[]>;
};

// Each reader makes a fixed handful of chunked queries (lib/supabase/batch.ts)
// instead of one or more per deal, project or lead: the sweep runs every five
// minutes over up to 300 deals. What the chasers receive is unchanged.
export function composeSources(d: ComposedSourceDeps): OutreachSources {
  return {
    async activeDeals() {
      const deals = (await d.deals.listDeals({ openOnly: true, limit: MAX_DEALS })).filter((x) => x.status === "active");
      const itemsByDeal = await d.checklists.itemsForDeals(deals.map((deal) => deal.id));
      // Deals without a checklist are skipped, so their conditions and files are never read.
      const withItems = deals.filter((deal) => (itemsByDeal.get(deal.id) ?? []).length > 0);
      const ids = withItems.map((deal) => deal.id);
      const [conditionsByDeal, filesByDeal] = await Promise.all([d.checklists.conditionsForDeals(ids), d.checklists.filesForDeals(ids, { statuses: IN_FLIGHT })]);
      return withItems.map((deal) => ({
        deal: { id: deal.id, title: deal.title, stage: deal.stage, status: deal.status, leadId: deal.leadId, closedOn: deal.closedOn, stageEnteredAt: deal.stageEnteredAt, propertyAddress: deal.propertyAddress },
        items: itemsByDeal.get(deal.id) ?? [],
        conditions: conditionsByDeal.get(deal.id) ?? [],
        uploadsInFlight: new Set((filesByDeal.get(deal.id) ?? []).map((f) => f.itemId)),
      }));
    },
    async vendorOrders() {
      if (!d.construction) return [];
      const projects = (await d.construction.listProjects()).filter((project) => project.phase === "pre_closing");
      const reportsByProject = await d.construction.listReportsForProjects(projects.map((project) => project.id));
      const out: VendorOrderContext[] = [];
      for (const project of projects) {
        for (const report of reportsByProject.get(project.id) ?? []) {
          if (VENDOR_STATUSES.has(report.status)) out.push({ project, report });
        }
      }
      return out;
    },
    async hotLeads(sinceIso) {
      return d.hotLeads ? d.hotLeads(sinceIso) : [];
    },
    lead: (id) => d.leads.get(id),
  };
}

/** Tier-1/2 leads since a time, oldest first, in one query (the sweep's backstop for a missed trigger). */
export function supabaseHotLeads(db: SupabaseClient): (sinceIso: string) => Promise<LeadRecord[]> {
  return async (sinceIso) => {
    const { data, error } = await db
      .from("leads")
      .select(LEAD_COLUMNS)
      .in("urgency_tier", [...SPEED_TIERS])
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: true })
      .limit(100);
    if (error) throw new Error(`hot lead lookup failed: ${error.message}`);
    return ((data ?? []) as Record<string, unknown>[]).map(toLead);
  };
}
