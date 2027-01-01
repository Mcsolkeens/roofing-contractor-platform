import { NextResponse } from "next/server"
import { isAuthenticated } from "@/lib/admin-auth"
import { describeDatabaseTarget, pingDatabase, pingReader, query, resolveDataDriver } from "@/lib/db"
import { CONTRACTOR_ADDED_COLUMNS } from "@/lib/migrate-sql"
import { describeMeasurementConfig } from "@/lib/providers/measurement"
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

type LiveColumn = {
  column_name: string
  data_type: string
  character_maximum_length: number | null
  is_nullable: "YES" | "NO"
}

/** Read-only comparison of the live contractors table with the columns the schema script adds. */
async function describeContractorColumns() {
  try {
    const { rows } = await query<LiveColumn>(
      `SELECT column_name, data_type, character_maximum_length, is_nullable
         FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'contractors'
        ORDER BY ordinal_position`,
    )
    const live = new Map(rows.map((row) => [row.column_name, row]))
    const missing: string[] = []
    const mismatched: { column: string; expected: string; actual: string }[] = []

    for (const expected of CONTRACTOR_ADDED_COLUMNS) {
      const actual = live.get(expected.name)
      if (!actual) {
        missing.push(expected.name)
        continue
      }
      const actualNullable = actual.is_nullable === "YES"
      const sameShape =
        actual.data_type === expected.dataType &&
        (expected.maxLength === null || actual.character_maximum_length === expected.maxLength) &&
        actualNullable === expected.nullable
      if (!sameShape) {
        const describe = (type: string, length: number | null, nullable: boolean) =>
          `${type}${length ? `(${length})` : ""} ${nullable ? "NULL" : "NOT NULL"}`
        mismatched.push({
          column: expected.name,
          expected: describe(expected.dataType, expected.maxLength, expected.nullable),
          actual: describe(actual.data_type, actual.character_maximum_length, actualNullable),
        })
      }
    }

    const expectedNames = new Set<string>(CONTRACTOR_ADDED_COLUMNS.map((column) => column.name))
    const constraints = await query<{ definition: string }>(
      `SELECT pg_get_constraintdef(oid) AS definition
         FROM pg_constraint
        WHERE conrelid = to_regclass('contractors') AND contype IN ('c', 'u', 'f')`,
    )

    return {
      present: CONTRACTOR_ADDED_COLUMNS.map((column) => column.name).filter((name) => live.has(name)),
      missing,
      mismatched,
      otherColumns: rows.map((row) => row.column_name).filter((name) => !expectedNames.has(name)),
      constraints: constraints.rows.map((row) => row.definition),
    }
  } catch {
    return { error: "contractors columns could not be read" }
  }
}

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

  const contractorColumns = usingDatabase && db.ok && tables?.contractors !== null ? await describeContractorColumns() : undefined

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
    contractorColumns,
    measurement: describeMeasurementConfig(),
    schemaReady: tables ? EXPECTED_TABLES.every((t) => tables[t] !== null) : false,
  })
}
