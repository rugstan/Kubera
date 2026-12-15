import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { DEMO_TOTP_SECRET } from "../lib/auth/demo";
import { totp } from "../lib/auth/totp";
import { seriousViolations } from "./forms-helpers";

// The lender assistant (/lenders/assistant) against the fake identity provider
// and the in-memory demo desks. No Anthropic key is set, so the AI read is off
// and the text rules read the description; the deterministic matcher ranks the
// demo panel from a credit box this spec creates and approves.
//
// Runs its own `next start` on the suite's build (port E2E_PORT + 6) so its
// sign-ins and in-memory boxes stay out of the other suites.

test.describe.configure({ mode: "serial" });

const FUND = "20000000-0000-4000-8000-000000000002";
const BRIEF = "$4.2M bridge on a 60-unit multifamily in Phoenix, 70% LTV, 1.25 DSCR, needs to close in 30 days, non-recourse";
const AI_OFF = "AI reading is off right now, so this used simple text rules. Check the fields below.";

const mainPort = Number(process.env.E2E_PORT ?? 3999);
let base = `http://localhost:${mainPort}`;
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
  const port = Number(process.env.E2E_ASSISTANT_PORT ?? mainPort + 6);
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, [path.join(process.cwd(), "node_modules/next/dist/bin/next"), "start", "-p", String(port)], {
    env: {
      ...process.env,
      AUTH_PROVIDER: "fake",
      NEXT_TELEMETRY_DISABLED: "1",
      NEXT_PUBLIC_DRE_CORPORATE_LICENSE: process.env.NEXT_PUBLIC_DRE_CORPORATE_LICENSE || "E2E-TEST-0000000",
      ANTHROPIC_API_KEY: "",
      SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
      SUPABASE_ANON_KEY: "",
      RESEND_API_KEY: "",
      CLOUDFLARE_EMAIL_TOKEN: "",
      ESIGN_PROVIDER: "",
      PORTAL_SESSION_SECRET: "",
      PII_ENCRYPTION_KEY: "",
      UPSTASH_REDIS_REST_URL: "",
      UPSTASH_REDIS_REST_TOKEN: "",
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

async function signIn(page: Page, next: string, email = "broker@corin.test") {
  await page.goto(`${base}${next}`);
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.getByLabel("Work email").fill(email);
  await page.getByRole("button", { name: "Email me a code" }).click();
  await expect(page).toHaveURL(/\/login\/verify$/);
  const code = (await page.getByTestId("fake-code").textContent())?.trim() ?? "";
  await page.getByLabel("6-digit code").fill(code);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/mfa\?next=/);
  await page.getByLabel("Authenticator code").fill(totp(DEMO_TOTP_SECRET));
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page).toHaveURL((url) => url.pathname === next.split("?")[0]);
}

/** No serious or critical axe violations, and no sideways page scroll at a 390px viewport (WCAG 1.4.10). */
async function expectAccessibleAndReflows(page: Page, label: string, shots?: string) {
  expect(await seriousViolations(page), `${label}: axe`).toEqual([]);
  if (shots) await page.screenshot({ path: test.info().outputPath(`${shots}-desktop.png`), fullPage: true });
  const width = page.viewportSize()?.width ?? 0;
  await page.setViewportSize({ width: 390, height: 900 });
  const { scrollWidth, innerWidth, widest } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    widest: [...document.querySelectorAll("body *")]
      .filter((e) => e.getBoundingClientRect().right > window.innerWidth + 0.5 && !e.closest("[role=region][tabindex]"))
      .slice(-3)
      .map((e) => `${e.tagName.toLowerCase()} "${(e.textContent ?? "").trim().slice(0, 40)}"`),
  }));
  expect(scrollWidth, `${label}: page is ${scrollWidth}px wide at a ${innerWidth}px viewport (${widest.join("; ")})`).toBeLessThanOrEqual(innerWidth);
  expect(await seriousViolations(page), `${label}: axe at 390px`).toEqual([]);
  if (shots) await page.screenshot({ path: test.info().outputPath(`${shots}-390.png`), fullPage: true });
  if (width && width !== 390) await page.setViewportSize({ width, height: 900 });
}

const understood = (page: Page) => page.getByRole("form", { name: "What I understood" });
const fits = (page: Page) => page.locator("section").filter({ has: page.getByRole("heading", { name: /^Likely fits/, level: 3 }) });

test("a broker describes a loan and sees the panel lenders whose credit boxes suit it", async ({ page }) => {
  // One approved credit box on the demo panel: the fund's bridge desk.
  await signIn(page, "/lenders/boxes/new");
  await page.getByLabel("Label").fill("Bridge loans, nationwide (demo)");
  await page.getByRole("combobox", { name: /^Lender\b/ }).selectOption({ label: "Sample Private Fund (demo)" });
  await page.getByRole("group", { name: "Programs" }).getByLabel("Private bridge").check();
  await page.getByLabel("Minimum loan (USD)").fill("1,000,000");
  await page.getByLabel("Maximum loan (USD)").fill("25,000,000");
  await page.getByLabel("Max LTV (%)").fill("75");
  await page.getByLabel("Min DSCR (x)").fill("1.2");
  await page.getByLabel("Typical days to close").fill("30");
  await page.getByRole("combobox", { name: "Recourse" }).selectOption("non_recourse");
  await page.getByRole("button", { name: "Create credit box" }).click();
  await expect(page.getByRole("heading", { name: "Bridge loans, nationwide (demo)", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("approved", { exact: true }).first()).toBeVisible();

  // Entry points: the landing page callout and the Lenders sub-nav.
  await page.goto(`${base}/lenders`);
  await expect(page.getByRole("navigation", { name: "Lenders" }).getByRole("link", { name: "Lender assistant" })).toHaveAttribute("href", "/lenders/assistant");
  await page.getByRole("link", { name: "Open the lender assistant" }).click();
  await expect(page).toHaveURL(`${base}/lenders/assistant`);
  await expect(page.getByRole("heading", { name: "Lender assistant", level: 1 })).toBeVisible();
  await expect(page.getByText(/Do not paste Social Security numbers/)).toBeVisible();
  await expectAccessibleAndReflows(page, "empty assistant", "assistant-empty");

  // Keyboard only: type, tab to the button, press Enter.
  const description = page.getByRole("textbox", { name: "Loan description" });
  await description.fill(BRIEF);
  await description.press("Tab");
  await expect(page.getByRole("button", { name: "Find lenders" })).toBeFocused();
  await page.keyboard.press("Enter");

  const results = page.getByRole("heading", { name: "Lenders for this loan", level: 2 });
  await expect(results).toBeFocused();
  await expect(page.getByText(AI_OFF)).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "1 likely fit and 0 lenders not a fit for Private bridge." })).toBeAttached();

  // What it understood, as editable fields.
  const form = understood(page);
  await expect(form.getByRole("combobox", { name: "Program" })).toHaveValue("PRIVATE_BRIDGE");
  await expect(form.getByRole("textbox", { name: "Loan amount (USD)" })).toHaveValue("4,200,000");
  await expect(form.getByRole("combobox", { name: "Property state" })).toHaveValue("AZ");
  await expect(form.getByRole("combobox", { name: "Asset class" })).toHaveValue("MULTIFAMILY");
  await expect(form.getByRole("textbox", { name: "LTV (%)" })).toHaveValue("70");
  await expect(form.getByRole("textbox", { name: "DSCR (x)" })).toHaveValue("1.25");
  await expect(form.getByRole("textbox", { name: "Must close within (days)" })).toHaveValue("30");
  await expect(form.getByRole("checkbox", { name: "Borrower needs non-recourse" })).toBeChecked();
  await expect(form.getByRole("textbox", { name: "LTC (%)" })).toHaveValue("");

  // Ranked from the approved box, with reasons and the lender's contacts.
  const ranked = fits(page);
  await expect(ranked.getByRole("heading", { name: "Likely fits (1)" })).toBeVisible();
  await expect(ranked.getByRole("link", { name: "Sample Private Fund (demo)", exact: true })).toHaveAttribute("href", `/lenders/${FUND}`);
  await expect(ranked.getByText("Credit box: Bridge loans, nationwide (demo)")).toBeVisible();
  await expect(ranked.getByText(/Score \d+(\.\d)? \/ 100/)).toBeVisible();
  await expect(ranked.getByRole("link", { name: /^Email Sample Private Fund \(demo\) at / })).toHaveAttribute("href", /^mailto:/);
  await expect(page.getByText("Matches come from the approved credit boxes on the panel; the AI only reads your description.", { exact: false })).toBeVisible();
  // Nothing in the results claims a lender will lend.
  await expect(page.getByRole("region", { name: "Lenders for this loan" }).getByText(/will lend|approved for|guarantee|pre-?approved/i)).toHaveCount(0);
  await expectAccessibleAndReflows(page, "assistant results", "assistant-results");
  // On a phone the fields come first; a link skips to the lenders.
  await page.setViewportSize({ width: 390, height: 900 });
  await page.getByRole("link", { name: "Jump to the lenders" }).click();
  await expect(ranked.getByRole("heading", { name: "Likely fits (1)" })).toBeInViewport();
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.getByRole("link", { name: "Jump to the lenders" })).toBeHidden();

  // Edit a field and update: only the matcher re-runs, and the fund drops out.
  await form.getByRole("textbox", { name: "LTV (%)" }).fill("80");
  await form.getByRole("button", { name: "Update matches" }).click();
  await expect(results).toBeFocused();
  await expect(fits(page).getByRole("heading", { name: "Likely fits (0)" })).toBeVisible();
  await expect(understood(page).getByRole("textbox", { name: "LTV (%)" })).toHaveValue("80");
  const notAFit = page.locator("details").filter({ hasText: "Not a fit (1)" });
  await notAFit.getByText("Not a fit (1)").click();
  await expect(notAFit.getByRole("link", { name: "Sample Private Fund (demo)", exact: true })).toBeVisible();
  await expect(notAFit.getByText("LTV 80% exceeds the 75% maximum")).toBeVisible();
  await expect(page.getByText(AI_OFF)).toHaveCount(0); // no AI on an update
  await expectAccessibleAndReflows(page, "not a fit");

  // A follow-up is read on top of the fields.
  await understood(page).getByRole("textbox", { name: "Add a detail or correction" }).fill("actually the LTV is 72%");
  await understood(page).getByRole("button", { name: "Apply to the fields" }).click();
  await expect(understood(page).getByRole("textbox", { name: "LTV (%)" })).toHaveValue("72");
  await expect(fits(page).getByRole("heading", { name: "Likely fits (1)" })).toBeVisible();

  // A blank LTV is worked out from the loan and the property value, and the matcher uses it.
  // Text typed in the description box but not read yet survives the update.
  const draft = `${BRIEF} (draft, not read yet)`;
  await page.getByRole("textbox", { name: "Loan description" }).fill(draft);
  await understood(page).getByRole("textbox", { name: "LTV (%)" }).fill("");
  await understood(page).getByRole("textbox", { name: "Property value or price (USD)" }).fill("5,250,000");
  await understood(page).getByRole("button", { name: "Update matches" }).click();
  await expect(understood(page).getByRole("textbox", { name: "LTV (%)" })).toHaveAccessibleDescription("Using 80%, worked out from loan ÷ value.");
  await expect(understood(page).getByRole("textbox", { name: "Property value or price (USD)" })).toHaveValue("5,250,000");
  await expect(fits(page).getByRole("heading", { name: "Likely fits (0)" })).toBeVisible();
  await expect(page.locator("details").filter({ hasText: "Not a fit (1)" }).getByText("LTV 80% exceeds the 75% maximum")).toBeAttached();
  await expect(page.getByRole("textbox", { name: "Loan description" })).toHaveValue(draft);

  // An out-of-range value is flagged and left out.
  await understood(page).getByRole("textbox", { name: "DSCR (x)" }).fill("9");
  await understood(page).getByRole("button", { name: "Update matches" }).click();
  await expect(understood(page).getByText(/DSCR must be more than 0 and at most 5x/)).toBeVisible();
  await expect(understood(page).getByRole("textbox", { name: "DSCR (x)" })).toHaveAttribute("aria-invalid", "true");
});

test("an example prompt with no approved box shows the labelled static fallback", async ({ page }) => {
  await signIn(page, "/lenders/assistant");
  await page.getByRole("button", { name: /PIP bridge for a 120-key hotel in Austin/ }).click();
  await expect(page.getByRole("heading", { name: "Lenders for this loan", level: 2 })).toBeFocused();
  await expect(page.getByRole("textbox", { name: "Loan description" })).toHaveValue(/PIP bridge for a 120-key hotel/);
  await expect(understood(page).getByRole("combobox", { name: "Program" })).toHaveValue("PIP_BRIDGE");
  await expect(understood(page).getByRole("combobox", { name: "Property state" })).toHaveValue("TX");
  await expect(page.getByText("No approved credit box covers PIP bridge. Static routing suggests:")).toBeVisible();
  await expect(page.getByText(/Static routing table/).first()).toBeVisible();

  // No program: the page asks for one instead of ranking.
  await page.getByRole("textbox", { name: "Loan description" }).fill("$3M loan in Texas at 65% LTV");
  await page.getByRole("button", { name: "Find lenders" }).click();
  await expect(page.getByText("The matcher needs a program. Choose one under What I understood and select Update matches.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Add these to sharpen the match" })).toHaveCount(0);
  await expectAccessibleAndReflows(page, "no program");
});
