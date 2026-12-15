import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryDirectory, isMissingUsernameColumn, resetUsernameWarning, supabaseDirectory } from "./directory";
import type { Profile } from "./types";

const profile = (id: string, email: string): Profile => ({
  id,
  email,
  fullName: null,
  title: null,
  active: true,
  dreLicenseNumber: null,
  dreLicenseType: null,
  dreLicenseExpiresOn: null,
  dreLicenseVerifiedAt: null,
});

type Result = { data?: unknown; error: { code?: string; message?: string } | null };

/** Just enough of the PostgREST builder for the username reads and writes, recording each call. */
function fakeDb(results: { select?: Result[]; update?: Result[]; rpc?: Result[] }) {
  const calls: { op: string; args: unknown[] }[] = [];
  const db = {
    async rpc(fn: string, args: unknown) {
      calls.push({ op: "rpc", args: [fn, args] });
      return results.rpc?.shift() ?? { data: [], error: null };
    },
    from(table: string) {
      calls.push({ op: "from", args: [table] });
      return {
        select(cols: string) {
          calls.push({ op: "select", args: [cols] });
          const chain = {
            eq(col: string, value: unknown) {
              calls.push({ op: "eq", args: [col, value] });
              return chain;
            },
            maybeSingle: async () => results.select?.shift() ?? { data: null, error: null },
          };
          return chain;
        },
        update(values: unknown) {
          calls.push({ op: "update", args: [values] });
          return {
            eq: async (col: string, value: unknown) => {
              calls.push({ op: "eq", args: [col, value] });
              return results.update?.shift() ?? { error: null };
            },
          };
        },
      };
    },
  };
  return { db: db as unknown as SupabaseClient, calls };
}

const MISSING_READ = { code: "42703", message: "column profiles.username does not exist" };
const MISSING_WRITE = { code: "PGRST204", message: "Could not find the 'username' column of 'profiles' in the schema cache" };

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetUsernameWarning();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

describe("isMissingUsernameColumn", () => {
  it("recognizes PostgREST's missing-column answers for the username column only", () => {
    expect(isMissingUsernameColumn(MISSING_READ)).toBe(true);
    expect(isMissingUsernameColumn(MISSING_WRITE)).toBe(true);
    expect(isMissingUsernameColumn({ code: "42703", message: "column profiles.full_nam does not exist" })).toBe(false);
    expect(isMissingUsernameColumn({ code: "23505", message: "duplicate key value violates unique constraint" })).toBe(false);
    expect(isMissingUsernameColumn(null)).toBe(false);
  });
});

describe("supabaseDirectory usernames", () => {
  const PAT = { user_id: "u1", email: "pat@corin.test" };

  it("looks a username or an email up with the server-only function", async () => {
    const { db, calls } = fakeDb({ rpc: [{ data: [PAT], error: null }, { data: [PAT], error: null }, { data: [], error: null }, { data: [], error: null }] });
    const dir = supabaseDirectory(db);
    expect(await dir.lookupLogin("Pat.Lee")).toEqual({ email: "pat@corin.test", userId: "u1" });
    expect(await dir.lookupLogin(" Pat@Corin.TEST ")).toEqual({ email: "pat@corin.test", userId: "u1" });
    expect(await dir.lookupLogin("nobody")).toBeNull();
    // An email with no profile is still tried with the identity provider, as an unknown account.
    expect(await dir.lookupLogin("nobody@corin.test")).toEqual({ email: "nobody@corin.test", userId: null });
    expect(calls).toEqual([
      { op: "rpc", args: ["staff_login_lookup", { p_identifier: "pat.lee" }] },
      { op: "rpc", args: ["staff_login_lookup", { p_identifier: "pat@corin.test" }] },
      { op: "rpc", args: ["staff_login_lookup", { p_identifier: "nobody" }] },
      { op: "rpc", args: ["staff_login_lookup", { p_identifier: "nobody@corin.test" }] },
    ]);
  });

  it("sends what was typed in a POST body, never in the URL, where a password typed into the wrong field would reach access logs", async () => {
    const requests: { method: string; url: string; body: string }[] = [];
    const db = createClient("https://db.corin.test", "service-role-key", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          requests.push({ method: init?.method ?? "GET", url: String(input), body: String(init?.body ?? "") });
          return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
        },
      },
    });
    const typed = "copper-kettle-harbor-42";
    expect(await supabaseDirectory(db).lookupLogin(typed)).toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "POST", url: "https://db.corin.test/rest/v1/rpc/staff_login_lookup" });
    expect(requests[0]!.url).not.toContain(typed);
    expect(JSON.parse(requests[0]!.body)).toEqual({ p_identifier: typed });
  });

  it("never queries for input that is neither an email nor a valid username", async () => {
    const { db, calls } = fakeDb({});
    const dir = supabaseDirectory(db);
    for (const input of ["", "pa", "pat lee", "pat@", "x'; drop table profiles; --"]) expect(await dir.lookupLogin(input), input).toBeNull();
    expect(calls).toEqual([]);
  });

  it("before the migration (no lookup function, no column): usernames are not found and emails carry on, with one warning", async () => {
    const MISSING_FN = { code: "PGRST202", message: "Could not find the function public.staff_login_lookup(p_identifier) in the schema cache" };
    const { db } = fakeDb({
      rpc: [{ data: null, error: MISSING_FN }, { data: null, error: { code: "42883", message: "function public.staff_login_lookup(text) does not exist" } }, { data: null, error: MISSING_FN }],
      select: [{ data: null, error: MISSING_READ }],
      update: [{ error: MISSING_WRITE }],
    });
    const dir = supabaseDirectory(db);
    expect(await dir.lookupLogin("pat.lee")).toBeNull();
    expect(await dir.lookupLogin("pat.lee")).toBeNull();
    expect(await dir.lookupLogin("Pat@corin.test")).toEqual({ email: "pat@corin.test", userId: null });
    expect(await dir.usernameOf("u1")).toEqual({ supported: false, username: null });
    expect(await dir.setUsername("u1", "pat.lee")).toEqual({ ok: false, reason: "unsupported" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("20261105170000_int_profile_usernames.sql");
  });

  it("fails loudly on other database errors", async () => {
    const { db } = fakeDb({ rpc: [{ data: null, error: { code: "57P01", message: "terminating connection" } }, { data: null, error: { code: "42501", message: "permission denied for function staff_login_lookup" } }] });
    await expect(supabaseDirectory(db).lookupLogin("pat.lee")).rejects.toThrow(/login lookup failed/);
    await expect(supabaseDirectory(db).lookupLogin("pat@corin.test")).rejects.toThrow(/login lookup failed/);
  });

  it("reads and sets usernames, mapping a duplicate to taken", async () => {
    const { db, calls } = fakeDb({
      select: [{ data: { username: "pat.lee" }, error: null }],
      update: [{ error: null }, { error: { code: "23505", message: "duplicate key value violates unique constraint \"profiles_username_idx\"" } }],
    });
    const dir = supabaseDirectory(db);
    expect(await dir.usernameOf("u1")).toEqual({ supported: true, username: "pat.lee" });
    expect(await dir.setUsername("u1", "pat.l")).toEqual({ ok: true });
    expect(calls.filter((c) => c.op === "update")).toEqual([{ op: "update", args: [{ username: "pat.l" }] }]);
    expect(await dir.setUsername("u1", "taken.name")).toEqual({ ok: false, reason: "taken" });
    expect(await dir.setUsername("u1", "Not Valid")).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("MemoryDirectory usernames", () => {
  it("resolves usernames and emails, and keeps usernames unique", async () => {
    const dir = new MemoryDirectory();
    dir.set(profile("u1", "pat@corin.test"), ["broker"], "pat.lee");
    dir.set(profile("u2", "sam@corin.test"), ["analyst"]);
    expect(await dir.lookupLogin("PAT.LEE")).toEqual({ email: "pat@corin.test", userId: "u1" });
    expect(await dir.lookupLogin("Sam@corin.test")).toEqual({ email: "sam@corin.test", userId: "u2" });
    expect(await dir.lookupLogin("nobody")).toBeNull();
    expect(await dir.lookupLogin("nobody@corin.test")).toEqual({ email: "nobody@corin.test", userId: null });
    expect(await dir.setUsername("u2", "pat.lee")).toEqual({ ok: false, reason: "taken" });
    expect(await dir.setUsername("u2", "sam")).toEqual({ ok: true });
    expect(await dir.usernameOf("u2")).toEqual({ supported: true, username: "sam" });
    expect(await dir.lookupLogin("sam")).toEqual({ email: "sam@corin.test", userId: "u2" });
    // Choosing your own current username again is fine.
    expect(await dir.setUsername("u1", "pat.lee")).toEqual({ ok: true });
  });

  it("can stand in for a database without the username migration", async () => {
    const dir = new MemoryDirectory({ usernames: false });
    dir.set(profile("u1", "pat@corin.test"), ["broker"], "pat.lee");
    expect(await dir.lookupLogin("pat.lee")).toBeNull();
    expect(await dir.lookupLogin("pat@corin.test")).toEqual({ email: "pat@corin.test", userId: null });
    expect(await dir.usernameOf("u1")).toEqual({ supported: false, username: null });
    expect(await dir.setUsername("u1", "pat")).toEqual({ ok: false, reason: "unsupported" });
  });
});
