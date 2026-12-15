// Staff usernames (pure). A username is an optional, lower-case alias for the
// sign-in email: 3 to 32 characters of a-z, 0-9, dot, dash and underscore,
// starting with a letter or number. The database enforces the same pattern
// (supabase/migrations/20261105170000_int_profile_usernames.sql).

import { z } from "zod";

export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,31}$/;

export const USERNAME_RULES = "3 to 32 characters: lower-case letters, numbers, dots, dashes or underscores, starting with a letter or number.";

export function normalizeUsername(input: string): string {
  return input.trim().toLowerCase();
}

export function isValidUsername(username: string): boolean {
  return USERNAME_PATTERN.test(username);
}

const emailSchema = z.email().max(200);

export type LoginIdentifier = { kind: "email"; email: string } | { kind: "username"; username: string };

/**
 * What someone typed into "Username or email". Anything with an "@" is an
 * email; anything else is a username. Null when it can be neither (the sign-in
 * form answers that exactly like a wrong password).
 */
export function parseLoginIdentifier(input: string): LoginIdentifier | null {
  const value = input.trim().toLowerCase();
  if (!value || value.length > 200) return null;
  if (value.includes("@")) return emailSchema.safeParse(value).success ? { kind: "email", email: value } : null;
  return USERNAME_PATTERN.test(value) ? { kind: "username", username: value } : null;
}
