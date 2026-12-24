import { NextResponse } from "next/server"
import { isAuthenticated } from "@/lib/admin-auth"
import { pingDatabase, query } from "@/lib/db"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const EXPECTED_TABLES = ["contractors", "measurement_requests", "request_contractors", "report_files"]

export async function GET() {
  if (!(await isAuthenticated())) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  }

  const driver = (process.env.DATA_DRIVER || "aurora").toLowerCase()
  const usingDatabase = ["aurora", "db", "postgres", "auto", "url", "local"].includes(driver)

  // Only probe when a database is expected; memory mode is always "ok".
  const db = usingDatabase ? await pingDatabase() : { ok: true }

  let tables: Record<string, number | null> | undefined
  if (usingDatabase && db.ok) {
    tables = {}
    for (const table of EXPECTED_TABLES) {
      try {
        const { rows } = await query<{ count: string }>(`SELECT count(*)::text AS count FROM ${table}`)
        tables[table] = Number(rows[0]?.count ?? 0)
      } catch {
        tables[table] = null
      }
    }
  }

  return NextResponse.json({
    driver,
    persistent: usingDatabase && db.ok,
    dbReachable: db.ok,
    error: db.ok ? undefined : db.error,
    awsAccountId: process.env.ROOFPITCH_NEW_AWS_ACCOUNT_ID,
    awsRegion: process.env.ROOFPITCH_NEW_AWS_REGION,
    clusterHost: process.env.ROOFPITCH_NEW_PGHOST,
    tables,
    schemaReady: tables ? EXPECTED_TABLES.every((t) => tables[t] !== null) : false,
  })
}
