// Applies every migration to PGlite (with Supabase's default grants) and checks
// profiles.username: the format check, uniqueness, who can read it, that
// only the server (service role) can set it, and the server-only sign-in
// lookup function. The migration is additive and
// safe to apply twice, since the owner applies it by hand.
import { readFileSync } from "node:fs";
import path from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, applyMigrations, createStubbedDb, custodyViolations, listMigrations } from "../../scripts/test-migrations.ts";
import { USERNAME_PATTERN } from "./username";

const FILE = "20261105170000_int_profile_usernames.sql";

const IDS = {
  broker: "00000000-0000-4000-8000-0000000000b1",
  analyst: "00000000-0000-4000-8000-0000000000a1",
  admin: "00000000-0000-4000-8000-0000000000ad",
  borrower: "00000000-0000-4000-8000-0000000000c1",
};

let db: PGlite;

const rows = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const usernameOf = async (id: string) => (await rows<{ u: string | null }>(`select username as u from public.profiles where id = $1`, [id]))[0]?.u;

async function as<T>(who: keyof typeof IDS | "service_role" | "anon", aal: "aal1" | "aal2", fn: () => Promise<T>): Promise<T> {
  const role = who === "service_role" || who === "anon" ? who : "authenticated";
  const claims = role === "authenticated" ? { sub: IDS[who as keyof typeof IDS], role, aal } : { role };
  await db.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify(claims)]);
  await db.exec(`set role ${role}`);
  try {
    return await fn();
  } finally {
    await db.exec("reset role");
    await db.query(`select set_config('request.jwt.claims', '', false)`);
  }
}

beforeAll(async () => {
  db = await createStubbedDb();
  // Supabase grants the API roles full privileges on new public tables by default.
  await db.exec(`alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
                 alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`);
  await applyMigrations(db, listMigrations());
  for (const [name, id] of Object.entries(IDS)) await db.query(`insert into auth.users (id, email) values ($1, $2)`, [id, `${name}@corin.test`]);
  await db.exec(`insert into public.user_roles (user_id, role) values
    ('${IDS.broker}', 'broker'), ('${IDS.analyst}', 'analyst'), ('${IDS.admin}', 'admin'), ('${IDS.borrower}', 'borrower');`);
}, 60_000);

afterAll(async () => {
  await db?.close();
});

describe("profiles.username migration", () => {
  it("adds an optional column, so existing profiles keep working", async () => {
    expect(await usernameOf(IDS.broker)).toBeNull();
    const cols = await rows<{ is_nullable: string; data_type: string }>(
      `select is_nullable, data_type from information_schema.columns where table_schema = 'public' and table_name = 'profiles' and column_name = 'username'`,
    );
    expect(cols).toEqual([{ is_nullable: "YES", data_type: "text" }]);
  });

  it("stores only lower-case usernames of the allowed shape, the same pattern the app checks", async () => {
    for (const ok of ["pat", "pat.lee", "pat_lee-2", "0day", "a".repeat(32)]) {
      expect(USERNAME_PATTERN.test(ok)).toBe(true);
      await db.query(`update public.profiles set username = $1 where id = $2`, [ok, IDS.broker]);
    }
    for (const bad of ["pa", "a".repeat(33), ".pat", "-pat", "Pat", "pat lee", "pat@corin.test", "pät", ""]) {
      expect(USERNAME_PATTERN.test(bad), bad).toBe(false);
      await expect(db.query(`update public.profiles set username = $1 where id = $2`, [bad, IDS.broker]), bad).rejects.toThrow(/profiles_username_format/);
    }
    await db.query(`update public.profiles set username = null where id = $1`, [IDS.broker]);
  });

  it("keeps usernames unique", async () => {
    await db.query(`update public.profiles set username = 'demo.broker' where id = $1`, [IDS.broker]);
    await expect(db.query(`update public.profiles set username = 'demo.broker' where id = $1`, [IDS.analyst])).rejects.toThrow(/profiles_username_idx/);
    // Profiles without a username do not collide.
    await db.query(`update public.profiles set username = null where id = $1`, [IDS.analyst]);
    expect(await usernameOf(IDS.analyst)).toBeNull();
    expect(await usernameOf(IDS.admin)).toBeNull();
  });

  it("lets staff with MFA read usernames, and everyone else only their own row", async () => {
    expect(await as("analyst", "aal2", () => rows<{ username: string | null }>(`select username from public.profiles where id = $1`, [IDS.broker]))).toEqual([{ username: "demo.broker" }]);
    expect(await as("analyst", "aal1", () => rows(`select username from public.profiles where id = $1`, [IDS.broker]))).toEqual([]);
    expect(await as("borrower", "aal1", () => rows(`select username from public.profiles where id = $1`, [IDS.broker]))).toEqual([]);
    // Their own row, without MFA too.
    expect(await as("broker", "aal1", () => rows(`select username from public.profiles where id = $1`, [IDS.broker]))).toEqual([{ username: "demo.broker" }]);
    expect(await as("borrower", "aal1", () => rows(`select id, username from public.profiles`))).toEqual([{ id: IDS.borrower, username: null }]);
  });

  it("refuses anonymous reads of profiles, usernames included", async () => {
    await expect(as("anon", "aal1", () => rows(`select username from public.profiles`))).rejects.toThrow(/permission denied/);
  });

  it("refuses username writes made with a user's own token, for their own row or anyone else's, even an admin's", async () => {
    for (const [who, target] of [
      ["analyst", IDS.analyst],
      ["analyst", IDS.broker],
      ["broker", IDS.broker],
      ["admin", IDS.broker],
      ["borrower", IDS.borrower],
    ] as const) {
      await expect(as(who, "aal2", () => db.query(`update public.profiles set username = 'hijacked' where id = $1`, [target])), `${who} → ${target}`).rejects.toThrow(/permission denied/);
    }
    expect(await usernameOf(IDS.broker)).toBe("demo.broker");
    // The self-service columns still work for the person themselves.
    await as("analyst", "aal2", () => db.query(`update public.profiles set full_name = 'Alex Analyst' where id = $1`, [IDS.analyst]));
    expect((await rows<{ n: string }>(`select full_name as n from public.profiles where id = $1`, [IDS.analyst]))[0]?.n).toBe("Alex Analyst");
  });

  it("lets the server (service role) set a username", async () => {
    await as("service_role", "aal1", () => db.query(`update public.profiles set username = 'alex' where id = $1`, [IDS.analyst]));
    expect(await usernameOf(IDS.analyst)).toBe("alex");
    expect(await as("service_role", "aal1", () => rows<{ email: string }>(`select email from public.profiles where username = 'alex'`))).toEqual([{ email: "analyst@corin.test" }]);
  });

  it("staff_login_lookup finds the sign-in email for a username or an email, in any case", async () => {
    const lookup = (identifier: string) =>
      as("service_role", "aal1", () => rows<{ user_id: string; email: string }>(`select user_id, email from public.staff_login_lookup($1)`, [identifier]));
    expect(await lookup("demo.broker")).toEqual([{ user_id: IDS.broker, email: "broker@corin.test" }]);
    expect(await lookup("  Demo.Broker ")).toEqual([{ user_id: IDS.broker, email: "broker@corin.test" }]);
    expect(await lookup("Broker@Corin.TEST")).toEqual([{ user_id: IDS.broker, email: "broker@corin.test" }]);
    expect(await lookup("nobody")).toEqual([]);
    expect(await lookup("nobody@corin.test")).toEqual([]);
    // A username is never matched as an email, nor an email as a username.
    expect(await lookup("broker")).toEqual([]);
  });

  it("staff_login_lookup is for the server only, with a pinned search_path", async () => {
    for (const who of ["anon", "borrower", "analyst"] as const) {
      await expect(as(who, "aal2", () => rows(`select * from public.staff_login_lookup('demo.broker')`)), who).rejects.toThrow(/permission denied/);
    }
    const [fn] = await rows<{ config: string[] | null; definer: boolean }>(
      `select proconfig as config, prosecdef as definer from pg_proc where proname = 'staff_login_lookup' and pronamespace = 'public'::regnamespace`,
    );
    expect(fn?.config).toEqual(["search_path=\"\""]);
    expect(fn?.definer).toBe(false);
  });

  it("applies cleanly a second time and adds no funds or draw columns", async () => {
    await db.exec(readFileSync(path.join(MIGRATIONS_DIR, FILE), "utf8"));
    expect(await usernameOf(IDS.analyst)).toBe("alex");
    expect(await custodyViolations(db)).toEqual([]);
  });
});
