import type { Metadata } from "next";
import { Suspense } from "react";
import { saveLenderAction } from "@/app/(staff)/deals/actions";
import { Check, Field, Flash, Loading, NotConfigured, Section, SignInRequired, Submit } from "@/app/(staff)/deals/ui";
import { currentStaff, dealDeskRuntime } from "@/lib/deals/runtime";
import { can } from "@/lib/deals/session";
import { LenderProfileFields } from "../_components/LenderProfileForm";

export const metadata: Metadata = { title: "Add a lender" };

type Search = Promise<Record<string, string | string[] | undefined>>;

export default function NewLenderPage({ searchParams }: { searchParams: Search }) {
  return (
    <>
      <div>
        <p className="eyebrow">Lenders</p>
        <h1 className="mt-1 text-3xl font-semibold text-ink">Add a lender</h1>
        <p className="mt-2 max-w-2xl text-sm text-titanium">
          The firm and its lending profile. Saving opens the lender&apos;s page, where you add its credit box (a broker approves it before matching uses it), then phone, address, more contacts and account numbers.
        </p>
      </div>
      <Suspense fallback={<Loading label="form" />}>
        <NewLenderData searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function NewLenderData({ searchParams }: { searchParams: Search }) {
  const [staff, sp] = await Promise.all([currentStaff(), searchParams]);
  if (!staff) return <SignInRequired />;
  if (!dealDeskRuntime()) return <NotConfigured />;
  const error = typeof sp.error === "string" ? sp.error : undefined;
  if (!can(staff, "write")) {
    return (
      <p className="notice-warning rounded-2xl px-4 py-3 text-sm" role="note">
        You have read access: only a broker or administrator can add or edit lenders.
      </p>
    );
  }
  return (
    <>
      <Flash error={error} />
      <Section description="Programs, size and states are the firm-wide envelope; each credit box holds one desk's exact terms." id="add-lender" title="Lending profile">
        <form action={saveLenderAction} aria-label="Add a lender" className="grid gap-4 sm:grid-cols-2">
          <LenderProfileFields loanTypes prefix="nl" />
          <fieldset className="grid gap-4 sm:col-span-2 sm:grid-cols-2">
            <legend className="field-label">Primary contact (optional)</legend>
            <Field autoComplete="off" idPrefix="nl" label="Primary contact name" name="contactName" />
            <Field autoComplete="off" hint="A name creates the primary contact; an email alone becomes the submission inbox." idPrefix="nl" label="Primary contact email" name="contactEmail" type="email" />
          </fieldset>
          <div className="sm:col-span-2">
            <Check defaultChecked label="Appetite and split verified today" name="verifiedNow" />
          </div>
          <div className="sm:col-span-2">
            <Submit>Add lender</Submit>
          </div>
        </form>
      </Section>
    </>
  );
}
