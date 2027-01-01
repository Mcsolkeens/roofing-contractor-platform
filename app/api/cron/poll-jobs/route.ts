import { NextResponse } from "next/server"
import { getMeasurementRequestRepository } from "@/lib/workflow/repository"
import { processMeasurementJob } from "@/lib/workflow/measurement-workflow"
import { orderTrackingEnabled, queueSummary } from "@/lib/eagleview/orders"
import { runJobs } from "@/lib/eagleview/worker"
import { appEnvironment } from "@/lib/runtime-env"

export const runtime = "nodejs"
// Never cache — this must run fresh on every scheduled invocation.
export const dynamic = "force-dynamic"
export const maxDuration = 60

/**
 * Scheduled worker. Vercel Cron hits this every minute (see vercel.json).
 *
 * With order tracking on it:
 *   1. sweeps for orders that missed a webhook and queues a status poll for each,
 *   2. re-queues completed orders whose delivery never finished,
 *   3. drains the job queue (submit orders, poll status, download + email reports).
 *
 * Without the order tables (DATA_DRIVER=memory) it falls back to the old
 * in-progress request poll.
 *
 * Scheduler-neutral: any scheduler can call this URL every minute (Vercel Cron,
 * Amazon EventBridge Scheduler, cron on a server). It must send
 * `Authorization: Bearer <WORKER_SECRET>`. Vercel Cron sends `CRON_SECRET` the
 * same way, so CRON_SECRET is accepted when WORKER_SECRET is not set.
 */
function authorized(request: Request): boolean {
  const secret = process.env.WORKER_SECRET ?? process.env.CRON_SECRET
  // No secret: only open for local development. Preview and Production reject
  // every call rather than exposing a publicly triggerable worker.
  if (!secret) return appEnvironment() === "development"
  return request.headers.get("authorization") === `Bearer ${secret}`
}

async function runLegacyPoll() {
  const requestRepo = getMeasurementRequestRepository()
  const pending = await requestRepo.listInProgress()
  const results: { jobId: string; requestId: string; status: string }[] = []

  for (const req of pending) {
    if (!req.jobId) continue
    try {
      const outcome = await processMeasurementJob(req.jobId)
      results.push({ jobId: req.jobId, requestId: req.id, status: outcome.status })
    } catch (err) {
      console.log("[v0] [cron/poll-jobs] job failed:", req.jobId, (err as Error).message)
      results.push({ jobId: req.jobId, requestId: req.id, status: "error" })
    }
  }

  return { checked: pending.length, results }
}

export async function GET(request: Request) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }
  try {
    if (!orderTrackingEnabled()) return NextResponse.json(await runLegacyPoll())

    const run = await runJobs({ sweep: true, budgetMs: 50_000 })
    return NextResponse.json({ ...run, queue: await queueSummary() })
  } catch (err) {
    console.log("[cron/poll-jobs] error:", (err as Error).message)
    return NextResponse.json({ error: "Worker run failed" }, { status: 500 })
  }
}

// Allow manual POST triggering too (handy for local testing).
export async function POST(request: Request) {
  return GET(request)
}
