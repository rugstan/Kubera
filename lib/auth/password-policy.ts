// Staff password rules (pure: no I/O, safe in client and server code). The
// server enforces them before a password reaches the identity provider; the
// settings page shows PASSWORD_HINTS under the field.
//
//   * 12 to 72 bytes of UTF-8. 72 is bcrypt's limit: GoTrue hashes with
//     bcrypt, which ignores everything after the 72nd byte.
//   * Not a single character repeated.
//   * Not on the small common-password list below, including the usual
//     "common word plus digits or symbols" variants (Password2026!).
//   * Does not contain the username or the part of the email before the @
//     (case-insensitive).
//
// Length is the main defence; TOTP is still required for every staff sign-in.

export const PASSWORD_MIN_BYTES = 12;
export const PASSWORD_MAX_BYTES = 72;

export type PasswordProblem = "too_short" | "too_long" | "repeated" | "common" | "contains_username" | "contains_email";

export const PASSWORD_PROBLEM_MESSAGES: Record<PasswordProblem, string> = {
  too_short: "Use at least 12 characters.",
  too_long: "Use 72 characters or fewer. Accented letters and emoji count as two to four.",
  repeated: "Use more than one character. A single character repeated is easy to guess.",
  common: "That password is on a list of common passwords. Try three or four unrelated words.",
  contains_username: "Leave your username out of your password.",
  contains_email: "Leave the part of your email address before the @ out of your password.",
};

/** Shown under the password field. */
export const PASSWORD_HINTS = [
  "12 to 72 characters. Accented letters and emoji count as two to four.",
  "Not a common password, and not one character repeated.",
  "Not your username or the part of your email before the @.",
] as const;

export type PasswordCheck = { ok: true } | { ok: false; problems: PasswordProblem[]; messages: string[] };

/** Common passwords of 12 or more characters, lower-cased (shorter ones fail the length rule anyway). */
const COMMON_PASSWORDS: ReadonlySet<string> = new Set([
  "123456789012",
  "1234567890123",
  "12345678901234",
  "123456789123",
  "1234567891011",
  "123123123123",
  "121212121212",
  "111111111111",
  "000000000000",
  "112233445566",
  "098765432109",
  "987654321098",
  "147258369147",
  "123456123456",
  "1q2w3e4r5t6y",
  "1q2w3e4r5t6y7u",
  "q1w2e3r4t5y6",
  "1qaz2wsx3edc",
  "1qaz2wsx3edc4rfv",
  "zaq12wsxcde3",
  "zaq1zaq1zaq1",
  "qazwsxedcrfv",
  "qwertyuiopasdfgh",
  "qwertyuiop123",
  "qwerty123456",
  "qwertyqwerty",
  "asdfghjkl123",
  "asdfasdfasdf",
  "zxcvbnm12345",
  "abcdefghijkl",
  "abcd1234abcd",
  "abc123abc123",
  "aaaaaa111111",
  "password1234",
  "password12345",
  "password123456",
  "passwordpassword",
  "password!123",
  "mypassword123",
  "newpassword123",
  "changeme1234",
  "letmein12345",
  "welcome12345",
  "welcome123456",
  "iloveyou1234",
  "iloveyouiloveyou",
  "trustno1trustno1",
  "administrator",
  "administrator1",
  "admin1234567",
  "adminadmin123",
  "superadmin123",
  "correcthorsebatterystaple",
  "correct horse battery staple",
  "thequickbrownfox",
  "the quick brown fox",
  "onetwothreefour",
  "loveyouforever",
  "letmeinletmein",
  "monkey123456",
  "dragon123456",
  "football1234",
  "baseball1234",
  "basketball12",
  "sunshine1234",
  "princess1234",
  "starwars1234",
  "superman1234",
  "batman123456",
  "whatever1234",
  "shadow123456",
  "master123456",
  "michael12345",
  "jennifer1234",
  "computer1234",
  "internet1234",
  "corincommercial",
  "corin commercial",
  "kuberaloans123",
  // The demo accounts' password (lib/auth/demo.ts), shown on the fake-auth sign-in page.
  "harbor-lantern-demo-2026",
]);

/**
 * Words that make a password common once digits and symbols are stripped from
 * both ends (Password2026!, !!qwerty!!, Welcome123). Compared after undoing
 * the usual letter swaps (p@ssw0rd).
 */
const COMMON_WORDS: ReadonlySet<string> = new Set([
  "password",
  "passwords",
  "mypassword",
  "newpassword",
  "qwerty",
  "qwertyuiop",
  "asdfgh",
  "asdfghjkl",
  "zxcvbnm",
  "qazwsx",
  "abc",
  "abcdef",
  "abcdefgh",
  "letmein",
  "welcome",
  "iloveyou",
  "admin",
  "administrator",
  "changeme",
  "default",
  "secret",
  "login",
  "master",
  "monkey",
  "dragon",
  "football",
  "baseball",
  "basketball",
  "soccer",
  "hockey",
  "sunshine",
  "princess",
  "superman",
  "batman",
  "starwars",
  "shadow",
  "michael",
  "jennifer",
  "computer",
  "internet",
  "whatever",
  "trustno",
  "summer",
  "winter",
  "spring",
  "autumn",
  "january",
  "february",
  "march",
  "april",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
  "corin",
  "corincommercial",
  "commercial",
  "kubera",
  "kuberaloans",
  "broker",
  "mortgage",
  "realestate",
  "california",
]);

const LEET: Record<string, string> = { "@": "a", "4": "a", "0": "o", "3": "e", $: "s", "5": "s", "1": "i", "!": "i", "7": "t" };

export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

function isCommon(password: string): boolean {
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) return true;
  const core = lower.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
  if (!core) return false;
  if (COMMON_WORDS.has(core)) return true;
  const plain = [...core].map((c) => LEET[c] ?? c).join("");
  return COMMON_WORDS.has(plain);
}

/**
 * Checks a new password. `username` and `email` are the account's own, so the
 * password cannot simply repeat them. The email rule only applies when the
 * part before the @ has 3 or more characters (one or two letters would rule
 * out most passwords).
 */
export function checkPassword(password: string, account: { username?: string | null; email?: string | null } = {}): PasswordCheck {
  const problems: PasswordProblem[] = [];
  const bytes = utf8Bytes(password);
  if (bytes < PASSWORD_MIN_BYTES) problems.push("too_short");
  if (bytes > PASSWORD_MAX_BYTES) problems.push("too_long");
  if (password.length > 0 && new Set(password).size === 1) problems.push("repeated");
  else if (password.length > 0 && isCommon(password)) problems.push("common");
  const lower = password.toLowerCase();
  const username = account.username?.trim().toLowerCase();
  if (username && lower.includes(username)) problems.push("contains_username");
  const local = account.email?.split("@")[0]?.trim().toLowerCase();
  if (local && local.length >= 3 && local !== username && lower.includes(local)) problems.push("contains_email");
  return problems.length === 0 ? { ok: true } : { ok: false, problems, messages: problems.map((p) => PASSWORD_PROBLEM_MESSAGES[p]) };
}
