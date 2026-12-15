"use client";

import { useActionState, useLayoutEffect, useRef } from "react";
import { PasswordField } from "@/components/security/PasswordField";
import { signInWithPasswordAction, type PasswordSignInState } from "../actions";
import { PendingButton } from "../pending-button";

const MESSAGES: Record<NonNullable<PasswordSignInState["error"]>, string> = {
  // Never says which of the two was wrong, or whether the account exists.
  invalid: "That username or password is not right.",
  rate_limited: "Too many sign-in attempts. Wait a few minutes and try again.",
  unavailable: "Sign-in is not available right now. Try again shortly, or email deals@corincommercial.com if you need access.",
};

/** Username or email + password. On success the server sends staff on to two-step verification. */
export function PasswordSignInForm({ next, disabled, providerMode }: { next: string; disabled: boolean; providerMode: string }) {
  const [state, action] = useActionState<PasswordSignInState, FormData>(signInWithPasswordAction, {});
  const password = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    // After a failed attempt the password is cleared and focused for another try
    // (before the error paints, so focus never moves under someone's typing).
    if (state.error) password.current?.focus();
  }, [state]);
  const error = state.error ? MESSAGES[state.error] : null;

  return (
    <form action={action} className="mt-5 grid gap-4" data-auth-provider={providerMode} aria-describedby={error ? "sign-in-error" : undefined}>
      <input type="hidden" name="next" value={next} />
      {error ? (
        <p id="sign-in-error" role="alert" className="notice-danger rounded-xl px-4 py-3 text-[14px]">
          {error}
        </p>
      ) : null}
      <div>
        <label htmlFor="identifier" className="field-label">
          Username or email
        </label>
        <input
          key={state.identifier ?? ""}
          id="identifier"
          name="identifier"
          type="text"
          autoComplete="username"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          required
          maxLength={200}
          defaultValue={state.identifier ?? ""}
          className="field"
          disabled={disabled}
        />
      </div>
      <div>
        <label htmlFor="password" className="field-label">
          Password
        </label>
        <PasswordField ref={password} id="password" name="password" autoComplete="current-password" required disabled={disabled} />
      </div>
      <PendingButton disabled={disabled}>Sign in</PendingButton>
    </form>
  );
}
