import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { saveLenderAction } from "@/app/(staff)/deals/actions";
import { Check, Field, Flash, Loading, NotConfigured, Section, SignInRequired, Submit } from "@/app/(staff)/deals/ui";
import { lenderRuntime } from "@/lib/agents/lenders/runtime";
import { lenderDefaultsFromBox } from "@/lib/deals/lender-hub";
import { currentStaff, dealDeskRuntime } from "@/lib/deals/runtime";
import { can } from "@/lib/deals/session";
import { LenderProfileFields } from "../_components/LenderProfileForm";

export const metadata: Metadata = { title: "Add a lender" };

type Search = Promise<Record<string, string | string[] | undefined>>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** ?fromBox=<id>: an unlinked /partners registration box to create this lender from, with the registering organization's name. */
async function registration(boxId: string | undefined) {
  const rt = lenderRuntime();
  if (!rt || !boxId || !UUID.test(boxId)) return null;
  const box = await rt.store.getBox(boxId);
  if (!box || box.source !== "partner_registration" || !box.partnerId || box.lenderId) return { box: null };
  const row = (await rt.partners.listLenderRegistrations()).find((r) => r.id === box.partnerId) ?? null;
  return { box, organization: row?.organization ?? null };
}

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
  const fromBox = typeof sp.fromBox === "string" ? sp.fromBox : undefined;
  if (!can(staff, "write")) {
    return (
      <p className="notice-warning rounded-2xl px-4 py-3 text-sm" role="note">
        You have read access: only a broker or administrator can add or edit lenders.
      </p>
    );
  }
  const from = await registration(fromBox);
  return (
    <>
      <Flash error={error} />
      {from?.box ? (
        <p className="max-w-2xl text-sm text-titanium">
          From the /partners registration behind{" "}
          <Link className="text-accent underline" href={`/lenders/boxes/${from.box.id}`}>
            {from.box.label}
          </Link>
          . Its name, programs, states and loan size are filled in. Saving links that credit box to the new lender; the box still waits for broker review.
        </p>
      ) : from ? (
        <p className="notice-warning rounded-2xl px-4 py-3 text-sm" role="note">
          That registration&apos;s credit box was not found or is already linked to a lender, so this form starts empty.
        </p>
      ) : null}
      <Section description="Programs, size and states are the firm-wide envelope; each credit box holds one desk's exact terms." id="add-lender" title="Lending profile">
        <form action={saveLenderAction} aria-label="Add a lender" className="grid gap-4 sm:grid-cols-2">
          {from?.box ? <input name="fromBox" type="hidden" value={from.box.id} /> : null}
          <LenderProfileFields loanTypes prefix="nl" values={from?.box ? lenderDefaultsFromBox(from.box, from.organization) : undefined} />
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
