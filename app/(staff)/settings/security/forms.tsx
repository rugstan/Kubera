"use client";

import { useActionState, useEffect, useLayoutEffect, useRef } from "react";
import { useFormStatus } from "react-dom";
import { PasswordField } from "@/components/security/PasswordField";
import { PASSWORD_HINTS } from "@/lib/auth/password-policy";
import { USERNAME_RULES } from "@/lib/auth/username";
import { savePasswordAction, saveUsernameAction, type PasswordState, type UsernameState } from "./actions";

const SHARED: Record<string, string> = {
  rate_limited: "Too many attempts. Wait a few minutes and try again.",
  failed: "That could not be saved. Try again shortly.",
  signed_out: "Your session ended. Sign in again.",
  mfa: "Confirm two-step verification, then try again.",
  unavailable: "Sign-in is not available right now. Try again shortly.",
};

const PASSWORD_ERRORS: Record<string, string> = {
  ...SHARED,
  policy: "Choose a different password:",
  code: "Enter the 6-digit code from your authenticator app.",
  totp: "That authenticator code is not right. Use the code your app shows now.",
  no_factor: "Set up your authenticator app first, then choose a password.",
  same_password: "That is already your password. Choose a new one.",
  reauthentication_needed: "For your security, sign out and sign in again, then change your password.",
  unavailable: "Your password could not be checked right now, so it was not saved. Try again shortly.",
};

const USERNAME_ERRORS: Record<string, string> = {
  ...SHARED,
  invalid: `That username will not work. Use ${USERNAME_RULES.charAt(0).toLowerCase()}${USERNAME_RULES.slice(1)}`,
  taken: "That username is taken. Choose another.",
  unsupported: "Usernames are not switched on for this site yet. Sign in with your email for now.",
};

function SaveButton({ children }: { children: React.ReactNode }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className="pill pill-primary w-full disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto" disabled={pending} aria-disabled={pending}>
      {pending ? "Saving…" : children}
    </button>
  );
}

/**
 * New password plus a fresh authenticator code. The hidden email field lets
 * password managers file the new password under the right account.
 */
export function PasswordForm({ email, focus }: { email: string; focus: boolean }) {
  const [state, action] = useActionState<PasswordState, FormData>(savePasswordAction, {});
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // On arrival from the emailed code, start in the password field, unless
    // the person has already clicked or typed somewhere else on the page.
    const active = document.activeElement;
    if (focus && (!active || active === document.body)) input.current?.focus();
  }, [focus]);
  useLayoutEffect(() => {
    // After a refusal, back to the field (before the alert paints, so focus never moves under someone's typing).
    if (state.error) input.current?.focus();
  }, [state]);
  const error = state.error ? (PASSWORD_ERRORS[state.error] ?? SHARED.failed) : null;

  return (
    <form action={action} className="mt-4 grid max-w-md gap-4">
      <input type="email" name="account" autoComplete="username" value={email} readOnly hidden />
      {error ? (
        <div id="password-error" role="alert" className="notice-danger rounded-xl px-4 py-3 text-[14px]">
          <p>{error}</p>
          {state.error === "policy" && state.messages?.length ? (
            <ul className="mt-1 list-disc pl-5">
              {state.messages.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      <div>
        <label htmlFor="new-password" className="field-label">
          New password
        </label>
        <PasswordField
          ref={input}
          id="new-password"
          name="password"
          autoComplete="new-password"
          required
          aria-describedby={state.error === "policy" ? "password-error password-hints" : "password-hints"}
          aria-invalid={state.error === "policy" || undefined}
        />
        <ul id="password-hints" className="mt-1.5 grid gap-0.5 text-[13px] text-titanium">
          {PASSWORD_HINTS.map((h) => (
            <li key={h}>{h}</li>
          ))}
        </ul>
      </div>
      <div>
        <label htmlFor="password-code" className="field-label">
          Authenticator code
        </label>
        <input
          id="password-code"
          name="code"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="\d{6}"
          maxLength={6}
          required
          className="field tracking-[0.3em]"
          aria-describedby="password-code-hint"
          aria-invalid={state.error === "code" || state.error === "totp" || undefined}
        />
        <p id="password-code-hint" className="mt-1.5 text-[13px] text-titanium">
          The 6-digit code your authenticator app shows now.
        </p>
      </div>
      <div>
        <SaveButton>Save password</SaveButton>
      </div>
    </form>
  );
}

export function UsernameForm({ current }: { current: string | null }) {
  const [state, action] = useActionState<UsernameState, FormData>(saveUsernameAction, {});
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (state.error) input.current?.focus();
  }, [state]);
  const error = state.error ? (USERNAME_ERRORS[state.error] ?? SHARED.failed) : null;

  return (
    <form action={action} className="mt-4 grid max-w-md gap-4">
      {error ? (
        <p id="username-error" role="alert" className="notice-danger rounded-xl px-4 py-3 text-[14px]">
          {error}
        </p>
      ) : null}
      <div>
        <label htmlFor="new-username" className="field-label">
          Username
        </label>
        <input
          key={state.username ?? current ?? ""}
          ref={input}
          id="new-username"
          name="username"
          type="text"
          autoComplete="username"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          required
          maxLength={32}
          defaultValue={state.username ?? current ?? ""}
          className="field"
          aria-describedby={error ? "username-error username-hint" : "username-hint"}
          aria-invalid={state.error === "invalid" || state.error === "taken" || undefined}
        />
        <p id="username-hint" className="mt-1.5 text-[13px] text-titanium">
          {USERNAME_RULES}
        </p>
      </div>
      <div>
        <SaveButton>Save username</SaveButton>
      </div>
    </form>
  );
}
