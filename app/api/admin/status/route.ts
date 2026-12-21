import { NextResponse } from "next/server"
import { isAuthenticated } from "@/lib/admin-auth"
import { pingDatabase } from "@/lib/db"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET() {
  if (!(await isAuthenticated())) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  }

  const driver = (process.env.DATA_DRIVER || "aurora").toLowerCase()
  const usingDatabase = ["aurora", "db", "postgres", "auto", "url", "local"].includes(driver)

  // Only probe when a database is expected; memory mode is always "ok".
  const db = usingDatabase ? await pingDatabase() : { ok: true }

  return NextResponse.json({
    driver,
    persistent: usingDatabase && db.ok,
    dbReachable: db.ok,
    error: db.ok ? undefined : db.error,
  })
}
