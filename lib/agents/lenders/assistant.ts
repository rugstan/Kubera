// Lender assistant: from a typed loan description to the panel lenders whose
// approved credit boxes suit it.
//
//   read    the description is masked, read by the text rules, then (when on
//           and within the rate limit) by the AI; a valid AI value fills or
//           overrides the rules value.
//   refine  a follow-up is read the same way on top of the current fields.
//   update  the edited fields go straight to the matcher; no AI.
//
// Every lender decision is the deterministic matcher's (./matcher.ts) over the
// approved credit boxes. The AI never sees the panel; its questions are
// checked before they are shown. Stateless: nothing here is stored.

import type { ModelGateway } from "@/lib/ai/gateway";
import { formatPhone, telHref } from "@/lib/deals/lender-contacts";
import { DEAL_PROGRAM_LABELS, type LenderPanelEntry } from "@/lib/deals/types";
import { AI_OFF_NOTICE, DESCRIPTION_MAX_CHARS, RATE_LIMIT_NOTICE, type AssistantResult, type LenderContactView, type MatchView } from "./assistant-view";
import { emptyIntake, INTAKE_FIELDS, mergeIntake, parseLoanDescription, sanitizeIntake, setFields, toDealProfile, type IntakeField, type IntakeProfile } from "./intake";
import { maskLoanText, readLoanWithAi, type AiFallbackReason } from "./intake-ai";
import { matchLenders, type MatchResult } from "./matcher";
import type { LenderMatchStore } from "./store";

export type AssistantMode = "read" | "refine" | "update";

export type AssistantDeps = {
  boxes: Pick<LenderMatchStore, "listBoxes">;
  lenders: () => Promise<LenderPanelEntry[]>;
  now: () => Date;
  gateway: ModelGateway | null;
  /** Rate limit for AI reads; true when this read may use the AI. Called only when the AI would run. */
  allowAi: () => Promise<boolean>;
  timeoutMs?: number;
};

export type AssistantRun = { mode: "read"; description: string } | { mode: "refine"; followUp: string; current: IntakeProfile } | { mode: "update"; current: IntakeProfile };

export type AssistantOutcome = {
  result: AssistantResult;
  /** The masked text that was read (empty for an update). */
  readText: string;
  /** Why the AI did not contribute (null when it did, or for an update). */
  aiFallback: AiFallbackReason | null;
};

/** Trims, caps and masks the typed text before any reader sees it. */
export function prepareText(raw: string): string {
  return maskLoanText(raw.replace(/\r\n?/g, "\n").trim().slice(0, DESCRIPTION_MAX_CHARS));
}

export async function runAssistant(run: AssistantRun, deps: AssistantDeps, fieldErrors: Partial<Record<IntakeField, string>> = {}): Promise<AssistantOutcome> {
  const lendersP = deps.lenders();
  if (run.mode === "update") {
    const profile = sanitizeIntake(run.current);
    return { result: await finish({ profile, found: [], notes: [], questions: [], aiUsed: false, notice: null, fieldErrors }, deps, lendersP), readText: "", aiFallback: null };
  }

  const text = prepareText(run.mode === "read" ? run.description : run.followUp);
  const base = run.mode === "read" ? emptyIntake() : sanitizeIntake(run.current);
  const rules = parseLoanDescription(text);
  let profile = mergeIntake(base, rules.profile);
  const found = new Set<IntakeField>(rules.found);
  let questions: string[] = [];
  let aiUsed = false;

  let reason: AiFallbackReason | null = null;
  const lenders = await lendersP;
  const ai = await readLoanWithAi(
    { text, current: run.mode === "refine" ? base : null, lenderNames: lenders.map((l) => l.name) },
    { gateway: deps.gateway, beforeCall: deps.allowAi, ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}) },
  );
  if (ai.ok) {
    // On a follow-up the AI repeats the current fields. Only what it changed
    // counts, so a repeated old value never undoes what the rules read from the follow-up.
    const changed = { ...ai.intake.profile };
    if (run.mode === "refine") for (const f of INTAKE_FIELDS) if (changed[f] === base[f]) (changed as Record<IntakeField, unknown>)[f] = null;
    profile = mergeIntake(profile, changed);
    for (const f of setFields(changed)) found.add(f);
    questions = ai.intake.questions;
    aiUsed = true;
  } else reason = ai.reason;

  const notice = reason === null ? null : reason === "rate_limited" ? RATE_LIMIT_NOTICE : AI_OFF_NOTICE;
  const result = await finish({ profile, found: INTAKE_FIELDS.filter((f) => found.has(f)), notes: rules.notes, questions, aiUsed, notice, fieldErrors }, deps, Promise.resolve(lenders));
  return { result, readText: text, aiFallback: reason };
}

async function finish(partial: Omit<AssistantResult, "match">, deps: AssistantDeps, lendersP: Promise<LenderPanelEntry[]>): Promise<AssistantResult> {
  const deal = toDealProfile(partial.profile);
  if (!deal) {
    await lendersP;
    return { ...partial, match: null };
  }
  const [boxes, lenders] = await Promise.all([deps.boxes.listBoxes({ status: "approved" }), lendersP]);
  return { ...partial, match: matchView(matchLenders({ profile: deal, boxes, lenders, now: deps.now() })) };
}

export function contactView(l: LenderPanelEntry): LenderContactView {
  return {
    name: l.contactName ?? l.primaryContactName ?? null,
    phone: l.mainPhone ? { href: telHref(l.mainPhone, l.mainPhoneExt), label: `${formatPhone(l.mainPhone)}${l.mainPhoneExt ? ` ext. ${l.mainPhoneExt}` : ""}` } : null,
    email: l.contactEmail ?? l.generalEmail ?? null,
  };
}

/** The matcher's result as plain data for the page (names, reasons and contacts; never account details). */
export function matchView(m: MatchResult): MatchView {
  return {
    programLabel: DEAL_PROGRAM_LABELS[m.profile.program],
    ranked: m.ranked.map((c) => ({ lenderId: c.lender.id, name: c.lender.name, boxLabel: c.box.label, score: c.score, reasons: c.reasons, warnings: c.warnings, contact: contactView(c.lender) })),
    notAFit: m.excluded.map((e) => ({ lenderId: e.lender?.id ?? null, name: e.lender?.name ?? e.box.label, boxLabel: e.box.label, failures: e.failures })),
    usedFallback: m.usedFallback,
    fallback: m.fallback.map((f) => ({ name: f.name, lenderId: f.lender?.id ?? null, reason: f.reason })),
    untested: m.untested,
  };
}

// ---------------------------------------------------------------------------
// The "What I understood" form

/** Each ratio field, its range message, and (for percents) the message for a fraction such as 0.70. */
const RATIO_FIELDS = [
  ["ltvPct", "LTV must be between 5 and 100%.", "Enter a percent, like 70 (not 0.70)."],
  ["ltcPct", "LTC must be between 5 and 100%.", "Enter a percent, like 70 (not 0.70)."],
  ["dscr", "DSCR must be more than 0 and at most 5x.", null],
  ["debtYieldPct", "Debt yield must be more than 1 and at most 50%.", "Enter a percent, like 9 (not 0.09)."],
] as const;

const AMOUNT = /^\$?\s*(\d[\d,]*(?:\.\d+)?|\.\d+)\s*(k|m|mm|million|b|bn|billion)?$/i;
const MULTIPLIER: Record<string, number> = { k: 1e3, m: 1e6, mm: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 };

/** "$4,200,000", "4.2m" or "850k" in dollars; NaN when it is not a number. */
export function parseDollars(raw: string): number {
  const m = AMOUNT.exec(raw.trim());
  if (!m) return Number.NaN;
  return Number(m[1]!.replace(/,/g, "")) * (m[2] ? MULTIPLIER[m[2].toLowerCase()]! : 1);
}

function parseNumber(raw: string): number {
  const s = raw.trim().replace(/[%x,]/gi, "").trim();
  return s === "" ? Number.NaN : Number(s);
}

/**
 * Reads the editable fields. A blank field is "not stated"; a value of the
 * wrong shape or out of range is dropped with a message for that field, so
 * the matcher never tests a figure nobody meant.
 */
export function intakeFromForm(get: (name: string) => string | null): { profile: IntakeProfile; fieldErrors: Partial<Record<IntakeField, string>> } {
  const errors: Partial<Record<IntakeField, string>> = {};
  const raw: Partial<Record<IntakeField, unknown>> = {
    program: get("program") || null,
    propertyState: get("propertyState") || null,
    assetClass: get("assetClass") || null,
    lienPosition: get("lienPosition") || null,
    requiresNonRecourse: get("requiresNonRecourse") === "on" ? true : null,
  };
  const amount = (get("loanAmount") ?? "").trim();
  if (amount) {
    const dollars = parseDollars(amount);
    raw.loanAmountCents = Number.isFinite(dollars) ? Math.round(dollars * 100) : null;
  }
  for (const [field] of RATIO_FIELDS) {
    const v = (get(field) ?? "").trim();
    if (v) raw[field] = parseNumber(v);
  }
  const days = (get("targetCloseDays") ?? "").trim();
  if (days) raw.targetCloseDays = parseNumber(days);

  const profile = sanitizeIntake(raw);
  if (amount && profile.loanAmountCents === null) errors.loanAmountCents = "Enter a loan amount between $50,000 and $2 billion.";
  for (const [field, range, fraction] of RATIO_FIELDS) {
    if (!(get(field) ?? "").trim() || profile[field] !== null) continue;
    const typed = raw[field];
    errors[field] = fraction && typeof typed === "number" && typed > 0 && typed <= 1 ? fraction : range;
  }
  if (days && profile.targetCloseDays === null) errors.targetCloseDays = "Days to close must be between 1 and 730.";
  return { profile, fieldErrors: errors };
}
