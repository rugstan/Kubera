// Lender assistant: the serializable state the page's server action returns
// and the client form renders, plus the fixed copy both sides share. No
// server imports, so the client component can import it.

import type { IntakeField, IntakeProfile, WorkedOutRatios } from "./intake";

export type LenderContactView = {
  name: string | null;
  phone: { href: string; label: string } | null;
  email: string | null;
};

export type RankedView = {
  lenderId: string;
  name: string;
  /** The credit box (desk) that matched. */
  boxLabel: string;
  score: number;
  reasons: string[];
  warnings: string[];
  contact: LenderContactView;
};

export type NotAFitView = {
  lenderId: string | null;
  name: string;
  boxLabel: string;
  failures: string[];
};

export type FallbackView = { name: string; lenderId: string | null; reason: string };

export type MatchView = {
  programLabel: string;
  ranked: RankedView[];
  notAFit: NotAFitView[];
  usedFallback: boolean;
  fallback: FallbackView[];
  /** Limits the matcher could not test because the loan does not state them. */
  untested: string[];
};

export type AssistantResult = {
  profile: IntakeProfile;
  /** Fields read from the description (rules or AI); on a follow-up, the fields it changed. */
  found: IntakeField[];
  /**
   * LTV and LTC the matcher used because none is stated: the loan amount ÷ the
   * property value or total cost, worked out from the fields as they stand.
   */
  workedOut: WorkedOutRatios;
  /** The AI's questions about missing facts (already checked). */
  questions: string[];
  /** True when the AI read contributed to this result. */
  aiUsed: boolean;
  /** One quiet line when the AI read was off or rate-limited. */
  notice: string | null;
  /** Typed values that were out of range and ignored, by field. */
  fieldErrors: Partial<Record<IntakeField, string>>;
  /** null until a program is known (the matcher needs one). */
  match: MatchView | null;
};

export type AssistantState = {
  /** Increments on every response, so the forms remount with the new values and focus moves. */
  seq: number;
  /** The description as read (restricted values masked). */
  description: string;
  error: string | null;
  result: AssistantResult | null;
};

export const INITIAL_ASSISTANT_STATE: AssistantState = { seq: 0, description: "", error: null, result: null };

export const DESCRIPTION_MAX_CHARS = 2_000;

export const AI_OFF_NOTICE = "AI reading is off right now, so this used simple text rules. Check the fields below.";
export const RATE_LIMIT_NOTICE = "You have used the AI reader a lot in the last few minutes, so this used simple text rules. Check the fields below, or try again in a few minutes.";
export const SOURCE_NOTE = "Matches come from the approved credit boxes on the panel; the AI only reads your description.";
export const PRIVACY_NOTE = "Do not paste Social Security numbers, bank account numbers or other personal identifiers. The description is not saved.";

export const EXAMPLE_PROMPTS: readonly { label: string; text: string }[] = [
  { label: "Phoenix multifamily bridge", text: "$4.2M bridge on a 60-unit multifamily in Phoenix, 70% LTV, 1.25 DSCR, needs to close in 30 days, non-recourse" },
  { label: "Texas hotel PIP", text: "$9.5M PIP bridge for a 120-key hotel in Austin, Texas, 65% LTV, close in 45 days" },
  { label: "California senior housing HUD", text: "HUD 232 refinance of a 90-bed skilled nursing facility in Sacramento, loan of $12M, 75% LTV, 1.45x DSCR" },
];
