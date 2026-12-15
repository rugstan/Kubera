import { describe, expect, it } from "vitest";
import { isValidUsername, normalizeUsername, parseLoginIdentifier } from "./username";

describe("usernames", () => {
  it.each(["pat", "pat.lee", "pat_lee-2", "0day", "a".repeat(32), "demo.broker"])("accepts %s", (u) => {
    expect(isValidUsername(u)).toBe(true);
  });

  it.each(["pa", "a".repeat(33), ".pat", "-pat", "_pat", "Pat", "pat lee", "pat@corin", "pät", ""])("refuses %j", (u) => {
    expect(isValidUsername(u)).toBe(false);
  });

  it("normalizes to trimmed lower case", () => {
    expect(normalizeUsername("  Pat.Lee ")).toBe("pat.lee");
  });
});

describe("parseLoginIdentifier", () => {
  it("reads anything with an @ as an email", () => {
    expect(parseLoginIdentifier(" Pat@Corin.test ")).toEqual({ kind: "email", email: "pat@corin.test" });
    expect(parseLoginIdentifier("pat@")).toBeNull();
    expect(parseLoginIdentifier("@corin.test")).toBeNull();
  });

  it("reads anything else as a username", () => {
    expect(parseLoginIdentifier("Demo.Broker")).toEqual({ kind: "username", username: "demo.broker" });
    expect(parseLoginIdentifier("no spaces allowed")).toBeNull();
    expect(parseLoginIdentifier("")).toBeNull();
    expect(parseLoginIdentifier("   ")).toBeNull();
    expect(parseLoginIdentifier(`${"a".repeat(196)}@x.co`)).toBeNull();
  });
});
