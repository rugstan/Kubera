import { randomUUID } from "node:crypto";
import * as Sentry from "@sentry/nextjs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { after, NextResponse } from "next/server";
import { recordHumanReviewQualifier, recordQualifierDecision } from "@/lib/agents/core/decisions";
import { agentSafety } from "@/lib/agents/core/server";
import { decide, HUMAN_REVIEW_ENGINE, humanReviewSummary, publicSummary, type JevResult } from "@/lib/ai/jev";
import { buildConsentEvent, recordConsent } from "@/lib/consent/ledger";
import { consentPage, readConsentMeta } from "@/lib/consent/request";
import { resolveConsentText } from "@/lib/consent/texts";
import { pushLead, twentyConfigured } from "@/lib/crm/twenty";
import { smsConsentLookup } from "@/lib/notify/consent";
import { sendLeadConfirmation } from "@/lib/notify/lead-confirmation";
import { notifyRuntime } from "@/lib/notify/runtime";
import { alertTier1Lead } from "@/lib/notify/tier1";
import { routingSubject } from "@/lib/privacy/requests";
import { privacyServices } from "@/lib/privacy/server";
import { getMarketSnapshot } from "@/lib/rates";
import { guardPost, signLeadToken } from "@/lib/security";
import { site } from "@/lib/site";
import { supabaseAdmin } from "@/lib/supabase/server";
import { sendWorkflowEvent } from "@/lib/workflows/client";
import { EVENTS } from "@/lib/workflows/events";
import { financingPath, getFinancingPage } from "@/content/programs";
import { intakeFromQuick, parseQualifySubmission, type Intake } from "@/lib/validation";
import { scrubValue } from "@/sentry.scrub";

/** What the visitor is told when the lead could not be stored: nothing reached an advisor, so reach us directly. */
function leadNotSavedMessage(): string {
  const reach = site.phone ? `call us at ${site.phone} or email ${site.email}` : `email ${site.email}`;
  return `We couldn't save your request just now, so it has not reached us. Please ${reach}, or try again in a few minutes.`;
}

/** Pause before the one retry of a failed lead insert. */
const RETRY_DELAY_MS = 250;

type LeadInsert = { id: string; error?: undefined } | { id: null; error: string };

/**
 * A unique violation on the primary key: the row with this id is already
 * stored, so an earlier attempt committed even though its answer was lost.
 */
function isOwnRow(error: { code?: string; message?: string }): boolean {
  return error.code === "23505" && /leads_pkey/.test(error.message ?? "");
}

async function insertLeadOnce(db: SupabaseClient, row: Record<string, unknown> & { id: string }): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const { error } = await db.from("leads").insert(row).select("id").single();
    return !error || isOwnRow(error) ? { ok: true } : { ok: false, error: error.message };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Whether the lead row exists; null when that could not be found out. */
async function leadExists(db: SupabaseClient, id: string): Promise<boolean | null> {
  try {
    const { data, error } = await db.from("leads").select("id").eq("id", id).maybeSingle();
    return error ? null : Boolean(data);
  } catch {
    return null;
  }
}

/**
 * Stores the lead under the id the route chose, retrying once. A request that
 * timed out or lost its connection may still have committed, so after every
 * failed attempt the row is looked up by id: if it is there, the lead is
 * stored. The fixed id also means a retry can never add a second row.
 */
async function insertLead(db: SupabaseClient, row: Record<string, unknown> & { id: string }): Promise<LeadInsert> {
  let lastError = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await insertLeadOnce(db, row);
    if (result.ok || (await leadExists(db, row.id)) === true) return { id: row.id };
    lastError = result.error;
    if (attempt === 1) {
      console.error("lead insert failed; retrying once", lastError);
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }
  return { id: null, error: lastError };
}

/**
 * The intake as Sentry may see it: free text redacted by the shared scrubber
 * (sentry.scrub.ts), the credit band dropped, and no contact details at all.
 * It sits under `lead` because the scrubber blanks any key named `intake`.
 */
function scrubbedIntake(intake: Intake): unknown {
  return scrubValue({ ...intake, creditBand: undefined });
}

export async function POST(req: Request) {
  const guard = await guardPost(req, {
    name: "qualify",
    rate: { limit: 10, windowMs: 60 * 60_000 },
    rateLimitMessage: "Too many submissions. Please call us directly.",
    turnstile: "qualify",
  });
  if (!guard.ok) return guard.response;

  // Two forms post here: the qualifier's full intake and the short form on
  // every financing page (`kind: "quick"`). Both take the same path below.
  const parsed = parseQualifySubmission(guard.body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid submission", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, { status: 400 });
  }
  const quick = parsed.data.kind === "quick";
  let intake: Intake;
  if (parsed.data.kind === "quick") {
    // The page is resolved here, never taken from the client, so the CRM shows a real page.
    const page = getFinancingPage(parsed.data.quick.slug);
    if (!page) return NextResponse.json({ error: "Invalid submission", issues: [{ path: "quick.slug", message: "Unknown financing page" }] }, { status: 400 });
    intake = intakeFromQuick(parsed.data.quick, { slug: page.entry.slug, path: financingPath(page.entry.slug), name: page.entry.name });
  } else {
    intake = parsed.data.intake;
  }
  const { contact } = parsed.data;
  const meta = readConsentMeta(guard.body);

  // Advisor-only handling (POST /api/privacy/request type human_review) means
  // no automated scoring and nothing sent to AI tools: Jev (rules and the
  // remote model) is skipped and an advisor reviews the request personally.
  // routingSubject fails closed when the preference lookup errors.
  const subject = await routingSubject(privacyServices()?.requests ?? null, contact.email);
  const humanReview = subject.humanReviewOnly || subject.aiProcessingOptOut;
  let jev: JevResult | null = null;
  if (!humanReview) {
    const market = await getMarketSnapshot();
    jev = await decide(intake, market.benchmarks);
  }

  // The id is chosen here, not by the database, so a retried insert cannot
  // create a second row and a lost answer can be checked by looking it up.
  // decision is NOT NULL in the schema; an empty object records "no decision".
  const id = randomUUID();
  const row = jev
    ? { id, source: intake.source, contact, intake, decision: jev.decision, rationale: jev.rationale, engine: jev.engine, latency_ms: jev.latencyMs }
    : { id, source: intake.source, contact, intake, decision: {}, rationale: [], engine: HUMAN_REVIEW_ENGINE, latency_ms: 0 };
  const db = supabaseAdmin();
  const stored: LeadInsert = db ? await insertLead(db, row) : { id: null, error: "Supabase is not configured" };
  if (!db || !stored.id) {
    // Nothing is acknowledged, recorded or pushed for a lead that was not
    // stored: the visitor is asked to reach us directly instead. The id goes to
    // Sentry so a row that committed unseen (the lookup failed too) can be found.
    console.error("lead not saved", id, stored.error);
    Sentry.captureException(new Error(`lead not saved: ${stored.error}`), {
      level: "error",
      tags: { route: "api/qualify", form: quick ? "quick" : "full" },
      extra: { leadId: id, lead: scrubbedIntake(intake) },
    });
    return NextResponse.json({ error: leadNotSavedMessage(), reason: "lead_not_saved" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
  const leadId: string = stored.id;

  // The consent record is evidence, so it is written before we respond. It is
  // written only when the box was ticked: consent is optional, and no row means
  // no phone, text or automated outreach (email replies about this request only).
  let consentEventId: string | null = null;
  if (contact.consent) {
    consentEventId = (await recordConsent(
      buildConsentEvent({
        text: resolveConsentText("qualifier", meta.textVersion),
        email: contact.email,
        phone: contact.phone,
        ip: guard.ip,
        userAgent: req.headers.get("user-agent"),
        page: consentPage(req, meta.page, intake.origin?.path ?? "/express"),
        leadId,
      }),
    ))?.id ?? null;
  }

  // Tier-1 broker alert (target: within 60 s) and the borrower's confirmation
  // email, after the response. lib/notify applies consent and the approval
  // gate; the /api/notify/sweep cron is the backstop if this run is lost.
  after(async () => {
    try {
      const rt = notifyRuntime();
      const lead = await rt.leads.get(leadId);
      if (!lead) return;
      const results = await Promise.allSettled([alertTier1Lead(lead, rt.notifier, rt.staff), sendLeadConfirmation(lead, rt.notifier)]);
      for (const r of results) if (r.status === "rejected") console.error("lead notification failed", r.reason instanceof Error ? r.reason.message : r.reason);
    } catch (err) {
      console.error("lead notifications failed", err instanceof Error ? err.message : err);
    }
  });

  // Agent audit trail (reason codes for the qualifier decision) and the
  // speed-to-lead trigger; the /api/outreach/sweep cron is the backstop for a
  // lost event. Neither may fail the submission.
  after(async () => {
    try {
      const events = agentSafety().events;
      if (events) {
        if (jev) await recordQualifierDecision(events, { leadId, result: jev, intake });
        else await recordHumanReviewQualifier(events, { leadId, reason: subject.humanReviewOnly ? "human_review_only" : "ai_processing_opt_out" });
      }
    } catch (err) {
      console.error("qualifier decision log failed", err instanceof Error ? err.message : err);
    }
    if (jev) {
      try {
        await sendWorkflowEvent({ name: EVENTS.leadScored, id: `lead-scored:${leadId}`, data: { leadId } });
      } catch (err) {
        console.error("lead.scored event failed", err instanceof Error ? err.message : err);
      }
    }
  });

  // CRM sync runs after the response so the borrower never waits on Twenty.
  // The /api/cron/crm-retry cron is the backstop if this run is lost.
  after(async () => {
    if (!twentyConfigured()) {
      // The crm-retry cron pushes this row once Twenty is configured.
      console.warn("Twenty CRM not configured; lead stored in Supabase until crm-retry pushes it", leadId);
      return;
    }
    try {
      // Checkpoint each Twenty id as it is created so the retry cron resumes
      // instead of creating a second company and opportunity.
      const refs = await pushLead(intake, contact, jev, {
        consentEventId,
        leadId,
        // A STOP already in the ledger for this number keeps it out of Twenty.
        smsConsent: smsConsentLookup(notifyRuntime().consent),
        onProgress: async (progress) => {
          await db.from("leads").update({ crm_progress: progress }).eq("id", leadId);
        },
      });
      await db.from("leads").update({ twenty_person_id: refs.personId, twenty_opportunity_id: refs.opportunityId }).eq("id", leadId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Twenty pushLead failed", message);
      await db.from("leads").update({ crm_error: message.slice(0, 1_000) }).eq("id", leadId);
    }
  });

  // The short form shows no automated result: an advisor reviews every financing-page lead,
  // and it has no document upload step, so it gets no upload token.
  return NextResponse.json(
    {
      leadId,
      uploadToken: !quick && process.env.LEAD_TOKEN_SECRET ? signLeadToken(leadId) : null,
      result: jev && !quick ? publicSummary(jev) : humanReviewSummary(),
    },
    { headers: { "cache-control": "no-store" } },
  );
}
