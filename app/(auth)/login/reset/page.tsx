import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { authServices } from "@/lib/auth/server";
import { sendResetCodeAction } from "../../actions";
import { AuthCard, Notice, SubmitButton } from "../../ui";

export const metadata: Metadata = { title: "Set up or reset your password" };

const ERRORS: Record<string, string> = {
  email: "Enter a valid email address.",
  rate_limited: "Too many requests. Wait a few minutes and try again.",
  unavailable: "This is not available right now. Try again shortly, or email deals@corincommercial.com if you need access.",
  expired: "Your code expired. Request a new one.",
  link: "That link is invalid or has already been used. Request a new one.",
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

// The emailed code (or link) proves the person owns the mailbox. After the
// authenticator step they land on the security page to choose a password;
// the code alone never opens staff pages.
export default function ResetPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <AuthCard
      title="Set up or reset your password"
      intro="Enter your work email. We will send a 6-digit code. After the code and your authenticator app, you choose a new password."
    >
      <Suspense fallback={<div className="h-40" aria-hidden="true" />}>
        <ResetForm searchParams={searchParams} />
      </Suspense>
    </AuthCard>
  );
}

async function ResetForm({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams;
  const error = typeof sp.error === "string" ? sp.error : undefined;
  const reason = typeof sp.reason === "string" ? sp.reason : undefined;
  const configured = authServices() !== null;

  return (
    <>
      {reason === "authenticator" ? (
        <Notice tone="info">
          Your account has no authenticator app set up (new accounts, and accounts whose authenticator was reset). To set one up, first confirm your email
          with a code below. Then you set up the authenticator and choose a password.
        </Notice>
      ) : null}
      {!configured ? <Notice tone="error">This is not available right now. Email deals@corincommercial.com if you need access.</Notice> : null}
      {error && ERRORS[error] ? <Notice tone="error">{ERRORS[error]}</Notice> : null}
      <form action={sendResetCodeAction} className="mt-5 grid gap-4">
        <div>
          <label htmlFor="email" className="field-label">
            Work email
          </label>
          <input
            id="email"
            name="email"
            type="email"
            autoComplete="email"
            autoCapitalize="none"
            spellCheck={false}
            required
            maxLength={200}
            className="field"
            disabled={!configured}
          />
        </div>
        <SubmitButton disabled={!configured}>Email me a code</SubmitButton>
      </form>
      <p className="mt-5 text-[14px]">
        <Link href="/login" className="rounded-md text-accent underline underline-offset-2">
          Back to sign in
        </Link>
      </p>
    </>
  );
}
