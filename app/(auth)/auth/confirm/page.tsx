import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { safeNextPath } from "@/lib/auth/session";
import { confirmLinkAction } from "../../actions";
import { AuthCard, Notice, SubmitButton } from "../../ui";

export const metadata: Metadata = { title: "Confirm your email", referrer: "no-referrer" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

// Magic links land here. Opening the link does nothing by itself: the button
// does, so email security scanners that open links cannot use up the token.
// Like the emailed code, the link now only lets someone set or reset their
// password (after the authenticator step); it does not open staff pages.
export default function ConfirmPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <AuthCard title="Confirm your email">
      <Suspense fallback={<div className="h-24" aria-hidden="true" />}>
        <ConfirmForm searchParams={searchParams} />
      </Suspense>
    </AuthCard>
  );
}

async function ConfirmForm({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams;
  const tokenHash = typeof sp.token_hash === "string" ? sp.token_hash : "";
  const next = typeof sp.next === "string" && sp.next ? safeNextPath(sp.next) : "";
  if (!/^[A-Za-z0-9_-]{16,200}$/.test(tokenHash)) {
    return (
      <Notice tone="error">
        This link is incomplete. Request a new one from{" "}
        <Link href="/login/reset" className="underline underline-offset-2">
          Set up or reset your password
        </Link>
        .
      </Notice>
    );
  }
  return (
    <form action={confirmLinkAction} className="mt-4 grid gap-4">
      <p className="text-[15px] leading-relaxed text-titanium">Continue on this device. After your authenticator code you will choose a new password.</p>
      <input type="hidden" name="token_hash" value={tokenHash} />
      <input type="hidden" name="next" value={next} />
      <SubmitButton>Continue</SubmitButton>
    </form>
  );
}
