// The rates cron reads FRED fresh, compares with the last stored snapshot, and
// only when the figures changed stores a row and marks the "rates" cache tag
// stale. It used to do both every 15 minutes for data that changes once a day.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakePostgrest } from "@/lib/supabase/fake-postgrest";

const state = vi.hoisted(() => ({
  db: null as unknown,
  revalidated: [] as [string, unknown][],
  cachedReads: 0,
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  cacheLife: () => {},
  cacheTag: () => {},
  revalidateTag: (tag: string, profile: unknown) => {
    state.revalidated.push([tag, profile]);
  },
}));
vi.mock("@/lib/supabase/server", () => ({ supabaseAdmin: () => state.db, DOCUMENT_BUCKET: "deal-documents" }));
// The cached read the pages use must not be what the job compares.
vi.mock("@/lib/rates", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rates")>();
  return {
    ...actual,
    getMarketSnapshot: async () => {
      state.cachedReads++;
      return actual.fetchMarketSnapshot();
    },
  };
});

const { GET } = await import("./route");

const SECRET = "cron-secret";
const run = (auth = `Bearer ${SECRET}`) => GET(new Request("https://cron.internal/api/cron/rates", { headers: { authorization: auth } }));

/** FRED serves each series as CSV; `day` picks how far the data has got. */
let fredDay = "2026-12-14";
let fredDown = false;
let fredCalls = 0;
const SERIES_VALUES: Record<string, Record<string, number>> = {
  DGS5: { "2026-12-11": 4.01, "2026-12-14": 4.05, "2026-12-15": 4.07 },
  DGS10: { "2026-12-11": 4.31, "2026-12-14": 4.33, "2026-12-15": 4.36 },
  SOFR30DAYAVG: { "2026-12-11": 3.88, "2026-12-14": 3.87, "2026-12-15": 3.86 },
  DPRIME: { "2026-12-11": 6.75, "2026-12-14": 6.75, "2026-12-15": 6.75 },
};
function fredFetch(input: RequestInfo | URL) {
  fredCalls++;
  if (fredDown) return Promise.reject(new TypeError("fetch failed"));
  const id = new URL(String(input)).searchParams.get("id")!;
  const rows = Object.entries(SERIES_VALUES[id]!).filter(([d]) => d <= fredDay);
  return Promise.resolve(new Response(["observation_date," + id, ...rows.map(([d, v]) => `${d},${v}`)].join("\n")));
}

let tables: ReturnType<typeof fakePostgrest>["tables"];

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", SECRET);
  vi.stubGlobal("fetch", vi.fn(fredFetch));
  vi.spyOn(console, "error").mockImplementation(() => {});
  fredDay = "2026-12-14";
  fredDown = false;
  fredCalls = 0;
  state.revalidated.length = 0;
  state.cachedReads = 0;
  const fake = fakePostgrest({ rate_snapshots: [] });
  tables = fake.tables;
  state.db = withCapturedAt(fake.db);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Gives inserted rows an id and captured_at, as the table's defaults do. */
function withCapturedAt(db: ReturnType<typeof fakePostgrest>["db"]) {
  let seq = 0;
  return {
    from(table: string) {
      const builder = db.from(table);
      const insert = builder.insert.bind(builder);
      return Object.assign(builder, {
        insert: (row: Record<string, unknown>) => insert({ id: ++seq, captured_at: new Date(Date.UTC(2026, 11, 15, 0, seq)).toISOString(), ...row }),
      });
    },
  };
}

const rows = () => tables.rate_snapshots as { as_of: string; live: boolean; benchmarks: Record<string, number> }[];

describe("GET /api/cron/rates", () => {
  it("refuses a request without the cron secret", async () => {
    expect((await run("Bearer wrong")).status).toBe(401);
    expect(fredCalls).toBe(0);
  });

  it("stores the first snapshot and refreshes the pages", async () => {
    const res = await run();
    expect(await res.json()).toEqual({ ok: true, asOf: "2026-12-14", live: true, changed: true });
    expect(rows()).toEqual([expect.objectContaining({ as_of: "2026-12-14", live: true, benchmarks: { fiveYear: 4.05, tenYear: 4.33, sofr30: 3.87, prime: 6.75 } })]);
    expect(state.revalidated).toEqual([["rates", "max"]]);
    // Read from FRED directly, one request per series, never through the pages' cached snapshot.
    expect(fredCalls).toBe(4);
    expect(state.cachedReads).toBe(0);
  });

  it("does nothing while FRED has nothing new", async () => {
    await run();
    state.revalidated.length = 0;
    for (let i = 0; i < 3; i++) expect(await (await run()).json()).toMatchObject({ changed: false });
    expect(rows()).toHaveLength(1);
    expect(state.revalidated).toEqual([]);
  });

  it("stores and refreshes again once FRED publishes the next day", async () => {
    await run();
    await run();
    fredDay = "2026-12-15";
    expect(await (await run()).json()).toEqual({ ok: true, asOf: "2026-12-15", live: true, changed: true });
    expect(rows().map((r) => r.as_of)).toEqual(["2026-12-14", "2026-12-15"]);
    expect(rows()[1]!.benchmarks.tenYear).toBe(4.36);
    expect(state.revalidated).toEqual([
      ["rates", "max"],
      ["rates", "max"],
    ]);
    // Compared with the latest row, not the first.
    expect(await (await run()).json()).toMatchObject({ changed: false });
  });

  it("treats a revised value on the same date as a change", async () => {
    await run();
    SERIES_VALUES.DGS10!["2026-12-14"] = 4.34;
    try {
      expect(await (await run()).json()).toMatchObject({ asOf: "2026-12-14", changed: true });
      expect(rows()).toHaveLength(2);
    } finally {
      SERIES_VALUES.DGS10!["2026-12-14"] = 4.33;
    }
  });

  it("never stores fallback figures or refreshes the pages with them when FRED is unreachable", async () => {
    await run();
    state.revalidated.length = 0;
    fredDown = true;
    const body = await (await run()).json();
    expect(body).toMatchObject({ ok: true, live: false, changed: false });
    expect(rows()).toHaveLength(1);
    expect(state.revalidated).toEqual([]);
  });

  it("refreshes when the last snapshot cannot be read, and logs it", async () => {
    state.db = fakePostgrest({ rate_snapshots: [] }, { fail: (r) => (r.op === "select" ? "permission denied" : null) }).db;
    expect(await (await run()).json()).toMatchObject({ changed: true });
    expect(state.revalidated).toEqual([["rates", "max"]]);
    expect(console.error).toHaveBeenCalledWith("rate snapshot lookup failed", "permission denied");
  });

  it("refreshes on every live run without a database, as before", async () => {
    state.db = null;
    await run();
    await run();
    expect(state.revalidated).toHaveLength(2);
  });
});
