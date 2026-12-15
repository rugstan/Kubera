// Demo accounts for fake-auth mode (AUTH_PROVIDER=fake, never production).
// The e2e suite signs in as these. The password and the TOTP secret are
// public on purpose: they only ever unlock in-memory demo data, and fake mode
// is refused in production (lib/auth/config.ts).

import { FakeAuthProvider } from "./fake-provider";
import { MemoryDirectory } from "./directory";
import type { Profile, Role } from "./types";

export const DEMO_TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

/**
 * Every demo account's password, seeded directly into the fake provider. It is
 * public, so lib/auth/password-policy.ts refuses it as a new password for any
 * account. scripts/axe.ts keeps a copy, as it does of the TOTP secret.
 */
export const DEMO_PASSWORD = "harbor-lantern-demo-2026";

/**
 * Kept for the e2e password reset (e2e/staff.spec.ts), which changes its
 * password and username. Other tests must not sign in as it.
 */
export const DEMO_RESET_EMAIL = "reset@corin.test";

export type DemoAccount = { id: string; email: string; roles: Role[]; totp: boolean; username?: string; profile: Partial<Profile> };

export const DEMO_ACCOUNTS: DemoAccount[] = [
  {
    id: "00000000-0000-4000-8000-0000000000b1",
    email: "broker@corin.test",
    roles: ["broker"],
    totp: true,
    username: "demo.broker",
    profile: {
      fullName: "Demo Broker",
      title: "Managing Director",
      dreLicenseNumber: "01234567",
      dreLicenseType: "broker",
      dreLicenseExpiresOn: "2029-06-30",
      dreLicenseVerifiedAt: "2026-10-01T00:00:00.000Z",
    },
  },
  {
    // A second licensed broker: an override a broker requested is approved by someone else.
    id: "00000000-0000-4000-8000-0000000000b2",
    email: "broker2@corin.test",
    roles: ["broker"],
    totp: true,
    profile: {
      fullName: "Demo Second Broker",
      title: "Director",
      dreLicenseNumber: "01234568",
      dreLicenseType: "broker",
      dreLicenseExpiresOn: "2029-06-30",
      dreLicenseVerifiedAt: "2026-10-01T00:00:00.000Z",
    },
  },
  {
    id: "00000000-0000-4000-8000-0000000000a1",
    email: "analyst@corin.test",
    roles: ["analyst"],
    totp: false,
    profile: { fullName: "Demo Analyst", title: "Analyst" },
  },
  {
    id: "00000000-0000-4000-8000-0000000000ad",
    email: "admin@corin.test",
    roles: ["admin"],
    totp: true,
    profile: { fullName: "Demo Admin", title: "Operations" },
  },
  {
    id: "00000000-0000-4000-8000-0000000000c1",
    email: "borrower@corin.test",
    roles: ["borrower"],
    totp: false,
    profile: { fullName: "Demo Borrower" },
  },
  {
    // The password reset e2e account (DEMO_RESET_EMAIL).
    id: "00000000-0000-4000-8000-0000000000a2",
    email: DEMO_RESET_EMAIL,
    roles: ["analyst"],
    totp: true,
    profile: { fullName: "Demo Reset Analyst", title: "Analyst" },
  },
];

export function demoProfile(a: DemoAccount): Profile {
  return {
    id: a.id,
    email: a.email,
    fullName: a.profile.fullName ?? null,
    title: a.profile.title ?? null,
    active: true,
    dreLicenseNumber: a.profile.dreLicenseNumber ?? null,
    dreLicenseType: a.profile.dreLicenseType ?? null,
    dreLicenseExpiresOn: a.profile.dreLicenseExpiresOn ?? null,
    dreLicenseVerifiedAt: a.profile.dreLicenseVerifiedAt ?? null,
    phone: a.profile.phone ?? null,
  };
}

export function seedDemoAccounts(provider: FakeAuthProvider, directory: MemoryDirectory): void {
  for (const a of DEMO_ACCOUNTS) {
    provider.addUser({ id: a.id, email: a.email, totpSecret: a.totp ? DEMO_TOTP_SECRET : undefined, password: DEMO_PASSWORD });
    directory.set(demoProfile(a), a.roles, a.username);
  }
}
