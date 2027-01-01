import { NextResponse } from "next/server"
import { isAuthenticated } from "@/lib/admin-auth"
import { describeDatabaseTarget, pingDatabase, pingReader, query, resolveDataDriver } from "@/lib/db"
import { repositoryStatus } from "@/lib/workflow/repository"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const EXPECTED_TABLES = [
  "contractors",
  "measurement_requests",
  "request_contractors",
  "report_files",
  "eagleview_orders",
  "eagleview_order_events",
  "eagleview_jobs",
  "eagleview_report_files",
]

export async function GET() {
  if (!(await isAuthenticated())) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  }

  const driver = resolveDataDriver()
  const usingDatabase = ["aurora", "db", "postgres", "auto", "url", "local"].includes(driver)

  // Only probe when a database is expected; memory mode is always "ok".
  const db = usingDatabase ? await pingDatabase() : { ok: true }
  const reader = usingDatabase && db.ok ? await pingReader() : undefined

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

  let repository: ReturnType<typeof repositoryStatus>
  try {
    repository = repositoryStatus()
  } catch (err) {
    repository = { driver: "memory", reason: (err as Error).message, runtimeFallback: false }
  }

  return NextResponse.json({
    driver,
    repositoryDriver: repository.driver,
    repositoryReason: repository.reason,
    runtimeFallback: repository.runtimeFallback,
    persistent: repository.driver === "postgres" && !repository.runtimeFallback && usingDatabase && db.ok,
    dbReachable: db.ok,
    readerReachable: reader?.ok,
    readerError: reader && !reader.ok ? reader.error : undefined,
    error: db.ok ? undefined : db.error,
    target: describeDatabaseTarget(),
    tables,
    schemaReady: tables ? EXPECTED_TABLES.every((t) => tables[t] !== null) : false,
  })
}
