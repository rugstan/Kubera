import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { Flash, Loading, NotConfigured, Section, SignInRequired } from "@/app/(staff)/deals/ui";
import { lenderRuntime } from "@/lib/agents/lenders/runtime";
import { boxDefaultsFromLender } from "@/lib/deals/lender-hub";
import { currentStaff } from "@/lib/deals/runtime";
import { can } from "@/lib/deals/session";
import { BoxForm } from "../../_components/BoxForm";

export const metadata: Metadata = { title: "New credit box" };

type Search = Promise<{ error?: string; lender?: string }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function NewBoxPage({ searchParams }: { searchParams: Search }) {
  return (
    <>
      <div>
        <p className="eyebrow">Lenders</p>
        <h1 className="mt-1 text-3xl font-semibold text-ink">New credit box</h1>
        <p className="mt-2 max-w-2xl text-sm text-titanium">A new box starts in review; a broker approves it before matching uses it.</p>
      </div>
      <Suspense fallback={<Loading label="form" />}>
        <NewBoxData searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function NewBoxData({ searchParams }: { searchParams: Search }) {
  const [staff, sp] = await Promise.all([currentStaff(), searchParams]);
  if (!staff) return <SignInRequired />;
  const rt = lenderRuntime();
  if (!rt) return <NotConfigured />;
  if (!can(staff, "write")) return <Flash error="Adding credit boxes needs broker or admin access." />;
  // ?lender=<id>: opened from that lender's page. Its programs, states and size are the starting values; the box still waits for review.
  const [lenders, from] = await Promise.all([rt.desk.store.listLenderOptions(), typeof sp.lender === "string" && UUID.test(sp.lender) ? rt.desk.store.getLender(sp.lender) : Promise.resolve(null)]);
  return (
    <>
      {from ? (
        <p className="text-sm text-titanium">
          <Link className="text-titanium [overflow-wrap:anywhere] hover:text-ink" href={`/lenders/${from.id}#credit-boxes`}>
            ← {from.name}
          </Link>
        </p>
      ) : null}
      <Flash error={sp.error} />
      {from ? (
        <p className="max-w-2xl text-sm text-titanium">
          For {from.name}. Programs, states and loan size start from its lending profile: change them to this desk&apos;s terms and add its limits. Saving returns to the lender&apos;s page, where the box waits for broker review.
        </p>
      ) : null}
      <Section title="Appetite">
        <BoxForm back={from ? "lender" : undefined} box={null} defaults={from ? boxDefaultsFromLender(from) : null} lenders={lenders} />
      </Section>
    </>
  );
}
