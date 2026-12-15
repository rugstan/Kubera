"use server";

// Server actions for the deal desk. Each one verifies the staff session and
// permission itself, runs one domain operation from lib/deals, and redirects
// back with a short notice or error (no client JavaScript needed).

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { ZodError, z } from "zod";
import { ConcurrentUpdateError, GuardError } from "@/lib/deals/store";
import { DealError, advanceDeal, createDeal, editDeal } from "@/lib/deals/service";
import { LockedFieldError } from "@/lib/deals/stages";
import { LedgerError, agencySplit, assertFeeTransition, brokerFee, hardMoneyPoints, partnerSplit, sbaLenderReferralFee, sbaPackagingFee } from "@/lib/deals/ledger";
import { MoneyError, dollarsToCents } from "@/lib/deals/money";
import { InvoiceError, createInvoice, issueInvoice, issueInvoiceMessage, settleInvoice, voidInvoice } from "@/lib/deals/invoices";
import { PackageError, approvedEmailForShare, checkOutreachApproval, markOutreachSent, outreachMessage, recordLenderResponse, withdrawOutreach, type SendPackageResult } from "@/lib/deals/packages";
import { ModificationError, applyModificationTerms, lenderNoticeMessage, recordLenderNoticeSent, recordOfficerApproval, retryLenderNotice, submitModification, withdrawModification } from "@/lib/deals/modifications";
import { Form159BlockedError, generateForm159, sendForm159 } from "@/lib/deals/form159";
import { MldsDeskError, generateDealMlds, holdDealMlds, mldsInputFromForm, officeDateTime, openDealMlds, releaseDealMlds, sendDealMlds } from "@/lib/deals/mlds";
import { ApprovalConflictError } from "@/lib/approvals/service";
import { gatedCrmSink } from "@/lib/disclosures/deal-record";
import { DisclosureBlockedError } from "@/lib/disclosures/service";
import { InvalidTransitionError } from "@/lib/disclosures/state";
import { mldsTemplateId } from "@/lib/esign";
import { parseLender, parseLenderProfileEdit } from "@/lib/deals/lenders";
import { LenderDirectoryError, optEmail, parseLenderContact } from "@/lib/deals/lender-contacts";
import {
  LENDER_CONTACT_OPS,
  addLenderAccount,
  addLenderContact,
  editLenderAccount,
  editLenderContact,
  lenderContactOp,
  removeLenderAccount,
  revealLenderAccount,
  saveLenderContactInfo,
  saveLenderLoanTypes,
  type LenderContactOp,
  type RevealFailure,
} from "@/lib/deals/lender-directory";
import { boxNotesFor } from "@/lib/deals/lender-boxes";
import { lenderNameClash, lenderNameKey } from "@/lib/deals/lender-hub";
import { lenderRuntime } from "@/lib/agents/lenders/runtime";
import { saveCreditBox } from "@/lib/agents/lenders/service";
import { parseLenderListQuery, serializeLenderListQuery } from "@/lib/deals/lender-list";
import { deriveLenderLoanTypes } from "@/lib/deals/loan-types";
import { requestFingerprint } from "@/lib/auth/dal";
import { authServices } from "@/lib/auth/server";
import { rateLimit } from "@/lib/ratelimit";
import { re853Data, thresholdMonitor, thresholdSnapshot } from "@/lib/deals/dre";
import { brokerIdentity, currentStaff, dealDeskRuntime, deskDeps, form159TemplateId, corinAgent, renderPdf, type DealDeskRuntime } from "@/lib/deals/runtime";
import { claimShareLink, forgetShareLink, rememberShareLink } from "./share-once";
import { StaffAccessError, can, requirePermission, type Permission, type StaffSession } from "@/lib/deals/session";
import { dealPrograms, type DealProgram, type FeeStatus, type NewFeeEntry, type NewLender } from "@/lib/deals/types";
import { lenderCategories, type LenderCategory, type LenderChargesInput, type ModificationFacts } from "@/lib/compliance/schemas";
import { BrokerOfRecordError, approveLoanBrokerOfRecord, recordLoanBrokerOfRecord, type LoanFileInput } from "@/lib/deals/broker-of-record";

const KNOWN = [StaffAccessError, GuardError, ConcurrentUpdateError, DealError, LockedFieldError, LedgerError, MoneyError, InvoiceError, PackageError, ModificationError, BrokerOfRecordError, Form159BlockedError, MldsDeskError, DisclosureBlockedError, InvalidTransitionError, LenderDirectoryError];

const NO_KEY_FOR_ACCOUNTS = "Account numbers cannot be saved: encryption (PII_ENCRYPTION_KEY) is not configured on this server. Contacts and contact info still save.";

/**
 * The message an action shows for an error. Zod paths are schema keys
 * (mainPhone, loanTypes); `labels` maps them to the form's visible labels so
 * the message reads "Main phone: …". Unmapped keys stay as they are.
 */
function messageOf(err: unknown, labels: Readonly<Record<string, string>> = {}): string {
  if (err instanceof ZodError)
    return err.issues
      .map((i) => {
        const key = typeof i.path[0] === "string" ? i.path[0] : "";
        return `${(Object.hasOwn(labels, key) ? labels[key] : i.path.join(".")) || "input"}: ${i.message}`;
      })
      .join("; ");
  if (KNOWN.some((K) => err instanceof K)) return (err as Error).message;
  if (err instanceof Error && err.name === "PiiKeyError") return NO_KEY_FOR_ACCOUNTS;
  if (err instanceof ApprovalConflictError) return "A send for this document is already in the approvals queue with different details; approve or reject that one first.";
  console.error("[deals] action failed", err instanceof Error ? err.message : err);
  return "Something went wrong; nothing further was changed. Try again or check the audit log.";
}

const withParam = (path: string, key: string, value: string) => `${path}${path.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(value.slice(0, 400))}`;

type Ctx = { staff: StaffSession; rt: DealDeskRuntime };

async function run(path: string, permission: Permission, fn: (ctx: Ctx) => Promise<string>, labels?: Readonly<Record<string, string>>): Promise<never> {
  let target: string;
  try {
    const staff = requirePermission(await currentStaff(), permission);
    const rt = dealDeskRuntime();
    if (!rt) throw new DealError("Deal desk storage is not configured");
    target = withParam(path, "notice", await fn({ staff, rt }));
  } catch (err) {
    target = withParam(path, "error", messageOf(err, labels));
  }
  revalidatePath(path.split("?")[0]!);
  redirect(target);
}

const str = (f: FormData, k: string) => {
  const v = f.get(k);
  return typeof v === "string" ? v.trim() : "";
};
const opt = (f: FormData, k: string) => str(f, k) || null;
const bool = (f: FormData, k: string) => f.get(k) === "on";
const num = (f: FormData, k: string) => {
  const s = str(f, k);
  if (!s) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new DealError(`${k} must be a number`);
  return n;
};
const cents = (f: FormData, k: string) => (str(f, k) ? dollarsToCents(str(f, k)) : null);
const ids = (f: FormData, k: string) => f.getAll(k).filter((v): v is string => typeof v === "string" && v.length > 0);
const dealPath = (id: string) => `/deals/${encodeURIComponent(id)}`;

function program(f: FormData): DealProgram {
  const p = str(f, "program");
  if (!(dealPrograms as readonly string[]).includes(p)) throw new DealError("Pick a program");
  return p as DealProgram;
}

// Deals ---------------------------------------------------------------------------

export async function createDealAction(f: FormData): Promise<never> {
  let created: string | null = null;
  try {
    const staff = requirePermission(await currentStaff(), "write");
    const rt = dealDeskRuntime();
    if (!rt) throw new DealError("Deal desk storage is not configured");
    const title = str(f, "title");
    if (title.length < 3) throw new DealError("Give the deal a title");
    const deal = await createDeal(
      { store: rt.store, now: rt.now },
      {
        title,
        program: program(f),
        borrowerName: opt(f, "borrowerName"),
        propertyAddress: opt(f, "propertyAddress"),
        propertyState: opt(f, "propertyState")?.toUpperCase().slice(0, 2) ?? null,
        loanAmountCents: cents(f, "loanAmount"),
        collateralRealProperty: str(f, "collateral") === "" ? null : str(f, "collateral") === "real_property",
        leadId: opt(f, "leadId"),
        ownerId: staff.userId,
      },
      staff.actor,
    );
    created = deal.id;
  } catch (err) {
    redirect(withParam("/deals", "error", messageOf(err)));
  }
  revalidatePath("/deals");
  redirect(withParam(dealPath(created!), "notice", "Deal created at intake."));
}

export async function editDealAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(dealPath(id), "write", async ({ staff, rt }) => {
    const patch = {
      title: str(f, "title") || undefined,
      borrowerName: opt(f, "borrowerName"),
      propertyAddress: opt(f, "propertyAddress"),
      propertyState: opt(f, "propertyState")?.toUpperCase().slice(0, 2) ?? null,
      engagementAgreementRef: opt(f, "engagementAgreementRef"),
      collateralRealProperty: str(f, "collateral") === "" ? null : str(f, "collateral") === "real_property",
      ...(str(f, "loanAmount") ? { loanAmountCents: dollarsToCents(str(f, "loanAmount")) } : {}),
    };
    const overrideReason = str(f, "collateralOverrideReason");
    await editDeal({ store: rt.store, now: rt.now, disclosures: rt.disclosures }, id, Number(str(f, "version")), patch, staff.actor, {
      ...(overrideReason ? { collateralOverride: { officer: can(staff, "officer"), reason: overrideReason } } : {}),
    });
    return "Deal updated.";
  });
}

export async function advanceDealAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(dealPath(id), "write", async ({ staff, rt }) => {
    const event = str(f, "event");
    const terms =
      event === "term_sheet_accepted"
        ? {
            lenderName: opt(f, "lenderName"),
            noteRatePct: num(f, "noteRatePct"),
            termMonths: num(f, "termMonths"),
            amortizationMonths: num(f, "amortizationMonths"),
            interestOnlyMonths: num(f, "interestOnlyMonths"),
            prepayment: opt(f, "prepayment"),
            recourse: opt(f, "recourse"),
            ...(str(f, "brokerCompensation") ? { brokerCompensationCents: dollarsToCents(str(f, "brokerCompensation")) } : {}),
          }
        : undefined;
    const r = await advanceDeal(deskDeps(rt), { dealId: id, event, terms, actor: staff.actor });
    if (!r.ok) throw new DealError(r.reasons.join(" "));
    return `Moved to ${r.to.replace(/_/g, " ")}.`;
  });
}

// Fee ledger ---------------------------------------------------------------------------

export async function addFeeAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(dealPath(id), "write", async ({ staff, rt }) => {
    const deal = await rt.store.getDeal(id);
    if (!deal) throw new DealError("Deal not found");
    const loan = deal.loanAmountCents ?? 0;
    const key = `${id}:${str(f, "preset")}:${staff.userId}:${rt.now().getTime()}`;
    const pct = num(f, "pct") ?? 0;
    const flat = cents(f, "amount");
    const counterparty = str(f, "counterparty") || "Lender";
    let entries: NewFeeEntry[];
    switch (str(f, "preset")) {
      case "broker_fee":
        entries = [flat !== null ? brokerFee({ dealId: id, loanAmountCents: loan, flatCents: flat, idempotencyKey: key }) : brokerFee({ dealId: id, loanAmountCents: loan, pct, idempotencyKey: key })];
        break;
      case "lender_paid":
        entries = [flat !== null ? brokerFee({ dealId: id, loanAmountCents: loan, flatCents: flat, payer: "lender", idempotencyKey: key }) : brokerFee({ dealId: id, loanAmountCents: loan, pct, payer: "lender", idempotencyKey: key })];
        break;
      case "agency_split":
        entries = [agencySplit({ dealId: id, loanAmountCents: loan, lenderOriginationPct: num(f, "lenderPct") ?? 0, corinSharePct: pct, lenderName: counterparty, idempotencyKey: key })];
        break;
      case "hard_money_points":
        entries = hardMoneyPoints({ dealId: id, loanAmountCents: loan, brokerPoints: pct, lenderPoints: num(f, "lenderPct"), corinShareOfLenderPointsPct: num(f, "sharePct"), lenderName: counterparty, idempotencyKey: key });
        break;
      case "sba_packaging":
        if (flat === null) throw new DealError("Enter the packaging fee amount");
        entries = [sbaPackagingFee({ dealId: id, flatCents: flat, idempotencyKey: key })];
        break;
      case "sba_referral":
        entries = [sbaLenderReferralFee({ dealId: id, loanAmountCents: loan, pct, lenderName: counterparty, idempotencyKey: key })];
        break;
      case "co_broker_split": {
        const gross = (await rt.store.listFeeEntries(id)).filter((e) => e.payee === "corin" && e.status !== "void").reduce((a, e) => a + e.amountCents, 0);
        entries = [partnerSplit({ dealId: id, payee: "co_broker", ofCents: gross, pct, partnerName: counterparty, idempotencyKey: key })];
        break;
      }
      default:
        throw new DealError("Pick a fee type");
    }
    for (const e of entries) await rt.store.insertFeeEntry(e, staff.actor, rt.now());
    return `${entries.length} ledger entr${entries.length === 1 ? "y" : "ies"} recorded (projected).`;
  });
}

export async function feeStatusAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(dealPath(id), "write", async ({ staff, rt }) => {
    const entry = (await rt.store.listFeeEntries(id)).find((e) => e.id === str(f, "entryId"));
    if (!entry) throw new DealError("Ledger entry not found");
    const to = str(f, "to") as FeeStatus;
    assertFeeTransition(entry.status, to);
    if (to === "settled") throw new DealError("Settle compensation through its invoice (closing statement reference)");
    await rt.store.updateFeeEntry(entry.id, { status: to, ...(to === "earned" ? { earnedOn: rt.now().toISOString().slice(0, 10) } : {}), ...(to === "void" ? { voidReason: str(f, "reason") || null } : {}) }, staff.actor, rt.now());
    return `Entry marked ${to}.`;
  });
}

// Invoices ------------------------------------------------------------------------------

export async function createInvoiceAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(dealPath(id), "write", async ({ staff, rt }) => {
    const inv = await createInvoice(
      { store: rt.store, now: rt.now },
      { dealId: id, feeEntryIds: ids(f, "entryId"), billTo: { kind: str(f, "billToKind") === "lender" ? "lender" : "borrower", name: str(f, "billToName"), email: opt(f, "billToEmail") }, dueOn: opt(f, "dueOn"), actor: staff.actor },
    );
    return `Invoice ${inv.number} drafted.`;
  });
}

export async function invoiceAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(dealPath(id), "write", async ({ staff, rt }) => {
    const invoiceId = str(f, "invoiceId");
    switch (str(f, "op")) {
      case "issue": {
        return issueInvoiceMessage(await issueInvoice({ store: rt.store, gate: rt.gate, now: rt.now, mailer: rt.mailer, lenderMailer: rt.lenderMailer }, invoiceId, staff.actor));
      }
      case "settle":
        await settleInvoice({ store: rt.store, now: rt.now }, invoiceId, { settledOn: str(f, "settledOn"), closingStatementRef: str(f, "closingStatementRef") }, staff.actor);
        return "Invoice settled against the closing statement.";
      case "void":
        await voidInvoice({ store: rt.store, now: rt.now }, invoiceId, str(f, "reason"), staff.actor);
        return "Invoice voided; its entries are earned again.";
      default:
        throw new DealError("Unknown invoice action");
    }
  });
}

// Packages and outreach -----------------------------------------------------------------------

/**
 * The one-time share URL, shown on the next page view with the approved email
 * it fills in (the outreach row is named so the page can find that email);
 * never put in the URL or the logs.
 */
async function rememberShareUrl(dealId: string, r: SendPackageResult): Promise<void> {
  if (!r.shareUrl) return;
  await rememberShareLink(dealId, r.shareUrl, r.outreach.id);
}

/** The approved email shown once on the deal page: claimed (and its cookies deleted) by the page's first render. */
export type ClaimedShare = { shareUrl: string; outreachId: string | null; email: { subject: string; text: string } | null };

/**
 * Claims the one-time share link waiting for this deal page (share-once.ts):
 * reads and deletes it in one step, so it renders once. The approved email is
 * re-verified against its approved hash before it is returned
 * (approvedEmailForShare). Null when nothing is waiting or the caller cannot write.
 */
export async function claimApprovedEmailAction(dealId: string): Promise<ClaimedShare | null> {
  try {
    requirePermission(await currentStaff(), "write");
    if (typeof dealId !== "string" || !UUID.test(dealId)) return null;
    const claimed = await claimShareLink(dealId);
    if (!claimed) return null;
    const rt = dealDeskRuntime();
    const email = rt ? await approvedEmailForShare(rt.store, dealId, claimed.outreachId, claimed.shareUrl) : null;
    return { shareUrl: claimed.shareUrl, outreachId: claimed.outreachId, email: email ? { subject: email.subject, text: email.text } : null };
  } catch (err) {
    console.error("[deals] claiming the approved email failed", err instanceof Error ? err.name : "Error");
    return null;
  }
}

/** A submission row of this deal: the form's outreach id must be a UUID and the row must belong to the form's deal. */
async function outreachOfDeal(rt: DealDeskRuntime, dealId: string, outreachId: string) {
  if (!UUID.test(dealId) || !UUID.test(outreachId)) throw new DealError("Not found");
  const o = await rt.store.getOutreach(outreachId);
  if (!o || o.dealId !== dealId) throw new DealError("That submission does not belong to this deal.");
  return o;
}

export async function outreachAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(UUID.test(id) ? dealPath(id) : "/deals", "write", async ({ staff, rt }) => {
    const outreachId = str(f, "outreachId");
    await outreachOfDeal(rt, id, outreachId);
    switch (str(f, "op")) {
      case "check": {
        const r = await checkOutreachApproval({ store: rt.store, gate: rt.gate, now: rt.now, baseUrl: rt.baseUrl, mailer: rt.lenderMailer, holds: rt.checklist?.holds ?? null, summaries: rt.submission.store }, outreachId, staff.actor, { ttlDays: num(f, "ttlDays") });
        await rememberShareUrl(id, r);
        return outreachMessage(r);
      }
      case "sent":
        await markOutreachSent(rt.store, outreachId, staff.actor, rt.now(), opt(f, "messageId") ?? undefined);
        await forgetShareLink(id);
        return "Marked sent.";
      case "declined":
        await recordLenderResponse(rt.store, outreachId, { status: "declined", note: opt(f, "note") ?? undefined }, staff.actor, rt.now());
        return "Lender declined recorded.";
      case "term_sheet":
        await recordLenderResponse(rt.store, outreachId, { status: "term_sheet", termSheetRef: str(f, "termSheetRef"), note: opt(f, "note") ?? undefined }, staff.actor, rt.now());
        return "Term sheet recorded.";
      case "withdraw":
        await withdrawOutreach(rt.store, outreachId, str(f, "note") || "Withdrawn by staff", staff.actor, rt.now(), rt.gate);
        await forgetShareLink(id);
        return "Submission withdrawn, its link revoked and any waiting approval closed.";
      default:
        throw new DealError("Unknown outreach action");
    }
  });
}

export async function revokeLinkAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(UUID.test(id) ? dealPath(id) : "/deals", "write", async ({ staff, rt }) => {
    const linkId = str(f, "linkId");
    if (!UUID.test(id) || !UUID.test(linkId) || !(await rt.store.listShareLinks(id)).some((l) => l.id === linkId)) throw new DealError("That share link does not belong to this deal.");
    await rt.store.revokeShareLink(linkId, staff.actor, str(f, "reason") || "Revoked by staff", rt.now());
    return "Share link revoked.";
  });
}

// Loan broker-of-record file (gate H) ----------------------------------------------------------------

const PARTIES = ["borrower", "lender", "borrower_and_lender"] as const;
type PartyValue = (typeof PARTIES)[number];
const party = (f: FormData, k: string): PartyValue | undefined => {
  const v = str(f, k);
  if (!v) return undefined;
  if (!(PARTIES as readonly string[]).includes(v)) throw new DealError(`Pick who ${k === "payer" ? "pays" : "Corin acts for"}`);
  return v as PartyValue;
};
/** A view of `f` reading `prefix + key` (str/num/bool only call get). */
function prefixed(f: FormData, prefix: string): FormData {
  return { get: (k: string) => f.get(`${prefix}${k}`) } as unknown as FormData;
}
const NEGOTIATION_KINDS = ["term_sheet", "lender_submission", "counteroffer", "communication"] as const;

/** The loan file's lender-retained charges; omitted when none were entered. */
function lenderCharges(b: FormData): LenderChargesInput | undefined {
  const charges = {
    lenderPointsPct: num(b, "lenderPointsPct") ?? 0,
    exitFeePct: num(b, "exitFeePct") ?? 0,
    minimumInterestMonths: num(b, "minimumInterestMonths") ?? 0,
    ...(num(b, "chargesTermMonths") !== undefined ? { termMonths: num(b, "chargesTermMonths") } : {}),
    ...(num(b, "recordedEffectiveRatePct") !== undefined ? { effectiveRatePct: num(b, "recordedEffectiveRatePct") } : {}),
  };
  const any = charges.lenderPointsPct || charges.exitFeePct || charges.minimumInterestMonths || "termMonths" in charges || "effectiveRatePct" in charges;
  return any ? charges : undefined;
}

export async function recordLoanBrokerOfRecordAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  // The file's fields carry a bor_ prefix (other deal-desk forms on the page use the same names).
  const b = prefixed(f, "bor_");
  return run(dealPath(id), "write", async ({ staff, rt }) => {
    const category = str(b, "lenderCategory");
    if (!(lenderCategories as readonly string[]).includes(category)) throw new DealError("Pick the lender's category");
    const collateral = str(b, "collateralKind");
    if (!["real_property", "equity_pledge_or_ucc"].includes(collateral)) throw new DealError("Pick the collateral");
    const noteRatePct = num(b, "noteRatePct");
    const fedDiscountRatePct = num(b, "fedDiscountRatePct");
    if (noteRatePct === undefined) throw new DealError("Enter the note rate");
    if (fedDiscountRatePct === undefined) throw new DealError("Enter the Fed discount rate for the art. XV cap");
    const comp = num(b, "compensation");
    const payer = party(b, "payer");
    const logKind = str(b, "negotiationKind") || "term_sheet";
    if (!(NEGOTIATION_KINDS as readonly string[]).includes(logKind)) throw new DealError("Pick the negotiation entry type");
    const charges = lenderCharges(b);
    const actsFor = party(b, "actsFor");
    const file: LoanFileInput = {
      lender: { name: str(b, "lenderName"), category: category as LenderCategory, ...(str(b, "lenderEvidenceRef") ? { evidenceRef: str(b, "lenderEvidenceRef") } : {}) },
      noteRatePct,
      fedDiscountRatePct,
      ...(charges ? { lenderCharges: charges } : {}),
      collateral: {
        realPropertyLien: collateral === "real_property",
        equityPledgeOrUccOnly: collateral === "equity_pledge_or_ucc",
        ...(str(b, "apn") ? { apn: str(b, "apn") } : {}),
        ...(num(b, "lienPosition") !== undefined ? { lienPosition: num(b, "lienPosition") } : {}),
      },
      transactionDate: str(b, "transactionDate"),
      tableFunded: bool(b, "tableFunded"),
      ...(str(b, "trueFundingSource") ? { trueFundingSource: str(b, "trueFundingSource") } : {}),
      tableFundedInCorinName: bool(b, "tableFundedInCorinName"),
      ...(str(b, "deedBeneficiaryName") ? { deedBeneficiaryName: str(b, "deedBeneficiaryName") } : {}),
      ...(str(b, "originatorName") ? { originatorName: str(b, "originatorName") } : {}),
      ...(actsFor ? { actsFor } : {}),
      ...(str(b, "engagementRef") ? { engagementAgreementRef: str(b, "engagementRef") } : {}),
      ...(comp !== undefined && payer ? { compensation: { amountUsd: comp, payer, expected: true, ...(str(b, "closingStatementLine") ? { closingStatementLine: str(b, "closingStatementLine") } : {}) } } : {}),
      businessPurposeCertified: bool(b, "businessPurpose"),
      // The arranging licensee is the signed-in staff member (their DRE license is on their profile).
      ...(staff.dreLicense ? { arrangingLicensee: { name: staff.name, dreLicense: staff.dreLicense, activeAtTransaction: bool(b, "licenseActive") } } : {}),
      ...(str(b, "negotiationRef")
        ? { negotiationEntry: { at: rt.now().toISOString(), kind: logKind as (typeof NEGOTIATION_KINDS)[number], ref: str(b, "negotiationRef"), summary: str(b, "negotiationSummary"), byLicensee: staff.name } }
        : {}),
    };
    const r = await recordLoanBrokerOfRecord({ store: rt.store, now: rt.now, disclosures: rt.disclosures }, { dealId: id, file, actor: staff.actor });
    const parts = [r.created ? "Broker-of-record file recorded." : "Broker-of-record file updated."];
    if (r.officerApprovalCleared) parts.push("The loan facts changed, so the officer must approve again.");
    if (r.heldForCounsel) parts.push("The loan documents name Corin (or the loan is table funded in Corin's name): the deal is held for counsel.");
    if (!staff.dreLicense) parts.push("Your profile has no DRE license, so the arranging licensee is not recorded.");
    return parts.join(" ");
  });
}

export async function approveLoanBrokerOfRecordAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(dealPath(id), "officer", async ({ staff, rt }) => {
    await approveLoanBrokerOfRecord({ store: rt.store, now: rt.now, disclosures: rt.disclosures }, id, { name: staff.name, dreLicense: staff.dreLicense ?? "" }, staff.actor);
    return "Designated-officer approval recorded on the broker-of-record file.";
  });
}

// Modifications (gate H) ------------------------------------------------------------------------

export async function submitModificationAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(dealPath(id), "write", async ({ staff, rt }) => {
    const arrangedBy = str(f, "arrangedBy") as ModificationFacts["arrangedBy"];
    const compUsd = num(f, "compensation");
    const facts: ModificationFacts = {
      kind: str(f, "kind") as ModificationFacts["kind"],
      effectiveDate: str(f, "effectiveDate"),
      arrangedBy,
      noteRatePct: num(f, "noteRatePct") ?? 0,
      agreementRecitesBrokerArrangement: bool(f, "recital"),
      ...(arrangedBy === "other_licensed_broker" && str(f, "otherBrokerName") ? { otherBroker: { name: str(f, "otherBrokerName"), dreLicense: str(f, "otherBrokerDre") } } : {}),
      elements: {
        ...(arrangedBy === "corin" && staff.dreLicense ? { arrangingLicensee: { name: staff.name, dreLicense: staff.dreLicense, activeAtTransaction: bool(f, "licenseActive") } } : {}),
        ...(str(f, "actsFor") ? { actsFor: str(f, "actsFor") as "borrower" | "lender" | "borrower_and_lender" } : {}),
        ...(str(f, "engagementRef") ? { engagementAgreementRef: str(f, "engagementRef") } : {}),
        ...(compUsd ? { compensation: { amountUsd: compUsd, payer: (str(f, "payer") || "borrower") as "borrower" | "lender", expected: true } } : {}),
        negotiationLog: str(f, "termSheetRef") ? [{ at: rt.now().toISOString(), kind: "term_sheet" as const, ref: str(f, "termSheetRef"), summary: str(f, "summary"), byLicensee: staff.name }] : [],
        businessPurposeCertified: bool(f, "businessPurpose"),
      },
    };
    const m = await submitModification(
      { store: rt.store, gate: rt.gate, now: rt.now, mailer: rt.lenderMailer },
      { dealId: id, facts, actor: staff.actor, ...(arrangedBy === "corin" && compUsd ? { fee: { principalCents: (await rt.store.getDeal(id))?.loanAmountCents ?? 0, flatCents: Math.round(compUsd * 100), payer: (str(f, "payer") || "borrower") as "borrower" | "lender" } } : {}) },
    );
    return `${m.kind[0]!.toUpperCase()}${m.kind.slice(1)} recorded: ${m.status.replace(/_/g, " ")}.`;
  });
}

export async function modificationAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  const op = str(f, "op");
  return run(dealPath(id), op === "officer_approve" ? "officer" : "write", async ({ staff, rt }) => {
    const deps = { store: rt.store, gate: rt.gate, now: rt.now, mailer: rt.lenderMailer };
    const modId = str(f, "modificationId");
    switch (op) {
      case "officer_approve":
        return `Officer approval recorded: ${(await recordOfficerApproval(deps, modId, { name: staff.name, dreLicense: staff.dreLicense ?? "" }, staff.actor)).status.replace(/_/g, " ")}.`;
      case "notice_sent":
        await recordLenderNoticeSent(deps, modId, rt.now(), staff.actor);
        return "Lender notice recorded as sent.";
      case "retry_notice":
        return lenderNoticeMessage(await retryLenderNotice(deps, modId, staff.actor));
      case "apply_terms": {
        // The note rate is the one gate H evaluated on the change (applyModificationTerms applies it); only the term is entered here.
        const termMonths = num(f, "termMonths");
        const r = await applyModificationTerms(deps, modId, { lockedTerms: termMonths !== undefined ? { termMonths } : {}, ...(str(f, "loanAmount") ? { loanAmountCents: dollarsToCents(str(f, "loanAmount")) } : {}) }, staff.actor);
        return `Modified terms applied to the deal at the evaluated ${String(r.deal.lockedTerms?.noteRatePct)}% note rate.`;
      }
      case "withdraw":
        await withdrawModification(deps, modId, staff.actor);
        return "Change withdrawn.";
      default:
        throw new DealError("Unknown modification action");
    }
  });
}

// SBA Form 159 ------------------------------------------------------------------------------------

export async function generateForm159Action(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(dealPath(id), "write", async ({ staff, rt }) => {
    const signerName = str(f, "lenderSignerName");
    const applicantSigner = str(f, "applicantSignerName");
    const r = await generateForm159(
      { store: rt.store, render: renderPdf, storage: rt.storage, now: rt.now },
      {
        dealId: id,
        sbaLoanNumber: opt(f, "sbaLoanNumber"),
        lender: { name: str(f, "lenderName"), locationId: opt(f, "lenderLocationId"), signer: signerName ? { name: signerName, email: str(f, "lenderSignerEmail") } : null },
        applicant: { businessName: str(f, "applicantName"), signers: applicantSigner ? [{ name: applicantSigner, email: str(f, "applicantSignerEmail"), title: opt(f, "applicantSignerTitle") ?? undefined }] : [] },
        agent: corinAgent(staff),
      },
      staff.actor,
    );
    return r.reused ? `Form 159 v${r.record.version} already matches the ledger.` : `Form 159 v${r.record.version} generated from the ledger.`;
  });
}

export async function sendForm159Action(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(dealPath(id), "write", async ({ staff, rt }) => {
    const r = await sendForm159({ store: rt.store, provider: rt.esign, gate: rt.gate, effects: rt.effects, now: rt.now, templateId: form159TemplateId(rt.esign) }, str(f, "formId"), staff.actor);
    return r.sent ? "Form 159 sent for signature." : "Form 159 is waiting for broker approval; nothing was sent.";
  });
}

// MLDS (RE 882) -----------------------------------------------------------------------------------
// Gate A: real-property deals cannot close without a signed MLDS. Every action
// runs on the MFA staff session; the send itself also needs a broker's approval
// with step-up re-authentication (approval kind mlds_send).

const mldsDeps = (rt: DealDeskRuntime) => ({ store: rt.store, disclosures: rt.disclosures, storage: rt.storage, now: rt.now, deal: gatedCrmSink(rt.gate) });

export async function openMldsAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(dealPath(id), "write", async ({ staff, rt }) => {
    const { requirement, record } = await openDealMlds(mldsDeps(rt), { dealId: id, applicationCompletedAt: officeDateTime(str(f, "applicationCompletedAt")), actor: staff.actor });
    if (!record) return `No MLDS is required: ${requirement.reasons.join(" ") || "no real-property lien"}`;
    return record.status === "held_for_counsel" ? "MLDS opened and held for counsel review." : `MLDS opened; deliver it by ${record.dueAt ? new Date(record.dueAt).toLocaleString("en-US", { timeZone: "America/Los_Angeles" }) : "the due date"}.`;
  });
}

export async function generateMldsAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(dealPath(id), "write", async ({ staff, rt }) => {
    const input = mldsInputFromForm((k) => str(f, k), {
      broker: brokerIdentity(),
      representative: { name: staff.name, dreLicense: staff.dreLicense },
      today: rt.now().toISOString().slice(0, 10),
    });
    const record = await generateDealMlds({ ...mldsDeps(rt), render: renderPdf }, { dealId: id, disclosureId: str(f, "disclosureId"), mlds: input, actor: staff.actor });
    if (record.status === "held_for_counsel") return `MLDS held for counsel review: ${record.heldReason ?? "the figures name Corin as lender or lienholder"}. Borrower documents and closing are blocked until it is released.`;
    return record.flags.includes("draft_template")
      ? "MLDS generated on the DRAFT template (pending counsel review); it cannot be sent to borrowers yet."
      : "MLDS generated. Each borrower now gives e-sign consent in the portal.";
  });
}

export async function sendMldsAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(dealPath(id), "write", async ({ staff, rt }) => {
    const r = await sendDealMlds(
      { ...mldsDeps(rt), provider: rt.esign, gate: rt.gate, effects: rt.effects, templateId: rt.esign ? mldsTemplateId(rt.esign.name) : null },
      { dealId: id, disclosureId: str(f, "disclosureId"), brokerSigner: { name: staff.name, email: staff.email }, actor: staff.actor },
    );
    if (r.sent) return "MLDS sent for e-signature.";
    return r.decision.status === "pending"
      ? "MLDS send is waiting for a broker's approval (with re-authentication) in the approvals queue; it is sent as soon as it is approved."
      : `MLDS was not sent: the approval is ${r.decision.status}.`;
  });
}

export async function holdMldsAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  return run(dealPath(id), "write", async ({ staff, rt }) => {
    await holdDealMlds(mldsDeps(rt), { dealId: id, disclosureId: str(f, "disclosureId"), reason: str(f, "reason"), actor: staff.actor });
    return "MLDS held for counsel review. Borrower documents and closing are blocked until it is released.";
  });
}

export async function releaseMldsAction(f: FormData): Promise<never> {
  const id = str(f, "dealId");
  // Clearing a counsel hold is the designated officer's call.
  return run(dealPath(id), "officer", async ({ rt }) => {
    await releaseDealMlds(mldsDeps(rt), { dealId: id, disclosureId: str(f, "disclosureId"), counsel: str(f, "counsel"), note: str(f, "note") });
    return "Counsel hold released; generate the MLDS again.";
  });
}

// Lenders ------------------------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const lenderPath = (id: string) => (UUID.test(id) ? `/lenders/${id}` : "/lenders");
const uuidField = (f: FormData, k: string) => {
  const v = str(f, k);
  if (!UUID.test(v)) throw new DealError("Not found");
  return v;
};
const version = (f: FormData, k: string) => {
  const n = Number(str(f, k));
  if (!Number.isInteger(n) || n < 1) throw new DealError("Reload the page and try again");
  return n;
};
const directoryDeps = (rt: DealDeskRuntime) => ({ store: rt.store, now: rt.now, keyring: rt.keyring });
const primaryEmail = z.object({ contactEmail: optEmail });

/** The contact form fields (add and edit share them). Never logged: they are personal information. */
const contactFields = (f: FormData) => ({
  fullName: str(f, "fullName"),
  title: str(f, "title"),
  role: str(f, "role"),
  email: str(f, "email"),
  phoneDirect: str(f, "phoneDirect"),
  phoneExt: str(f, "phoneExt"),
  phoneMobile: str(f, "phoneMobile"),
  preferredChannel: str(f, "preferredChannel"),
  territory: str(f, "territory"),
  notes: str(f, "notes"),
  source: str(f, "source"),
});

// Notices and errors travel in the redirect URL or the form state, so every one
// below is a fixed string: no contact detail, account number or label ever goes
// into a URL or back to the browser.

/** Visible labels of the lender detail forms (app/(staff)/lenders/[id]/page.tsx), by schema key. */
const LENDER_FIELD_LABELS: Readonly<Record<string, string>> = {
  mainPhone: "Main phone",
  mainPhoneExt: "Ext.",
  submissionEmail: "Submission inbox",
  generalEmail: "General inbox",
  websiteUrl: "Website",
  portalUrl: "Broker portal URL",
  addressLine1: "Address line 1",
  addressLine2: "Address line 2",
  city: "City",
  addressState: "State",
  postalCode: "ZIP / postal code",
  country: "Country",
  nmlsId: "NMLS ID",
  submissionInstructions: "Submission instructions",
  credentialsLocation: "Where the portal password is kept",
  fullName: "Full name",
  title: "Title",
  role: "Role",
  email: "Email",
  phoneDirect: "Direct phone",
  phoneExt: "Ext.",
  phoneMobile: "Mobile",
  preferredChannel: "Preferred channel",
  territory: "Territory",
  notes: "Notes",
  source: "Source",
  kind: "Type",
  label: "Label",
  number: "Account number",
  loanTypes: "Loan types",
};

/** The Add a lender form (app/(staff)/lenders/new/page.tsx) and the lending-profile edit, which share LenderProfileFields. */
const NEW_LENDER_LABELS: Readonly<Record<string, string>> = {
  name: "Name",
  category: "Lender category",
  categoryEvidenceRef: "Category evidence",
  programs: "Programs",
  loanTypes: "Loan types",
  minLoanCents: "Minimum loan",
  maxLoanCents: "Maximum loan",
  states: "States",
  assetTypes: "Asset types",
  feeSplitKind: "Fee split",
  feeSplitValue: "Split value",
  feeAgreementRef: "Fee / correspondent agreement ref",
  appetiteNotes: "Appetite notes",
  fullName: "Primary contact name",
  email: "Primary contact email",
  contactEmail: "Primary contact email",
};

/** What a lender-detail form (DirectoryForm) gets back: a fixed message, and `at` so a repeat is a new state. */
export type DirectoryFormState = { error?: string; notice?: string; at?: number };

/**
 * Runs a lender-detail form action and returns its result instead of
 * redirecting, so a validation error keeps what the user typed. Success
 * revalidates the page; an error does not, so the form keeps the record
 * versions it was rendered with and a concurrent change is still refused.
 */
async function runDirectoryForm(path: string, fn: (ctx: Ctx) => Promise<string>, labels: Readonly<Record<string, string>> = LENDER_FIELD_LABELS): Promise<DirectoryFormState> {
  try {
    const staff = requirePermission(await currentStaff(), "write");
    const rt = dealDeskRuntime();
    if (!rt) throw new DealError("Deal desk storage is not configured");
    const notice = await fn({ staff, rt });
    revalidatePath(path);
    return { notice, at: Date.now() };
  } catch (err) {
    return { error: messageOf(err, labels), at: Date.now() };
  }
}

/** A dollar field of the lending-profile form, in cents; a refusal names the field by its label. */
function dollarField(f: FormData, k: string, label: string): number | null {
  try {
    return cents(f, k);
  } catch (err) {
    if (err instanceof MoneyError) throw new DealError(`${label}: enter a dollar amount, for example 2,500,000`);
    throw err;
  }
}

/** The lending-profile fields (LenderProfileFields), shared by Add a lender and the profile edit; parseLender validates them. */
function lenderProfileInput(f: FormData) {
  return {
    name: str(f, "name"),
    category: str(f, "category"),
    categoryEvidenceRef: opt(f, "categoryEvidenceRef"),
    programs: ids(f, "programs"),
    minLoanCents: dollarField(f, "minLoan", "Minimum loan"),
    maxLoanCents: dollarField(f, "maxLoan", "Maximum loan"),
    states: str(f, "states") ? str(f, "states").split(/[\s,]+/).filter(Boolean) : [],
    assetTypes: str(f, "assetTypes") ? str(f, "assetTypes").split(",").map((s) => s.trim()).filter(Boolean) : [],
    appetiteNotes: opt(f, "appetiteNotes"),
    brokerFriendly: bool(f, "brokerFriendly"),
    feeSplitKind: str(f, "feeSplitKind") || "none",
    feeSplitValue: num(f, "feeSplitValue") ?? 0,
    feeAgreementRef: opt(f, "feeAgreementRef"),
  };
}

/** Refuses a name another lender already has (trimmed, case-insensitive), naming that lender. */
async function assertLenderNameFree(rt: DealDeskRuntime, name: string, selfId: string | null = null): Promise<void> {
  const clash = lenderNameClash(name, await rt.store.listLenderOptions(), selfId);
  if (clash) throw new DealError(`Name: another lender is already called “${clash.name}”. Use a different name, or edit that lender instead.`);
}

/**
 * fromBox: the unlinked /partners registration box a new lender is created from
 * (/lenders/new?fromBox=<id>), or null. Refused when it is not a registration
 * box or is already linked to a lender.
 */
async function registrationBox(f: FormData) {
  const boxId = str(f, "fromBox");
  if (!boxId) return null;
  const lenders = lenderRuntime();
  if (!lenders) throw new DealError("Lender matching storage is not configured");
  const box = UUID.test(boxId) ? await lenders.store.getBox(boxId) : null;
  if (!box || box.source !== "partner_registration" || !box.partnerId) throw new DealError("Registration box not found");
  if (box.lenderId) throw new DealError("That registration's credit box is already linked to a lender");
  return { box, boxes: lenders.store };
}

export async function saveLenderAction(f: FormData): Promise<never> {
  let created: string | null = null;
  let contactError: string | null = null;
  let suggested = false;
  let fromRegistration = false;
  try {
    const staff = requirePermission(await currentStaff(), "write");
    const rt = dealDeskRuntime();
    if (!rt) throw new DealError("Deal desk storage is not configured");
    const contactName = opt(f, "contactName");
    const contactEmail = opt(f, "contactEmail");
    const from = await registrationBox(f);
    const input = parseLender({
      ...lenderProfileInput(f),
      // A lender created from a registration remembers it, so a re-import keeps the box linked.
      partnerId: from?.box.partnerId ?? null,
      loanTypes: ids(f, "loanTypes"),
      verifiedAt: bool(f, "verifiedNow") ? rt.now().toISOString() : null,
      verifiedBy: bool(f, "verifiedNow") ? staff.actor : null,
    });
    // No loan type ticked: fill them in from the programs, category, notes and asset types.
    suggested = input.loanTypes.length === 0;
    if (suggested) input.loanTypes = deriveLenderLoanTypes({ programs: input.programs, category: input.category, appetiteNotes: input.appetiteNotes, assetTypes: input.assetTypes, boxNotes: [] });
    // Validate the optional contact before anything is stored: a name creates the
    // primary contact; an email alone becomes the submission inbox.
    const contact = contactName ? parseLenderContact({ fullName: contactName, email: contactEmail }) : null;
    const inbox = !contactName && contactEmail ? primaryEmail.parse({ contactEmail }).contactEmail : null;
    // Every field is valid; the last check before inserting is that no other lender has this name.
    await assertLenderNameFree(rt, input.name);
    const lender = await rt.store.insertLender(inbox ? { ...input, submissionEmail: inbox } : input, staff.actor, rt.now());
    created = lender.id;
    if (from) {
      // Link the registration's box to the new lender. It stays pending review: only reviewCreditBox approves.
      try {
        await saveCreditBox({ boxes: from.boxes, desk: rt.store, now: rt.now }, { id: from.box.id, expectedVersion: from.box.recordVersion, lenderId: lender.id, terms: from.box }, staff.actor);
        fromRegistration = true;
      } catch {
        contactError = "The lender was added, but the registration's credit box changed meanwhile and was not linked. Link it on the box's page.";
      }
    }
    if (contact) {
      try {
        await addLenderContact(directoryDeps(rt), lender.id, contact, { makePrimary: true }, staff.actor);
      } catch (err) {
        contactError ??= messageOf(err, NEW_LENDER_LABELS);
      }
    }
  } catch (err) {
    const fromBox = str(f, "fromBox");
    redirect(withParam(UUID.test(fromBox) ? `/lenders/new?fromBox=${fromBox}` : "/lenders/new", "error", messageOf(err, NEW_LENDER_LABELS)));
  }
  revalidatePath("/lenders");
  revalidatePath("/lenders/review");
  const notice = fromRegistration
    ? "Lender added from the /partners registration. Its credit box is linked below and waits for broker review."
    : suggested
    ? "Lender added. Loan types were filled in from its programs and notes; check them below. Next: add its credit box."
    : "Lender added. Next: add its credit box, then contact info, contacts and account numbers below.";
  redirect(contactError ? withParam(lenderPath(created!), "error", contactError) : withParam(lenderPath(created!), "notice", notice));
}

const STALE_PROFILE = "Someone else changed this lender. Reload and try again.";

/**
 * Saves a lender's lending profile (name, category and evidence, programs,
 * size, states, asset types, notes, broker-friendly, fee split) from the
 * lender page, validated like a new lender except that the program list may
 * be empty (lenderProfileEditSchema: some directory lenders have none). The form
 * sends the updatedAt it was rendered with; the save is refused if the row has
 * changed since (lender_panel has no version column for these fields), and the
 * store writes only while updated_at is still that value. Loan types, contact
 * info and active have their own forms and are not touched here.
 */
export async function saveLenderProfileAction(_prev: DirectoryFormState, f: FormData): Promise<DirectoryFormState> {
  const id = str(f, "lenderId");
  return runDirectoryForm(
    lenderPath(id),
    async ({ staff, rt }) => {
      uuidField(f, "lenderId");
      const expected = str(f, "updatedAt");
      const current = await rt.store.getLender(id);
      if (!current) throw new DealError("Lender not found");
      if (!expected || current.updatedAt !== expected) throw new DealError(STALE_PROFILE);
      const verifiedNow = bool(f, "verifiedNow");
      const now = rt.now();
      const p = parseLenderProfileEdit({ ...lenderProfileInput(f), loanTypes: current.loanTypes, verifiedAt: verifiedNow ? now.toISOString() : null, verifiedBy: verifiedNow ? staff.actor : null });
      // A rename may not take another lender's name; keeping (or re-casing) its own is fine.
      if (lenderNameKey(p.name) !== lenderNameKey(current.name)) await assertLenderNameFree(rt, p.name, id);
      const patch: Partial<NewLender> = {
        name: p.name,
        category: p.category,
        categoryEvidenceRef: p.categoryEvidenceRef,
        programs: p.programs,
        minLoanCents: p.minLoanCents,
        maxLoanCents: p.maxLoanCents,
        states: p.states,
        assetTypes: p.assetTypes,
        appetiteNotes: p.appetiteNotes,
        brokerFriendly: p.brokerFriendly,
        feeSplitKind: p.feeSplitKind,
        feeSplitValue: p.feeSplitValue,
        feeAgreementRef: p.feeAgreementRef,
        ...(verifiedNow ? { verifiedAt: p.verifiedAt, verifiedBy: p.verifiedBy } : {}),
      };
      try {
        await rt.store.updateLender(id, patch, staff.actor, now, { expectedUpdatedAt: expected });
      } catch (err) {
        if (err instanceof ConcurrentUpdateError) throw new DealError(STALE_PROFILE);
        throw err;
      }
      return verifiedNow ? "Lending profile saved and marked verified today." : "Lending profile saved.";
    },
    NEW_LENDER_LABELS,
  );
}

export async function lenderAction(f: FormData): Promise<never> {
  // Back to the detail page, or to the same filtered panel view: listQuery is
  // re-parsed and re-serialized, so only whitelisted keys and values (never a
  // free or absolute URL) reach the redirect.
  const back =
    str(f, "back") === "detail" && UUID.test(str(f, "lenderId"))
      ? lenderPath(str(f, "lenderId"))
      : `/lenders${serializeLenderListQuery(parseLenderListQuery(new URLSearchParams(str(f, "listQuery").slice(0, 2000))))}`;
  return run(back, "write", async ({ staff, rt }) => {
    const id = uuidField(f, "lenderId");
    const op = str(f, "op");
    if (op === "verify") {
      await rt.store.updateLender(id, { verifiedAt: rt.now().toISOString(), verifiedBy: staff.actor }, staff.actor, rt.now());
      return "Verification date updated.";
    }
    if (op !== "toggle") throw new DealError("Unknown lender action");
    const l = await rt.store.getLender(id);
    if (!l) throw new DealError("Lender not found");
    await rt.store.updateLender(id, { active: !l.active }, staff.actor, rt.now());
    return l.active ? `${l.name} deactivated.` : `${l.name} reactivated.`;
  });
}

export async function saveLenderLoanTypesAction(f: FormData): Promise<never> {
  const id = str(f, "lenderId");
  return run(lenderPath(id), "write", async ({ staff, rt }) => {
    uuidField(f, "lenderId");
    const raw = str(f, "op");
    if (raw !== "save" && raw !== "suggest") throw new DealError("Unknown loan type action");
    const { changed } = await saveLenderLoanTypes({ store: rt.store, now: rt.now, boxNotes: boxNotesFor }, id, { op: raw, loanTypes: ids(f, "loanTypes"), was: str(f, "loanTypesWas") }, staff.actor);
    return !changed ? "Loan types unchanged." : raw === "suggest" ? "Loan types set from the suggestions." : "Loan types saved.";
  }, LENDER_FIELD_LABELS);
}

export async function saveLenderContactInfoAction(_prev: DirectoryFormState, f: FormData): Promise<DirectoryFormState> {
  const id = str(f, "lenderId");
  return runDirectoryForm(lenderPath(id), async ({ staff, rt }) => {
    uuidField(f, "lenderId");
    await saveLenderContactInfo(
      directoryDeps(rt),
      id,
      version(f, "contactInfoVersion"),
      {
        mainPhone: str(f, "mainPhone"),
        mainPhoneExt: str(f, "mainPhoneExt"),
        submissionEmail: str(f, "submissionEmail"),
        generalEmail: str(f, "generalEmail"),
        websiteUrl: str(f, "websiteUrl"),
        portalUrl: str(f, "portalUrl"),
        addressLine1: str(f, "addressLine1"),
        addressLine2: str(f, "addressLine2"),
        city: str(f, "city"),
        addressState: str(f, "addressState"),
        postalCode: str(f, "postalCode"),
        country: str(f, "country"),
        nmlsId: str(f, "nmlsId"),
        submissionInstructions: str(f, "submissionInstructions"),
        credentialsLocation: str(f, "credentialsLocation"),
      },
      { verifiedNow: bool(f, "verifiedNow") },
      staff.actor,
    );
    return "Contact info saved.";
  });
}

export async function addLenderContactAction(_prev: DirectoryFormState, f: FormData): Promise<DirectoryFormState> {
  const id = str(f, "lenderId");
  return runDirectoryForm(lenderPath(id), async ({ staff, rt }) => {
    uuidField(f, "lenderId");
    await addLenderContact(directoryDeps(rt), id, contactFields(f), { makePrimary: bool(f, "makePrimary") }, staff.actor);
    return "Contact added.";
  });
}

export async function updateLenderContactAction(_prev: DirectoryFormState, f: FormData): Promise<DirectoryFormState> {
  const id = str(f, "lenderId");
  return runDirectoryForm(lenderPath(id), async ({ staff, rt }) => {
    uuidField(f, "lenderId");
    await editLenderContact(directoryDeps(rt), id, uuidField(f, "contactId"), version(f, "recordVersion"), contactFields(f), staff.actor);
    return "Contact updated.";
  });
}

const CONTACT_OP_NOTICE: Record<LenderContactOp, string> = {
  make_primary: "Primary contact set.",
  clear_primary: "Contact updated.",
  mark_left: "Contact marked as left.",
  reactivate: "Contact updated.",
  verify: "Contact updated.",
  delete: "Contact deleted.",
};

export async function lenderContactOpAction(f: FormData): Promise<never> {
  const id = str(f, "lenderId");
  return run(lenderPath(id), "write", async ({ staff, rt }) => {
    uuidField(f, "lenderId");
    const op = str(f, "op");
    if (!(LENDER_CONTACT_OPS as readonly string[]).includes(op)) throw new DealError("Unknown contact action");
    await lenderContactOp(directoryDeps(rt), { lenderId: id, contactId: uuidField(f, "contactId"), expectedVersion: version(f, "recordVersion"), op: op as LenderContactOp }, staff.actor);
    return CONTACT_OP_NOTICE[op as LenderContactOp];
  });
}

export async function addLenderAccountAction(_prev: DirectoryFormState, f: FormData): Promise<DirectoryFormState> {
  const id = str(f, "lenderId");
  return runDirectoryForm(lenderPath(id), async ({ staff, rt }) => {
    uuidField(f, "lenderId");
    await addLenderAccount(directoryDeps(rt), id, { kind: str(f, "kind"), label: str(f, "label"), number: str(f, "accountNumber"), notes: str(f, "notes") }, staff.actor);
    return "Account number saved.";
  });
}

export async function updateLenderAccountAction(_prev: DirectoryFormState, f: FormData): Promise<DirectoryFormState> {
  const id = str(f, "lenderId");
  return runDirectoryForm(lenderPath(id), async ({ staff, rt }) => {
    uuidField(f, "lenderId");
    const replacing = str(f, "accountNumber") !== "";
    await editLenderAccount(directoryDeps(rt), id, uuidField(f, "accountId"), version(f, "recordVersion"), { label: str(f, "label"), number: str(f, "accountNumber"), notes: str(f, "notes") }, staff.actor);
    return replacing ? "Account number replaced." : "Account number saved.";
  });
}

export async function deleteLenderAccountAction(f: FormData): Promise<never> {
  const id = str(f, "lenderId");
  return run(lenderPath(id), "write", async ({ rt }) => {
    uuidField(f, "lenderId");
    await removeLenderAccount(directoryDeps(rt), id, uuidField(f, "accountId"));
    return "Account number deleted.";
  });
}

export type RevealAccountState = { value?: string; label?: string; error?: string; nonce?: number };

const REVEAL_MESSAGES: Record<RevealFailure, string> = {
  forbidden: "Only an administrator or the designated officer can reveal account numbers.",
  rate_limited: "Too many reveals. Wait a few minutes and try again.",
  not_found: "Account number not found.",
  no_key: "Account numbers cannot be shown: encryption (PII_ENCRYPTION_KEY) is not configured on this server.",
  audit_unavailable: "The audit trail is unavailable, so nothing was revealed. Try again.",
  cannot_open: "This account number could not be opened with the configured key.",
};

/**
 * Reveals one account number to an admin or the designated officer
 * (lib/deals/lender-directory.ts revealLenderAccount: rate limited, audited
 * before decrypting). The value goes back only in this return state, for the
 * RevealAccount client component to show and re-mask: no redirect, no
 * revalidation, no cookie, no log.
 */
export async function revealLenderAccountAction(_prev: RevealAccountState, f: FormData): Promise<RevealAccountState> {
  try {
    const staff = await currentStaff();
    if (!staff) return { error: "Sign in again to reveal account numbers." };
    const lenderId = str(f, "lenderId");
    const accountId = str(f, "accountId");
    if (!UUID.test(lenderId) || !UUID.test(accountId)) return { error: REVEAL_MESSAGES.not_found };
    const rt = dealDeskRuntime();
    if (!rt) return { error: "Deal desk storage is not configured." };
    const r = await revealLenderAccount(
      { store: rt.store, now: rt.now, keyring: rt.keyring, audit: authServices()?.audit ?? null, allow: rateLimit, fingerprint: requestFingerprint },
      staff,
      { lenderId, accountId },
    );
    if (!r.ok) return { error: REVEAL_MESSAGES[r.reason] };
    return { value: r.value, label: r.label, nonce: Date.now() };
  } catch (err) {
    console.error("[deals] reveal failed", err instanceof Error ? err.name : "Error");
    return { error: "Something went wrong; nothing was revealed." };
  }
}

// DRE reporting ---------------------------------------------------------------------------------------

export async function dreSnapshotAction(f: FormData): Promise<never> {
  return run("/deals/dre", "write", async ({ staff, rt }) => {
    const asOf = rt.now().toISOString().slice(0, 10);
    const yearAgo = `${Number(asOf.slice(0, 4)) - 1}${asOf.slice(4)}`;
    const [closed, pipeline, history] = await Promise.all([rt.store.closedLoans({ from: yearAgo, to: asOf }), rt.store.listDeals({ openOnly: true, limit: 1000 }), rt.store.listDreReports()]);
    const counters = thresholdMonitor({ asOf, closed, pipeline, history });
    await rt.store.saveDreReport(thresholdSnapshot(counters, staff.actor), rt.now());
    if (str(f, "op") === "re853_filed") {
      const data = re853Data(counters, brokerIdentity());
      if (!data) throw new DealError("The threshold is not met; there is no RE 853 to record");
      requirePermission(staff, "officer");
      await rt.store.saveDreReport({ ...thresholdSnapshot(counters, staff.actor), reportKind: "RE853", notifiedOn: str(f, "filedOn") || asOf, export: data as unknown as Record<string, unknown> }, rt.now());
      return "RE 853 filing recorded.";
    }
    return counters.thresholdMet ? "Snapshot saved. Threshold met: notify the DRE." : "Snapshot saved.";
  });
}
