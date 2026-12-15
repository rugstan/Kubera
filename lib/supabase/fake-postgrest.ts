// In-memory stand-in for the PostgREST query builder, for tests of code that
// reads through supabase-js. It applies eq / neq / in / gte filters, order,
// limit and range to plain rows, records every request, and can mimic two
// server limits that only bite at volume:
//
//   maxInList  an `.in()` list longer than this fails the request, as an
//              over-long URL does at the API gateway (414);
//   maxRows    every response is cut to this many rows, as PostgREST's
//              max-rows setting does (1,000 on Supabase by default).

import type { SupabaseClient } from "@supabase/supabase-js";

type Row = Record<string, unknown>;

export type FakeRequest = {
  table: string;
  op: "select" | "insert";
  /** Length of each `.in()` list in the request. */
  inLists: number[];
  range: [number, number] | null;
};

export type FakePostgrestOptions = {
  maxInList?: number;
  maxRows?: number;
  /** Return an error message to fail a request (checked before it runs). */
  fail?: (req: FakeRequest) => string | null;
};

type Result = { data: unknown; error: { message: string; code?: string } | null };

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  return String(a) < String(b) ? -1 : 1;
}

export function fakePostgrest(tables: Record<string, Row[]>, opts: FakePostgrestOptions = {}) {
  const requests: FakeRequest[] = [];

  function builder(table: string) {
    const req: FakeRequest = { table, op: "select", inLists: [], range: null };
    const filters: ((r: Row) => boolean)[] = [];
    const orders: { col: string; ascending: boolean }[] = [];
    let limit: number | null = null;
    let inserted: Row[] | null = null;
    let one: "single" | "maybe" | null = null;

    const run = (): Result => {
      requests.push(req);
      const failure = opts.fail?.(req);
      if (failure) return { data: null, error: { message: failure } };
      if (opts.maxInList !== undefined && req.inLists.some((n) => n > opts.maxInList!)) return { data: null, error: { message: "414 Request-URI Too Large" } };
      if (inserted) {
        (tables[table] ??= []).push(...inserted);
        return one ? { data: inserted[0] ?? null, error: null } : { data: inserted, error: null };
      }
      let rows = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
      if (orders.length) {
        rows = [...rows].sort((a, b) => {
          for (const o of orders) {
            const c = compare(a[o.col], b[o.col]);
            if (c !== 0) return o.ascending ? c : -c;
          }
          return 0;
        });
      }
      if (req.range) rows = rows.slice(req.range[0], req.range[1] + 1);
      if (limit !== null) rows = rows.slice(0, limit);
      if (opts.maxRows !== undefined) rows = rows.slice(0, opts.maxRows);
      const copies = rows.map((r) => structuredClone(r));
      if (one === "single") return copies.length === 1 ? { data: copies[0], error: null } : { data: null, error: { message: "JSON object requested, multiple (or no) rows returned", code: "PGRST116" } };
      if (one === "maybe") return { data: copies[0] ?? null, error: null };
      return { data: copies, error: null };
    };

    const b = {
      select: () => b,
      insert: (row: Row | Row[]) => {
        req.op = "insert";
        inserted = (Array.isArray(row) ? row : [row]).map((r) => structuredClone(r));
        return b;
      },
      eq: (col: string, v: unknown) => (filters.push((r) => r[col] === v), b),
      neq: (col: string, v: unknown) => (filters.push((r) => r[col] !== v), b),
      gte: (col: string, v: unknown) => (filters.push((r) => compare(r[col], v) >= 0 && r[col] !== null && r[col] !== undefined), b),
      in: (col: string, values: readonly unknown[]) => {
        req.inLists.push(values.length);
        const set = new Set(values);
        filters.push((r) => set.has(r[col]));
        return b;
      },
      order: (col: string, o: { ascending?: boolean } = {}) => (orders.push({ col, ascending: o.ascending ?? true }), b),
      limit: (n: number) => ((limit = n), b),
      range: (from: number, to: number) => ((req.range = [from, to]), b),
      single: () => ((one = "single"), b),
      maybeSingle: () => ((one = "maybe"), b),
      then: (resolve: (r: Result) => unknown, reject?: (e: unknown) => unknown) => {
        try {
          return Promise.resolve(resolve(run()));
        } catch (err) {
          return reject ? Promise.resolve(reject(err)) : Promise.reject(err);
        }
      },
    };
    return b;
  }

  const db = { from: (table: string) => builder(table) } as unknown as SupabaseClient;
  return { db, requests, tables };
}
