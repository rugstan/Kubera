"use client";

import { usePathname } from "next/navigation";
import { isSecurityPath } from "./paths";
import { SignInRedirect } from "./sign-in-redirect";

/**
 * A password-setup session (signed in with the emailed code, no password saved
 * yet) sees the security page only; any other staff page sends it there. The
 * pages authorize themselves as well (lib/auth/dal.ts), so this is the
 * friendly redirect, not the control.
 */
export function PasswordSetupGate({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  if (isSecurityPath(pathname)) return <>{children}</>;
  return <SignInRedirect to="password" />;
}
