import { cookies } from "next/headers"
import { createHash } from "node:crypto"
import { appEnvironment } from "@/lib/runtime-env"

/**
 * Minimal admin auth: a single shared password (ADMIN_PASSWORD) exchanged for
 * an httpOnly cookie holding a hash of that password. Enough to gate the admin
 * dashboard for a small team. Swap for Better Auth / SSO when you add real
 * per-user admin accounts.
 */

const COOKIE = "rp_admin"

/**
 * The admin password comes only from ADMIN_PASSWORD. The "roofpitch-admin"
 * convenience default exists for local development alone; on Preview and
 * Production a missing password locks the admin out instead of opening it.
 */
function adminPassword(): string | null {
  const configured = process.env.ADMIN_PASSWORD
  if (configured) return configured
  return appEnvironment() === "development" ? "roofpitch-admin" : null
}

function expectedToken(): string | null {
  const secret = adminPassword()
  return secret ? createHash("sha256").update(secret).digest("hex") : null
}

export function verifyPassword(password: string): boolean {
  const expected = expectedToken()
  return expected !== null && createHash("sha256").update(password).digest("hex") === expected
}

export async function createSession(): Promise<void> {
  const token = expectedToken()
  if (!token) return
  const jar = await cookies()
  jar.set(COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 8, // 8 hours
  })
}

export async function destroySession(): Promise<void> {
  const jar = await cookies()
  jar.delete(COOKIE)
}

export async function isAuthenticated(): Promise<boolean> {
  const token = expectedToken()
  if (!token) return false
  const jar = await cookies()
  return jar.get(COOKIE)?.value === token
}
