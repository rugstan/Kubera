"use client";

import { useState, useSyncExternalStore, type InputHTMLAttributes, type Ref } from "react";

const subscribeNever = () => () => {};

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "id" | "name"> & {
  id: string;
  name: string;
  ref?: Ref<HTMLInputElement>;
};

/**
 * A password input with a Show / Hide button. The button's name says what it
 * does ("Show password", then "Hide password") and points at the field it
 * controls. It appears once the page is interactive; before that (or without
 * JavaScript) the field is a plain password field.
 */
export function PasswordField({ id, className, ref, ...rest }: Props) {
  const [shown, setShown] = useState(false);
  const interactive = useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
  return (
    <div className="relative">
      <input
        ref={ref}
        id={id}
        type={shown ? "text" : "password"}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        className={`field ${interactive ? "pr-20" : ""} ${className ?? ""}`}
        {...rest}
      />
      {interactive ? (
        <button
          type="button"
          onClick={() => setShown((v) => !v)}
          aria-controls={id}
          className="absolute inset-y-0 right-1 my-auto inline-flex h-11 min-w-11 items-center justify-center rounded-lg px-3 text-[14px] font-medium text-accent underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--color-accent-fill)]"
        >
          {shown ? "Hide" : "Show"}
          <span className="sr-only"> password</span>
        </button>
      ) : null}
    </div>
  );
}
