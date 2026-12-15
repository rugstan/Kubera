import { afterEach, describe, expect, it, vi } from "vitest";
import { FALLBACK_BENCHMARKS, FALLBACK_BENCHMARKS_AS_OF } from "@/lib/sizing/assumptions";

const cache = vi.hoisted(() => ({ lives: [] as unknown[] }));
vi.mock("next/cache", () => ({ cacheLife: (profile: unknown) => cache.lives.push(profile), cacheTag: () => {} }));

const { fetchMarketSnapshot, fredBaseUrl, getMarketSnapshot, sameSnapshot } = await import("./index");

const csv = (rows: [string, number][]) => ["observation_date,X", ...rows.map(([d, v]) => `${d},${v}`)].join("\n");

afterEach(() => {
  vi.unstubAllGlobals();
  cache.lives.length = 0;
});

describe("getMarketSnapshot", () => {
  it("dates a live snapshot by its latest observation", async () => {
    vi.stubGlobal("fetch", async () => new Response(csv([["2026-10-29", 4.1], ["2026-10-30", 4.12]])));
    const snap = await getMarketSnapshot();
    expect(snap.live).toBe(true);
    expect(snap.asOf).toBe("2026-10-30");
    expect(snap.benchmarks.tenYear).toBe(4.12);
  });

  it("never dates fallback figures with today's date when the feed is unreachable", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    const snap = await getMarketSnapshot();
    expect(snap.live).toBe(false);
    expect(snap.benchmarks).toEqual(FALLBACK_BENCHMARKS);
    expect(snap.asOf).toBe(FALLBACK_BENCHMARKS_AS_OF);
  });

  it("uses the fallback date when only some series fell back", async () => {
    let n = 0;
    vi.stubGlobal("fetch", async () => (n++ === 0 ? new Response(csv([["2099-01-02", 4]])) : new Response("", { status: 503 })));
    const snap = await getMarketSnapshot();
    expect(snap.live).toBe(false);
    expect(snap.asOf).toBe(FALLBACK_BENCHMARKS_AS_OF);
  });
});

describe("sameSnapshot", () => {
  const snap = { benchmarks: { fiveYear: 4.05, tenYear: 4.33, sofr30: 3.87, prime: 6.75 }, items: [], asOf: "2026-12-14", live: true };
  const row = { as_of: "2026-12-14", live: true, benchmarks: { fiveYear: 4.05, tenYear: 4.33, sofr30: 3.87, prime: 6.75 } };

  it("matches a stored row with the same date, live flag and figures", () => {
    expect(sameSnapshot(row, snap)).toBe(true);
    // jsonb numbers may come back as strings from some drivers; dates may carry a time.
    expect(sameSnapshot({ ...row, as_of: "2026-12-14T00:00:00Z", benchmarks: { fiveYear: "4.05", tenYear: "4.33", sofr30: "3.87", prime: "6.75" } }, snap)).toBe(true);
  });

  it("differs on a new date, a changed figure, the live flag or a missing figure", () => {
    expect(sameSnapshot({ ...row, as_of: "2026-12-11" }, snap)).toBe(false);
    expect(sameSnapshot({ ...row, benchmarks: { ...row.benchmarks, sofr30: 3.86 } }, snap)).toBe(false);
    expect(sameSnapshot({ ...row, live: false }, snap)).toBe(false);
    expect(sameSnapshot({ ...row, benchmarks: { fiveYear: 4.05, tenYear: 4.33, sofr30: 3.87 } }, snap)).toBe(false);
    expect(sameSnapshot({ ...row, benchmarks: null }, snap)).toBe(false);
  });
});

describe("fetchMarketSnapshot", () => {
  it("reads FRED on every call (the cron compares fresh figures)", async () => {
    const fetchSpy = vi.fn(async () => new Response(csv([["2026-10-29", 4.1], ["2026-10-30", 4.12]])));
    vi.stubGlobal("fetch", fetchSpy);
    await fetchMarketSnapshot();
    await fetchMarketSnapshot();
    expect(fetchSpy).toHaveBeenCalledTimes(8);
  });
});

describe("the rates cache profile", () => {
  it("revalidates hourly as the fallback to the rates cron, and expires after a day", async () => {
    const { default: config } = await import("@/next.config");
    expect(config.cacheLife?.rates).toEqual({ stale: 300, revalidate: 3_600, expire: 86_400 });
  });
});

describe("getMarketSnapshot cache lifetime", () => {
  it("keeps live figures for the hourly rates profile", async () => {
    vi.stubGlobal("fetch", async () => new Response(csv([["2026-10-29", 4.1], ["2026-10-30", 4.12]])));
    expect((await getMarketSnapshot()).live).toBe(true);
    expect(cache.lives).toEqual(["rates"]);
  });

  it("keeps fallback figures for minutes only, so pages return to live figures soon after FRED does", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    expect((await getMarketSnapshot()).live).toBe(false);
    expect(cache.lives).toEqual(["minutes"]);
  });

  it("treats a snapshot with any fallen-back series as a fallback", async () => {
    let n = 0;
    vi.stubGlobal("fetch", async () => (n++ === 0 ? new Response(csv([["2099-01-02", 4]])) : new Response("", { status: 503 })));
    expect((await getMarketSnapshot()).live).toBe(false);
    expect(cache.lives).toEqual(["minutes"]);
  });
});

describe("fredBaseUrl", () => {
  it("is FRED unless FRED_BASE_URL names an https origin or a local stub", () => {
    expect(fredBaseUrl({})).toBe("https://fred.stlouisfed.org");
    expect(fredBaseUrl({ FRED_BASE_URL: "" })).toBe("https://fred.stlouisfed.org");
    expect(fredBaseUrl({ FRED_BASE_URL: "http://127.0.0.1:4813/" })).toBe("http://127.0.0.1:4813");
    expect(fredBaseUrl({ FRED_BASE_URL: "http://localhost:4001" })).toBe("http://localhost:4001");
    expect(fredBaseUrl({ FRED_BASE_URL: "https://fred-proxy.example.com" })).toBe("https://fred-proxy.example.com");
    // Plain http elsewhere is refused.
    expect(fredBaseUrl({ FRED_BASE_URL: "http://fred.example.com" })).toBe("https://fred.stlouisfed.org");
  });

  it("is where the series are read from", async () => {
    const urls: string[] = [];
    vi.stubEnv("FRED_BASE_URL", "http://127.0.0.1:4813");
    vi.stubGlobal("fetch", async (url: string) => (urls.push(url), new Response(csv([["2026-10-30", 4.12]]))));
    try {
      await fetchMarketSnapshot();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(urls).toHaveLength(4);
    expect(urls.every((u) => u.startsWith("http://127.0.0.1:4813/graph/fredgraph.csv?id="))).toBe(true);
  });
});
