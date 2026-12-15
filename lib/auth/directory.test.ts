import type { SupabaseClient } from "@supabase/supabase-js";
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
function fakeDb(results: { select?: Result[]; update?: Result[] }) {
  const calls: { op: string; args: unknown[] }[] = [];
  const db = {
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
  it("returns an email as typed (lower-cased) without a lookup", async () => {
    const { db, calls } = fakeDb({});
    expect(await supabaseDirectory(db).emailForLogin(" Pat@Corin.TEST ")).toBe("pat@corin.test");
    expect(calls).toEqual([]);
  });

  it("looks a username up in profiles", async () => {
    const { db, calls } = fakeDb({ select: [{ data: { email: "pat@corin.test" }, error: null }, { data: null, error: null }] });
    const dir = supabaseDirectory(db);
    expect(await dir.emailForLogin("Pat.Lee")).toBe("pat@corin.test");
    expect(calls).toEqual([
      { op: "from", args: ["profiles"] },
      { op: "select", args: ["email"] },
      { op: "eq", args: ["username", "pat.lee"] },
    ]);
    expect(await dir.emailForLogin("nobody")).toBeNull();
  });

  it("never queries for input that is neither an email nor a valid username", async () => {
    const { db, calls } = fakeDb({});
    const dir = supabaseDirectory(db);
    for (const input of ["", "pa", "pat lee", "pat@", "x'; drop table profiles; --"]) expect(await dir.emailForLogin(input), input).toBeNull();
    expect(calls).toEqual([]);
  });

  it("treats a missing username column (migration not applied yet) as not found, with one warning", async () => {
    const { db } = fakeDb({ select: [{ data: null, error: MISSING_READ }, { data: null, error: MISSING_READ }, { data: null, error: MISSING_READ }], update: [{ error: MISSING_WRITE }] });
    const dir = supabaseDirectory(db);
    expect(await dir.emailForLogin("pat.lee")).toBeNull();
    expect(await dir.emailForLogin("pat.lee")).toBeNull();
    expect(await dir.usernameOf("u1")).toEqual({ supported: false, username: null });
    expect(await dir.setUsername("u1", "pat.lee")).toEqual({ ok: false, reason: "unsupported" });
    // Email sign-in needs no lookup at all.
    expect(await dir.emailForLogin("pat@corin.test")).toBe("pat@corin.test");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("20261105170000_int_profile_usernames.sql");
  });

  it("fails loudly on other database errors", async () => {
    const { db } = fakeDb({ select: [{ data: null, error: { code: "57P01", message: "terminating connection" } }] });
    await expect(supabaseDirectory(db).emailForLogin("pat.lee")).rejects.toThrow(/username lookup failed/);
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
    expect(await dir.emailForLogin("PAT.LEE")).toBe("pat@corin.test");
    expect(await dir.emailForLogin("sam@corin.test")).toBe("sam@corin.test");
    expect(await dir.emailForLogin("nobody")).toBeNull();
    expect(await dir.setUsername("u2", "pat.lee")).toEqual({ ok: false, reason: "taken" });
    expect(await dir.setUsername("u2", "sam")).toEqual({ ok: true });
    expect(await dir.usernameOf("u2")).toEqual({ supported: true, username: "sam" });
    expect(await dir.emailForLogin("sam")).toBe("sam@corin.test");
    // Choosing your own current username again is fine.
    expect(await dir.setUsername("u1", "pat.lee")).toEqual({ ok: true });
  });

  it("can stand in for a database without the username migration", async () => {
    const dir = new MemoryDirectory({ usernames: false });
    dir.set(profile("u1", "pat@corin.test"), ["broker"], "pat.lee");
    expect(await dir.emailForLogin("pat.lee")).toBeNull();
    expect(await dir.emailForLogin("pat@corin.test")).toBe("pat@corin.test");
    expect(await dir.usernameOf("u1")).toEqual({ supported: false, username: null });
    expect(await dir.setUsername("u1", "pat")).toEqual({ ok: false, reason: "unsupported" });
  });
});
