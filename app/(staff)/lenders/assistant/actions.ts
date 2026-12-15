"use server";

// Lender assistant server action. Any signed-in staff member may use it (the
// panel and its contacts are already readable to all staff on /lenders). It
// stores nothing: the description is masked, read, matched and returned.
// AI reads are rate-limited per user; past the limit the text rules run alone.

import { intakeFromForm, prepareText, runAssistant, type AssistantMode } from "@/lib/agents/lenders/assistant";
import type { AssistantState } from "@/lib/agents/lenders/assistant-view";
import { lenderRuntime, modelGateway } from "@/lib/agents/lenders/runtime";
import { currentStaff } from "@/lib/deals/runtime";
import { can } from "@/lib/deals/session";
import { rateLimit } from "@/lib/ratelimit";

/** AI reads per staff member per window. */
const AI_READS = 30;
const AI_WINDOW_MS = 10 * 60_000;

const str = (f: FormData, name: string): string => {
  const v = f.get(name);
  return typeof v === "string" ? v : "";
};

export async function lenderAssistantAction(prev: AssistantState, form: FormData): Promise<AssistantState> {
  const staff = await currentStaff();
  // `prev` comes from the client: read it only after the caller is known, and never trust its shape.
  const seq = (Number(prev?.seq) || 0) + 1;
  const prevReadSeq = Number(prev?.readSeq) || 0;
  const prevDescription = typeof prev?.description === "string" ? prev.description : "";
  const prevResult = prev?.result ?? null;
  if (!staff || !can(staff, "read")) return { seq, readSeq: prevReadSeq, description: prevDescription, error: "Sign in again to use the lender assistant.", result: null };
  const rt = lenderRuntime();
  if (!rt) return { seq, readSeq: prevReadSeq, description: prevDescription, error: "Lender storage is not configured, so there is no panel to match against.", result: null };

  const intent = str(form, "intent");
  const example = str(form, "example");
  const mode: AssistantMode = example ? "read" : intent === "refine" || intent === "update" ? intent : "read";
  // Only a read remounts the description box (with the text as read); other responses leave unsaved edits in it.
  const readSeq = mode === "read" ? seq : prevReadSeq;
  const deps = {
    boxes: rt.store,
    lenders: () => rt.desk.store.listLenders(),
    now: rt.desk.now,
    gateway: modelGateway(),
    allowAi: () => rateLimit(`lenders-assistant:${staff.userId}`, AI_READS, AI_WINDOW_MS),
  };

  try {
    if (mode === "read") {
      // Not cut here: prepareText masks the whole text before it caps it.
      const description = example || str(form, "description");
      if (!description.trim()) return { seq, readSeq, description: "", error: "Describe the loan first, for example the program, amount, state and LTV.", result: prevResult };
      const { result, readText } = await runAssistant({ mode: "read", description }, deps);
      return { seq, readSeq, description: readText, error: null, result };
    }
    const { profile, fieldErrors } = intakeFromForm((name) => str(form, name));
    // The original description rides along in a hidden field so the box above keeps it.
    const description = prepareText(str(form, "description"));
    const followUp = str(form, "followUp");
    if (mode === "refine" && followUp.trim()) {
      const { result } = await runAssistant({ mode: "refine", followUp, current: profile }, deps, fieldErrors);
      return { seq, readSeq, description, error: null, result };
    }
    // An update, or a follow-up with nothing typed: the edited fields go straight to the matcher.
    const { result } = await runAssistant({ mode: "update", current: profile }, deps, fieldErrors);
    return { seq, readSeq, description, error: mode === "refine" ? "Type a detail or correction to apply. The matches below use the fields as edited." : null, result };
  } catch (err) {
    console.error("[lenders] assistant failed", err instanceof Error ? err.name : "error");
    return { seq, readSeq: prevReadSeq, description: prevDescription, error: "The lender assistant could not load the panel. Try again in a moment.", result: prevResult };
  }
}
