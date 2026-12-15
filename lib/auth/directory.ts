// Profiles and role grants. Supabase implementation reads with the service
// role (server only); the in-memory one backs tests and fake-auth mode.
//
// Usernames (profiles.username) and the sign-in lookup function
// (staff_login_lookup) arrive with an additive migration that the owner
// applies by hand, possibly after the deploy. Until it is applied: username
// lookups find no one (with one warning in the log), choosing a username says
// it is not available yet, and email + password sign-in works as normal.
// Profile loads never select the column.

import type { SupabaseClient } from "@supabase/supabase-js";
import { isRole, type DreLicenseType, type Profile, type Role } from "./types";
import { isValidUsername, parseLoginIdentifier } from "./username";

/** A person's username, and whether this deployment has usernames yet (the migration is applied). */
export type UsernameLookup = { supported: boolean; username: string | null };

export type SetUsernameResult = { ok: true } | { ok: false; reason: "taken" | "invalid" | "unsupported" };

/**
 * The account to try for what someone typed as "username or email". `userId`
 * is null for an email that matched no profile: it is still tried with the
 * identity provider, but counts as an unknown account (nothing about it is
 * recorded).
 */
export type LoginAccount = { email: string; userId: string | null };

export interface Directory {
  load(userId: string): Promise<{ profile: Profile | null; roles: Role[] }>;
  recordSignIn(userId: string, at: Date): Promise<void>;
  /** Profiles for display (deal owners, approvers). Unknown ids are omitted. */
  profiles(ids: string[]): Promise<Map<string, Profile>>;
  /**
   * The account for what someone typed as "username or email": input with an
   * "@" is an email, anything else a username, matched in any case. Null for
   * a username that matches no one and for input that can be neither.
   */
  lookupLogin(identifier: string): Promise<LoginAccount | null>;
  usernameOf(userId: string): Promise<UsernameLookup>;
  /** Sets the person's username (already normalized to lower case). */
  setUsername(userId: string, username: string): Promise<SetUsernameResult>;
}

type ProfileRow = {
  id: string;
  email: string;
  full_name: string | null;
  title: string | null;
  active: boolean;
  dre_license_number: string | null;
  dre_license_type: string | null;
  dre_license_expires_on: string | null;
  dre_license_verified_at: string | null;
  phone?: string | null;
};

const PROFILE_COLUMNS = "id, email, full_name, title, active, dre_license_number, dre_license_type, dre_license_expires_on, dre_license_verified_at, phone";

export function profileFromRow(r: ProfileRow): Profile {
  const type = r.dre_license_type;
  return {
    id: r.id,
    email: r.email,
    fullName: r.full_name,
    title: r.title,
    active: r.active,
    dreLicenseNumber: r.dre_license_number,
    dreLicenseType: type === "broker" || type === "salesperson" || type === "broker_officer" ? (type as DreLicenseType) : null,
    dreLicenseExpiresOn: r.dre_license_expires_on,
    dreLicenseVerifiedAt: r.dre_license_verified_at,
    phone: r.phone ?? null,
  };
}

type DbError = { code?: string; message?: string } | null | undefined;

/** PostgREST's answers for a column that does not exist: 42703 on reads and filters, PGRST204 on writes. */
export function isMissingUsernameColumn(err: DbError): boolean {
  if (!err) return false;
  if (err.code === "42703" || err.code === "PGRST204") return /username/.test(err.message ?? "") || !err.message;
  return /username/.test(err.message ?? "") && /does not exist|schema cache/.test(err.message ?? "");
}

/** PostgREST's answer for a function that does not exist (PGRST202), or Postgres's own (42883). */
function isMissingLoginLookup(err: DbError): boolean {
  if (!err) return false;
  return (err.code === "PGRST202" || err.code === "42883") && /staff_login_lookup/.test(err.message ?? "");
}

let warnedMissingUsername = false;

function warnMissingUsername(): void {
  if (warnedMissingUsername) return;
  warnedMissingUsername = true;
  console.warn(
    "[auth] profiles.username or staff_login_lookup does not exist yet. Username sign-in is off until the migration 20261105170000_int_profile_usernames.sql is applied; email + password sign-in works.",
  );
}

/** Test hook: lets the next missing-column read warn again. */
export function resetUsernameWarning(): void {
  warnedMissingUsername = false;
}

export function supabaseDirectory(db: SupabaseClient): Directory {
  return {
    async load(userId) {
      const [p, r] = await Promise.all([
        db.from("profiles").select(PROFILE_COLUMNS).eq("id", userId).maybeSingle<ProfileRow>(),
        db.from("user_roles").select("role").eq("user_id", userId),
      ]);
      if (p.error) throw new Error(`profiles lookup failed: ${p.error.message}`);
      if (r.error) throw new Error(`user_roles lookup failed: ${r.error.message}`);
      const roles = ((r.data ?? []) as { role: unknown }[]).map((x) => x.role).filter(isRole);
      return { profile: p.data ? profileFromRow(p.data) : null, roles };
    },
    async recordSignIn(userId, at) {
      const { error } = await db.from("profiles").update({ last_sign_in_at: at.toISOString() }).eq("id", userId);
      if (error) console.error("[auth] could not record sign-in time:", error.message);
    },
    async profiles(ids) {
      const unique = [...new Set(ids)].filter(Boolean);
      const out = new Map<string, Profile>();
      if (unique.length === 0) return out;
      const { data, error } = await db.from("profiles").select(PROFILE_COLUMNS).in("id", unique);
      if (error) throw new Error(`profiles lookup failed: ${error.message}`);
      for (const row of (data ?? []) as ProfileRow[]) out.set(row.id, profileFromRow(row));
      return out;
    },
    async lookupLogin(identifier) {
      const parsed = parseLoginIdentifier(identifier);
      if (!parsed) return null;
      const typed = parsed.kind === "email" ? parsed.email : parsed.username;
      // An RPC, so what was typed goes in a POST body and never in a URL.
      const { data, error } = await db.rpc("staff_login_lookup", { p_identifier: typed });
      if (error) {
        if (isMissingLoginLookup(error) || isMissingUsernameColumn(error)) {
          warnMissingUsername();
          return parsed.kind === "email" ? { email: parsed.email, userId: null } : null;
        }
        throw new Error(`profiles login lookup failed: ${error.message}`);
      }
      const row = (Array.isArray(data) ? data[0] : null) as { user_id?: unknown; email?: unknown } | null | undefined;
      if (row && typeof row.user_id === "string" && typeof row.email === "string") return { email: row.email, userId: row.user_id };
      return parsed.kind === "email" ? { email: parsed.email, userId: null } : null;
    },
    async usernameOf(userId) {
      const { data, error } = await db.from("profiles").select("username").eq("id", userId).maybeSingle<{ username: string | null }>();
      if (error) {
        if (isMissingUsernameColumn(error)) {
          warnMissingUsername();
          return { supported: false, username: null };
        }
        throw new Error(`profiles username lookup failed: ${error.message}`);
      }
      return { supported: true, username: data?.username ?? null };
    },
    async setUsername(userId, username) {
      if (!isValidUsername(username)) return { ok: false, reason: "invalid" };
      const { error } = await db.from("profiles").update({ username }).eq("id", userId);
      if (!error) return { ok: true };
      if (isMissingUsernameColumn(error)) {
        warnMissingUsername();
        return { ok: false, reason: "unsupported" };
      }
      if (error.code === "23505") return { ok: false, reason: "taken" };
      if (error.code === "23514") return { ok: false, reason: "invalid" };
      throw new Error(`profiles username update failed: ${error.message}`);
    },
  };
}

export class MemoryDirectory implements Directory {
  readonly signIns: { userId: string; at: Date }[] = [];
  private readonly entries = new Map<string, { profile: Profile; roles: Role[] }>();
  private readonly usernames = new Map<string, string>();
  /** false behaves like a database without the username migration. */
  private readonly supportsUsernames: boolean;

  constructor(opts: { usernames?: boolean } = {}) {
    this.supportsUsernames = opts.usernames ?? true;
  }

  set(profile: Profile, roles: Role[], username?: string): void {
    this.entries.set(profile.id, { profile, roles });
    if (username !== undefined) this.usernames.set(profile.id, username);
  }

  async load(userId: string) {
    const e = this.entries.get(userId);
    return e ? { profile: { ...e.profile }, roles: [...e.roles] } : { profile: null, roles: [] };
  }

  async recordSignIn(userId: string, at: Date) {
    this.signIns.push({ userId, at });
  }

  async profiles(ids: string[]) {
    const out = new Map<string, Profile>();
    for (const id of ids) {
      const e = this.entries.get(id);
      if (e) out.set(id, { ...e.profile });
    }
    return out;
  }

  async lookupLogin(identifier: string): Promise<LoginAccount | null> {
    const parsed = parseLoginIdentifier(identifier);
    if (!parsed) return null;
    if (parsed.kind === "email") {
      if (!this.supportsUsernames) return { email: parsed.email, userId: null };
      for (const [id, e] of this.entries) if (e.profile.email.toLowerCase() === parsed.email) return { email: e.profile.email, userId: id };
      return { email: parsed.email, userId: null };
    }
    if (!this.supportsUsernames) return null;
    for (const [id, username] of this.usernames) {
      const profile = this.entries.get(id)?.profile;
      if (username === parsed.username && profile) return { email: profile.email, userId: id };
    }
    return null;
  }

  async usernameOf(userId: string): Promise<UsernameLookup> {
    if (!this.supportsUsernames) return { supported: false, username: null };
    return { supported: true, username: this.usernames.get(userId) ?? null };
  }

  async setUsername(userId: string, username: string): Promise<SetUsernameResult> {
    if (!this.supportsUsernames) return { ok: false, reason: "unsupported" };
    if (!isValidUsername(username)) return { ok: false, reason: "invalid" };
    for (const [id, taken] of this.usernames) if (taken === username && id !== userId) return { ok: false, reason: "taken" };
    if (!this.entries.has(userId)) return { ok: false, reason: "invalid" };
    this.usernames.set(userId, username);
    return { ok: true };
  }
}
