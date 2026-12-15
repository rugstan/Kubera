import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { DEMO_PASSWORD, DEMO_RESET_EMAIL, DEMO_TOTP_SECRET } from "../lib/auth/demo";
import { totp } from "../lib/auth/totp";
import { seriousViolations } from "./forms-helpers";

// Staff sign-in (username or email + password, then TOTP), the password
// reset path (emailed code + TOTP, then the security page), pipeline,
// approvals and the document viewer against the fake identity provider and
// its in-memory demo data.
//
// The fake provider needs AUTH_PROVIDER=fake. If the suite's server already
// runs with it (AUTH_PROVIDER=fake npm run test:e2e), the tests use it;
// otherwise they start a second `next start` on the same build with the fake
// provider (port E2E_STAFF_PORT, default E2E_PORT + 1) and stop it afterwards.

test.describe.configure({ mode: "serial" });

const mainPort = Number(process.env.E2E_PORT ?? 3999);
const mainBase = `http://localhost:${mainPort}`;
let base = mainBase;
let server: ChildProcess | undefined;

async function isFake(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/login`);
    return (await res.text()).includes('data-auth-provider="fake"');
  } catch {
    return false;
  }
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  if (await isFake(mainBase)) return;
  const port = Number(process.env.E2E_STAFF_PORT ?? mainPort + 1);
  base = `http://localhost:${port}`;
  // Node runs the Next CLI directly so stopping it stops the server too.
  server = spawn(process.execPath, [path.join(process.cwd(), "node_modules/next/dist/bin/next"), "start", "-p", String(port)], {
    env: {
      ...process.env,
      AUTH_PROVIDER: "fake",
      NEXT_TELEMETRY_DISABLED: "1",
      NEXT_PUBLIC_DRE_CORPORATE_LICENSE: process.env.NEXT_PUBLIC_DRE_CORPORATE_LICENSE || "E2E-TEST-0000000",
      SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      SUPABASE_ANON_KEY: "",
      ALLOWED_ORIGINS: base,
    },
    stdio: "ignore",
  });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (await isFake(base)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`fake-auth server did not start on ${base}`);
});

test.afterAll(() => {
  server?.kill("SIGTERM");
});

async function signInWithPassword(page: Page, identifier: string, path = "/pipeline", password = DEMO_PASSWORD) {
  await page.goto(`${base}${path}`);
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.getByLabel("Username or email").fill(identifier);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function signInBroker(page: Page, path = "/pipeline", identifier = "broker@corin.test") {
  await signInWithPassword(page, identifier, path);
  await expect(page).toHaveURL(/\/mfa\?next=/);
  await page.getByLabel("Authenticator code").fill(totp(DEMO_TOTP_SECRET));
  await page.getByRole("button", { name: "Verify" }).click();
}

/** The emailed code from /login/reset (the fake provider shows it on the page). */
async function enterResetCode(page: Page, email: string) {
  await page.goto(`${base}/login/reset`);
  await page.getByLabel("Work email").fill(email);
  await page.getByRole("button", { name: "Email me a code" }).click();
  await expect(page).toHaveURL(/\/login\/verify$/);
  const code = (await page.getByTestId("fake-code").textContent())?.trim() ?? "";
  expect(code).toMatch(/^\d{6}$/);
  await page.getByLabel("6-digit code").fill(code);
  await page.getByRole("button", { name: "Continue" }).click();
}

const pageWidth = (page: Page) => page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));

/** The demo admin has the same enrolled TOTP secret as the demo broker. */
const signInAdmin = (page: Page, path = "/pipeline") => signInBroker(page, path, "admin@corin.test");

test("staff pages and files require sign-in", async ({ page, request }) => {
  await page.goto(`${base}/approvals`);
  await expect(page).toHaveURL(`${base}/login?next=%2Fapprovals`);
  const file = await request.get(`${base}/documents/30000000-0000-4000-8000-000000000001/file`, { maxRedirects: 0 });
  expect(file.status()).toBe(303);
  expect(file.headers()["location"]).toContain("/login?next=");
});

test("a wrong password, an unknown username and an unknown email all get the same answer", async ({ page }) => {
  await page.goto(`${base}/login`);
  const password = page.getByLabel("Password", { exact: true });
  for (const [identifier, attempt] of [
    ["broker@corin.test", "not-the-right-password-1"],
    ["no.such.user", DEMO_PASSWORD],
    ["nobody@example.com", DEMO_PASSWORD],
  ] as const) {
    await page.getByLabel("Username or email").fill(identifier);
    await password.fill(attempt);
    await page.getByRole("button", { name: "Sign in" }).click();
    // (Filtered: Next's route announcer is an alert too.)
    await expect(page.getByRole("alert").filter({ hasText: "That username or password is not right." })).toHaveText("That username or password is not right.");
    await expect(page).toHaveURL(`${base}/login`);
    // The username or email stays; the password is cleared, focused and never in the URL.
    await expect(page.getByLabel("Username or email")).toHaveValue(identifier);
    await expect(password).toHaveValue("");
    await expect(password).toBeFocused();
    expect(page.url()).not.toContain(attempt);
  }
  expect((await page.context().cookies()).map((c) => c.name)).not.toContain("cc_session");
});

test("the password field has a Show / Hide button", async ({ page }) => {
  await page.goto(`${base}/login`);
  const password = page.getByLabel("Password", { exact: true });
  await password.fill("secret words");
  await expect(password).toHaveAttribute("type", "password");
  await expect(password).toHaveAttribute("autocomplete", "current-password");
  await expect(page.getByLabel("Username or email")).toHaveAttribute("autocomplete", "username");
  await page.getByRole("button", { name: "Show password" }).click();
  await expect(password).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "Hide password" }).click();
  await expect(password).toHaveAttribute("type", "password");
  await expect(password).toHaveValue("secret words");
});

test("unknown emails get the same answer as real accounts on the reset page", async ({ page }) => {
  await page.goto(`${base}/login`);
  await page.getByRole("link", { name: "Set up or reset your password" }).click();
  await expect(page).toHaveURL(`${base}/login/reset`);
  await page.getByLabel("Work email").fill("nobody@example.com");
  await page.getByRole("button", { name: "Email me a code" }).click();
  await expect(page).toHaveURL(/\/login\/verify$/);
  await expect(page.getByText(/has an account, we sent a 6-digit code/)).toBeVisible();
  await expect(page.getByTestId("fake-code")).toHaveCount(0);
});

test("a broker signs in with their username, password and TOTP", async ({ page }) => {
  await signInBroker(page, "/approvals", "demo.broker");
  await expect(page).toHaveURL(`${base}/approvals`);
  await expect(page.getByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();
});

test("the emailed code resets a password: code, TOTP, then the security page and nothing else until a password is saved", async ({ page }) => {
  // Unique per run, so a reused server (which keeps the last run's password) still works.
  const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const username = `reset.e2e.${run}`.slice(0, 32);
  const newPassword = `violet ledger canyon ${run}`;

  await enterResetCode(page, DEMO_RESET_EMAIL);
  await expect(page).toHaveURL(/\/mfa\?next=/);
  await page.getByLabel("Authenticator code").fill(totp(DEMO_TOTP_SECRET));
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page).toHaveURL(`${base}/settings/security?setup=1#password`);
  await expect(page.getByRole("heading", { name: "Sign-in and security", level: 1 })).toBeVisible();
  await expect(page.getByText("Choose a password to finish.")).toBeVisible();
  await expect(page.getByLabel("New password")).toBeFocused();

  // The emailed code alone does not open staff pages.
  await page.goto(`${base}/pipeline`);
  await expect(page).toHaveURL(/\/settings\/security\?setup=1/);
  await expect(page.getByRole("table", { name: /Deal pipeline/ })).toHaveCount(0);
  // Hydrated: the password field takes focus on arrival (typing before that would race it).
  await expect(page.getByLabel("New password")).toBeFocused();

  await page.getByRole("textbox", { name: "Username", exact: true }).fill(username);
  await page.getByRole("button", { name: "Save username" }).click();
  await expect(page.getByText("Your username is saved.")).toBeVisible();

  // The policy is enforced on the server, in plain English.
  await page.getByLabel("New password").fill("password1234");
  await page.getByLabel("Authenticator code").fill(totp(DEMO_TOTP_SECRET));
  await page.getByRole("button", { name: "Save password" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Choose a different password" })).toContainText("on a list of common passwords");

  await page.getByLabel("New password").fill(newPassword);
  await page.getByLabel("Authenticator code").fill(totp(DEMO_TOTP_SECRET));
  await page.getByRole("button", { name: "Save password" }).click();
  await expect(page).toHaveURL(`${base}/settings/security?saved=password`);
  await expect(page.getByText(/Your password is saved/)).toBeVisible();

  // The rest of the staff site opens now.
  await page.goto(`${base}/pipeline`);
  await expect(page.getByRole("table", { name: /Deal pipeline/ })).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${base}/login?signed_out=1`);
  await signInWithPassword(page, username, "/pipeline", newPassword);
  await expect(page).toHaveURL(/\/mfa\?next=/);
  await page.getByLabel("Authenticator code").fill(totp(DEMO_TOTP_SECRET));
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page).toHaveURL(`${base}/pipeline`);
});

test("a broker signs in with email, password and TOTP, then works the pipeline", async ({ page }) => {
  await signInBroker(page);
  await expect(page).toHaveURL(`${base}/pipeline`);
  await expect(page.getByRole("heading", { name: "Pipeline", level: 1 })).toBeVisible();
  const table = page.getByRole("table", { name: /Deal pipeline/ });
  await expect(table.getByRole("link", { name: "Sunrise Senior Living (demo)" })).toBeVisible();
  // Lost deals are hidden until asked for.
  await expect(table.getByText("Cedar Court Refinance (demo)")).toHaveCount(0);

  await page.getByLabel("Search deals").fill("harbor");
  await expect(table.locator("tbody tr")).toHaveCount(1);
  await expect(table.getByRole("link", { name: "Harbor Inn (demo)" })).toBeVisible();
  await page.getByLabel("Search deals").fill("");

  await page.getByLabel("Stage", { exact: true }).selectOption("closing");
  await expect(table.locator("tbody tr")).toHaveCount(1);
  await page.getByLabel("Stage", { exact: true }).selectOption("");
  await page.getByLabel("Include closed and lost").check();
  await expect(table.getByText("Cedar Court Refinance (demo)")).toBeVisible();

  const loanHeader = table.getByRole("columnheader", { name: /Loan/ });
  await loanHeader.getByRole("button").click();
  await expect(loanHeader).toHaveAttribute("aria-sort", /ascending|descending/);
});

test("a broker approves and rejects requests; expired ones never send", async ({ page }) => {
  await signInBroker(page, "/approvals");
  await expect(page).toHaveURL(`${base}/approvals`);
  await expect(page.getByRole("heading", { name: "Approvals", level: 1 })).toBeVisible();

  const queue = page.getByRole("list", { name: "Requests waiting for a decision" });
  await expect(queue).toBeVisible();
  const oak = queue.getByRole("article", { name: /Oak Terrace Apartments/ });
  if (await oak.count()) {
    await oak.getByRole("button", { name: /^Approve/ }).click();
    await expect(page.getByRole("status").filter({ hasText: "CRM update approved: Move Oak Terrace" })).toBeVisible();
    await expect(queue.getByRole("article", { name: /Oak Terrace Apartments/ })).toHaveCount(0);
  }

  // A sensitive send (MLDS) asks for a fresh authenticator code before it is approved.
  const mlds = queue.getByRole("article", { name: /MLDS \(RE 882\) for Sunrise/ });
  if (await mlds.count()) {
    const code = mlds.getByLabel("Authenticator code");
    await expect(code).toBeVisible();
    await code.fill("000000" === totp(DEMO_TOTP_SECRET) ? "111111" : "000000");
    await mlds.getByRole("button", { name: /^Approve/ }).click();
    await expect(mlds.getByRole("alert")).toContainText("did not match");
    await expect(queue.getByRole("article", { name: /MLDS \(RE 882\) for Sunrise/ })).toHaveCount(1);
    await mlds.getByLabel("Authenticator code").fill(totp(DEMO_TOTP_SECRET));
    await mlds.getByRole("button", { name: /^Approve/ }).click();
    await expect(page.getByRole("status").filter({ hasText: "MLDS (RE 882) e-sign send approved: Send the MLDS" })).toBeVisible();
    await expect(queue.getByRole("article", { name: /MLDS \(RE 882\) for Sunrise/ })).toHaveCount(0);
  }

  const harbor = queue.getByRole("article", { name: /Harbor Inn SBA 504 package/ });
  if (await harbor.count()) {
    await harbor.getByRole("button", { name: /^Reject/ }).click();
    await harbor.getByLabel("Reason for rejecting").fill("Package is missing the updated STR report");
    await harbor.getByRole("button", { name: "Reject request" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Lender submission rejected: Send the Harbor Inn" })).toBeVisible();
  }

  // The request from yesterday timed out: it shows as expired, never sent, and cannot be approved.
  await expect(queue.getByRole("article", { name: /Maple Street/ })).toHaveCount(0);

  await page.getByRole("link", { name: "Decided" }).click();
  await expect(page).toHaveURL(`${base}/approvals?view=decided`);
  const decided = page.getByRole("list", { name: "Decided requests" });
  await expect(decided.getByRole("article", { name: /Oak Terrace Apartments/ }).getByText(/^Approved/)).toBeVisible();
  await expect(decided.getByRole("article", { name: /Oak Terrace Apartments/ }).getByText(/DRE 01234567/)).toBeVisible();
  await expect(decided.getByRole("article", { name: /Harbor Inn SBA 504 package/ }).getByText("Rejected · not sent")).toBeVisible();
  await expect(decided.getByRole("article", { name: /Maple Street/ }).getByText("Expired · never sent")).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${base}/login?signed_out=1`);
  await page.goto(`${base}/approvals`);
  await expect(page).toHaveURL(/\/login\?next=/);
});

test("documents open through an audited, short-lived link; quarantined files do not", async ({ page, context }) => {
  await signInBroker(page, "/documents");
  await expect(page).toHaveURL(`${base}/documents`);
  await page.getByRole("link", { name: "Sunrise T-12 Sep 2026.pdf" }).click();
  await expect(page.getByRole("heading", { name: "Sunrise T-12 Sep 2026.pdf" })).toBeVisible();
  const [file] = await Promise.all([context.waitForEvent("page"), page.getByRole("link", { name: "Open document" }).click()]);
  await file.waitForLoadState();
  await expect(file.locator("body")).toContainText("Demo document placeholder");
  await file.close();

  await page.goto(`${base}/documents/30000000-0000-4000-8000-000000000004`);
  await expect(page.getByText(/held in quarantine/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Open document" })).toHaveCount(0);
  const blocked = await page.request.get(`${base}/documents/30000000-0000-4000-8000-000000000004/file`);
  expect(blocked.status()).toBe(423);
});

test("extraction review reflows at 390px and has no serious accessibility violations while items wait", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInBroker(page, "/documents/extractions");
  await expect(page).toHaveURL(`${base}/documents/extractions`);
  await expect(page.getByRole("heading", { name: "Extraction review", level: 1 })).toBeVisible();
  const queue = page.getByRole("list", { name: "Extractions waiting for review" });
  // The queue streams in behind a Suspense boundary: wait for it (or the empty state) before deciding.
  await expect(queue.or(page.getByText("Nothing is waiting for review."))).toBeVisible();
  test.skip((await queue.count()) === 0, "Demo queue already reviewed on a reused server");
  await expect(queue.getByRole("table").first()).toBeVisible();
  // Only the field tables scroll sideways, never the page.
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
  expect(scrollWidth, `page is ${scrollWidth}px wide at a ${innerWidth}px viewport`).toBeLessThanOrEqual(innerWidth);
  // The approve and reject buttons' names start with their visible text (label-in-name).
  expect(await seriousViolations(page)).toEqual([]);
  await page.setViewportSize({ width: 1280, height: 900 });
  expect(await seriousViolations(page)).toEqual([]);
});

test("the staff shell has no sideways page scroll at 640px, 768px or 1024px", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 });
  await signInBroker(page, "/approvals");
  await expect(page).toHaveURL(`${base}/approvals`);
  for (const p of ["/approvals", "/pipeline", "/documents", "/ai-review", "/reports"]) {
    await page.goto(`${base}${p}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByText(/^Loading\b.*…$/)).toHaveCount(0);
    for (const width of [640, 768, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      const { scrollWidth, innerWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
      expect(scrollWidth, `${p}: page is ${scrollWidth}px wide at a ${innerWidth}px viewport`).toBeLessThanOrEqual(innerWidth);
    }
    // Every staff section stays reachable from the nav.
    await expect(page.getByRole("navigation", { name: "Staff" }).getByRole("link", { name: "Prospects" })).toBeAttached();
  }
});

test("every staff nav link sits fully inside the nav at 640px to 1440px", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signInBroker(page, "/pipeline");
  await expect(page).toHaveURL(`${base}/pipeline`);
  const nav = page.getByRole("navigation", { name: "Staff" });
  await expect(nav.getByRole("link")).toHaveCount(11);
  for (const width of [640, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const { box, clipped } = await nav.evaluate((el) => {
      const b = el.getBoundingClientRect();
      const clipped = [...el.querySelectorAll("a")]
        .filter((a) => {
          const r = a.getBoundingClientRect();
          return r.left < b.left - 0.5 || r.right > b.right + 0.5 || r.top < b.top - 0.5 || r.bottom > b.bottom + 0.5;
        })
        .map((a) => a.textContent?.trim());
      return { box: { left: b.left, right: b.right }, clipped };
    });
    expect(clipped, `${width}px: links outside the staff nav (${box.left}-${box.right})`).toEqual([]);
  }
});

test("staff review low-confidence extractions: correct and approve, or reject", async ({ page }) => {
  await signInBroker(page, "/documents/extractions");
  await expect(page).toHaveURL(`${base}/documents/extractions`);
  await expect(page.getByRole("heading", { name: "Extraction review", level: 1 })).toBeVisible();
  const queue = page.getByRole("list", { name: "Extractions waiting for review" });
  await expect(queue.or(page.getByText("Nothing is waiting for review."))).toBeVisible();
  const pfs = queue.getByRole("article", { name: /Personal financial statement: Sunrise guarantor PFS/ });
  test.skip((await pfs.count()) === 0, "Demo queue already reviewed on a reused server");

  // Fields show with their confidence and evidence; the figures that disagree are flagged.
  await expect(pfs.getByRole("table", { name: /Extracted fields/ })).toBeVisible();
  await expect(pfs.getByText("row 12: Total assets")).toBeVisible();
  await expect(pfs.getByText("62%", { exact: true })).toBeVisible();
  await expect(pfs.getByRole("list", { name: "Checks that failed" })).toContainText(/mismatch/);

  // Approving as read is refused while the totals disagree.
  await pfs.getByRole("button", { name: /^Approve with these values/ }).click();
  await expect(pfs.getByRole("alert")).toContainText(/disagree/);

  await pfs.getByLabel("Total assets").fill("1900000");
  await pfs.getByRole("button", { name: /^Approve with these values/ }).click();
  await expect(page).toHaveURL(/\/documents\/extractions\?approved=/);
  await expect(page.getByRole("status").filter({ hasText: "Extraction approved" })).toBeVisible();
  await expect(queue.getByRole("article", { name: /Sunrise guarantor PFS/ })).toHaveCount(0);

  const t12 = queue.getByRole("article", { name: /T-12 operating statement: Harbor Inn/ });
  await t12.getByRole("button", { name: /^Reject: / }).click();
  await t12.getByLabel("Reason for rejecting").fill("Wrong year; the borrower will send the 2026 T-12");
  await t12.getByRole("button", { name: "Reject extraction" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Extraction rejected" })).toBeVisible();
  await expect(page.getByText("Nothing is waiting for review.")).toBeVisible();
});

test("extraction review requires sign-in", async ({ page }) => {
  await page.goto(`${base}/documents/extractions`);
  await expect(page).toHaveURL(/\/login\?next=%2Fdocuments%2Fextractions/);
});

test("a password alone cannot set up an authenticator: the analyst confirms their email first, then sets one up and a password, and can view but not approve", async ({
  page,
}) => {
  // The demo analyst has a password and no authenticator, like a new hire or
  // someone whose lost authenticator an administrator removed.
  await signInWithPassword(page, "analyst@corin.test", "/approvals");
  const refused = page.getByText("Your account has no authenticator app set up");
  const wrongPassword = page.getByRole("alert").filter({ hasText: "That username or password is not right." });
  await expect(refused.or(wrongPassword).or(page.getByRole("button", { name: "Verify" }))).toBeVisible();
  test.skip((await refused.count()) === 0, "Analyst already set up on a reused server");
  await expect(page).toHaveURL(`${base}/login/reset?reason=authenticator`);
  // The staff area stays closed: the session is not two-step verified.
  await page.goto(`${base}/approvals`);
  await expect(page).not.toHaveURL(`${base}/approvals`);

  await enterResetCode(page, "analyst@corin.test");
  await expect(page).toHaveURL(/\/mfa\?next=/);
  const setup = page.getByRole("button", { name: "Set up authenticator" });
  await setup.click();
  const secret = (await page.getByTestId("totp-secret").textContent())?.trim() ?? "";
  expect(secret).toMatch(/^[A-Z2-7]{32}$/);
  await page.getByLabel("Code from your app").fill("000000" === totp(secret) ? "111111" : "000000");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page.getByText("That code did not match.")).toBeVisible();
  await page.getByLabel("Code from your app").fill(totp(secret));
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page).toHaveURL(`${base}/settings/security?setup=1#password`);
  await page.getByLabel("New password").fill(`amber orchard lantern ${Date.now().toString(36)}`);
  await page.getByLabel("Authenticator code").fill(totp(secret));
  await page.getByRole("button", { name: "Save password" }).click();
  await expect(page).toHaveURL(`${base}/settings/security?saved=password`);

  await page.goto(`${base}/approvals`);
  await expect(page).toHaveURL(`${base}/approvals`);
  const approve = page.getByRole("button", { name: /^Approve/ }).first();
  await expect(approve).toBeDisabled();
  await expect(page.getByText("Only a broker can approve outbound actions.").first()).toBeVisible();
});

test("portal accounts cannot enter the staff area", async ({ page }) => {
  await signInWithPassword(page, "borrower@corin.test", "/pipeline");
  await expect(page).toHaveURL(`${base}/portal?state=use_link`);
  // Not kept signed in: the staff area asks for a sign-in again.
  await page.goto(`${base}/pipeline`);
  await expect(page).toHaveURL(/\/login\?next=/);
});

test("a borrower who signs in at /login is sent to the portal and told to use their secure link", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/login`);
  await expect(page.getByText("Staff sign-in only.")).toBeVisible();
  await expect(page.getByTestId("fake-auth-note")).not.toContainText("borrower@");
  await page.getByLabel("Username or email").fill("borrower@corin.test");
  await page.getByLabel("Password", { exact: true }).fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${base}/portal?state=use_link`);
  await expect(page.getByTestId("portal-use-link")).toContainText("for Corin staff only");
  await expect(page.getByRole("heading", { name: /sign in with your secure link/i })).toBeVisible();
  expect((await page.context().cookies()).map((c) => c.name)).not.toContain("cc_session");
  expect(await seriousViolations(page)).toEqual([]);
});

test("sign-in and staff pages have no serious accessibility violations", async ({ page }) => {
  for (const p of ["/login", "/login/reset"]) {
    await page.goto(`${base}${p}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    expect(await seriousViolations(page), p).toEqual([]);
  }
  await signInBroker(page, "/pipeline");
  await expect(page.getByRole("table", { name: /Deal pipeline/ })).toBeVisible();
  expect(await seriousViolations(page)).toEqual([]);
  await page.goto(`${base}/approvals?view=decided`);
  await expect(page.getByRole("list", { name: "Decided requests" })).toBeVisible();
  expect(await seriousViolations(page)).toEqual([]);
  await page.goto(`${base}/documents`);
  await expect(page.getByRole("table", { name: "Documents in the vault" })).toBeVisible();
  expect(await seriousViolations(page)).toEqual([]);
  await page.goto(`${base}/documents/extractions`);
  await expect(page.getByRole("heading", { name: "Extraction review", level: 1 })).toBeVisible();
  expect(await seriousViolations(page)).toEqual([]);
  await page.goto(`${base}/settings/security`);
  await expect(page.getByRole("heading", { name: "Sign-in and security", level: 1 })).toBeVisible();
  await expect(page.getByLabel("New password")).toBeVisible();
  expect(await seriousViolations(page)).toEqual([]);
  // A policy error and its alert are announced and still pass.
  await page.getByLabel("New password").fill("short");
  await page.getByLabel("Authenticator code").fill("123456");
  await page.getByRole("button", { name: "Save password" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Choose a different password" })).toContainText("Use at least 12 characters.");
  expect(await seriousViolations(page)).toEqual([]);
});

test("the sign-in, reset and security pages reflow at 390px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const p of ["/login", "/login/reset"]) {
    await page.goto(`${base}${p}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    const { scrollWidth, innerWidth } = await pageWidth(page);
    expect(scrollWidth, `${p}: page is ${scrollWidth}px wide at a ${innerWidth}px viewport`).toBeLessThanOrEqual(innerWidth);
    expect(await seriousViolations(page), p).toEqual([]);
  }
  await signInBroker(page, "/settings/security");
  await expect(page).toHaveURL(`${base}/settings/security`);
  await expect(page.getByLabel("New password")).toBeVisible();
  await expect(page.getByText(/^Loading\b.*…$/)).toHaveCount(0);
  const { scrollWidth, innerWidth } = await pageWidth(page);
  expect(scrollWidth, `/settings/security: page is ${scrollWidth}px wide at a ${innerWidth}px viewport`).toBeLessThanOrEqual(innerWidth);
  expect(await seriousViolations(page)).toEqual([]);
  // Settings lists the security page for every staff member.
  await page.goto(`${base}/settings`);
  await expect(page.getByRole("link", { name: "Sign-in and security" })).toBeVisible();
});

test("an administrator moves mail triage to another model, then sees it as current and in the history", async ({ page }) => {
  await signInAdmin(page, "/settings/ai");
  await expect(page).toHaveURL(`${base}/settings/ai`);
  await expect(page.getByRole("heading", { name: "AI models", level: 1 })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Staff" }).getByRole("link", { name: "Settings" })).toBeVisible();
  const card = page.getByRole("article", { name: "Mail triage" });
  const current = page.getByTestId("current-mail-triage");
  // A reused server may already hold a choice: always move to a model that is not the current one.
  const before = ((await current.locator("code").textContent()) ?? "").trim();
  expect(before).toMatch(/^claude-/);
  const target = before === "claude-sonnet-5-5" ? "claude-opus-5-5" : "claude-sonnet-5-5";
  // Only models the task allows are offered: Claude tiers here, never the market-intel model.
  const select = card.getByLabel("Model for Mail triage");
  await expect(select.locator("option")).toHaveText([/^Use the default \(claude-haiku-5-5\)$/, /^claude-opus-5-5 /, /^claude-sonnet-5-5 /, /^claude-haiku-5-5 /]);
  await select.selectOption(target);
  const reason = `Lender replies need a stronger model (e2e ${Date.now()})`;
  await card.getByLabel("Reason for the change to Mail triage").fill(reason);
  await card.getByRole("button", { name: "Save Mail triage" }).click();

  await expect(page.getByText(`Saved. Mail triage now runs on ${target}.`)).toBeVisible();
  await expect(current).toHaveText(`${target} (chosen)`);
  await expect(card.getByText("Chosen by an administrator")).toBeVisible();
  const row = card.getByRole("table").getByRole("row").filter({ hasText: reason });
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("cell")).toHaveText([/\d/, "Demo Admin", before, target, reason]);
  expect(await seriousViolations(page)).toEqual([]);
});

test("a broker sees the AI model settings read-only", async ({ page }) => {
  await signInBroker(page, "/settings/ai");
  await expect(page).toHaveURL(`${base}/settings/ai`);
  await expect(page.getByText("Only administrators can change which model a task uses.")).toBeVisible();
  await expect(page.getByRole("article", { name: "Mail triage" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Save/ })).toHaveCount(0);
  await expect(page.getByRole("combobox")).toHaveCount(0);
});

test("keyboard focus on a long deal page never lands under the sticky staff header", async ({ page }) => {
  // A full Shift+Tab walk of the deal page at three widths. Stops are measured
  // in the page (below), so each costs one key press, but the walk still needs
  // more than the default 30s budget on a loaded machine.
  test.setTimeout(120_000);
  // Reduced motion turns off smooth scrolling, so each focus scroll is finished when measured.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 900 });
  const deal = "/deals/10000000-0000-4000-8000-000000000001";
  await signInBroker(page, deal);
  await expect(page).toHaveURL(`${base}${deal}`);
  // A fresh load, so the sign-in screens are not still in the DOM mid-transition.
  await page.goto(`${base}${deal}`);
  await expect(page.locator("main")).toHaveCount(1);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByText(/^Loading\b.*…$/)).toHaveCount(0);
  type Stop = { name: string; top: number; empty: boolean; headerBottom: number };
  type Walk = { stops: Stop[]; done: boolean; started: boolean; measure: () => void };
  // 768px wraps the nav onto a second row, so the header is at its tallest there.
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 844 });
    // HeaderScrollOffset turns the header's height into scroll-padding-top,
    // which is what keeps a focused control clear of it.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const header = document.getElementById("staff-header");
          const padding = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop);
          return header ? padding - header.getBoundingClientRect().height : -1;
        }),
      )
      .toBeGreaterThanOrEqual(0);    // Start from the last control on the page and walk backwards (Shift+Tab)
    // until focus reaches the header, checking every stop on the way. A stop
    // is measured in the page when the next Tab keydown arrives, before focus
    // moves on, so the browser has finished scrolling it into view and the
    // walk needs no round trip per stop.
    await page.locator("#main-content").evaluate((main) => {
      const w = window as unknown as { __focusWalk?: Walk };
      const header = document.getElementById("staff-header");
      const walk: Walk = {
        stops: [],
        done: false,
        // The starting control is focused by script, not the keyboard, so it is not a stop.
        started: false,
        measure() {
          if (walk.done) return;
          if (!walk.started) {
            walk.started = true;
            return;
          }
          const el = document.activeElement as HTMLElement | null;
          if (!el || !header || el === document.body || header.contains(el)) {
            walk.done = true;
            return;
          }
          const b = el.getBoundingClientRect();
          const name = `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.getAttribute("name") || el.textContent || "").trim().slice(0, 40)}"`;
          walk.stops.push({ name, top: b.top, empty: b.width === 0 || b.height === 0, headerBottom: header.getBoundingClientRect().bottom });
        },
      };
      if (!w.__focusWalk) {
        document.addEventListener("keydown", (e) => e.key === "Tab" && w.__focusWalk?.measure(), { capture: true });
      }
      w.__focusWalk = walk;
      const all = main.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled])');
      const last = [...all].filter((el) => el.getClientRects().length > 0).at(-1);
      last?.focus();
    });
    for (let i = 0; i < 400; i++) {
      await page.keyboard.press("Shift+Tab");
      // Look for the end of the walk every 20 presses rather than after each one.
      if (i % 20 === 19 && (await page.evaluate(() => (window as unknown as { __focusWalk: Walk }).__focusWalk.done))) break;
    }
    // Measure where the last press left focus, then collect the walk.
    const walk = await page.evaluate(() => {
      const w = (window as unknown as { __focusWalk: Walk }).__focusWalk;
      w.measure();
      return { stops: w.stops, done: w.done };
    });
    expect(walk.done, `${width}px: Shift+Tab should reach the staff header`).toBe(true);
    expect(walk.stops.length, `${width}px: expected to walk through the deal page's controls`).toBeGreaterThan(5);
    const hidden = walk.stops
      .filter((s) => !s.empty && s.top < s.headerBottom - 1)
      .map((s) => `${s.name} top ${Math.round(s.top)} < header bottom ${Math.round(s.headerBottom)}`);
    expect(hidden, `${width}px: focused controls under the sticky header`).toEqual([]);
  }
});
