import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { Badge, Field, Flash, Loading, NotConfigured, Section, Select, SignInRequired, Submit, when } from "@/app/(staff)/deals/ui";
import { boxStaleness } from "@/lib/agents/lenders/credit-box";
import { lenderRuntime } from "@/lib/agents/lenders/runtime";
import { profileBoxConflicts } from "@/lib/deals/lender-hub";
import { currentStaff } from "@/lib/deals/runtime";
import { can } from "@/lib/deals/session";
import { reviewBoxAction } from "../../actions";
import { BoxForm } from "../../_components/BoxForm";
import { BoxSummary } from "../../_components/BoxSummary";
import { Conflicts } from "../../_components/LenderBoxes";
import { STATUS_TONE, statusLabel } from "../../_lib/box-view";

export const metadata: Metadata = { title: "Credit box" };

type Params = Promise<{ id: string }>;
type Search = Promise<{ notice?: string; error?: string }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function BoxPage({ params, searchParams }: { params: Params; searchParams: Search }) {
  return (
    <Suspense fallback={<Loading label="credit box" />}>
      <BoxData params={params} searchParams={searchParams} />
    </Suspense>
  );
}

function ReviewButton({ id, version, op, label, children }: { id: string; version: number; op: string; label: string; children?: React.ReactNode }) {
  return (
    <form action={reviewBoxAction} className="flex flex-wrap items-end gap-2">
      <input name="boxId" type="hidden" value={id} />
      <input name="recordVersion" type="hidden" value={version} />
      <input name="op" type="hidden" value={op} />
      <input name="back" type="hidden" value="box" />
      {children}
      <Submit tone={op === "approve" ? "primary" : "glass"}>{label}</Submit>
    </form>
  );
}

async function BoxData({ params, searchParams }: { params: Params; searchParams: Search }) {
  const [{ id }, sp, staff] = await Promise.all([params, searchParams, currentStaff()]);
  if (!staff) return <SignInRequired level={1} />;
  const rt = lenderRuntime();
  if (!rt) return <NotConfigured level={1} />;
  if (!UUID.test(id)) notFound();
  const [box, lenders] = await Promise.all([rt.store.getBox(id), rt.desk.store.listLenderOptions()]);
  if (!box) notFound();
  const write = can(staff, "write");
  // The linked lender's whole profile, for the conflicts; the picker needs only names.
  const lender = box.lenderId ? await rt.desk.store.getLender(box.lenderId) : null;
  const conflicts = lender ? profileBoxConflicts(lender, [box]) : [];
  const stale = boxStaleness(box, rt.desk.now());

  return (
    <>
      <div>
        {lender ? (
          <Link className="text-sm text-titanium [overflow-wrap:anywhere] hover:text-ink" href={`/lenders/${lender.id}#credit-boxes`}>
            ← {lender.name}
          </Link>
        ) : (
          <Link className="text-sm text-titanium hover:text-ink" href="/lenders/review">
            ← Box review
          </Link>
        )}
        <h1 className="mt-2 text-3xl font-semibold text-ink">{box.label}</h1>
        <div className="mt-2 flex flex-wrap gap-2">
          <Badge tone={STATUS_TONE[box.status]}>{statusLabel(box.status)}</Badge>
          <Badge>{box.source === "partner_registration" ? "From /partners registration" : "Staff entry"}</Badge>
          <Badge tone={lender ? "neutral" : "warn"}>{lender ? lender.name : "Not linked to a lender"}</Badge>
          {stale.stale ? <Badge tone="warn">{stale.reason}</Badge> : <Badge>Verified {when(box.verifiedAt)}</Badge>}
        </div>
        {box.reviewNote ? <p className="mt-2 text-sm text-titanium">Review note: {box.reviewNote}</p> : null}
      </div>
      <Flash error={sp.error} notice={sp.notice} />
      <Conflicts id="box-conflicts" items={conflicts} title="Where this box and its lender's lending profile disagree" />
      {write ? (
        <Section description="Approve only appetite you have confirmed with the lender. Approval links the box to a lender whose lending profile covers its programs." title="Review">
          {!box.lenderId && box.source === "partner_registration" && box.partnerId ? (
            <p className="mb-4 text-sm">
              Not on the lender list yet?{" "}
              <Link className="text-accent underline" href={`/lenders/new?fromBox=${box.id}`}>
                Create a lender from this registration
              </Link>
              . The box is linked to it and stays in review.
            </p>
          ) : null}
          <div className="flex flex-wrap gap-4">
            {box.status === "pending_review" ? (
              <>
                <ReviewButton id={box.id} label="Approve" op="approve" version={box.recordVersion}>
                  {!box.lenderId ? <Select label="Link to lender" name="lenderId" options={[{ value: "", label: "Choose…" }, ...lenders.filter((l) => l.active).map((l) => ({ value: l.id, label: l.name }))]} /> : null}
                </ReviewButton>
                <ReviewButton id={box.id} label="Reject" op="reject" version={box.recordVersion}>
                  <Field label="Reason" name="note" required />
                </ReviewButton>
              </>
            ) : null}
            {box.status === "approved" ? <ReviewButton id={box.id} label="Verified today" op="verify" version={box.recordVersion} /> : null}
            {box.status !== "pending_review" ? <ReviewButton id={box.id} label="Reopen for review" op="reopen" version={box.recordVersion} /> : null}
            {box.status !== "retired" ? <ReviewButton id={box.id} label="Retire" op="retire" version={box.recordVersion} /> : null}
          </div>
        </Section>
      ) : null}
      <Section title={write ? "Appetite" : "Appetite (read only)"}>{write ? <BoxForm box={box} lenders={lenders} /> : <BoxSummary box={box} lenderName={lender?.name ?? null} />}</Section>
    </>
  );
}
