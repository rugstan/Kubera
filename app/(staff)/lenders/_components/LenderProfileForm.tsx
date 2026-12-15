// The lending-profile fields (server component, fields only, no <form>), shared
// by Add a lender (/lenders/new, a plain form) and the profile edit on a lender
// page (a DirectoryForm, which keeps what was typed when a save is refused).
// Field names are the ones app/(staff)/deals/actions.ts lenderProfileInput reads.

import { Check, Field, LoanTypeFieldset, Select, TextArea } from "@/app/(staff)/deals/ui";
import { lenderCategories } from "@/lib/compliance/schemas";
import { DEAL_PROGRAM_LABELS, dealPrograms, type LenderPanelEntry } from "@/lib/deals/types";

/** Starting values: the lender being edited, or defaults for a new one (for example from a registration). */
export type LenderProfileValues = Partial<
  Pick<LenderPanelEntry, "name" | "category" | "categoryEvidenceRef" | "programs" | "minLoanCents" | "maxLoanCents" | "states" | "assetTypes" | "appetiteNotes" | "brokerFriendly" | "feeSplitKind" | "feeSplitValue" | "feeAgreementRef">
>;

const dollars = (cents: number | null | undefined) => (cents === null || cents === undefined ? null : String(cents / 100));

const categoryOptions = lenderCategories.map((c) => ({ value: c, label: c.replace(/_/g, " ").toLowerCase() }));
const feeSplitOptions = [
  { value: "none", label: "None" },
  { value: "percent_of_loan", label: "% of loan" },
  { value: "percent_of_lender_fee", label: "% of lender fee" },
  { value: "flat", label: "Flat (cents)" },
];

export function LenderProfileFields({ values = {}, prefix, loanTypes = false }: { values?: LenderProfileValues; prefix: string; loanTypes?: boolean }) {
  const programs = values.programs ?? [];
  return (
    <>
      <Field defaultValue={values.name} idPrefix={prefix} label="Name" maxLength={160} name="name" required />
      <Select defaultValue={values.category ?? "UNKNOWN"} label="Lender category" name="category" options={categoryOptions} />
      <Field defaultValue={values.categoryEvidenceRef} hint="Charter or license number evidencing the category." idPrefix={prefix} label="Category evidence" maxLength={200} name="categoryEvidenceRef" />
      <fieldset className="sm:col-span-2">
        <legend className="field-label">Programs</legend>
        <p className="text-xs text-titanium">Deal programs this lender lends on. Matching and box approval check them.</p>
        <div className="mt-1 grid gap-1 sm:grid-cols-3">
          {dealPrograms.map((p) => (
            <label className="flex min-h-11 items-center gap-2 text-sm" key={p}>
              <input className="size-4 accent-[var(--color-accent)]" defaultChecked={programs.includes(p)} name="programs" type="checkbox" value={p} /> {DEAL_PROGRAM_LABELS[p]}
            </label>
          ))}
        </div>
      </fieldset>
      {loanTypes ? (
        <div className="sm:col-span-2">
          <LoanTypeFieldset legend="Loan types" name="loanTypes" selected={[]} />
          <p className="mt-1 text-xs text-titanium">Leave all unticked to fill them in from the programs and notes.</p>
        </div>
      ) : null}
      <Field defaultValue={dollars(values.minLoanCents)} idPrefix={prefix} label="Minimum loan (USD)" name="minLoan" placeholder="1,000,000" />
      <Field defaultValue={dollars(values.maxLoanCents)} idPrefix={prefix} label="Maximum loan (USD)" name="maxLoan" placeholder="25,000,000" />
      <Field defaultValue={values.states?.join(", ")} hint="Two-letter codes, comma separated; empty = nationwide." idPrefix={prefix} label="States" name="states" placeholder="CA, NV" />
      <Field defaultValue={values.assetTypes?.join(", ")} hint="Comma separated." idPrefix={prefix} label="Asset types" name="assetTypes" placeholder="assisted living, hotel" />
      <Select defaultValue={values.feeSplitKind ?? "none"} label="Fee split" name="feeSplitKind" options={feeSplitOptions} />
      <Field defaultValue={values.feeSplitKind && values.feeSplitKind !== "none" ? values.feeSplitValue : null} idPrefix={prefix} label="Split value" name="feeSplitValue" step="0.0001" type="number" />
      <Field defaultValue={values.feeAgreementRef} hint="Needed for any fee split: the signed fee or correspondent agreement." idPrefix={prefix} label="Fee / correspondent agreement ref" maxLength={300} name="feeAgreementRef" />
      <div className="flex items-end">
        <Check defaultChecked={values.brokerFriendly ?? false} label="Broker-friendly" name="brokerFriendly" />
      </div>
      <div className="sm:col-span-2">
        <TextArea defaultValue={values.appetiteNotes} idPrefix={prefix} label="Appetite notes" maxLength={2000} name="appetiteNotes" rows={3} />
      </div>
    </>
  );
}
