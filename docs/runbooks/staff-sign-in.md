# Staff sign-in: username or email, password, authenticator

Use this when a staff member cannot sign in, is signing in for the first time, has forgotten their password or lost their authenticator app, or when deploying the password sign-in for the first time.

## How staff sign in

1. `/login`: **Username or email** and **Password**, then **Sign in**.
2. `/mfa`: the 6-digit code from the authenticator app. It is required on every sign-in, and no staff page or data loads before it.

A password alone never sets up an authenticator. If the account has none (a new account, or one whose authenticator an administrator removed), `/mfa` sends the person to **Set up or reset your password**: the emailed code proves the mailbox, and only that session may set up an authenticator.

A wrong password, an unknown username or email and an account with no password all get the same answer: "That username or password is not right." Every failed attempt takes at least 600 ms to answer (`FAILED_SIGN_IN_MIN_MS` in `lib/auth/flows.ts`), so the response time does not show whether the account exists. Borrowers and partners who try `/login` are signed out again and sent to the portal, which they open with their secure link.

### Attempt limits

- Failed password sign-ins are limited to 10 per address and 5 per typed username or email in 15 minutes. A correct password does not count.
- An IPv6 address counts as its whole /64, since one client usually holds all of it.
- A username and its email have separate counts, so the limit never shows which username belongs to which email. Someone guessing can therefore try 5 times as the username and 5 times as the email (10 per account per 15 minutes).
- When a limit is reached the form says "Too many attempts" and an `auth.sign_in_failed` row with reason `rate_limited` is recorded.
- Remaining risk: anyone who knows a username or email can make 5 wrong attempts and lock that name out of password sign-in for up to 15 minutes. The other name still works, and so does **Set up or reset your password**, which has its own limits. If it keeps happening, the audit rows show the address hash.

## First sign-in, or a forgotten password

On `/login`, choose **Set up or reset your password** (`/login/reset`):

1. Enter the work email. If it has an account, a 6-digit code and a link arrive by email (the code works for 10 minutes).
2. Enter the code (or open the link on the same device), then the authenticator code. A new account, or one whose authenticator was removed, sets up the authenticator app at this step.
3. The person lands on **Settings → Sign-in and security** with the password form open. Until they save a password, that session opens no other staff page.
4. From then on they sign in with their username or email and the new password.

Every staff member does this once after the password sign-in ships, because no one has a password yet. The emailed code never signs anyone in to staff pages by itself.

If no email arrives: GoTrue sends at most one code per address per minute and has an hourly cap on emails. When either is reached the form still says to check email (an error there would show that the address has an account) and the server logs `reset code not sent: the identity provider's email send limit was reached`. Wait a minute and ask again; if the log shows the hourly cap, raise GoTrue's email rate limit or wait for the hour to pass.

## Settings → Sign-in and security (`/settings/security`)

Every staff member can open it.

- **Username** (optional; the email always works too): 3 to 32 characters, lower-case letters, numbers, dots, dashes or underscores, starting with a letter or number. Unique, and stored in lower case, so sign-in ignores case. Saved by the server with the service role; staff cannot change anyone else's.
- **Password**: changing it needs a code from the authenticator app on the same form. The server enforces the policy (`lib/auth/password-policy.ts`): 12 to 72 bytes (accented letters and emoji count as two to four), not a common password (the public demo password included), not one character repeated, and not containing the username or the part of the email before the @. If the username cannot be read for that check, the password is not saved and the form asks the person to try again. Passwords are compared in Unicode NFC, so an accented letter typed on another device still matches. Saving a new password signs the person out on their other devices.
- **Authenticator app**: shows that it is set up.

## Lost authenticator

1. An administrator removes that user's TOTP factor in Supabase Studio (Authentication, the user, MFA factors; **VERIFY** the menu in the self-hosted Studio).
2. In the same place, the administrator sets the user's password to a long random value nobody keeps. A password someone else may know then stops working, and the identity provider's own API cannot be used with it to attach another authenticator while the account has none.
3. The person uses **Set up or reset your password** (emailed code), sets up the new authenticator on `/mfa`, then chooses a new password.

Create new staff accounts the same way: without a password, or with a long random one, so the first sign-in goes through the emailed code.

## What is recorded

`staff_audit_events`, never with the password:

| Action | When | Detail |
| --- | --- | --- |
| `auth.sign_in` | Password or emailed code accepted | `method`: `password` or `email_code` |
| `auth.sign_in_failed` | Wrong password, unknown account, limit reached | `reason` (`invalid_credentials`, `rate_limited`, `unavailable`). `identifier` only when what was typed matched an account: a keyed hash (HMAC under the session-cookie secret), never the username or email itself. Nothing of an unknown identifier is kept, since it may be a password typed into the wrong field. |
| `auth.password_changed` | Password saved | `via`: `email_code` (first password or reset) or `settings` |
| `auth.username_changed` | Username saved | `previous`, `username` |
| `auth.mfa_failed` | Wrong authenticator code on the password form | `purpose`: `password_change` |
| `auth.access_denied` | A password-only session tried to set up an authenticator | `reason`: `authenticator_setup_without_email_code` |

The `identifier` hash is keyed by the session-cookie secret (`AUTH_COOKIE_SECRET`, or one derived from the service-role key). If that secret changes, the same username gets a different hash from then on, so rows before and after the change no longer match each other.

## Server setup (once, on the production server)

No new environment variables or secrets.

1. Apply `supabase/migrations/20261105170000_int_profile_usernames.sql`. It is additive: a nullable `profiles.username` column, its format check and unique index, no update right on it for signed-in users, and the sign-in lookup function `staff_login_lookup`, which only the service role may call. Until it is applied, email and password sign-in works, username sign-in is off, the security page says usernames are not switched on, and the server logs one warning.
2. Confirm GoTrue accepts email and password sign-in. It does if the emailed code works today (the email provider, `GOTRUE_EXTERNAL_EMAIL_ENABLED`, is on by default). The SMTP settings stay as they are; email is now only used for the set-up and reset code.
3. **VERIFY** that GoTrue's "secure password change" (`GOTRUE_SECURITY_UPDATE_PASSWORD_REQUIRE_REAUTHENTICATION`) is off, its default. If it is on, a password change from a session older than 24 hours is refused and the page tells the person to sign out and in again.
4. Optional: GoTrue's own minimum password length (`GOTRUE_PASSWORD_MIN_LENGTH`, default 6) is below the app's 12. The app enforces its policy either way.
5. Optional: the code email's subject and text still say "sign in" if GoTrue's default magic-link template is in use. Reword it to "set up or reset your password" in the GoTrue mailer templates (**VERIFY** the setting names for the deployed GoTrue version).
6. Tell staff to use **Set up or reset your password** once.

## Code map

- `/login` and its action: `app/(auth)/login/`, `signInWithPasswordAction` in `app/(auth)/actions.ts`.
- Reset path: `app/(auth)/login/reset/`, `/login/verify`, `/auth/confirm`; the session mark that keeps it on the security page is in `lib/auth/session.ts` and `lib/auth/dal.ts`.
- Security page: `app/(staff)/settings/security/`.
- Account lookup for sign-in: `lookupLogin` in `lib/auth/directory.ts`, which calls the server-only database function `staff_login_lookup` (input with an @ is an email, anything else a username). It is an RPC, so what was typed travels in a POST body and never in a URL or access log.
- Provider calls: `signInWithPassword` and `updatePassword` in `lib/auth/supabase-provider.ts`.
- Demo accounts (fake auth, never production): `lib/auth/demo.ts`, public demo password and TOTP secret.
