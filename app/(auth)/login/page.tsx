import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { DEMO_PASSWORD } from "@/lib/auth/demo";
import { authServices } from "@/lib/auth/server";
import { safeNextPath } from "@/lib/auth/session";
import { AuthCard, Notice } from "../ui";
import { PasswordSignInForm } from "./sign-in-form";

export const metadata: Metadata = { title: "Sign in" };

const ERRORS: Record<string, string> = {
  rate_limited: "Too many sign-in attempts. Wait a few minutes and try again.",
  unavailable: "Sign-in is not available right now. Email deals@corincommercial.com if you need access.",
  expired: "Your code expired. Use “Set up or reset your password” to get a new one.",
  link: "That link is invalid or has already been used. Use “Set up or reset your password” to get a new one.",
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default function LoginPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <AuthCard title="Sign in" intro="For Corin staff. Sign in with your username or email and your password, then confirm with your authenticator app.">
      <Suspense fallback={<div className="h-64" aria-hidden="true" />}>
        <LoginForm searchParams={searchParams} />
      </Suspense>
    </AuthCard>
  );
}

async function LoginForm({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : undefined);
  const next = one("next") ? safeNextPath(one("next")) : "";
  const error = one("error");
  const services = authServices();
  const disabled = !services;

  return (
    <>
      {one("signed_out") ? <Notice tone="info">You are signed out.</Notice> : null}
      {error ? <Notice tone="error">{ERRORS[error] ?? ERRORS.unavailable}</Notice> : null}
      {disabled && error !== "unavailable" ? <Notice tone="error">Sign-in is not configured on this deployment yet.</Notice> : null}
      <PasswordSignInForm next={next} disabled={disabled} providerMode={services?.mode ?? "disabled"} />
      <p className="mt-5 text-[14px]">
        <Link href="/login/reset" className="rounded-md text-accent underline underline-offset-2">
          Set up or reset your password
        </Link>
      </p>
      {services?.mode === "fake" ? (
        <p className="mt-4 rounded-xl bg-white p-3 text-[13px] text-titanium" data-testid="fake-auth-note">
          Test sign-in (fake provider): broker@corin.test (username demo.broker), analyst@corin.test or admin@corin.test, password <code>{DEMO_PASSWORD}</code>.
        </p>
      ) : null}
    </>
  );
}
