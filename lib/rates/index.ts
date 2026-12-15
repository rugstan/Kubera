import { cacheLife, cacheTag } from "next/cache";
import { FALLBACK_BENCHMARKS, FALLBACK_BENCHMARKS_AS_OF, HUD, SPREADS } from "@/lib/sizing/assumptions";

export type Benchmarks = {
  fiveYear: number;
  tenYear: number;
  sofr30: number;
  prime: number;
};

export type TickerItem = {
  key: string;
  label: string;
  /** Display string, e.g. "4.12%" or "5.55%–5.95%". */
  value: string;
  /** Day-over-day change in basis points, when the series has history. */
  changeBps?: number;
  derived: boolean;
};

export type MarketSnapshot = {
  benchmarks: Benchmarks;
  items: TickerItem[];
  /**
   * Latest observation date when every series is live. When any series fell
   * back, the fixed date the fallback values were set (never today's date).
   */
  asOf: string;
  /** False when one or more series fell back to indicative values. */
  live: boolean;
};

// FRED publishes these series as keyless CSV. They update once per business
// day. Pages read them through getMarketSnapshot's cache (the "rates" cacheLife
// profile in next.config.ts, an hour); the rates cron (app/api/cron/rates)
// fetches them fresh every 15 minutes and refreshes that cache only when they
// changed, which keeps us well inside fair use.
const SERIES: Record<keyof Benchmarks, string> = {
  fiveYear: "DGS5",
  tenYear: "DGS10",
  sofr30: "SOFR30DAYAVG",
  prime: "DPRIME",
};

type Observation = { date: string; value: number };

const FRED_ORIGIN = "https://fred.stlouisfed.org";

/**
 * Where the series are read from: FRED, unless FRED_BASE_URL points elsewhere
 * (tests and proxies only: the e2e suite serves fixed figures from
 * e2e/fred-stub.mjs). Only https, or plain http on localhost, is accepted.
 */
export function fredBaseUrl(env: Record<string, string | undefined> = process.env): string {
  const raw = env.FRED_BASE_URL?.trim().replace(/\/+$/, "");
  if (raw && (/^https:\/\/[^/]+/.test(raw) || /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(raw))) return raw;
  return FRED_ORIGIN;
}

async function fetchFredSeries(id: string): Promise<Observation[]> {
  const since = new Date(Date.now() - 21 * 86_400_000).toISOString().slice(0, 10);
  const res = await fetch(
    `${fredBaseUrl()}/graph/fredgraph.csv?id=${id}&cosd=${since}`,
    { signal: AbortSignal.timeout(4_000) },
  );
  if (!res.ok) throw new Error(`FRED ${id}: HTTP ${res.status}`);
  return parseFredCsv(await res.text());
}

export function parseFredCsv(csv: string): Observation[] {
  return csv
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => {
      const [date = "", raw = ""] = line.split(",");
      return { date, value: Number.parseFloat(raw) };
    })
    .filter((o) => Number.isFinite(o.value));
}

const pct = (n: number) => `${n.toFixed(2)}%`;
const range = (lo: number, hi: number) => `${lo.toFixed(2)}%–${hi.toFixed(2)}%`;

export function buildTicker(b: Benchmarks, changes: Partial<Record<keyof Benchmarks, number>> = {}): TickerItem[] {
  const s = SPREADS;
  return [
    { key: "ust5", label: "5-Yr Treasury", value: pct(b.fiveYear), changeBps: changes.fiveYear, derived: false },
    { key: "ust10", label: "10-Yr Treasury", value: pct(b.tenYear), changeBps: changes.tenYear, derived: false },
    { key: "sofr", label: "30-Day SOFR", value: pct(b.sofr30), changeBps: changes.sofr30, derived: false },
    { key: "prime", label: "WSJ Prime", value: pct(b.prime), changeBps: changes.prime, derived: false },
    {
      key: "hud232",
      label: "HUD 232/223(f)",
      value: range(b.tenYear + s.hud232.lo, b.tenYear + s.hud232.hi),
      derived: true,
    },
    { key: "hudMfMip", label: "HUD Multifamily MIP", value: pct(HUD.multifamily.mip.annual * 100), derived: true },
    {
      key: "sba504",
      label: "SBA 504 25-Yr Eff.",
      value: range(b.tenYear + s.sba504Effective.lo, b.tenYear + s.sba504Effective.hi),
      derived: true,
    },
    {
      key: "cmbs",
      label: "Hotel CMBS",
      value: `T+${Math.round(s.hotelCmbs.lo * 100)}–${Math.round(s.hotelCmbs.hi * 100)}`,
      derived: true,
    },
    {
      key: "bridge",
      label: "Bridge",
      value: `S+${Math.round(s.bridge.lo * 100)}–${Math.round(s.bridge.hi * 100)}`,
      derived: true,
    },
  ];
}

/**
 * Benchmarks plus derived program rates, cached (the "rates" profile, an hour)
 * and tagged so the rates cron can refresh it as soon as FRED publishes.
 *
 * A snapshot with fallback figures (FRED unreachable while this rendered) is
 * cached for minutes only: the cron never refreshes the tag for a fallback
 * (it only compares live figures), so under the hourly profile the pages
 * would keep showing indicative values for up to an hour after FRED is back.
 */
export async function getMarketSnapshot(): Promise<MarketSnapshot> {
  "use cache";
  cacheTag("rates");
  const snap = await fetchMarketSnapshot();
  // One cacheLife call per run (next/cache, "Conditional cache lifetimes").
  if (snap.live) cacheLife("rates");
  else cacheLife("minutes");
  return snap;
}

/** The same snapshot read straight from FRED, bypassing the cache (the rates cron). */
export async function fetchMarketSnapshot(): Promise<MarketSnapshot> {
  const keys = Object.keys(SERIES) as (keyof Benchmarks)[];
  const results = await Promise.allSettled(keys.map((k) => fetchFredSeries(SERIES[k])));

  const benchmarks = { ...FALLBACK_BENCHMARKS };
  const changes: Partial<Record<keyof Benchmarks, number>> = {};
  let live = true;
  let asOf = "";

  results.forEach((r, i) => {
    const key = keys[i]!;
    const obs = r.status === "fulfilled" ? r.value : [];
    const last = obs.at(-1);
    if (!last) {
      live = false;
      return;
    }
    benchmarks[key] = last.value;
    const prev = obs.at(-2);
    if (prev) changes[key] = Math.round((last.value - prev.value) * 100);
    if (last.date > asOf) asOf = last.date;
  });

  // A fallback figure has no market date of its own, so a snapshot that uses
  // any carries the date the fallbacks were set rather than a fresh-looking one.
  return { benchmarks, items: buildTicker(benchmarks, changes), asOf: live && asOf ? asOf : FALLBACK_BENCHMARKS_AS_OF, live };
}

/** A rate_snapshots row as stored by the rates cron. */
export type StoredSnapshot = { as_of: string; live: boolean; benchmarks: Partial<Record<keyof Benchmarks, number | string>> | null };

/**
 * True when a stored snapshot carries the same date, live flag and benchmark
 * values as `snap`. Everything the pages show (the ticker, /rates, the
 * calculators) is derived from these, so the rates cron refreshes them only
 * when this is false.
 */
export function sameSnapshot(stored: StoredSnapshot, snap: MarketSnapshot): boolean {
  if (String(stored.as_of).slice(0, 10) !== snap.asOf || stored.live !== snap.live) return false;
  return (Object.keys(SERIES) as (keyof Benchmarks)[]).every((k) => Number(stored.benchmarks?.[k]) === snap.benchmarks[k]);
}
