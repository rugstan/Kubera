// Lender assistant intake: what a staff member's plain-English loan
// description says, as the fields the lender matcher scores (DealProfile).
//
// `parseLoanDescription` is the rules reader: pure, no network, deterministic.
// It runs on every description, and on its own whenever the AI read
// (./intake-ai.ts) is off, refused, rate-limited or unusable. It only reports
// what the text states; anything else stays null and is left for the staff
// member to fill in. It never chooses a lender: the deterministic matcher
// (./matcher.ts) does that from approved credit boxes.
//
// LTV and LTC are never read from a figure the text does not call one:
// `workedOutRatios` works them out at match time from the final loan amount
// and the stated property value or total cost, so a corrected loan never
// leaves a stale ratio behind.
//
// The same range checks (`sanitizeIntake`) apply to the rules, the AI's output
// and the editable form, so a value outside a plausible range is dropped
// wherever it came from.

import { dealPrograms, type DealProgram } from "@/lib/deals/types";
import { US_STATES } from "./credit-box";
import { assetClasses, lienPositions, type AssetClass, type DealProfile, type LienPosition } from "./types";

export const INTAKE_FIELDS = [
  "program",
  "loanAmountCents",
  "propertyValueCents",
  "totalCostCents",
  "propertyState",
  "assetClass",
  "ltvPct",
  "ltcPct",
  "dscr",
  "debtYieldPct",
  "lienPosition",
  "requiresNonRecourse",
  "targetCloseDays",
] as const;
export type IntakeField = (typeof INTAKE_FIELDS)[number];

/** Plain-English names for the fields, for "read from your description" lines and error messages. */
export const INTAKE_FIELD_LABELS: Readonly<Record<IntakeField, string>> = {
  program: "program",
  loanAmountCents: "loan amount",
  propertyValueCents: "property value or price",
  totalCostCents: "total project cost",
  propertyState: "state",
  assetClass: "asset class",
  ltvPct: "LTV",
  ltcPct: "LTC",
  dscr: "DSCR",
  debtYieldPct: "debt yield",
  lienPosition: "lien position",
  requiresNonRecourse: "recourse",
  targetCloseDays: "days to close",
};

/** What the assistant understood. null = not stated (the matcher does not test it). */
export type IntakeProfile = {
  program: DealProgram | null;
  loanAmountCents: number | null;
  /** The property's appraised or as-is value, or its purchase price. LTV is worked out from it when not stated. */
  propertyValueCents: number | null;
  /** Total project cost (all-in). LTC is worked out from it when not stated. */
  totalCostCents: number | null;
  propertyState: string | null;
  assetClass: AssetClass | null;
  ltvPct: number | null;
  ltcPct: number | null;
  dscr: number | null;
  debtYieldPct: number | null;
  lienPosition: LienPosition | null;
  requiresNonRecourse: boolean | null;
  targetCloseDays: number | null;
};

export type IntakeParse = {
  profile: IntakeProfile;
  /** Fields the text stated. */
  found: IntakeField[];
};

export function emptyIntake(): IntakeProfile {
  return { program: null, loanAmountCents: null, propertyValueCents: null, totalCostCents: null, propertyState: null, assetClass: null, ltvPct: null, ltcPct: null, dscr: null, debtYieldPct: null, lienPosition: null, requiresNonRecourse: null, targetCloseDays: null };
}

// ---------------------------------------------------------------------------
// Ranges (shared by the rules, the AI read and the form)

/** Loan amounts the assistant accepts: $50k to $2B, in cents. */
export const LOAN_AMOUNT_RANGE_CENTS: readonly [number, number] = [5_000_000, 200_000_000_000];
/** A property value, price or total cost: $50k to $20B, in cents. */
export const FIGURE_RANGE_CENTS: readonly [number, number] = [5_000_000, 2_000_000_000_000];
export const CLOSE_DAYS_RANGE: readonly [number, number] = [1, 730];
/**
 * Plausible ranges, maximum inclusive. A leverage ratio under 5% or a debt
 * yield of 1% or less is almost always a fraction typed or read as a percent
 * (0.70 for 70%), so it is refused rather than tested or converted. DSCR is a
 * multiple, so anything above 0 counts.
 */
export const RATIO_RANGES = {
  ltvPct: { min: 5, minInclusive: true, max: 100 },
  ltcPct: { min: 5, minInclusive: true, max: 100 },
  debtYieldPct: { min: 1, minInclusive: false, max: 50 },
  dscr: { min: 0, minInclusive: false, max: 5 },
} as const;
export type RatioField = keyof typeof RATIO_RANGES;

const round2 = (n: number) => Math.round(n * 100) / 100;
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const centsIn = (range: readonly [number, number], v: unknown): number | null => {
  if (!finite(v)) return null;
  const c = Math.round(v);
  return c >= range[0] && c <= range[1] ? c : null;
};

export const validAmountCents = (v: unknown): number | null => centsIn(LOAN_AMOUNT_RANGE_CENTS, v);
export const validFigureCents = (v: unknown): number | null => centsIn(FIGURE_RANGE_CENTS, v);

export function validRatio(field: RatioField, v: unknown): number | null {
  if (!finite(v)) return null;
  const r = RATIO_RANGES[field];
  const aboveMin = r.minInclusive ? v >= r.min : v > r.min;
  return aboveMin && v <= r.max ? round2(v) : null;
}

export function validCloseDays(v: unknown): number | null {
  if (!finite(v)) return null;
  const d = Math.round(v);
  return d >= CLOSE_DAYS_RANGE[0] && d <= CLOSE_DAYS_RANGE[1] ? d : null;
}

export function validState(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toUpperCase();
  return US_STATES.has(s) ? s : null;
}

const oneOf = <T extends string>(values: readonly T[], v: unknown): T | null => ((values as readonly unknown[]).includes(v) ? (v as T) : null);

/** Keeps each field only when it is the right type and in range; everything else becomes null. */
export function sanitizeIntake(raw: Partial<Record<IntakeField, unknown>>): IntakeProfile {
  return {
    program: oneOf(dealPrograms, raw.program),
    loanAmountCents: validAmountCents(raw.loanAmountCents),
    propertyValueCents: validFigureCents(raw.propertyValueCents),
    totalCostCents: validFigureCents(raw.totalCostCents),
    propertyState: validState(raw.propertyState),
    assetClass: oneOf(assetClasses, raw.assetClass),
    ltvPct: validRatio("ltvPct", raw.ltvPct),
    ltcPct: validRatio("ltcPct", raw.ltcPct),
    dscr: validRatio("dscr", raw.dscr),
    debtYieldPct: validRatio("debtYieldPct", raw.debtYieldPct),
    lienPosition: oneOf(lienPositions, raw.lienPosition),
    requiresNonRecourse: typeof raw.requiresNonRecourse === "boolean" ? raw.requiresNonRecourse : null,
    targetCloseDays: validCloseDays(raw.targetCloseDays),
  };
}

/** Fields set (not null) in a profile, in INTAKE_FIELDS order. */
export function setFields(p: IntakeProfile): IntakeField[] {
  return INTAKE_FIELDS.filter((f) => p[f] !== null);
}

/**
 * How the readers combine. With an AI read, the AI's answer wins for every
 * field it sets: it is the stronger reader, and on a follow-up it was given
 * the current fields. The text rules fill only the fields the AI left null,
 * and on a follow-up only when the current value is empty too, so a rules
 * misread ("LA County" as Louisiana, "$2M in liquidity" as the loan) never
 * replaces a value the AI kept. With no AI read, the rules' values are laid
 * over the current ones.
 *
 * The property value and total cost are the exception: when the AI read ran,
 * they come only from it (or the current fields), because a ratio worked out
 * from a figure the AI did not confirm could rest on a misread (a sponsor's
 * net worth taken for the property value).
 */
export function combineReads(reads: { current: IntakeProfile | null; rules: IntakeProfile; ai: IntakeProfile | null }): IntakeProfile {
  const { current, rules, ai } = reads;
  const out = emptyIntake() as Record<IntakeField, unknown>;
  for (const f of INTAKE_FIELDS) {
    const kept = current?.[f] ?? null;
    out[f] = ai ? (ai[f] ?? kept ?? (RATIO_BASES.has(f) ? null : rules[f])) : (rules[f] ?? kept);
  }
  return out as IntakeProfile;
}

/** The figures LTV and LTC are worked out from. */
const RATIO_BASES: ReadonlySet<IntakeField> = new Set(["propertyValueCents", "totalCostCents"]);

export type WorkedOutRatios = { ltvPct: number | null; ltcPct: number | null };

/**
 * LTV (loan / property value or price) and LTC (loan / total cost) for
 * whichever is not stated, from the profile as it stands, so the ratio always
 * follows the current loan amount. null when a figure is missing or the result
 * is out of range.
 */
export function workedOutRatios(p: IntakeProfile): WorkedOutRatios {
  const of = (field: "ltvPct" | "ltcPct", base: number | null) =>
    p[field] === null && p.loanAmountCents !== null && base !== null ? validRatio(field, (p.loanAmountCents / base) * 100) : null;
  return { ltvPct: of("ltvPct", p.propertyValueCents), ltcPct: of("ltcPct", p.totalCostCents) };
}

/**
 * The matcher's profile. null until a program is known: the matcher ranks
 * within one program, and the assistant never picks one the description did not name.
 * Unstated lien and recourse take the desk's usual defaults (first lien, recourse acceptable).
 * An unstated LTV or LTC is worked out from the loan and the value or total cost when both are known.
 */
export function toDealProfile(p: IntakeProfile): DealProfile | null {
  if (!p.program) return null;
  const worked = workedOutRatios(p);
  return {
    dealId: null,
    program: p.program,
    loanAmountCents: p.loanAmountCents,
    propertyState: p.propertyState,
    assetClass: p.assetClass,
    ltvPct: p.ltvPct ?? worked.ltvPct,
    ltcPct: p.ltcPct ?? worked.ltcPct,
    dscr: p.dscr,
    debtYieldPct: p.debtYieldPct,
    lienPosition: p.lienPosition ?? "first",
    requiresNonRecourse: p.requiresNonRecourse ?? false,
    targetCloseDays: p.targetCloseDays,
    franchise: null,
  };
}

// ---------------------------------------------------------------------------
// States

const STATE_NAMES: Readonly<Record<string, string>> = {
  alabama: "AL",
  alaska: "AK",
  arizona: "AZ",
  arkansas: "AR",
  california: "CA",
  colorado: "CO",
  connecticut: "CT",
  delaware: "DE",
  "district of columbia": "DC",
  florida: "FL",
  georgia: "GA",
  hawaii: "HI",
  idaho: "ID",
  illinois: "IL",
  indiana: "IN",
  iowa: "IA",
  kansas: "KS",
  kentucky: "KY",
  louisiana: "LA",
  maine: "ME",
  maryland: "MD",
  massachusetts: "MA",
  michigan: "MI",
  minnesota: "MN",
  mississippi: "MS",
  missouri: "MO",
  montana: "MT",
  nebraska: "NE",
  nevada: "NV",
  "new hampshire": "NH",
  "new jersey": "NJ",
  "new mexico": "NM",
  "new york": "NY",
  "north carolina": "NC",
  "north dakota": "ND",
  ohio: "OH",
  oklahoma: "OK",
  oregon: "OR",
  pennsylvania: "PA",
  "rhode island": "RI",
  "south carolina": "SC",
  "south dakota": "SD",
  tennessee: "TN",
  texas: "TX",
  utah: "UT",
  vermont: "VT",
  virginia: "VA",
  washington: "WA",
  "west virginia": "WV",
  wisconsin: "WI",
  wyoming: "WY",
  "puerto rico": "PR",
  guam: "GU",
  "virgin islands": "VI",
};

/** State options for a select, by name. */
export const STATE_OPTIONS: readonly { value: string; label: string }[] = Object.entries(STATE_NAMES)
  .map(([name, code]) => ({ value: code, label: name.replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(/\bOf\b/, "of") }))
  .sort((a, b) => a.label.localeCompare(b.label));

/**
 * Major cities whose name points at one state. Names shared by well-known
 * cities in several states (Portland, Columbus, Kansas City, Springfield,
 * Richmond, Jacksonville …) are left out on purpose.
 */
const CITIES: Readonly<Record<string, string>> = {
  phoenix: "AZ",
  scottsdale: "AZ",
  tucson: "AZ",
  tempe: "AZ",
  "los angeles": "CA",
  "san francisco": "CA",
  "san diego": "CA",
  "san jose": "CA",
  sacramento: "CA",
  oakland: "CA",
  fresno: "CA",
  "long beach": "CA",
  irvine: "CA",
  bakersfield: "CA",
  "palm springs": "CA",
  "santa monica": "CA",
  houston: "TX",
  dallas: "TX",
  austin: "TX",
  "san antonio": "TX",
  "fort worth": "TX",
  "el paso": "TX",
  denver: "CO",
  seattle: "WA",
  spokane: "WA",
  tacoma: "WA",
  chicago: "IL",
  atlanta: "GA",
  miami: "FL",
  orlando: "FL",
  tampa: "FL",
  "fort lauderdale": "FL",
  "boca raton": "FL",
  nashville: "TN",
  memphis: "TN",
  knoxville: "TN",
  charlotte: "NC",
  raleigh: "NC",
  "las vegas": "NV",
  reno: "NV",
  "salt lake city": "UT",
  boise: "ID",
  minneapolis: "MN",
  detroit: "MI",
  boston: "MA",
  philadelphia: "PA",
  pittsburgh: "PA",
  baltimore: "MD",
  "new orleans": "LA",
  "oklahoma city": "OK",
  tulsa: "OK",
  albuquerque: "NM",
  omaha: "NE",
  milwaukee: "WI",
  indianapolis: "IN",
  cleveland: "OH",
  cincinnati: "OH",
  "st. louis": "MO",
  "st louis": "MO",
  "saint louis": "MO",
  "new york city": "NY",
  nyc: "NY",
  brooklyn: "NY",
  honolulu: "HI",
  anchorage: "AK",
  "des moines": "IA",
  "little rock": "AR",
  hartford: "CT",
  providence: "RI",
  "jersey city": "NJ",
  "sioux falls": "SD",
};

/**
 * Two-letter codes that are also ordinary words or CRE abbreviations ("IN",
 * "OR", "OK", "VA loan", "IL/AL" for independent and assisted living, "24 MO"
 * for months, "CO" for a certificate of occupancy): read only in capitals and
 * right after "in" or after a comma that follows a place ("Denver, CO").
 */
const AMBIGUOUS_CODES = new Set(["IN", "OR", "OK", "HI", "ME", "LA", "AL", "IL", "MO", "MI", "OH", "ID", "DE", "CO", "PA", "MA", "MD", "MS", "MT", "NE", "AR", "VA", "PR", "GU", "VI", "SD"]);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const alternation = (words: readonly string[]) => [...words].sort((a, b) => b.length - a.length).map(escapeRe).join("|");
const STATE_NAME_RE = new RegExp(`\\b(${alternation(Object.keys(STATE_NAMES))})\\b`, "gi");
const CITY_RE = new RegExp(`(?<![\\w.])(${alternation(Object.keys(CITIES))})(?![\\w])`, "gi");
// "LA" (in capitals) after "in", or next to "County" or a property type, is Los Angeles; after "Shreveport," it is Louisiana.
const LA_RE = /\b(?:LA|L\.A\.)(?![\w])/g;
const LOS_ANGELES_AFTER = /^\s+(?:county|apartments?|multi[- ]?family|hotels?|office|retail|industrial|area|metro|market)\b/i;

/** Where the property is: "in Texas", "located in PA", "in Austin, Texas". */
const LOCATION_BEFORE = /\b(?:in|near|outside(?:\s+of)?)\s+(?:the\s+(?:state|city)\s+of\s+)?$/i;
/** A state right after "<place>, ": "Austin, Texas", "Denver, CO". */
const AFTER_PLACE_COMMA = /[A-Za-z.]\s*,\s*$/;
/** Where the borrower is from, not where the property is: "based in Texas". */
const SPONSOR_BEFORE = /\b(?:based|headquartered|incorporated|organized|formed|domiciled|registered)\s+(?:in|out of)\s+(?:the\s+state\s+of\s+)?$/i;
/** A sponsor, an entity or a street: "Texas-based", "Delaware LLC", "Texas investor group", "Michigan Avenue". */
const NOT_A_LOCATION_AFTER =
  /^(?:\s*-\s*|\s+)based\b|^\s+(?:llc|l\.l\.c\.?|lp|l\.p\.|llp|inc\.?|corp\.?|corporation|limited|ltd\.?|statutory trust|dst|trust|partnership|company|entity|sponsor|investors?|borrower|owner|developer|group|fund)\b|^\s+(?:avenue|ave\.?|street|st\.|boulevard|blvd\.?|road|rd\.?|drive|dr\.?|lane|ln\.?|parkway|pkwy\.?|highway|hwy\.?)(?![\w])/i;

type StateHit = { at: number; code: string; located: boolean };

/**
 * The property's state. A state or city introduced as the property's location
 * ("in Texas", "in Phoenix", "Austin, Texas") wins over one mentioned in
 * passing, and states win over cities within each. Sponsor and entity mentions
 * ("California-based sponsor", "a Delaware LLC") and street names are skipped.
 */
function findState(text: string): string | null {
  // "Washington, DC" is DC; "Kansas City" names no single state on its own ("Kansas City, MO" does).
  const t = text.replace(/\bwashington,?\s*d\.?\s?c\.?(?![a-z])/gi, " District of Columbia ").replace(/\bkansas city\b/gi, "city");
  const before = (at: number) => t.slice(Math.max(0, at - 40), at);
  const isLocation = (at: number) => LOCATION_BEFORE.test(before(at)) && !SPONSOR_BEFORE.test(before(at));
  const skip = (at: number, end: number) => SPONSOR_BEFORE.test(before(at)) || NOT_A_LOCATION_AFTER.test(t.slice(end, end + 30));

  const states: StateHit[] = [];
  for (const m of t.matchAll(STATE_NAME_RE)) {
    if (skip(m.index, m.index + m[0].length)) continue;
    states.push({ at: m.index, code: STATE_NAMES[m[1]!.toLowerCase()]!, located: isLocation(m.index) || AFTER_PLACE_COMMA.test(before(m.index)) });
  }
  for (const m of t.matchAll(/\b([A-Z]{2})\b/g)) {
    const code = m[1]!;
    const end = m.index + 2;
    if (!US_STATES.has(code) || skip(m.index, end)) continue;
    // "IL/AL", "AL/MC": care levels, not states.
    if (t[m.index - 1] === "/" || t[end] === "/") continue;
    const located = isLocation(m.index) || AFTER_PLACE_COMMA.test(before(m.index));
    if (AMBIGUOUS_CODES.has(code) && !located) continue;
    // "in LA" is Los Angeles (read as a city below); "Shreveport, LA" is Louisiana.
    if (code === "LA" && !AFTER_PLACE_COMMA.test(before(m.index))) continue;
    states.push({ at: m.index, code, located });
  }

  const cities: StateHit[] = [];
  for (const m of t.matchAll(CITY_RE)) {
    if (skip(m.index, m.index + m[0].length)) continue;
    cities.push({ at: m.index, code: CITIES[m[1]!.toLowerCase()]!, located: isLocation(m.index) });
  }
  for (const m of t.matchAll(LA_RE)) {
    if (AFTER_PLACE_COMMA.test(before(m.index))) continue;
    if (isLocation(m.index) || LOS_ANGELES_AFTER.test(t.slice(m.index + m[0].length))) cities.push({ at: m.index, code: "CA", located: isLocation(m.index) });
  }

  const first = (hits: StateHit[]) => hits.sort((a, b) => a.at - b.at)[0]?.code ?? null;
  return first(states.filter((h) => h.located)) ?? first(cities.filter((h) => h.located)) ?? first(states) ?? first(cities);
}

// ---------------------------------------------------------------------------
// Programs and asset classes

/** First match wins: the more specific loan types come before the general ones. */
const PROGRAM_RULES: readonly { program: DealProgram; re: RegExp }[] = [
  { program: "PIP_BRIDGE", re: /\bpip\b|property improvement plan/i },
  { program: "PRIVATE_BRIDGE", re: /\bbridge[- ]to[- ](?:hud|agency|perm\w*|fannie|freddie)\b/i },
  { program: "HUD_232", re: /\b(?:hud|fha|lean)[\s-]*(?:section[\s-]*)?232\b|\bsection[\s-]*232\b|\b232\s*\/\s*223\s*\(?f\)?/i },
  { program: "HUD_MULTIFAMILY", re: /\b221\s*\(?d\)?\s*\(?4\)?|\b223\s*\(?a\)?\s*\(?7\)?|\b223\s*\(?f\)?|\b(?:hud|fha)\s+multi[- ]?family\b/i },
  { program: "SBA_504", re: /\bsba[\s-]*504\b|\b504\s+(?:loan|program)\b/i },
  { program: "SBA_7A", re: /\bsba[\s-]*7\s*\(?a\)?(?![\w])|\b7\s*\(a\)|\b7a\s+loan\b/i },
  { program: "HOTEL_CMBS", re: /\bcmbs\b|\bconduit\b/i },
  { program: "AGENCY", re: /\bagency\b|\bfannie\b|\bfreddie\b|\bfnma\b|\bfhlmc\b|\bdus\b|\boptigo\b/i },
  { program: "HARD_MONEY", re: /\bhard[- ]money\b|\bprivate[- ]money\b|\bfix[- ]?(?:and|&|n)[- ]?flip\b/i },
  { program: "CONSTRUCTION", re: /\bconstruction\b|\bground[- ]up\b|\bnew[- ]build\b|\bdevelopment loan\b/i },
  { program: "PRIVATE_BRIDGE", re: /\bbridge\b/i },
  // "Bank" as the lender ("bank loan", "a local bank"), not a building ("bank branch").
  {
    program: "BANK_LIFE_CO",
    re: /\blife[- ](?:co|cos|company|companies|insurance)\b|\binsurance company\b|\bcredit union\b|\bbanks?[- ](?:loan|financing|debt|execution|lender|perm\w*|term loan|refi\w*|quote|money)\b|\b(?:a|local|regional|community|national|commercial) bank\b(?![- ](?:branch|building|space|tenant|site))/i,
  },
];

/** Hotel context, which CMBS needs to read as the hotel CMBS program. */
const HOTEL_RE = /\bhotels?\b|\bmotels?\b|\bhospitality\b|\bresorts?\b|\bpip\b|\b\d+[- ]keys?\b/i;

const DEBT_NOUN = String.raw`(?:loans?|debt|financing|mortgages?|notes?|liens?|cmbs|bridge)`;
/** Up to three words, never a preposition, so "refinance the property with a bank loan" keeps the bank loan. */
const BETWEEN = String.raw`(?:(?!(?:with|via|through|using|into|from|by|for|to|on|at|in)\b)[\w$.,%/-]+\s+){0,3}?`;
const EXIT_PROGRAM = String.raw`(?:agency|hud|fha|fannie|freddie|cmbs|conduit|bank|life[- ]co(?:mpany)?|perm(?:anent)?(?:\s+loan)?|sba)`;
const NOT_REQUESTED: readonly RegExp[] = [
  // Existing or maturing debt: "a maturing CMBS loan", "the existing second lien".
  new RegExp(String.raw`\b(?:existing|current|outstanding|maturing|matured|in[- ]place|prior|previous)\s+${BETWEEN}${DEBT_NOUN}\b`, "gi"),
  // Debt being paid off, taken out or refinanced: "pay off the second lien", "take out the construction loan".
  new RegExp(String.raw`\b(?:(?:pay|pays|paying|paid)[- ]?(?:off|down)|retir\w*|(?:take|takes|taking|took)[- ]?out|refinanc\w*|refi)\s+(?:the|an?|its|their|our|his|her)\s+${BETWEEN}${DEBT_NOUN}\b`, "gi"),
  // A later takeout or exit: "an agency takeout", "exit to HUD".
  new RegExp(String.raw`\b${EXIT_PROGRAM}\s+(?:take[- ]?out|exit|refi(?:nance)?\s+exit)\b`, "gi"),
  new RegExp(String.raw`\b(?:take[- ]?out|exit)\s+(?:to|via|into|with|by|through)\s+(?:an?\s+|the\s+)?${EXIT_PROGRAM}\b`, "gi"),
  // The building's history: "former bank branch", "formerly a hotel".
  /\b(?:former(?:ly)?|ex-)\s+(?:an?\s+)?[\w-]+(?:\s+(?:branch|building|site))?/gi,
];

/**
 * The text with existing debt, a later takeout or exit, and the building's
 * history blanked out, so program, asset and lien words describe the loan
 * being requested ("a bridge to take out the construction loan" is a bridge).
 */
function requestedOnly(text: string): string {
  return NOT_REQUESTED.reduce((t, re) => t.replace(re, " "), text);
}

const SENIOR_RE = /\bskilled nursing\b|\bsnf\b|\bnursing (?:home|facility)\b|\bassisted[- ]living\b|\bmemory[- ]care\b|\bsenior(?:s)? (?:living|housing)\b|\bindependent living\b|\bccrc\b|\bal\s*\/\s*mc\b/i;

/** First match wins, in this order. */
const ASSET_RULES: readonly { asset: AssetClass; re: RegExp }[] = [
  { asset: "SENIOR_LIVING", re: new RegExp(`${SENIOR_RE.source}|\\b(?:hud|fha|lean)[\\s-]*(?:section[\\s-]*)?232\\b`, "i") },
  { asset: "HOSPITALITY", re: /\bhotels?\b|\bmotels?\b|\bhospitality\b|\bresorts?\b|\bpip\b|\b\d+[- ]keys?\b/i },
  { asset: "MULTIFAMILY", re: /\bmulti[- ]?family\b|\bapartments?\b|\bstudent housing\b|\baffordable housing\b|\bmf\b/i },
  { asset: "COMMERCIAL", re: /\boffice\b|\bretail\b|\bindustrial\b|\bwarehouse\b|\bself[- ]storage\b|\bmixed[- ]use\b|\bshopping (?:center|plaza)\b|\bstrip (?:center|mall)\b|\bflex\b|\bnet[- ]lease\b|\bnnn\b|\bmedical office\b|\bcommercial (?:building|property)\b/i },
];

function findProgram(text: string): DealProgram | null {
  for (const r of PROGRAM_RULES) {
    if (!r.re.test(text)) continue;
    // CMBS outside hospitality is not a program the matcher has.
    if (r.program === "HOTEL_CMBS" && !HOTEL_RE.test(text)) continue;
    // 223(f) also refinances care facilities (232/223(f)); 221(d)(4) and 223(a)(7) stay multifamily.
    if (r.program === "HUD_MULTIFAMILY" && SENIOR_RE.test(text) && !/\b221\s*\(?d\)?|\bmulti[- ]?family\b/i.test(text)) return "HUD_232";
    return r.program;
  }
  // Plain "HUD" or "FHA": senior housing under 232, otherwise the multifamily programs.
  if (/\b(?:hud|fha)\b/i.test(text)) return SENIOR_RE.test(text) ? "HUD_232" : "HUD_MULTIFAMILY";
  // Skilled nursing and assisted living with no loan type named read as HUD 232.
  if (SENIOR_RE.test(text)) return "HUD_232";
  return null;
}

function findAsset(text: string): AssetClass | null {
  for (const r of ASSET_RULES) if (r.re.test(text)) return r.asset;
  return null;
}

// ---------------------------------------------------------------------------
// Money

type Role = "loan" | "value" | "price" | "cost" | "other" | "unknown";
type Mention = { start: number; end: number; dollars: number; role: Role };

const SCALES: Readonly<Record<string, number>> = { k: 1e3, thousand: 1e3, m: 1e6, mm: 1e6, mil: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 };

// $4.2M, 4.2 million, $850k, 4,200,000, 3.5mm. Not percentages, multiples,
// unit counts, areas ("45,000 sf", "150,000-square-foot") or durations.
const MONEY_RE =
  /(\$\s?)?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s?(mm|million|mil|m|k|thousand|bn|billion|b)\b)?(?![\d%.,]\d|[\d%]|\s?(?:x\b|%|percent|\/|per\b|psf|sf\b|sq|square|feet|ft\b|acres?\b|units?\b|keys?\b|beds?\b|rooms?\b|days?\b|weeks?\b|months?\b|years?\b|yrs?\b|-?\s?(?:unit|key|bed|room|day|week|month|year|story|storey|sf\b|rsf\b|nrsf\b|gsf\b|sq|square|foot|feet|ft\b|acre)))/gi;

/** A bare number after one of these is a reference, not money ("Loan #4500123", "file no. 4500123"). */
const IDENTIFIER_BEFORE = /(?:#|\b(?:no|nos|num|number|file|id|ref|reference|mls|apn|parcel|zip|suite|lot)\.?\s*#?)\s*:?\s*$/i;

// Phrase families. A figure's role comes from, in order: existing debt just
// before it, a "$X of …" phrase, the words right after it ("$10M apartment
// purchase", "$4.2M bridge"), then the nearest cue in its clause.
const LOAN_WORDS = /\b(?:loans?|bridge|refi\w*|refinanc\w*|mortgage|financing|debt|note|request\w*|ask|proceeds|agency|hud|sba|cmbs|conduit|hard money|line of credit|credit line)\b/i;
const PRICE_WORDS = /\b(?:purchas\w*|price|acquisition|sale|buyout)\b/i;
// "value-add" describes the business plan, not a valuation.
const VALUE_WORDS = /\b(?:valu(?:e|ed|ation)\b(?![- ]add)|apprais\w*|as[- ]is\b)/i;
// Total project cost; hard, soft, land, renovation and closing costs are only part of it.
const TOTAL_COST = String.raw`\b(?:total(?: project| development| construction)? (?:cost|costs|budget|capitali[sz]ation)|all[- ]in(?: costs?| basis)?|project (?:cost|costs|budget)|(?<!\b(?:hard|soft|land|renovation|rehab|repair|repairs|closing|capex|construction|acquisition)[- ])costs?)\b`;
// Dollar figures that are never the loan, the value or the total cost: income,
// the sponsor's wealth, budgets for part of the work, and existing debt.
const OTHER = String.raw`\b(?:noi|net operating income|income|revenue|rents?|cash flow|ebitda|equity|down payment|reserves?|(?:net )?worth|liquidity|liquid(?: assets)?|cash on hand|post[- ]close liquidity|(?:hard|soft|land|closing|construction) costs?|renovations?|rehab\w*|repairs?|capex|cap ex|capital (?:expenditures?|improvements?)|improvements?|budget|after[- ]repair value|arv|payoff|balance|matur\w*)\b`;
/** The property or the project itself: "$5M multifamily" is a property figure, not the loan. */
const ASSET_WORDS = /\b(?:multi[- ]?family|apartments?|hotels?|motels?|buildings?|propert(?:y|ies)|warehouse|office|retail|complex|community|portfolio|facility|center|asset|units?|project|house|home|land|lot|site|plaza|mall|storage|industrial)\b/i;
const EXISTING_WORDS = /\b(?:existing|outstanding|maturing|matured|matures|in[- ]place|current|prior|previous)\b/i;
const OLD_DEBT = String.raw`(?:existing|current|outstanding|maturing|in[- ]place)`;
/**
 * Words ending right before a figure that make it existing debt: "existing $3M",
 * "pay off the current $3M", "payoff of $3M", "existing first mortgage of $3M".
 */
const EXISTING_BEFORE = new RegExp(
  String.raw`(?:\b${OLD_DEBT}\s+(?:[\w-]+\s+){0,2}?(?:loans?|debt|mortgages?|balance|notes?|liens?|financing|bridge)(?:\s+(?:of|is|at|for|totaling|totalling|around|about))?|\b(?:existing|outstanding|maturing|matured|in[- ]place|prior|previous)|\b(?:(?:pay|pays|paying|paid)[- ]?(?:off|down)|retir\w*|(?:take|takes|taking|took)[- ]?out(?=\s+(?:the|its|their|our)\b))(?:\s+(?:the|an?|its|their|our))?(?:\s+${OLD_DEBT})?|\bpayoff(?:\s+of)?(?:\s+(?:the|an?))?)\s*$`,
  "i",
);

const CUES: readonly { role: Exclude<Role, "unknown">; re: RegExp }[] = [
  { role: "loan", re: /\b(?:loan|loans|borrow\w*|financ\w*|refi\w*|mortgage|debt|request\w*|need\w*|seek\w*|looking for|asking for|bridge|hard money|agency|fannie|freddie|hud|sba|cmbs|lien|note|proceeds)\b/gi },
  { role: "value", re: new RegExp(VALUE_WORDS.source, "gi") },
  { role: "price", re: /\b(?:purchas\w*|price|buy\w*|bought|acquir\w*|acquisition|sale|sold|under contract)\b/gi },
  { role: "cost", re: new RegExp(TOTAL_COST, "gi") },
  { role: "other", re: new RegExp(OTHER, "gi") },
];

/** A clause stops at punctuation or a joining word, so "loan of $4.2M and a value of $6M" splits in two. */
const CLAUSE_BREAK = /[,;:()\n]|\.\s|\s[-–]\s|\b(?:and|with|plus|but)\b/gi;

const PHRASE_STOP = /^(?:in|on|at|for|of|to|from|with|by|via|per|as|near|into|over|under|after|before|that|which|who|and|or|but|plus|is|are|was|were|be|will|would|can|could|should|has|have|had|needs?|located|the|a|an|this|it|we|our|their|its|so|if|when|while)$/i;

/** Up to four words right after a figure, stopping at punctuation or a preposition: "$10M [apartment purchase] in Dallas". */
function phraseAfter(after: string): string {
  const words: string[] = [];
  for (const m of after.matchAll(/([^\s\w'-]*)\s*([\w'-]+)/g)) {
    if (m[1] || PHRASE_STOP.test(m[2]!)) break;
    if (/^(?:dollars?|usd)$/i.test(m[2]!)) continue;
    words.push(m[2]!);
    if (words.length === 4) break;
  }
  return words.join(" ");
}

/** The role a short phrase gives the figure next to it, or null when it says nothing. */
function phraseRole(phrase: string): Role | null {
  if (!phrase) return null;
  if (EXISTING_WORDS.test(phrase)) return "other";
  if (LOAN_WORDS.test(phrase)) return "loan";
  if (PRICE_WORDS.test(phrase)) return "price";
  if (VALUE_WORDS.test(phrase)) return "value";
  if (new RegExp(TOTAL_COST, "i").test(phrase)) return "cost";
  if (new RegExp(OTHER, "i").test(phrase)) return "other";
  if (ASSET_WORDS.test(phrase)) return "other";
  return null;
}

function roleOf(before: string, after: string): Role {
  const lastBreak = [...before.matchAll(CLAUSE_BREAK)].at(-1);
  const b = lastBreak ? before.slice(lastBreak.index + lastBreak[0].length) : before;
  const firstBreak = after.search(CLAUSE_BREAK);
  const a = (firstBreak >= 0 ? after.slice(0, firstBreak) : after).slice(0, 40);

  const phrase = phraseAfter(a);
  // Existing debt: "existing $3M loan", "pay off the $3M note", "current $3M loan".
  if (EXISTING_BEFORE.test(b) || (/\bcurrent\s*$/i.test(b) && LOAN_WORDS.test(phrase))) return "other";
  // "$500k of renovations", "$4M of proceeds".
  const of = /^\s*of\s+(.*)$/i.exec(a);
  const ofRole = of ? phraseRole(phraseAfter(` ${of[1]}`)) : null;
  if (ofRole) return ofRole;
  // The words right after it: "$10M apartment purchase", "$3M loan matures", "$4.2M bridge".
  const own = phraseRole(phrase);
  if (own) return own;

  // Otherwise the nearest cue in the clause; on a tie, the longer phrase ("net worth" over "worth").
  let best: { role: Role; distance: number; length: number } = { role: "unknown", distance: Infinity, length: 0 };
  const consider = (role: Role, distance: number, length: number) => {
    if (distance < best.distance || (distance === best.distance && length > best.length)) best = { role, distance, length };
  };
  for (const cue of CUES) {
    const lastBefore = [...b.matchAll(cue.re)].at(-1);
    if (lastBefore) consider(cue.role, b.length - (lastBefore.index + lastBefore[0].length), lastBefore[0].length);
    const firstAfter = [...a.matchAll(cue.re)][0];
    if (firstAfter) consider(cue.role, firstAfter.index, firstAfter[0].length);
  }
  return best.role;
}

function moneyMentions(text: string): Mention[] {
  const raw: { start: number; end: number; dollars: number }[] = [];
  for (const m of text.matchAll(MONEY_RE)) {
    const dollar = Boolean(m[1]);
    const unit = m[3]?.toLowerCase();
    const grouped = m[2]!.includes(",");
    const n = Number(m[2]!.replace(/,/g, "")) * (unit ? SCALES[unit]! : 1);
    // A bare number counts only when it is plainly a dollar figure (100,000 and up), and never a reference number.
    if (!dollar && !unit && !grouped && n < 100_000) continue;
    if (!dollar && IDENTIFIER_BEFORE.test(text.slice(Math.max(0, m.index - 16), m.index))) continue;
    if (!Number.isFinite(n) || n <= 0) continue;
    raw.push({ start: m.index, end: m.index + m[0].length, dollars: n });
  }
  return raw.map((r, i) => {
    const prevEnd = i > 0 ? raw[i - 1]!.end : 0;
    const nextStart = i + 1 < raw.length ? raw[i + 1]!.start : text.length;
    return { ...r, role: roleOf(text.slice(prevEnd, r.start), text.slice(r.end, nextStart)) };
  });
}

// ---------------------------------------------------------------------------
// Ratios, lien, recourse and timing

const NUM = String.raw`(\d{1,3}(?:\.\d{1,2})?)`;
const PCT = String.raw`\s?(?:%|percent\b|pct\b)`;
/** Words between a ratio's name and its number: "DSCR of at least 1.25", "LTV not to exceed 65%". */
const LEAD_WORD = String.raw`ratio|of|at least|at most|at|is|=|:|around|about|approx\.?|~|up to|max(?:imum)?|min(?:imum)?|under|below|above|over|no (?:more|less|higher|lower) than|not (?:to )?exceed(?:ing)?|greater than|less than|between|targeting|target|to`;
const LEAD = String.raw`\s*(?:(?:${LEAD_WORD})\s*){0,3}`;
/** The second number of a range ("60-65%", "60 to 65%"), when nothing but a unit or punctuation follows it. */
const RANGE_END = (num: string) => String.raw`(?:\s*(?:-|to)\s*${num}(?=\s?%|\s?(?:percent|pct|x)\b|\s*(?:[,;:)/]|\.(?!\d)|$)|\s+(?:and|with|or|plus)\b))?`;

/** A range reads as its higher end for leverage (the most the deal needs) and its lower end for coverage. */
type RangeEnd = "high" | "low";
function rangeValue(first: string | undefined, second: string | undefined, end: RangeEnd): number | null {
  if (first === undefined) return null;
  const a = Number(first);
  const b = second === undefined ? null : Number(second);
  if (b === null || !(b > a)) return a;
  return end === "high" ? b : a;
}

function ratio(text: string, names: string, end: RangeEnd): number | null {
  const after = new RegExp(String.raw`(?<![\d.])${NUM}(${PCT})?(?:\s*(?:-|to)\s*${NUM}(${PCT})?)?\s*(?:max(?:imum)?\s+)?(?:${names})\b`, "i").exec(text);
  // "1.25 LTV" with no percent sign is a stray coverage figure, not a leverage ratio.
  const afterValue = after ? rangeValue(after[1], after[3], end) : null;
  if (after && afterValue !== null && (after[2] || after[4] || afterValue >= 5)) return afterValue;
  const before = new RegExp(String.raw`\b(?:${names})\b${LEAD}${NUM}(?![\d.]*\s?x\b)(?:${PCT})?${RANGE_END(NUM)}`, "i").exec(text);
  return before ? rangeValue(before[1], before[2], end) : null;
}

const DSCR_NUM = String.raw`(\d(?:\.\d{1,3})?)`;
/** A return multiple, not a coverage ratio: "1.8x equity multiple", "a multiple of 2.1x". */
const MULTIPLE_AFTER = /^\s*(?:equity|multiple|moic|return|em\b|levered|unlevered|profit|on (?:equity|cost|invested))/i;
const MULTIPLE_BEFORE = /\b(?:multiple|moic|return|irr)\b[^.;,]{0,12}$/i;

function findDscr(text: string): number | null {
  const names = String.raw`dscr|dsc|debt service coverage(?: ratio)?|coverage`;
  const after = new RegExp(String.raw`(?<![\d.])${DSCR_NUM}(?:\s?x)?(?:\s*(?:-|to)\s*${DSCR_NUM})?\s?x?\s*(?:${names})\b`, "i").exec(text);
  if (after) return rangeValue(after[1], after[2], "low");
  const before = new RegExp(String.raw`\b(?:${names})\b${LEAD}${DSCR_NUM}(?![\d.])\s?x?${RANGE_END(DSCR_NUM)}`, "i").exec(text);
  if (before) return rangeValue(before[1], before[2], "low");
  // A bare "1.25x" is a coverage ratio in a loan description, unless it is a return multiple.
  for (const m of text.matchAll(/(?<![\d.])(\d\.\d{1,3})\s?x\b/gi)) {
    const end = m.index + m[0].length;
    if (MULTIPLE_AFTER.test(text.slice(end, end + 24)) || MULTIPLE_BEFORE.test(text.slice(Math.max(0, m.index - 24), m.index))) continue;
    return Number(m[1]);
  }
  return null;
}

function findLien(text: string): LienPosition | null {
  if (/\b(?:second|2nd|junior)[- ](?:lien|position|mortgage|trust deed|td)\b/i.test(text)) return "second";
  if (/\b(?:first|1st|senior)[- ](?:lien|position|mortgage|trust deed|td)\b/i.test(text)) return "first";
  return null;
}

const NON_RECOURSE = String.raw`non[- ]?recourse`;
/** Recourse is acceptable, or non-recourse is not needed ("non-recourse not required", "fine with recourse"). */
const RECOURSE_OK = new RegExp(
  [
    String.raw`(?<!\b(?:not|no)\s)\b(?:full|partial)[- ]recourse\b`,
    String.raw`\brecourse (?:is |would be )?(?:fine|ok(?:ay)?|acceptable|not a problem|no problem)\b`,
    String.raw`\b(?:fine|ok(?:ay)?|comfortable|happy) with (?:full |partial )?recourse\b`,
    String.raw`\bwill (?:sign (?:a |the )?|personally |provide (?:a |the )?)?guarant(?:ee|y)\b`,
    String.raw`\b${NON_RECOURSE}\b[^.;,]{0,25}?\b(?:not (?:required|needed|necessary|a must|a requirement)|isn't (?:required|needed|necessary)|optional)\b`,
    String.raw`\b(?:not|no|doesn't|does not|don't|do not|won't|will not)\s+(?:need|require|requiring|needing|insist on|seeking|looking for)?\s*(?:a\s+)?${NON_RECOURSE}\b`,
    String.raw`\bno need for (?:a\s+)?${NON_RECOURSE}\b`,
  ].join("|"),
  "i",
);
/** The borrower needs non-recourse. */
const NEEDS_NON_RECOURSE = new RegExp(
  [
    String.raw`\b${NON_RECOURSE}\b`,
    String.raw`\bno recourse\b`,
    String.raw`\bwithout recourse\b`,
    String.raw`\brecourse (?:is )?(?:not (?:acceptable|ok(?:ay)?|an option|possible)|unacceptable)\b`,
    String.raw`\b(?:won't|will not|cannot|can't) (?:sign|provide|give) (?:a |any )?(?:personal )?guarant(?:ee|y)\b`,
  ].join("|"),
  "i",
);

function findRecourse(text: string): boolean | null {
  if (RECOURSE_OK.test(text)) return false;
  if (NEEDS_NON_RECOURSE.test(text)) return true;
  return null;
}

const NUMBER_WORDS: Readonly<Record<string, number>> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fourteen: 14, fifteen: 15, twenty: 20, thirty: 30, "forty-five": 45, "forty five": 45, sixty: 60, ninety: 90 };
const NUMBER_WORD_RE = new RegExp(`\\b(${alternation(Object.keys(NUMBER_WORDS))})\\b`, "gi");
const UNIT_DAYS = (unit: string) => (/^w/i.test(unit) ? 7 : /^mo/i.test(unit) ? 30 : 1);

/** A span that is the loan's term, an interest-only period or a past event, not time to close. */
const NOT_TIME_TO_CLOSE = String.raw`(?![- ]?(?:term|loan|bridge|io\b|interest|amort\w*|maturity|extension|lock\w*|seasoning|prepay\w*|hold|lease|old)\b|\s+(?:ago|later|earlier|prior)\b)`;

function findCloseDays(text: string): number | null {
  const t = text.replace(NUMBER_WORD_RE, (w) => String(NUMBER_WORDS[w.toLowerCase()]));
  const unit = String.raw`(days?|weeks?|wks?|months?|mos?)\b${NOT_TIME_TO_CLOSE}`;
  // "closed" and "funded" describe something that already happened.
  const cue = String.raw`\b(?:clos(?:e|es|ing)|fund(?:s|ing)?)\b`;
  const after = new RegExp(String.raw`${cue}[^.;\d$%]{0,30}?(\d{1,3})\s*-?\s*(?:business |calendar )?${unit}`, "i").exec(t);
  if (after) return Number(after[1]) * UNIT_DAYS(after[2]!);
  const before = new RegExp(String.raw`(?<![\d.])(\d{1,3})\s*-?\s*${unit}[^.;\d]{0,12}${cue}`, "i").exec(t);
  return before ? Number(before[1]) * UNIT_DAYS(before[2]!) : null;
}

// ---------------------------------------------------------------------------


/**
 * Reads a plain-English loan description into the matcher's fields.
 * Pure: no network, no clock, no randomness.
 */
export function parseLoanDescription(input: string): IntakeParse {
  // One line, plain quotes and dashes, so the patterns see one spelling.
  const text = input
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  const raw: Partial<Record<IntakeField, unknown>> = {};

  const mentions = moneyMentions(text);
  const pick = (role: Role) => mentions.find((m) => m.role === role) ?? null;
  const cents = (m: Mention | null) => (m ? Math.round(m.dollars * 100) : null);
  // The loan amount wins over a purchase price or value; an amount with no cue at all is read as the loan.
  raw.loanAmountCents = cents(pick("loan") ?? pick("unknown"));
  raw.propertyValueCents = cents(pick("value") ?? pick("price"));
  raw.totalCostCents = cents(pick("cost"));

  raw.ltvPct = ratio(text, String.raw`ltv|loan[- ]to[- ]value`, "high");
  raw.ltcPct = ratio(text, String.raw`ltc|loan[- ]to[- ]cost`, "high");
  raw.debtYieldPct = ratio(text, String.raw`debt yield|dy`, "low");
  raw.dscr = findDscr(text);

  // Program, asset and lien describe the requested loan and the property today, not existing debt or the building's past.
  const requested = requestedOnly(text);
  raw.program = findProgram(requested);
  raw.assetClass = findAsset(requested);
  raw.propertyState = findState(text);
  raw.lienPosition = findLien(requested);
  raw.requiresNonRecourse = findRecourse(text);
  raw.targetCloseDays = findCloseDays(text);

  const profile = sanitizeIntake(raw);
  return { profile, found: setFields(profile) };
}
