// How a credit box reads in a table row: Box review, a lender's Credit boxes
// section and the box page share these, so a box looks the same everywhere.

import type { CreditBox } from "@/lib/agents/lenders/types";

/** Badge tone per review status. */
export const STATUS_TONE = { approved: "good", pending_review: "warn", rejected: "bad", retired: "neutral" } as const;

/** Review status as a word or two: "pending review", "approved". */
export const statusLabel = (s: CreditBox["status"]) => s.replace("_", " ");

/** The order Box review lists statuses in: what needs a broker first. */
export const STATUS_ORDER: CreditBox["status"][] = ["pending_review", "approved", "rejected", "retired"];

/** The leverage and coverage limits of a box, "LTV ≤ 75% · DSCR ≥ 1.25x", or "—". */
export function limits(b: Pick<CreditBox, "maxLtvPct" | "maxLtcPct" | "minDscr" | "minDebtYieldPct" | "recourse">): string {
  const parts = [
    b.maxLtvPct !== null ? `LTV ≤ ${b.maxLtvPct}%` : null,
    b.maxLtcPct !== null ? `LTC ≤ ${b.maxLtcPct}%` : null,
    b.minDscr !== null ? `DSCR ≥ ${b.minDscr.toFixed(2)}x` : null,
    b.minDebtYieldPct !== null ? `DY ≥ ${b.minDebtYieldPct}%` : null,
    b.recourse ? b.recourse.replace("_", "-") : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "—";
}
