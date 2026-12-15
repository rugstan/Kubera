// A session from the emailed code (passwordSetup) may only set a password and
// a username: lib/auth/dal.ts refuses it everywhere else unless a caller opts
// in with allowPasswordSetup. This fails if any code outside the security
// page's own actions opts in, so a new caller has to be a deliberate choice
// (add it here, with the reason, after review).
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const SOURCE_DIRS = ["app", "lib", "components", "workers", "scripts", "emails"];

const ALLOWED = [
  // The definition and its documentation.
  "lib/auth/dal.ts",
  // saveUsernameAction and savePasswordAction: the only things a password-setup session may do.
  "app/(staff)/settings/security/actions.ts",
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(e.name) && !/\.test\.(ts|tsx)$/.test(e.name)) out.push(full);
  }
  return out;
}

describe("allowPasswordSetup", () => {
  it("is used only by the security page's own actions", () => {
    const files = [...SOURCE_DIRS.flatMap((d) => sourceFiles(path.join(ROOT, d))), ...readdirSync(ROOT).filter((f) => /\.(ts|tsx|mjs)$/.test(f) && !/\.test\.ts$/.test(f)).map((f) => path.join(ROOT, f))];
    expect(files.length).toBeGreaterThan(100);
    const users = files
      .filter((f) => readFileSync(f, "utf8").includes("allowPasswordSetup"))
      .map((f) => path.relative(ROOT, f).split(path.sep).join("/"))
      .sort();
    expect(users).toEqual([...ALLOWED].sort());
  });
});
