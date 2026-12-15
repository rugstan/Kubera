import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { currentSignIn, requireStaff } from "@/lib/auth/dal";
import { SECURITY_PATH } from "@/lib/auth/session";
import type { Directory, UsernameLookup } from "@/lib/auth/directory";
import type { TotpFactor } from "@/lib/auth/types";
import { PasswordForm, UsernameForm } from "./forms";

export const metadata: Metadata = { title: "Sign-in and security" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

// Every staff member's own sign-in details: username, password and the
// authenticator app. A session from the emailed code (setting or resetting a
// password) opens this page and nothing else until a password is saved.
export default function SecuritySettingsPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <>
      <div className="mb-6">
        <p className="eyebrow">
          <Link href="/settings" className="hover:underline">
            Settings
          </Link>
        </p>
        <h1 className="font-display text-[32px] font-semibold text-ink">Sign-in and security</h1>
        <p className="mt-1 max-w-2xl text-[15px] text-titanium">
          Staff sign in with a username or email and a password, then a code from an authenticator app. Both steps are required every time.
        </p>
      </div>
      <Suspense fallback={<div className="bento h-72 animate-pulse" aria-label="Loading your sign-in settings" />}>
        <Security searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Security({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams;
  const ctx = await requireStaff(SECURITY_PATH);
  const { principal } = ctx;
  const setup = ctx.passwordSetup === true;
  const saved = typeof sp.saved === "string" ? sp.saved : undefined;

  const [username, factors] = await Promise.all([usernameOf(ctx.services.directory, principal.userId), totpFactors()]);
  const verified = factors?.filter((f) => f.status === "verified") ?? null;

  return (
    <div className="grid gap-6">
      {setup ? (
        <p role="status" className="notice-success rounded-xl px-4 py-3 text-[14px]">
          Choose a password to finish. Until you save one, this is the only staff page you can open.
        </p>
      ) : null}
      {saved === "password" && !setup ? (
        <p role="status" className="notice-success rounded-xl px-4 py-3 text-[14px]">
          Your password is saved. Next time, sign in with your {username !== "unavailable" && username.username ? "username or email" : "email"} and this password.{" "}
          <Link href="/pipeline" className="underline underline-offset-2">
            Go to the pipeline
          </Link>
        </p>
      ) : null}
      {saved === "username" ? (
        <p role="status" className="notice-success rounded-xl px-4 py-3 text-[14px]">
          Your username is saved. You can sign in with it or with your email.
        </p>
      ) : null}

      <section id="password" aria-labelledby="password-title" className="bento scroll-mt-24 p-6">
        <h2 id="password-title" className="text-[18px] font-semibold text-ink">
          Password
        </h2>
        <p className="mt-1 max-w-2xl text-[14px] text-titanium">
          {setup
            ? "Choose the password you will sign in with. Confirm it with a code from your authenticator app."
            : "Change your password here and confirm the change with a code from your authenticator app. Changing it signs you out on your other devices."}{" "}
          Forgot it while signed out? Use &ldquo;Set up or reset your password&rdquo; on the sign-in page.
        </p>
        <PasswordForm email={principal.email} focus={setup} />
      </section>

      <section id="username" aria-labelledby="username-title" className="bento scroll-mt-24 p-6">
        <h2 id="username-title" className="text-[18px] font-semibold text-ink">
          Username
        </h2>
        {username === "unavailable" ? (
          <p role="status" className="mt-1 max-w-2xl text-[14px] text-titanium">
            Your username cannot be shown right now. Reload the page in a minute. You can always sign in with your email,{" "}
            <strong className="font-medium text-ink">{principal.email}</strong>.
          </p>
        ) : username.supported ? (
          <>
            <p className="mt-1 max-w-2xl text-[14px] text-titanium">
              {username.username ? (
                <>
                  Yours is <strong className="font-medium text-ink">{username.username}</strong>.{" "}
                </>
              ) : (
                "You have not chosen one yet. "
              )}
              You can sign in with your username or with your email, <strong className="font-medium text-ink">{principal.email}</strong>.
            </p>
            <UsernameForm current={username.username} />
          </>
        ) : (
          <p className="mt-1 max-w-2xl text-[14px] text-titanium">
            Usernames are not switched on for this site yet. Sign in with your email, <strong className="font-medium text-ink">{principal.email}</strong>.
          </p>
        )}
      </section>

      <section id="authenticator" aria-labelledby="authenticator-title" className="bento scroll-mt-24 p-6">
        <h2 id="authenticator-title" className="text-[18px] font-semibold text-ink">
          Authenticator app
        </h2>
        <p className="mt-1 max-w-2xl text-[14px] text-titanium">
          <strong className="font-medium text-ink">Set up.</strong> Every sign-in, and every password change, asks for a code from it.
          {verified && verified.length > 0 && verified[0]?.friendlyName ? <> It is saved as &ldquo;{verified[0].friendlyName}&rdquo;.</> : null} If you lose access
          to it, ask an administrator to reset it.
        </p>
      </section>
    </div>
  );
}

/**
 * The username, or "unavailable" when the database could not be read. The
 * directory itself answers `supported: false` (usernames not switched on
 * yet) only when the column or lookup function is missing.
 */
async function usernameOf(directory: Directory, userId: string): Promise<UsernameLookup | "unavailable"> {
  try {
    return await directory.usernameOf(userId);
  } catch (err) {
    console.error("[settings/security] could not read the username:", err instanceof Error ? err.message : err);
    return "unavailable";
  }
}

async function totpFactors(): Promise<TotpFactor[] | null> {
  const l = await currentSignIn();
  if (l.status !== "signed_in") return null;
  try {
    return await l.services.provider.listTotpFactors(l.stored);
  } catch {
    return null;
  }
}
