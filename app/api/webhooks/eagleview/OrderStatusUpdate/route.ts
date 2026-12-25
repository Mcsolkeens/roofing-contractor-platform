import { after, NextResponse } from "next/server"
import {
  EAGLEVIEW_STATUS_COMPLETED,
  verifyOrderStatusUpdate,
  WebhookAuthError,
} from "@/lib/providers/eagleview-webhook"
import { handleReportCompleted } from "@/lib/workflow/measurement-workflow"
import { orderTrackingEnabled } from "@/lib/eagleview/orders"
import { ingestStatusNotification } from "@/lib/eagleview/ingest"
import { runJobs } from "@/lib/eagleview/worker"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

const ATTEMPTS = 3
const RETRY_DELAY_MS = 10_000

/** Fallback for deployments without the order tables (DATA_DRIVER=memory). */
async function deliverWithRetry(reportId: string) {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const outcome = await handleReportCompleted(reportId)
      console.log("[eagleview-webhook] report", reportId, "->", outcome)
      return
    } catch (err) {
      console.log("[eagleview-webhook] attempt", attempt, "failed for report", reportId, (err as Error).message)
      if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
    }
  }
}

/**
 * EagleView calls this URL (GET) whenever a report's status changes. Register it
 * in the EagleView developer portal as `<site>/api/webhooks/eagleview/OrderStatusUpdate`.
 *
 * The handler only verifies the JWT, records the status and queues work, then
 * returns, so it stays fast under heavy load. The report download and email run
 * in the background queue. Replays of the same notification are harmless.
 */
export async function GET(request: Request) {
  try {
    const update = await verifyOrderStatusUpdate(request)

    if (!orderTrackingEnabled()) {
      if (update.statusId !== EAGLEVIEW_STATUS_COMPLETED) {
        return NextResponse.json({ received: true, action: "ignored", statusId: update.statusId })
      }
      after(() => deliverWithRetry(update.reportId))
      return NextResponse.json({ received: true, action: "delivering", reportId: update.reportId })
    }

    const result = await ingestStatusNotification({ ...update, source: "webhook" })

    // Start the queued download now instead of waiting for the next cron tick.
    if (result.downloadQueued) {
      after(() => runJobs({ budgetMs: 40_000 }).catch((err) => console.log("[eagleview-webhook] worker:", err.message)))
    }

    return NextResponse.json({
      received: true,
      action: result.downloadQueued ? "queued" : "recorded",
      duplicate: !result.firstTime,
      statusId: update.statusId,
    })
  } catch (err) {
    if (err instanceof WebhookAuthError) {
      console.log("[eagleview-webhook] rejected:", err.message)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }
    console.log("[eagleview-webhook] error:", (err as Error).message)
    // 5xx makes EagleView retry the notification, which is safe because ingest is idempotent.
    return NextResponse.json({ error: "Server error" }, { status: 500 })
  }
}
