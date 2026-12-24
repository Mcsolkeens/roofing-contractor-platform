import { after, NextResponse } from "next/server"
import {
  EAGLEVIEW_STATUS_COMPLETED,
  verifyOrderStatusUpdate,
  WebhookAuthError,
} from "@/lib/providers/eagleview-webhook"
import { handleReportCompleted } from "@/lib/workflow/measurement-workflow"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

const ATTEMPTS = 3
const RETRY_DELAY_MS = 10_000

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
 * Only a completed report (StatusId 5) triggers delivery; everything else is
 * acknowledged and ignored. The daily cron stays as a safety net.
 */
export async function GET(request: Request) {
  try {
    const update = await verifyOrderStatusUpdate(request)

    if (update.statusId !== EAGLEVIEW_STATUS_COMPLETED) {
      return NextResponse.json({ received: true, action: "ignored", statusId: update.statusId })
    }

    after(() => deliverWithRetry(update.reportId))
    return NextResponse.json({ received: true, action: "delivering", reportId: update.reportId })
  } catch (err) {
    if (err instanceof WebhookAuthError) {
      console.log("[eagleview-webhook] rejected:", err.message)
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }
    console.log("[eagleview-webhook] error:", (err as Error).message)
    return NextResponse.json({ error: "Server error" }, { status: 500 })
  }
}
