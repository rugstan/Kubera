// The Lenders hub (app/(staff)/lenders): what one lender page says about the
// lender and its credit boxes. Pure (no server-only), unit tested in
// lib/deals/lender-hub.test.ts.
//
// A lender (lender_panel) is the firm: its lending profile is the firm-wide
// envelope the submission fit checks and the gate box approval checks. A credit
// box (credit_boxes) is one desk's terms, the detail the matcher trusts. Both
// keep programs, loan size and states; nothing here copies one into the other.
// profileBoxConflicts only says, in plain sentences, where they disagree, so a
// person can fix whichever record is wrong.

import type { CreditBox } from "@/lib/agents/lenders/types";
import { LENDER_STALE_AFTER_DAYS, lenderStaleness } from "./lenders";
import { formatCents } from "./money";
import { DEAL_PROGRAM_LABELS, type LenderPanelEntry } from "./types";

type ProfileFields = Pick<LenderPanelEntry, "programs" | "minLoanCents" | "maxLoanCents" | "states">;
type BoxFields = Pick<CreditBox, "id" | "label" | "status" | "programs" | "minLoanCents" | "maxLoanCents" | "states">;

/** Boxes that still speak for the lender: approved ones, and ones waiting for review. Rejected and retired boxes are ignored. */
const live = <T extends Pick<CreditBox, "status">>(boxes: readonly T[]) => boxes.filter((b) => b.status === "approved" || b.status === "pending_review");

const list = (items: readonly string[]) => (items.length <= 2 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** One disagreement between a box and its lender's profile: a sentence, and a key unique within the list (box position and kind). */
export type ProfileBoxConflict = { key: string; text: string };

/**
 * Where a lender's live credit boxes reach outside its lending profile, one
 * sentence each, in box order. Empty when they agree.
 *
 * An open end is unbounded on both records: a box with no minimum starts at
 * zero, a box with no maximum has no ceiling, a nationwide box covers every
 * state; a lender with no minimum, maximum or states is not limited there.
 * So a box reaches outside its lender when:
 * - Programs: it names a program the profile does not list (approval refuses it too).
 * - Loan size: the profile has a minimum and the box starts below it (or states no
 *   minimum), or the profile has a maximum and the box goes above it (or states no
 *   maximum). A box with no size limits at all is outside a lender with any, just as
 *   a nationwide box is outside a lender that lists its states.
 * - States: the profile names states and the box is nationwide or names a state outside them.
 */
export function profileBoxConflicts(lender: ProfileFields, boxes: readonly BoxFields[]): ProfileBoxConflict[] {
  const out: ProfileBoxConflict[] = [];
  live(boxes).forEach((b, i) => {
    const push = (kind: string, text: string) => out.push({ key: `${i}:${b.id}:${kind}`, text });
    const box = `“${b.label}”`;
    const missing = b.programs.filter((p) => !lender.programs.includes(p));
    if (missing.length) push("programs", `${box} lists ${list(missing.map((p) => DEAL_PROGRAM_LABELS[p]))}, which the lending profile does not.`);
    if (lender.minLoanCents !== null) {
      if (b.minLoanCents === null) push("min", `${box} states no minimum loan, but the profile's minimum is ${formatCents(lender.minLoanCents)}.`);
      else if (b.minLoanCents < lender.minLoanCents) push("min", `${box} starts at ${formatCents(b.minLoanCents)}, below the profile's minimum of ${formatCents(lender.minLoanCents)}.`);
    }
    if (lender.maxLoanCents !== null) {
      if (b.maxLoanCents === null) push("max", `${box} states no maximum loan, but the profile's maximum is ${formatCents(lender.maxLoanCents)}.`);
      else if (b.maxLoanCents > lender.maxLoanCents) push("max", `${box} goes up to ${formatCents(b.maxLoanCents)}, above the profile's maximum of ${formatCents(lender.maxLoanCents)}.`);
    }
    if (lender.states.length) {
      const outside = b.states.filter((s) => !lender.states.includes(s));
      if (!b.states.length) push("states", `${box} is nationwide, but the profile lends only in ${list(lender.states)}.`);
      else if (outside.length) push("states", `${box} names ${list(outside)}, which the profile's states do not include.`);
    }
  });
  return out;
}

/** How lender names compare: trimmed, case-insensitive, runs of spaces as one. */
export function lenderNameKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US");
}

/**
 * Another lender already called `name` (by lenderNameKey), or null. `selfId`
 * is the lender being renamed, which may keep or re-case its own name. Two
 * lenders with one name would make a lookup by name (a loan file records its
 * lender by name only) unable to tell them apart.
 */
export function lenderNameClash<T extends { id: string; name: string }>(name: string, lenders: readonly T[], selfId: string | null = null): T | null {
  const key = lenderNameKey(name);
  return lenders.find((l) => l.id !== selfId && lenderNameKey(l.name) === key) ?? null;
}

export type GoLiveItem = {
  key: "active" | "category" | "verified" | "email" | "box";
  label: string;
  met: boolean;
  /** Where on the lender page the item is fixed. */
  href: string;
  /** Why an unmet item is unmet, in a few words. */
  detail: string | null;
};

const EVIDENCE_FREE = "UNKNOWN";

/**
 * The go-live checklist on a lender page (read only): five things a lender
 * needs before Corin sends it deals. Each unmet item links to the section of
 * the page that fixes it.
 */
export function lenderGoLive(
  lender: Pick<LenderPanelEntry, "active" | "category" | "categoryEvidenceRef" | "verifiedAt" | "contactEmail">,
  boxes: readonly Pick<CreditBox, "status">[],
  now: Date,
): GoLiveItem[] {
  const fresh = lenderStaleness(lender, now);
  const evidenced = lender.category !== EVIDENCE_FREE && Boolean(lender.categoryEvidenceRef?.trim());
  const approved = boxes.filter((b) => b.status === "approved").length;
  const pending = boxes.filter((b) => b.status === "pending_review").length;
  return [
    { key: "active", label: "Active", met: lender.active, href: "#lender-status", detail: lender.active ? null : "Inactive: reactivate it at the top of the page." },
    {
      key: "category",
      label: "Category set, with evidence",
      met: evidenced,
      href: "#profile",
      detail: evidenced ? null : lender.category === EVIDENCE_FREE ? "The category is unknown." : "No charter or license reference is on file.",
    },
    {
      key: "verified",
      label: `Appetite and fee split verified in the last ${LENDER_STALE_AFTER_DAYS} days`,
      met: !fresh.stale,
      href: "#profile",
      detail: fresh.stale ? (fresh.ageDays === null ? "Never verified." : `Last verified ${fresh.ageDays} days ago.`) : null,
    },
    { key: "email", label: "A submission email on file", met: Boolean(lender.contactEmail), href: "#contact-info", detail: lender.contactEmail ? null : "Add a submission inbox or a primary contact with an email." },
    {
      key: "box",
      label: "At least one approved credit box",
      met: approved > 0,
      href: "#credit-boxes",
      detail: approved > 0 ? null : pending ? `${pending} waiting for broker review.` : "No credit box yet.",
    },
  ];
}

export type BoxCounts = { approved: number; pending: number; other: number };

/** Boxes per linked lender (unlinked registration boxes are left out). */
export function boxCountsByLender(boxes: readonly Pick<CreditBox, "lenderId" | "status">[]): Map<string, BoxCounts> {
  const out = new Map<string, BoxCounts>();
  for (const b of boxes) {
    if (!b.lenderId) continue;
    const c = out.get(b.lenderId) ?? { approved: 0, pending: 0, other: 0 };
    if (b.status === "approved") c.approved += 1;
    else if (b.status === "pending_review") c.pending += 1;
    else c.other += 1;
    out.set(b.lenderId, c);
  }
  return out;
}

/** The lender list's "Credit boxes" cell: "1 approved · 2 in review", or "No box". Rejected and retired boxes are counted only when there is nothing else. */
export function boxCountLabel(c: BoxCounts | undefined): string {
  if (!c || c.approved + c.pending + c.other === 0) return "No box";
  const parts = [c.approved ? `${c.approved} approved` : null, c.pending ? `${c.pending} in review` : null].filter(Boolean);
  if (parts.length) return parts.join(" · ");
  return `${c.other} rejected or retired`;
}

/**
 * Starting values for a lender created from a /partners registration's credit
 * box: the registering organization's name (else the box label up to its first
 * " · "), and the box's programs, states and loan size. Form defaults only.
 */
export function lenderDefaultsFromBox(box: Pick<CreditBox, "label" | "programs" | "states" | "minLoanCents" | "maxLoanCents">, organization: string | null): Pick<LenderPanelEntry, "name" | "programs" | "states" | "minLoanCents" | "maxLoanCents"> {
  const name = organization?.trim() || box.label.split(" · ")[0]!.trim() || box.label;
  return { name: name.slice(0, 160), programs: [...box.programs], states: [...box.states], minLoanCents: box.minLoanCents, maxLoanCents: box.maxLoanCents };
}

export type BoxDefaults = Pick<CreditBox, "lenderId" | "programs" | "states" | "minLoanCents" | "maxLoanCents">;

/**
 * Starting values for a new credit box opened from a lender's page: the
 * lender chosen, and its programs, states and loan size. Only form defaults:
 * staff edit them, and the box is saved as pending review like any other.
 */
export function boxDefaultsFromLender(lender: Pick<LenderPanelEntry, "id" | "programs" | "states" | "minLoanCents" | "maxLoanCents">): BoxDefaults {
  return { lenderId: lender.id, programs: [...lender.programs], states: [...lender.states], minLoanCents: lender.minLoanCents, maxLoanCents: lender.maxLoanCents };
}
