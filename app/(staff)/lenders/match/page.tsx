import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { Loading, NotConfigured, Section, SignInRequired, Table, money } from "@/app/(staff)/deals/ui";
import { lenderRuntime } from "@/lib/agents/lenders/runtime";
import { currentStaff } from "@/lib/deals/runtime";
import { DEAL_PROGRAM_LABELS } from "@/lib/deals/types";

export const metadata: Metadata = { title: "Match a deal" };

export default function MatchPage() {
  return (
    <>
      <div>
        <p className="eyebrow">Lenders</p>
        <h1 className="mt-1 text-3xl font-semibold text-ink">Match a deal</h1>
        <p className="mt-2 max-w-2xl text-sm text-titanium">Pick a deal to rank lenders, submit the package for broker approval and compare quotes. Only approved credit boxes take part in matching.</p>
      </div>
      <Suspense fallback={<Loading label="open deals" />}>
        <DealsData />
      </Suspense>
    </>
  );
}

async function DealsData() {
  const staff = await currentStaff();
  if (!staff) return <SignInRequired />;
  const rt = lenderRuntime();
  if (!rt) return <NotConfigured />;
  const deals = await rt.desk.store.listDeals({ openOnly: true, limit: 50 });
  return (
    <Section id="open-deals" title="Open deals">
      <Table
        empty="No open deals on the deal desk."
        head={["Deal", "Program", "Loan", "State"]}
        label="Open deals"
        rows={deals.map((d) => [
          <Link className="font-medium text-accent underline-offset-2 hover:underline" href={`/lenders/deals/${d.id}`} key="t">
            {d.title}
          </Link>,
          DEAL_PROGRAM_LABELS[d.program],
          money(d.loanAmountCents),
          d.propertyState ?? "—",
        ])}
      />
    </Section>
  );
}
