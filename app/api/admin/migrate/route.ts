import { NextResponse } from "next/server"
import { isAuthenticated } from "@/lib/admin-auth"
import { query } from "@/lib/db"
import { SCHEMA_SQL, SEED_SQL } from "@/lib/migrate-sql"
import { isProductionEnv } from "@/lib/runtime-env"

export const runtime = "nodejs"
export const maxDuration = 60

/**
 * Applies the schema and demo seed. Guarded by MIGRATE_TOKEN so it can't be
 * triggered publicly. Safe to run repeatedly — all statements are idempotent.
 *
 *   curl -X POST /api/admin/migrate -H "x-migrate-token: <token>"
 *
 * Pass ?seed=true to also add demo contractors. Seeding is refused with 403 when
 * APP_ENV=production, even with a valid token; the schema step still works.
 */
export async function POST(req: Request) {
  const token = process.env.MIGRATE_TOKEN
  const tokenOk = Boolean(token) && req.headers.get("x-migrate-token") === token
  if (!tokenOk && !(await isAuthenticated())) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  }

  const url = new URL(req.url)
  const withSeed = url.searchParams.get("seed") === "true"
  if (withSeed && isProductionEnv()) {
    return NextResponse.json(
      {
        error: "seed_blocked_in_production",
        message: "Demo contractors can never be seeded through the migration endpoint in production.",
      },
      { status: 403 },
    )
  }
  const ran: string[] = []

  try {
    await query(SCHEMA_SQL)
    ran.push("schema")
    if (withSeed) {
      await query(SEED_SQL)
      ran.push("seed")
    }
    return NextResponse.json({ ok: true, ran })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.log("[v0] [migrate] failed:", message)
    return NextResponse.json({ error: "migration_failed", message, ran }, { status: 500 })
  }
}
