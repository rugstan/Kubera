import type { Metadata } from "next";
import { Suspense } from "react";
import { INTAKE_FIELD_LABELS, STATE_OPTIONS } from "@/lib/agents/lenders/intake";
import { lenderRuntime } from "@/lib/agents/lenders/runtime";
import { ASSET_CLASS_LABELS, assetClasses } from "@/lib/agents/lenders/types";
import { currentStaff } from "@/lib/deals/runtime";
import { DEAL_PROGRAM_LABELS, dealPrograms } from "@/lib/deals/types";
import { Loading, NotConfigured, SignInRequired } from "@/app/(staff)/deals/ui";
import { lenderAssistantAction } from "./actions";
import { LenderAssistant, type AssistantOptions } from "./LenderAssistant";

export const metadata: Metadata = { title: "Lender assistant" };

const OPTIONS: AssistantOptions = {
  programs: dealPrograms.map((p) => ({ value: p, label: DEAL_PROGRAM_LABELS[p] })),
  states: STATE_OPTIONS.map((s) => ({ value: s.value, label: `${s.label} (${s.value})` })),
  assetClasses: assetClasses.map((a) => ({ value: a, label: ASSET_CLASS_LABELS[a] })),
  fieldLabels: INTAKE_FIELD_LABELS,
};

export default function LenderAssistantPage() {
  return (
    <>
      <div>
        <p className="eyebrow">Lenders</p>
        <h1 className="mt-1 text-3xl font-semibold text-ink">Lender assistant</h1>
        <p className="mt-2 max-w-2xl text-sm text-titanium">
          Type the loan you are working on. The assistant reads it into deal fields you can check and edit, then lists the panel lenders whose approved credit boxes it suits, and why the others are not a fit.
        </p>
      </div>
      <Suspense fallback={<Loading label="the lender assistant" />}>
        <AssistantData />
      </Suspense>
    </>
  );
}

async function AssistantData() {
  const staff = await currentStaff();
  if (!staff) return <SignInRequired />;
  if (!lenderRuntime()) return <NotConfigured />;
  return <LenderAssistant action={lenderAssistantAction} options={OPTIONS} />;
}
