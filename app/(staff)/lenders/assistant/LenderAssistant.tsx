"use client";

import Link from "next/link";
import { useActionState, useEffect, useRef } from "react";
import {
  DESCRIPTION_MAX_CHARS,
  EXAMPLE_PROMPTS,
  FIELD_QUESTIONS,
  INITIAL_ASSISTANT_STATE,
  PRIVACY_NOTE,
  SOURCE_NOTE,
  type AssistantResult,
  type AssistantState,
  type MatchView,
  type RankedView,
} from "@/lib/agents/lenders/assistant-view";
import type { IntakeField, IntakeProfile } from "@/lib/agents/lenders/intake";

// The lender assistant's forms and results. Both forms post to one server
// action. Each response bumps `seq`, which remounts the fields form with the
// values the server read (React resets a form after its action anyway) and
// moves focus to the results heading, or to the message when there is one.
// The description form remounts only on a read (`readSeq`), so text typed in
// it but not yet read survives Update matches and Apply to the fields.

type Option = { value: string; label: string };
export type AssistantOptions = { programs: Option[]; states: Option[]; assetClasses: Option[]; fieldLabels: Readonly<Record<IntakeField, string>> };


const dollars = (cents: number | null) => (cents === null ? "" : (cents / 100).toLocaleString("en-US", { maximumFractionDigits: 2 }));
const numText = (n: number | null) => (n === null ? "" : String(n));
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function summary(result: AssistantResult): string {
  const m = result.match;
  if (!m) return "Choose a program under What I understood, then select Update matches to see lenders.";
  if (m.usedFallback) return `No approved credit box covers ${m.programLabel} yet; static routing suggestions are listed.`;
  return `${plural(m.ranked.length, "likely fit", "likely fits")} and ${plural(m.notAFit.length, "lender not a fit", "lenders not a fit")} for ${m.programLabel}.`;
}

export function LenderAssistant({ action, options }: { action: (prev: AssistantState, f: FormData) => Promise<AssistantState>; options: AssistantOptions }) {
  const [state, formAction, pending] = useActionState<AssistantState, FormData>(action, INITIAL_ASSISTANT_STATE);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (state.seq === 0) return;
    if (state.error) errorRef.current?.focus();
    else headingRef.current?.focus();
  }, [state]);

  const result = state.result;
  return (
    <>
      <section aria-labelledby="describe-heading" className="bento p-5 sm:p-6">
        <h2 className="text-lg font-semibold text-ink" id="describe-heading">
          Describe the loan
        </h2>
        <form action={formAction} aria-busy={pending || undefined} aria-labelledby="describe-heading" className="mt-4 space-y-4" key={`read-${state.readSeq}`}>
          <input name="intent" type="hidden" value="read" />
          <label className="block" htmlFor="loan-description">
            <span className="field-label">Loan description</span>
          </label>
          <textarea
            aria-describedby="loan-description-hint"
            className="field"
            defaultValue={state.description}
            id="loan-description"
            maxLength={DESCRIPTION_MAX_CHARS}
            name="description"
            placeholder="$4.2M bridge on a 60-unit multifamily in Phoenix, 70% LTV, 1.25 DSCR, close in 30 days, non-recourse"
            rows={4}
          />
          <p className="text-xs text-titanium" id="loan-description-hint">
            Program, amount, state, property type, LTV, DSCR and timing help most. {PRIVACY_NOTE}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <button className="pill pill-primary min-h-11 max-w-full whitespace-normal text-center" type="submit">
              Find lenders
            </button>
          </div>
          <fieldset>
            <legend className="field-label">Or try an example</legend>
            <ul className="flex flex-col gap-2">
              {EXAMPLE_PROMPTS.map((e) => (
                <li key={e.label}>
                  <button className="pill pill-quiet min-h-11 w-full justify-start whitespace-normal text-left text-sm [overflow-wrap:anywhere]" formNoValidate name="example" type="submit" value={e.text}>
                    {e.text}
                  </button>
                </li>
              ))}
            </ul>
          </fieldset>
        </form>
      </section>

      <p className={state.error ? "notice-danger rounded-2xl px-4 py-3 text-sm" : "sr-only"} ref={errorRef} role="alert" tabIndex={-1}>
        {state.error ? <span key={state.seq}>{state.error}</span> : null}
      </p>
      <p aria-live="polite" className={pending ? "text-sm text-titanium" : "sr-only"} role="status">
        {pending ? "Reading the loan and checking the credit boxes…" : result ? <span key={state.seq}>{summary(result)}</span> : null}
      </p>

      {result ? (
        <section aria-labelledby="results-heading" className="space-y-4">
          <div>
            <h2 className="text-2xl font-semibold text-ink" id="results-heading" ref={headingRef} tabIndex={-1}>
              Lenders for this loan
            </h2>
            <p className="mt-1 text-sm text-ink">{summary(result)}</p>
            {result.notice ? <p className="mt-1 text-xs text-titanium">{result.notice}</p> : null}
            {/* On a phone the fields come first; this skips past them to the lenders. */}
            <a className="mt-2 inline-flex min-h-11 items-center text-sm font-medium text-accent underline lg:hidden" href="#fits-heading">
              Jump to the lenders
            </a>
          </div>
          <div className="grid gap-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
            <div className="min-w-0 space-y-6">
              <Understood description={state.description} formAction={formAction} options={options} pending={pending} result={result} seq={state.seq} />
              <Sharpen result={result} />
            </div>
            <div className="min-w-0 space-y-6">
              {result.match ? <Matches match={result.match} /> : <NoProgram />}
              <p className="text-xs text-titanium">{SOURCE_NOTE} A likely fit suits the credit box on file; the lender still underwrites and decides.</p>
            </div>
          </div>
        </section>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// What I understood

function Understood({ result, options, description, seq, formAction, pending }: { result: AssistantResult; options: AssistantOptions; description: string; seq: number; formAction: (f: FormData) => void; pending: boolean }) {
  const p: IntakeProfile = result.profile;
  const err = result.fieldErrors;
  return (
    <section aria-labelledby="understood-heading" className="bento p-5 sm:p-6">
      <h3 className="text-lg font-semibold text-ink" id="understood-heading">
        What I understood
      </h3>
      <p className="mt-1 text-sm text-titanium">
        {result.found.length ? `Read from your description: ${result.found.map((f) => options.fieldLabels[f]).join(", ")}.` : "Nothing new was read from the text."} Blank fields are not tested. Check and correct anything, then update the matches.
      </p>
      <form action={formAction} aria-busy={pending || undefined} aria-labelledby="understood-heading" className="mt-4 grid gap-4 sm:grid-cols-2" key={`understood-${seq}`}>
        <input name="description" type="hidden" value={description} />
        <div className="sm:col-span-2">
          <SelectField defaultValue={p.program ?? ""} error={err.program} label="Program" name="program" options={[{ value: "", label: "Choose a program" }, ...options.programs]} />
        </div>
        <TextField defaultValue={dollars(p.loanAmountCents)} error={err.loanAmountCents} inputMode="decimal" label="Loan amount (USD)" name="loanAmount" />
        <SelectField defaultValue={p.propertyState ?? ""} error={err.propertyState} label="Property state" name="propertyState" options={[{ value: "", label: "Not stated" }, ...options.states]} />
        <SelectField defaultValue={p.assetClass ?? ""} error={err.assetClass} label="Asset class" name="assetClass" options={[{ value: "", label: "Not stated" }, ...options.assetClasses]} />
        <SelectField
          defaultValue={p.lienPosition ?? ""}
          error={err.lienPosition}
          hint="Blank is treated as a first lien."
          label="Lien position"
          name="lienPosition"
          options={[
            { value: "", label: "Not stated" },
            { value: "first", label: "First lien" },
            { value: "second", label: "Second lien" },
          ]}
        />
        <TextField defaultValue={dollars(p.propertyValueCents)} error={err.propertyValueCents} hint="Appraised or as-is value, or the purchase price." inputMode="decimal" label="Property value or price (USD)" name="propertyValue" />
        <TextField defaultValue={dollars(p.totalCostCents)} error={err.totalCostCents} hint="All-in, for construction or renovation." inputMode="decimal" label="Total project cost (USD)" name="totalCost" />
        <TextField
          defaultValue={numText(p.ltvPct)}
          error={err.ltvPct}
          hint={result.workedOut.ltvPct !== null ? `Using ${result.workedOut.ltvPct}%, worked out from loan ÷ value.` : undefined}
          inputMode="decimal"
          label="LTV (%)"
          name="ltvPct"
        />
        <TextField
          defaultValue={numText(p.ltcPct)}
          error={err.ltcPct}
          hint={result.workedOut.ltcPct !== null ? `Using ${result.workedOut.ltcPct}%, worked out from loan ÷ total cost.` : undefined}
          inputMode="decimal"
          label="LTC (%)"
          name="ltcPct"
        />
        <TextField defaultValue={numText(p.dscr)} error={err.dscr} inputMode="decimal" label="DSCR (x)" name="dscr" />
        <TextField defaultValue={numText(p.debtYieldPct)} error={err.debtYieldPct} inputMode="decimal" label="Debt yield (%)" name="debtYieldPct" />
        <TextField defaultValue={numText(p.targetCloseDays)} error={err.targetCloseDays} inputMode="numeric" label="Must close within (days)" name="targetCloseDays" />
        <label className="flex min-h-11 items-center gap-3 text-sm text-ink sm:self-end">
          <input className="size-5 accent-[var(--color-accent)]" defaultChecked={p.requiresNonRecourse === true} name="requiresNonRecourse" type="checkbox" value="on" />
          Borrower needs non-recourse
        </label>
        <div className="sm:col-span-2">
          <button className="pill pill-primary min-h-11 max-w-full whitespace-normal text-center" name="intent" type="submit" value="update">
            Update matches
          </button>
        </div>
        <div className="space-y-3 border-t border-black/10 pt-4 sm:col-span-2">
          <label className="block" htmlFor="follow-up">
            <span className="field-label">Add a detail or correction</span>
          </label>
          <textarea aria-describedby="follow-up-hint" className="field" id="follow-up" maxLength={DESCRIPTION_MAX_CHARS} name="followUp" rows={2} />
          <p className="text-xs text-titanium" id="follow-up-hint">
            For example: &ldquo;actually 75% LTV and recourse is fine&rdquo;. It is read on top of the fields above.
          </p>
          <button className="pill pill-glass min-h-11 max-w-full whitespace-normal text-center" name="intent" type="submit" value="refine">
            Apply to the fields
          </button>
        </div>
      </form>
    </section>
  );
}

function TextField({ label, name, defaultValue, error, hint, inputMode }: { label: string; name: string; defaultValue: string; error?: string; hint?: string; inputMode: "decimal" | "numeric" }) {
  const id = `field-${name}`;
  const describedBy = [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div>
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <input aria-describedby={describedBy} aria-invalid={error ? true : undefined} autoComplete="off" className="field" defaultValue={defaultValue} id={id} inputMode={inputMode} name={name} type="text" />
      {hint ? (
        <p className="mt-1 text-xs text-titanium" id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
      {error ? (
        <p className="mt-1 text-xs text-danger" id={`${id}-error`}>
          {error} The value was left out of the match.
        </p>
      ) : null}
    </div>
  );
}

function SelectField({ label, name, defaultValue, options, error, hint }: { label: string; name: string; defaultValue: string; options: Option[]; error?: string; hint?: string }) {
  const id = `field-${name}`;
  const describedBy = [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div>
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <select aria-describedby={describedBy} aria-invalid={error ? true : undefined} className="field" defaultValue={defaultValue} id={id} name={name}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {hint ? (
        <p className="mt-1 text-xs text-titanium" id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
      {error ? (
        <p className="mt-1 text-xs text-danger" id={`${id}-error`}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

function Sharpen({ result }: { result: AssistantResult }) {
  const untested = result.match?.untested ?? [];
  if (!result.askAbout.length && !untested.length) return null;
  return (
    <section aria-labelledby="sharpen-heading" className="bento p-5 sm:p-6">
      <h3 className="text-lg font-semibold text-ink" id="sharpen-heading">
        Add these to sharpen the match
      </h3>
      <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-ink">
        {result.askAbout.map((field) => (
          <li key={field}>{FIELD_QUESTIONS[field]}</li>
        ))}
        {untested.length ? <li>Not tested because the loan does not state it: {untested.join(", ")}.</li> : null}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Results

function NoProgram() {
  return (
    <section aria-labelledby="fits-heading" className="bento p-5 sm:p-6">
      <h3 className="text-lg font-semibold text-ink" id="fits-heading" tabIndex={-1}>
        Likely fits
      </h3>
      <p className="mt-2 text-sm text-titanium">The matcher needs a program. Choose one under What I understood and select Update matches.</p>
    </section>
  );
}

function Matches({ match }: { match: MatchView }) {
  return (
    <>
      <section aria-labelledby="fits-heading" className="bento p-5 sm:p-6">
        <h3 className="text-lg font-semibold text-ink" id="fits-heading" tabIndex={-1}>
          Likely fits ({match.ranked.length})
        </h3>
        <p className="mt-1 text-sm text-titanium">Panel lenders whose approved credit box for {match.programLabel} suits this loan, best first.</p>
        {match.usedFallback ? (
          <div className="mt-3 rounded-xl bg-black/5 p-3 text-sm">
            <p className="font-medium">No approved credit box covers {match.programLabel}. Static routing suggests:</p>
            <ul className="mt-1 list-disc pl-5">
              {match.fallback.length ? (
                match.fallback.map((f) => (
                  <li className="[overflow-wrap:anywhere]" key={f.name}>
                    {f.lenderId ? (
                      <Link className="font-medium text-accent underline" href={`/lenders/${f.lenderId}`}>
                        {f.name}
                      </Link>
                    ) : (
                      f.name
                    )}{" "}
                    — {f.reason}
                  </li>
                ))
              ) : (
                <li>No static routing for this program.</li>
              )}
            </ul>
          </div>
        ) : null}
        {match.ranked.length ? (
          <ol className="mt-4 space-y-3">
            {match.ranked.map((r, i) => (
              <Ranked key={r.lenderId} position={i + 1} r={r} />
            ))}
          </ol>
        ) : !match.usedFallback ? (
          <p className="mt-3 text-sm text-titanium">No approved credit box suits this loan as described. See why under Not a fit, or adjust the fields.</p>
        ) : null}
      </section>
      {match.notAFit.length ? (
        <details className="bento p-5 sm:p-6">
          <summary className="min-h-11 cursor-pointer py-2 text-lg font-semibold text-ink">Not a fit ({match.notAFit.length})</summary>
          <ul className="mt-3 space-y-3">
            {match.notAFit.map((n) => (
              <li className="rounded-xl border border-black/10 p-3" key={`${n.lenderId ?? "none"}-${n.boxLabel}`}>
                <p className="font-medium text-ink [overflow-wrap:anywhere]">
                  {n.lenderId ? (
                    <Link className="text-accent underline" href={`/lenders/${n.lenderId}`}>
                      {n.name}
                    </Link>
                  ) : (
                    n.name
                  )}
                </p>
                <p className="text-xs text-titanium [overflow-wrap:anywhere]">Credit box: {n.boxLabel}</p>
                <ul className="mt-1 list-disc pl-5 text-sm text-ink">
                  {n.failures.map((f) => (
                    <li className="[overflow-wrap:anywhere]" key={f}>
                      {f}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}

function Ranked({ r, position }: { r: RankedView; position: number }) {
  return (
    <li className="rounded-2xl border border-black/10 p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="min-w-0 font-semibold text-ink [overflow-wrap:anywhere]">
          <span className="sr-only">{position}. </span>
          <Link className="text-accent underline underline-offset-2" href={`/lenders/${r.lenderId}`}>
            {r.name}
          </Link>
        </p>
        <span className="inline-flex items-center rounded-full bg-black/5 px-2.5 py-0.5 text-xs font-medium tabular-nums text-ink">Score {r.score} / 100</span>
      </div>
      <p className="text-xs text-titanium [overflow-wrap:anywhere]">Credit box: {r.boxLabel}</p>
      {r.reasons.length ? (
        <ul aria-label={`Why ${r.name} is a likely fit`} className="mt-2 list-disc pl-5 text-sm text-ink">
          {r.reasons.map((x) => (
            <li className="[overflow-wrap:anywhere]" key={x}>
              {x}
            </li>
          ))}
        </ul>
      ) : null}
      {r.warnings.length ? (
        <ul aria-label={`Watch-outs for ${r.name}`} className="mt-2 list-disc pl-5 text-sm text-warning">
          {r.warnings.map((x) => (
            <li className="[overflow-wrap:anywhere]" key={x}>
              {x}
            </li>
          ))}
        </ul>
      ) : null}
      {r.contact.name || r.contact.phone || r.contact.email ? (
        <div className="mt-2 flex flex-wrap items-center gap-x-4 text-sm">
          {r.contact.name ? <span className="text-titanium [overflow-wrap:anywhere]">{r.contact.name}</span> : null}
          {r.contact.phone ? (
            <a className="inline-flex min-h-11 items-center text-accent underline tabular-nums" href={r.contact.phone.href}>
              <span className="sr-only">Call {r.name} at </span>
              {r.contact.phone.label}
            </a>
          ) : null}
          {r.contact.email ? (
            <a className="inline-flex min-h-11 min-w-0 items-center text-accent underline [overflow-wrap:anywhere]" href={`mailto:${r.contact.email}`}>
              <span className="sr-only">Email {r.name} at </span>
              {r.contact.email}
            </a>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
