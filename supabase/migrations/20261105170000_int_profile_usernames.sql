-- Staff usernames: staff sign in with a username or their email, a password
-- and an authenticator code (app/(auth)/login, lib/auth/directory.ts).
--
-- profiles.username  optional; lower case, unique, 3 to 32 characters of
--                    a-z 0-9 . _ - starting with a letter or number
--                    (lib/auth/username.ts holds the same pattern).
--
-- Access. Reads follow the existing profiles policies: everyone reads their
-- own row and staff with an MFA session read every row. Writes go through the
-- server only (/settings/security, with the service role): `authenticated` has
-- no UPDATE privilege on the column, so nobody can set a username, their own
-- or anyone else's, with their own access token.
--
-- Additive and safe to re-run. The app works before it is applied: a username
-- lookup then finds no one and email + password sign-in carries on.

alter table public.profiles
  add column if not exists username text
    constraint profiles_username_format check (username is null or username ~ '^[a-z0-9][a-z0-9._-]{2,31}$');

create unique index if not exists profiles_username_idx on public.profiles (username);

-- The column-level UPDATE grants on profiles (full_name, title, phone and the
-- admin-managed license fields) do not include it; say so explicitly.
revoke update (username) on public.profiles from anon, authenticated;
