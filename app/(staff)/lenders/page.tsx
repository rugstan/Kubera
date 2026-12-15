import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { lenderRuntime } from "@/lib/agents/lenders/runtime";
import { lenderCategories } from "@/lib/compliance/schemas";
import { maskedNumber } from "@/lib/deals/lender-accounts";
import { formatPhone, telHref } from "@/lib/deals/lender-contacts";
import { boxCountLabel, boxCountsByLender } from "@/lib/deals/lender-hub";
import { appliedFilters, caStatus, emptyStateSuggestions, lenderListHref, lenderListView, parseLenderListQuery, serializeLenderListQuery, unreadAmount, type FilterLink as FilterLinkSpec, type LenderListQuery, type LenderListView } from "@/lib/deals/lender-list";
import { LENDER_STALE_AFTER_DAYS, lenderStaleness } from "@/lib/deals/lenders";
import { currentStaff, dealDeskRuntime } from "@/lib/deals/runtime";
import { can } from "@/lib/deals/session";
import { DEAL_PROGRAM_LABELS, dealPrograms, type LenderAccount, type LenderAccountKind } from "@/lib/deals/types";
import { lenderAction, saveLenderAction } from "@/app/(staff)/deals/actions";
import { Badge, Check, Field, Flash, Loading, LoanTypeBadges, LoanTypeFieldset, NotConfigured, Section, Select, SignInRequired, Submit, Table, money, when } from "@/app/(staff)/deals/ui";
import { FilterLink, ResultsSummary } from "./_components/FilterNav";
import { LenderFilters } from "./_components/LenderFilters";

// No page title of its own: the Lenders layout's default title names this page.
export const metadata: Metadata = {};

type Search = Promise<Record<string, string | string[] | undefined>>;

export default function LendersPage({ searchParams }: { searchParams: Search }) {
  return (
    <>
      <div>
        <p className="eyebrow">All lenders</p>
        <h1 className="mt-1 text-3xl font-semibold text-ink">Lenders</h1>
        <p className="mt-2 max-w-2xl text-sm text-titanium">Program appetite, broker-friendly flag and fee splits. Appetite not verified in {LENDER_STALE_AFTER_DAYS} days is stale and needs acknowledgment before a submission.</p>
      </div>
      <Suspense fallback={<Loading label="lenders" />}>
        <LendersData searchParams={searchParams} />
      </Suspense>
    </>
  );
}

const split = (kind: string, value: number) => (kind === "none" ? "None" : kind === "flat" ? money(value) : `${value}% of ${kind === "percent_of_loan" ? "loan" : "lender fee"}`);

/** Short kind names for the list column; the lender page uses the long LENDER_ACCOUNT_KIND_LABELS. */
const ACCOUNT_KIND_SHORT: Record<LenderAccountKind, string> = { broker_id: "Broker ID", client_account: "Account", portal_username: "Portal user", other: "Other" };

/** "Our account #" cell: masked numbers already on file, else a way to add one. Never the number itself. */
function AccountCell({ lenderId, lenderName, accounts, write }: { lenderId: string; lenderName: string; accounts: LenderAccount[]; write: boolean }) {
  if (accounts.length) {
    return (
      <span className="flex flex-col gap-1">
        {accounts.map((a) => (
          <span className="whitespace-nowrap" key={a.id}>
            <span className="text-titanium">{ACCOUNT_KIND_SHORT[a.kind]}:</span> <span className="tabular-nums">{maskedNumber(a.numberLast4)}</span>
          </span>
        ))}
        <Link className="text-sm text-accent underline" href={`/lenders/${lenderId}#accounts`}>
          Manage<span className="sr-only"> account numbers for {lenderName}</span>
        </Link>
      </span>
    );
  }
  return write ? (
    <Link className="whitespace-nowrap text-sm text-accent underline" href={`/lenders/${lenderId}#accounts`}>
      Add account #<span className="sr-only"> for {lenderName}</span>
    </Link>
  ) : (
    <span className="whitespace-nowrap text-titanium">Not set</span>
  );
}

function AppliedFilters({ query }: { query: LenderListQuery }) {
  const links = appliedFilters(query);
  if (!links.length) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <span className="text-xs text-titanium" id="applied-filters-label">
        Applied:
      </span>
      <ul aria-labelledby="applied-filters-label" className="flex flex-wrap gap-2">
        {links.map((f) => (
          <li key={f.key}>
            <FilterLink aria-label={`Remove filter: ${f.label}`} className="pill pill-glass min-h-11 max-w-full whitespace-normal text-xs" href={f.href}>
              {f.label} <span aria-hidden="true">×</span>
            </FilterLink>
          </li>
        ))}
      </ul>
      <FilterLink className="inline-flex min-h-11 items-center text-sm text-accent underline" href="/lenders">
        Clear all
      </FilterLink>
    </div>
  );
}

function EmptyState({ links }: { links: FilterLinkSpec[] }) {
  return (
    <div className="rounded-2xl border border-dashed border-black/15 p-5" role="status">
      <p className="font-medium text-ink">No lenders match these filters.</p>
      <p className="mt-1 text-sm text-titanium">Try one of these:</p>
      <ul className="mt-2 flex flex-wrap gap-2">
        {links.map((l) => (
          <li key={l.key}>
            <FilterLink className="pill pill-glass min-h-11 max-w-full whitespace-normal text-center" href={l.href}>
              {l.label}
            </FilterLink>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Pagination<T>({ query, view }: { query: LenderListQuery; view: LenderListView<T> }) {
  return (
    <nav aria-label="Lender list pages" className="mt-4 flex flex-wrap items-center gap-3">
      {view.page > 1 ? (
        <FilterLink className="pill pill-glass min-h-11" href={lenderListHref(query, { page: view.page - 1 })} rel="prev">
          Previous
        </FilterLink>
      ) : null}
      <span className="text-sm text-titanium">
        Page {view.page} of {view.pages}
      </span>
      {view.page < view.pages ? (
        <FilterLink className="pill pill-glass min-h-11" href={lenderListHref(query, { page: view.page + 1 })} rel="next">
          Next
        </FilterLink>
      ) : null}
    </nav>
  );
}

async function LendersData({ searchParams }: { searchParams: Search }) {
  const [staff, sp] = await Promise.all([currentStaff(), searchParams]);
  if (!staff) return <SignInRequired />;
  const rt = dealDeskRuntime();
  if (!rt) return <NotConfigured />;
  const query = parseLenderListQuery(sp);
  const amountText = unreadAmount(sp);
  // The full read stays here: the facet counts need every row. One listBoxes() read, grouped in memory, fills the Credit boxes column.
  const boxStore = lenderRuntime()?.store ?? null;
  const [lenders, accounts, boxes] = await Promise.all([rt.store.listLenders(), rt.store.listAllLenderAccounts(), boxStore ? boxStore.listBoxes() : Promise.resolve(null)]);
  const boxCounts = boxes ? boxCountsByLender(boxes) : null;
  const view = lenderListView(lenders, query);
  const accountsByLender = new Map<string, LenderAccount[]>();
  for (const a of accounts) accountsByLender.set(a.lenderId, [...(accountsByLender.get(a.lenderId) ?? []), a]);
  // The row actions post this back so a click returns to the same filtered page.
  const listQuery = serializeLenderListQuery({ ...query, page: view.page }).replace(/^\?/, "");
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : undefined);
  const write = can(staff, "write");
  const now = rt.now();
  const filtered = view.total !== view.panelTotal;

  return (
    <>
      <Flash error={one("error")} notice={one("notice")} />
      {write ? (
        // The form sits below the (long, paged) table; this puts the way to it at the top.
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-titanium">
            {lenders.length} {lenders.length === 1 ? "lender" : "lenders"} in all.
          </p>
          <a className="pill pill-primary min-h-11" href="#add-lender">
            Add a lender
          </a>
        </div>
      ) : (
        <p className="notice-warning rounded-2xl px-4 py-3 text-sm" role="note">
          You have read access: only a broker or administrator can add or edit lenders.
        </p>
      )}
      <Section description="Filter by the kind of loan a lender makes; deal programs still drive matching." id="panel" title="Panel">
        <LenderFilters amountText={amountText} counts={view.counts} query={query} resultsId="lender-results" />
        {amountText ? (
          <p className="notice-warning mt-4 rounded-2xl px-4 py-3 text-sm" role="status">
            Couldn’t read the loan amount “{amountText}”, so every loan size is shown. Try 2500000, 2.5m or 2.5MM.
          </p>
        ) : null}
        <ResultsSummary className="mt-4 text-sm text-titanium" id="lender-results" query={`${serializeLenderListQuery({ ...query, page: view.page })}|${amountText ?? ""}`}>
          {view.total ? `Showing ${view.from}–${view.to} of ${view.total} lenders` : "No lenders match"}
          {filtered ? ` (${view.panelTotal} on the panel)` : ""}
        </ResultsSummary>
        <AppliedFilters query={query} />
        <div className="mt-4">
          {view.total === 0 && lenders.length === 0 ? (
            <p className="text-sm text-titanium">No lenders on the panel yet.</p>
          ) : view.total === 0 ? (
            <EmptyState links={emptyStateSuggestions(query)} />
          ) : (
            <Table
              empty="No lenders on the panel yet."
              head={["Lender", "Contact", "Our account #", "Deal programs", "Credit boxes", "Size", "Fee split", "Verified", ""]}
              label="Lenders matching the filters"
              rows={view.rows.map((l) => {
                const s = lenderStaleness(l, now);
                const ca = caStatus(l);
                // The submission recipient first (named contact or deals inbox), else the lender's general inbox.
                const email = l.contactEmail ?? l.generalEmail;
                return [
                  <span className="flex flex-col gap-1" key="n">
                    <Link className="font-medium hover:underline" href={`/lenders/${l.id}`}>
                      {l.name}
                    </Link>
                    <LoanTypeBadges types={l.loanTypes} />
                    <span className="flex flex-wrap gap-1">
                      {l.brokerFriendly ? <Badge tone="good">Broker-friendly</Badge> : null}
                      {!l.active ? <Badge tone="bad">Inactive</Badge> : null}
                      <Badge>{l.category.replace(/_/g, " ").toLowerCase()}</Badge>
                      {ca === "unconfirmed" ? <Badge tone="warn">CA unconfirmed</Badge> : ca === "no" ? <Badge tone="bad">Not in CA</Badge> : null}
                    </span>
                  </span>,
                  <span className="flex flex-col gap-1" key="c">
                    <span>{l.primaryContactName ?? <span className="text-titanium">No primary contact</span>}</span>
                    {email ? (
                      <a className="text-accent underline [overflow-wrap:anywhere]" href={`mailto:${email}`}>
                        {email}
                      </a>
                    ) : (
                      <span className="whitespace-nowrap">
                        <Badge tone="warn">No email on file</Badge>
                      </span>
                    )}
                    {l.mainPhone ? (
                      <a className="whitespace-nowrap text-accent underline tabular-nums" href={telHref(l.mainPhone, l.mainPhoneExt)}>
                        {formatPhone(l.mainPhone)}
                        {l.mainPhoneExt ? ` ext. ${l.mainPhoneExt}` : ""}
                      </a>
                    ) : (
                      <span className="whitespace-nowrap">
                        <Badge tone="warn">No phone on file</Badge>
                      </span>
                    )}
                  </span>,
                  <AccountCell accounts={accountsByLender.get(l.id) ?? []} key="acct" lenderId={l.id} lenderName={l.name} write={write} />,
                  l.programs.map((p) => DEAL_PROGRAM_LABELS[p]).join(", ") || "—",
                  boxCounts ? (
                    <Link className="whitespace-nowrap text-accent underline" href={`/lenders/${l.id}#credit-boxes`} key="b">
                      {boxCountLabel(boxCounts.get(l.id))}
                      <span className="sr-only"> for {l.name}</span>
                    </Link>
                  ) : (
                    "—"
                  ),
                  `${money(l.minLoanCents)} – ${money(l.maxLoanCents)}`,
                  split(l.feeSplitKind, l.feeSplitValue),
                  s.stale ? (
                    <Badge key="s" tone="warn">
                      {s.ageDays === null ? "Never" : `${s.ageDays} days ago`}
                    </Badge>
                  ) : (
                    when(l.verifiedAt)
                  ),
                  write ? (
                    <div className="flex flex-wrap gap-2" key="a">
                      <form action={lenderAction}>
                        <input name="lenderId" type="hidden" value={l.id} />
                        <input name="op" type="hidden" value="verify" />
                        <input name="listQuery" type="hidden" value={listQuery} />
                        <Submit tone="glass">Verified today</Submit>
                      </form>
                      <form action={lenderAction}>
                        <input name="lenderId" type="hidden" value={l.id} />
                        <input name="op" type="hidden" value="toggle" />
                        <input name="listQuery" type="hidden" value={listQuery} />
                        <Submit tone="glass">{l.active ? "Deactivate" : "Reactivate"}</Submit>
                      </form>
                    </div>
                  ) : null,
                ];
              })}
            />
          )}
        </div>
        {view.pages > 1 ? <Pagination query={query} view={view} /> : null}
      </Section>
      {write ? (
        <Section description="Phone, address, more contacts and account numbers go on the lender's own page once it is saved." id="add-lender" title="Add a lender">
          <form action={saveLenderAction} className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" name="name" required />
            <Select label="Lender category" name="category" options={lenderCategories.map((c) => ({ value: c, label: c.replace(/_/g, " ").toLowerCase() }))} />
            <Field hint="Charter or license number evidencing the category." label="Category evidence" name="categoryEvidenceRef" />
            <fieldset className="sm:col-span-2">
              <legend className="field-label">Programs</legend>
              <div className="grid gap-1 sm:grid-cols-3">
                {dealPrograms.map((p) => (
                  <label className="flex items-center gap-2 text-sm" key={p}>
                    <input name="programs" type="checkbox" value={p} /> {DEAL_PROGRAM_LABELS[p]}
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="sm:col-span-2">
              <LoanTypeFieldset legend="Loan types" name="loanTypes" selected={[]} />
              <p className="mt-1 text-xs text-titanium">Leave all unticked to fill them in from the programs and notes.</p>
            </div>
            <Field label="Minimum loan (USD)" name="minLoan" />
            <Field label="Maximum loan (USD)" name="maxLoan" />
            <Field hint="Comma separated; empty = nationwide." label="States" name="states" placeholder="CA, NV" />
            <Field label="Asset types" name="assetTypes" placeholder="assisted living, hotel" />
            <Select
              label="Fee split"
              name="feeSplitKind"
              options={[
                { value: "none", label: "None" },
                { value: "percent_of_loan", label: "% of loan" },
                { value: "percent_of_lender_fee", label: "% of lender fee" },
                { value: "flat", label: "Flat (cents)" },
              ]}
            />
            <Field label="Split value" name="feeSplitValue" step="0.0001" type="number" />
            <Field label="Fee / correspondent agreement ref" name="feeAgreementRef" />
            <Field label="Appetite notes" name="appetiteNotes" />
            <Field autoComplete="off" label="Primary contact name" name="contactName" />
            <Field autoComplete="off" hint="A name creates the primary contact; an email alone becomes the submission inbox." label="Primary contact email" name="contactEmail" type="email" />
            <div className="flex flex-col gap-2 sm:col-span-2">
              <Check label="Broker-friendly" name="brokerFriendly" />
              <Check defaultChecked label="Appetite and split verified today" name="verifiedNow" />
            </div>
            <div className="sm:col-span-2">
              <Submit>Add lender</Submit>
            </div>
          </form>
        </Section>
      ) : null}
    </>
  );
}
