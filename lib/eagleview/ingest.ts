import { EAGLEVIEW_STATUS_COMPLETED } from "@/lib/providers/eagleview-webhook"
import { enqueueJob } from "@/lib/eagleview/queue"
import {
  applyStatus,
  getOrderByRef,
  getOrderByReportId,
  linkReport,
  recordEvent,
  type OrderRow,
} from "@/lib/eagleview/orders"

export interface StatusNotification {
  refId: string
  reportId: string
  statusId: number
  subStatusId: number
  source: "webhook" | "poll"
}

export interface IngestResult {
  /** Null when the report is not one of ours (e.g. ordered by hand in the EagleView portal). */
  order: OrderRow | null
  /** False when this exact notification was already processed (a replay). */
  firstTime: boolean
  downloadQueued: boolean
}

export function downloadJobKey(reportId: string): string {
  return `download:${reportId}`
}

/**
 * Single entry point for every status notification, from the webhook or from
 * polling. Safe to call any number of times with the same notification:
 *  - the event log dedupes on report + status + sub-status,
 *  - status never moves backwards (completed stays completed),
 *  - the download job has one fixed dedupe key per report, so it is queued once.
 */
export async function ingestStatusNotification(n: StatusNotification): Promise<IngestResult> {
  let order = n.refId ? await getOrderByRef(n.refId) : undefined
  if (!order) order = await getOrderByReportId(n.reportId)

  if (order && !order.report_id) {
    // The webhook beat our own PlaceOrder bookkeeping: learn the report id from it.
    await linkReport(order.id, n.reportId)
  }

  const firstTime = await recordEvent({
    orderId: order?.id ?? null,
    refId: n.refId,
    reportId: n.reportId,
    source: n.source,
    statusId: n.statusId,
    subStatusId: n.subStatusId,
    dedupeKey: `${n.reportId}:${n.statusId}:${n.subStatusId}`,
  })

  const updated = order ? await applyStatus(order.id, n.statusId, n.subStatusId) : undefined

  let downloadQueued = false
  if (n.statusId === EAGLEVIEW_STATUS_COMPLETED && updated?.status !== "AVAILABLE") {
    // Queue only: the webhook never downloads. Retried ~12 times with backoff (hours),
    // then the sweep revives it. Retrying a download never re-orders.
    await enqueueJob({
      type: "download_report",
      orderId: order?.id ?? null,
      reportId: n.reportId,
      dedupeKey: downloadJobKey(n.reportId),
      maxAttempts: 12,
    })
    downloadQueued = true
  }

  return { order: updated ?? order ?? null, firstTime, downloadQueued }
}
