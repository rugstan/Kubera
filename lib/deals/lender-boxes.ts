// A lender's credit boxes, for the lender page and the loan-type suggestions
// (lib/deals/lender-directory.ts suggestedLoanTypes). Server side only: it
// reads through the lender-matching runtime.
import { lenderRuntime } from "@/lib/agents/lenders/runtime";
import type { CreditBox } from "@/lib/agents/lenders/types";

/** The lender's credit boxes; null without a lender-matching runtime (the lender page says so). */
export async function boxesFor(lenderId: string): Promise<CreditBox[] | null> {
  const rt = lenderRuntime();
  return rt ? rt.store.listBoxes({ lenderId }) : null;
}

/** Box notes in box id order (the order the SQL backfill uses). */
export function boxNotesOf(boxes: readonly CreditBox[]): (string | null)[] {
  return [...boxes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((b) => b.notes);
}

/** The lender's credit-box notes in box id order. [] without a lender runtime. */
export async function boxNotesFor(lenderId: string): Promise<(string | null)[]> {
  return boxNotesOf((await boxesFor(lenderId)) ?? []);
}
