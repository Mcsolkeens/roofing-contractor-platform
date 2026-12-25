import { NextResponse } from "next/server"
import { isAuthenticated } from "@/lib/admin-auth"
import {
  attachExistingReport,
  getOrderByRef,
  listOrdersNeedingReview,
  orderTrackingEnabled,
  queueSummary,
  resetForResubmit,
} from "@/lib/eagleview/orders"
import { enqueueJob } from "@/lib/eagleview/queue"
import { reportStorageKind } from "@/lib/eagleview/report-store"
import { getWebhookUrl } from "@/lib/eagleview/site-url"
import { runJobs } from "@/lib/eagleview/worker"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

/**
 * Admin view of the EagleView pipeline: order and queue counts, orders that need
 * a human, where reports are stored, and the webhook URL to register with EagleView.
 */
export async function GET() {
  if (!(await isAuthenticated())) return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  if (!orderTrackingEnabled()) return NextResponse.json({ error: "Order tracking needs the database driver" }, { status: 400 })

  const [summary, attention] = await Promise.all([queueSummary(), listOrdersNeedingReview()])
  return NextResponse.json({
    webhook: getWebhookUrl(),
    reportStorage: reportStorageKind(),
    ...summary,
    attention: attention.map((o) => ({
      refId: o.ref_id,
      status: o.status,
      reportId: o.report_id,
      needsReview: o.needs_review,
      reason: o.review_reason ?? o.last_error,
      updatedAt: o.updated_at,
    })),
  })
}

/**
 * Recovery actions for orders that need a person. Body: { action, refId, ... }
 *  - attach_report { reportId }  an uncertain order DID reach EagleView: link its report and resume tracking.
 *  - resubmit { confirm: true }  EagleView confirmed it has NO such order: submit again. This can create a
 *                                second paid order if the first one actually exists, hence the confirmation.
 *  - retry_download              re-queue report retrieval (never places an order).
 *  - run                         run the worker once now.
 */
export async function POST(request: Request) {
  if (!(await isAuthenticated())) return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  if (!orderTrackingEnabled()) return NextResponse.json({ error: "Order tracking needs the database driver" }, { status: 400 })

  const body = (await request.json().catch(() => null)) as {
    action?: string
    refId?: string
    reportId?: string
    eagleviewOrderId?: string
    confirm?: boolean
  } | null
  if (!body?.action) return NextResponse.json({ error: "action is required" }, { status: 400 })

  if (body.action === "run") return NextResponse.json(await runJobs({ budgetMs: 45_000 }))

  const order = body.refId ? await getOrderByRef(body.refId) : undefined
  if (!order) return NextResponse.json({ error: "Order not found" }, { status: 404 })

  if (body.action === "attach_report") {
    if (!body.reportId?.trim()) return NextResponse.json({ error: "reportId is required" }, { status: 400 })
    const ok = await attachExistingReport(order.id, body.reportId.trim(), body.eagleviewOrderId?.trim())
    if (ok) {
      await enqueueJob({
        type: "poll_status",
        orderId: order.id,
        reportId: body.reportId.trim(),
        dedupeKey: `poll:${order.id}:attached`,
      })
    }
    return NextResponse.json({ ok })
  }

  if (body.action === "resubmit") {
    if (body.confirm !== true) {
      return NextResponse.json(
        { error: "Re-submitting can create a second paid order. Confirm EagleView has no order for this reference, then send confirm: true." },
        { status: 400 },
      )
    }
    const ok = await resetForResubmit(order.id)
    if (ok) {
      await enqueueJob({
        type: "submit_order",
        orderId: order.id,
        dedupeKey: `submit:${order.id}:manual:${Date.now()}`,
        maxAttempts: 5,
      })
    }
    return NextResponse.json({ ok })
  }

  if (body.action === "retry_download") {
    if (!order.report_id) return NextResponse.json({ error: "Order has no report yet" }, { status: 400 })
    await enqueueJob({
      type: "download_report",
      orderId: order.id,
      reportId: order.report_id,
      dedupeKey: `download:${order.report_id}`,
      maxAttempts: 12,
    })
    return NextResponse.json({ ok: true })
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 })
}
