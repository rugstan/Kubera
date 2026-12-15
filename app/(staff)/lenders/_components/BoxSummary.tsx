// A credit box's terms as a read-only list (server component), for staff who
// can read but not edit boxes.

import { money, when } from "@/app/(staff)/deals/ui";
import { ASSET_CLASS_LABELS, type CreditBox } from "@/lib/agents/lenders/types";
import { DEAL_PROGRAM_LABELS } from "@/lib/deals/types";
import { limits } from "../_lib/box-view";

const dash = "—";
const pct = (n: number | null) => (n === null ? dash : `${n}%`);
const months = (n: number | null) => (n === null ? dash : `${n} months`);

export function BoxSummary({ box, lenderName }: { box: CreditBox; lenderName: string | null }) {
  const rows: [string, React.ReactNode][] = [
    ["Lender", lenderName ?? "Not linked to a lender"],
    ["Programs", box.programs.map((p) => DEAL_PROGRAM_LABELS[p]).join(", ") || dash],
    ["Asset classes", box.assetClasses.map((a) => ASSET_CLASS_LABELS[a]).join(", ") || "Any"],
    ["States", box.states.join(", ") || "Nationwide"],
    ["Loan size", `${money(box.minLoanCents)} – ${money(box.maxLoanCents)}`],
    ["Limits", limits(box)],
    ["Lien positions", box.lienPositions.join(", ")],
    ["Term / amortization / interest-only", `${months(box.maxTermMonths)} / ${months(box.maxAmortizationMonths)} / ${months(box.maxIoMonths)}`],
    ["Indicative rate", box.rateMinPct === null && box.rateMaxPct === null ? dash : `${pct(box.rateMinPct)} – ${pct(box.rateMaxPct)}`],
    ["Typical origination", pct(box.originationFeePct)],
    ["Broker compensation paid (as the lender states it)", pct(box.brokerCompensationPct)],
    ["Typical days to close", box.typicalCloseDays ?? dash],
    ["Franchise / flag requirements", box.franchiseRequirements ?? dash],
    ["Notes", box.notes ? <span className="whitespace-pre-wrap">{box.notes}</span> : dash],
    ["Verified", box.verifiedAt ? `${when(box.verifiedAt)} by ${box.verifiedBy ?? "staff"}` : "Never"],
    ["Reviewed", box.reviewedAt ? `${when(box.reviewedAt)} by ${box.reviewedBy ?? "staff"}` : "Not yet"],
  ];
  return (
    <dl className="grid gap-4 sm:grid-cols-2">
      {rows.map(([term, value]) => (
        <div key={term}>
          <dt className="text-xs font-medium uppercase tracking-wide text-titanium">{term}</dt>
          <dd className="mt-0.5 break-words text-sm text-ink">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
