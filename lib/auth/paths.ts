// Sign-in paths shared by server code and client components (no Node imports).

/** Where staff choose their username and password. */
export const SECURITY_PATH = "/settings/security";

/** Where an email-code sign-in lands: the security page, password form first. */
export const PASSWORD_SETUP_PATH = `${SECURITY_PATH}?setup=1#password`;

/** True for the security page (the only staff page a password-setup session may open). */
export function isSecurityPath(path: string): boolean {
  return path === SECURITY_PATH || path.startsWith(`${SECURITY_PATH}?`) || path.startsWith(`${SECURITY_PATH}#`);
}
