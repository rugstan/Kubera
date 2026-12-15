// A lender's Credit boxes section on its page (server component). Read only:
// every row has a Review link to the box page, where a broker approves,
// rejects or re-verifies it exactly as before, so the review gate stays in one
// place. Under the table, the sentences where a live box and the lending
// profile disagree (lib/deals/lender-hub.ts profileBoxConflicts).

import Link from "next/link";
import { Badge, Flash, Section, Table, money, when } from "@/app/(staff)/deals/ui";
import { boxStaleness } from "@/lib/agents/lenders/credit-box";
import type { CreditBox } from "@/lib/agents/lenders/types";
import { profileBoxConflicts, type ProfileBoxConflict } from "@/lib/deals/lender-hub";
import { DEAL_PROGRAM_LABELS, type LenderPanelEntry } from "@/lib/deals/types";
import { STATUS_ORDER, STATUS_TONE, limits, statusLabel } from "../_lib/box-view";

/** Where live boxes and the lending profile disagree, as a note. Nothing is changed for the reader: they fix the record that is wrong. */
export function Conflicts({ items, id, title = "Where the credit boxes and the lending profile disagree" }: { items: ProfileBoxConflict[]; id: string; title?: string }) {
  if (!items.length) return null;
  return (
    <div aria-labelledby={id} className="notice-warning mt-4 rounded-2xl px-4 py-3 text-sm" role="note">
      <p className="font-medium" id={id}>
        {title}
      </p>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        {items.map((c) => (
          <li className="break-words" key={c.key}>
            {c.text}
          </li>
        ))}
      </ul>
      <p className="mt-2">Fix whichever record is wrong: the box, or the lender&apos;s lending profile.</p>
    </div>
  );
}

/** `boxes` is null when lender matching is not configured on this server; the rest of the lender page still works. */
/** `flash`: the notice or error of a box saved from this lender's page, shown here (the redirect lands on #credit-boxes). */
export function LenderBoxes({ lender, boxes, write, now, flash }: { lender: LenderPanelEntry; boxes: CreditBox[] | null; write: boolean; now: Date; flash?: { notice?: string; error?: string } }) {
  const addHref = `/lenders/boxes/new?lender=${lender.id}`;
  if (boxes === null) {
    return (
      <Section id="credit-boxes" title="Credit boxes">
        <p className="text-sm text-titanium">Lender matching is not configured on this server, so credit boxes cannot be shown here. The rest of this page works as usual.</p>
      </Section>
    );
  }
  const sorted = [...boxes].sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || a.label.localeCompare(b.label));
  const pending = boxes.filter((b) => b.status === "pending_review").length;
  return (
    <Section
      description="Each box is one desk's terms. Only approved boxes are used to match deals, and a broker approves a box on its own page after reading it. Editing an approved box sends it back to review."
      id="credit-boxes"
      title="Credit boxes"
    >
      {flash ? (
        <div className="mb-4">
          <Flash error={flash.error} notice={flash.notice} />
        </div>
      ) : null}
      {boxes.length ? (
        <Table
          empty="No credit boxes yet."
          head={["Box", "Programs", "Size", "Limits", "Verified", "Review note", ""]}
          label={`Credit boxes of ${lender.name}`}
          rows={sorted.map((b) => {
            const s = boxStaleness(b, now);
            return [
              <span className="flex flex-col gap-1" key="l">
                <Link className="font-medium text-ink underline-offset-2 hover:underline" href={`/lenders/boxes/${b.id}`}>
                  {b.label}
                </Link>
                <span className="flex flex-wrap gap-1">
                  <Badge tone={STATUS_TONE[b.status]}>{statusLabel(b.status)}</Badge>
                  {b.source === "partner_registration" ? <Badge>registration</Badge> : null}
                </span>
              </span>,
              b.programs.length ? b.programs.map((p) => DEAL_PROGRAM_LABELS[p]).join(", ") : "—",
              `${money(b.minLoanCents)} – ${money(b.maxLoanCents)}${b.states.length ? ` · ${b.states.join(", ")}` : " · nationwide"}`,
              limits(b),
              s.stale ? (
                <Badge key="s" tone="warn">
                  {s.ageDays === null ? "Never" : `${s.ageDays} days ago`}
                </Badge>
              ) : (
                when(b.verifiedAt)
              ),
              b.reviewNote ? <span className="break-words">{b.reviewNote}</span> : "—",
              // `relative` keeps the sr-only text inside the scrolling table, so it never widens the page at 390px.
              <Link className="pill pill-glass relative min-h-11 whitespace-nowrap" href={`/lenders/boxes/${b.id}`} key="r">
                Review<span className="sr-only"> {b.label}</span>
              </Link>,
            ];
          })}
        />
      ) : (
        <p className="text-sm text-titanium">{write ? "No credit box yet. Next: add its credit box, so matching can use this lender once a broker approves it." : "No credit box yet."}</p>
      )}
      {pending ? (
        <p className="mt-3 text-sm text-titanium">
          {pending} {pending === 1 ? "box is" : "boxes are"} waiting for broker review. Open {pending === 1 ? "it" : "each one"} with Review to approve or reject it.
        </p>
      ) : null}
      <Conflicts id="credit-box-conflicts" items={profileBoxConflicts(lender, boxes)} />
      {write ? (
        <div className="mt-4">
          <Link className="pill pill-primary min-h-11" href={addHref}>
            Add a credit box
          </Link>
        </div>
      ) : null}
    </Section>
  );
}
