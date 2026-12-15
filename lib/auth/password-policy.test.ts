import { describe, expect, it } from "vitest";
import { DEMO_PASSWORD } from "./demo";
import { PASSWORD_HINTS, PASSWORD_MAX_BYTES, PASSWORD_MIN_BYTES, PASSWORD_PROBLEM_MESSAGES, checkPassword, utf8Bytes } from "./password-policy";

const problems = (password: string, account?: Parameters<typeof checkPassword>[1]) => {
  const r = checkPassword(password, account);
  return r.ok ? [] : r.problems;
};

describe("checkPassword", () => {
  it("accepts long, unusual passwords", () => {
    expect(checkPassword("harbor lantern okra 1987")).toEqual({ ok: true });
    expect(checkPassword("Tidepool-Ledger-Quince")).toEqual({ ok: true });
    expect(checkPassword("x".repeat(11) + "y")).toEqual({ ok: true });
  });

  it("counts UTF-8 bytes: 12 to 72 (bcrypt's limit)", () => {
    expect(utf8Bytes("é")).toBe(2);
    expect(utf8Bytes("🙂")).toBe(4);
    expect(problems("short-pw-11")).toEqual(["too_short"]);
    expect(problems("a".repeat(5) + "b".repeat(6) + "c")).toEqual([]);
    expect(problems("plum-otter-q".padEnd(PASSWORD_MAX_BYTES, "z"))).toEqual([]);
    expect(problems("plum-otter-q".padEnd(PASSWORD_MAX_BYTES + 1, "z"))).toEqual(["too_long"]);
    // 18 emoji are 72 bytes; one more is over.
    expect(problems("🙂🍋".repeat(9))).toEqual([]);
    expect(problems("🙂🍋".repeat(9) + "🙂")).toEqual(["too_long"]);
    // Six two-byte letters reach the 12-byte minimum.
    expect(problems("éàüöçñ")).toEqual([]);
    expect(PASSWORD_MIN_BYTES).toBe(12);
  });

  it("refuses one character repeated", () => {
    expect(problems("aaaaaaaaaaaaaa")).toEqual(["repeated"]);
    expect(problems("            ")).toEqual(["repeated"]);
    expect(problems("🙂🙂🙂🙂")).toEqual(["repeated"]);
  });

  it("refuses the public demo password, so nobody can choose it for a real account", () => {
    expect(problems(DEMO_PASSWORD)).toEqual(["common"]);
    expect(problems(DEMO_PASSWORD.toUpperCase())).toEqual(["common"]);
  });

  it("refuses common passwords and common words dressed up with digits, symbols or letter swaps", () => {
    for (const pw of ["password1234", "PASSWORD1234", "123456789012", "qwerty123456", "Password2026!", "!!Welcome2026!!", "P@ssw0rd2026", "iloveyou2026", "CorinCommercial", "correct horse battery staple", "Letmein!!!!!"]) {
      expect(problems(pw), pw).toEqual(["common"]);
    }
    // A common word inside a longer phrase is fine.
    expect(problems("password-for-the-harbor-inn")).toEqual([]);
    expect(problems("summer in sonoma 2026")).toEqual([]);
  });

  it("refuses passwords that contain the username or the email's first part, in any case", () => {
    expect(problems("my pat.lee secret phrase", { username: "pat.lee" })).toEqual(["contains_username"]);
    expect(problems("My PAT.LEE Secret Phrase", { username: "pat.lee", email: "someone@corin.test" })).toEqual(["contains_username"]);
    expect(problems("quiet-broker-harbor", { email: "Broker@corin.test" })).toEqual(["contains_email"]);
    // Username and email part are the same: reported once.
    expect(problems("quiet-broker-harbor", { username: "broker", email: "broker@corin.test" })).toEqual(["contains_username"]);
    // One- or two-letter email parts would rule out most passwords, so they are not checked.
    expect(problems("jade otter lamp", { email: "jo@corin.test" })).toEqual([]);
    expect(problems("jade otter lamp", { username: null, email: null })).toEqual([]);
  });

  it("reports every problem with a plain-English message", () => {
    const r = checkPassword("pat.lee!", { username: "pat.lee" });
    expect(r).toEqual({ ok: false, problems: ["too_short", "contains_username"], messages: [PASSWORD_PROBLEM_MESSAGES.too_short, PASSWORD_PROBLEM_MESSAGES.contains_username] });
    expect(problems("Broker", { username: "broker" })).toEqual(["too_short", "common", "contains_username"]);
    for (const m of [...Object.values(PASSWORD_PROBLEM_MESSAGES), ...PASSWORD_HINTS]) expect(m).toMatch(/^[A-Z0-9].*\.$/);
    expect(checkPassword("")).toEqual({ ok: false, problems: ["too_short"], messages: [PASSWORD_PROBLEM_MESSAGES.too_short] });
  });
});
