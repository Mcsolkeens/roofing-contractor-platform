/**
 * Background worker for the EagleView job queue.
 *
 * Triggered two ways, both through runJobs():
 *   - right after a submission or webhook (via after()), so work starts at once;
 *   - by the cron route, which also runs the polling fallback.
 *
 * Concurrency is capped across ALL invocations (see claimJobs), so 100+ orders
 * an hour never means 100 simultaneous EagleView calls or open HTTP requests.
 *
 * Three rules protect against duplicate paid orders and lost reports:
 *   1. PlaceOrder is attempted at most once per order (claimSubmission). An
 *      ambiguous outcome (timeout, 5xx) holds the order for review; it is never
 *      re-submitted automatically.
 *   2. A completed report is downloaded with GetReport/GetReportFile only. A failed
 *      download is retried with backoff and never touches PlaceOrder.
 *   3. Every step is claimed atomically in the database, so duplicate webhooks or
 *      overlapping workers cannot download, store or email twice.
 */

import {
  getMeasurementProvider,
  annotateMockJob,
  OrderNotPlacedError,
  OrderRejectedError,
  type ReportFile,
} from "@/lib/providers/measurement"
import { getEmailProvider } from "@/lib/providers/email"
import { getMeasurementRequestRepository, getContractorRepository } from "@/lib/workflow/repository"
import { adminEmail, handleReportCompleted } from "@/lib/workflow/measurement-workflow"
import { ingestStatusNotification } from "@/lib/eagleview/ingest"
import { putReportObject, reportStorageKind } from "@/lib/eagleview/report-store"
import { absoluteUrl } from "@/lib/eagleview/site-url"
import { claimJobs, enqueueJob, finishJob, retryJob } from "@/lib/eagleview/queue"
import {
  claimDownload,
  claimNotification,
  claimSubmission,
  flagForReview,
  getOrderById,
  markAvailable,
  markNotified,
  markOrderFailed,
  markSubmissionUncertain,
  markSubmitted,
  noteOrderError,
  releaseDownload,
  releaseNotification,
  releaseSubmission,
  saveReportFile,
  sweepOrders,
  type JobRow,
  type OrderRow,
  type ReportFileKind,
} from "@/lib/eagleview/orders"

const MAX_CONCURRENT_JOBS = Number(process.env.EAGLEVIEW_MAX_CONCURRENT_JOBS ?? 5)
const POLL_STALE_MINUTES = Number(process.env.EAGLEVIEW_POLL_STALE_MINUTES ?? 30)

/** Raised for errors a retry cannot fix (the order was refused). */
class PermanentJobError extends Error {}

function backoffMs(attempts: number): number {
  return Math.min(30 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1))
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/* ------------------------------ Submit ------------------------------ */

async function submitOrderJob(job: JobRow): Promise<void> {
  const order = job.order_id ? await getOrderById(job.order_id) : undefined
  if (!order) return

  // The one and only right to call PlaceOrder. If it is not granted, the order
  // was already attempted (or is held for review): never place it again.
  if (!(await claimSubmission(order.id))) return

  const provider = getMeasurementProvider()
  const stored = order.address_json as { display?: string; structured?: Record<string, unknown> }
  const structured = (stored.structured ?? {}) as {
    address: string
    city: string
    state: string
    zip: string
    country?: string
  }
  const display = stored.display ?? structured.address

  let placed
  try {
    placed = await provider.createJob(display, structured, { scopes: order.scopes, refId: order.ref_id })
  } catch (err) {
    const message = (err as Error).message
    if (err instanceof OrderNotPlacedError) {
      // Provably never reached EagleView (rate limit, auth): safe to retry later.
      await releaseSubmission(order.id, message)
      throw err
    }
    if (err instanceof OrderRejectedError) throw new PermanentJobError(message)
    // Timeout, network drop or 5xx: EagleView may or may not have the order.
    await markSubmissionUncertain(order.id, message)
    return
  }

  if (!placed.id) {
    await markSubmissionUncertain(order.id, "EagleView responded without a report id", placed.orderId)
    return
  }

  // EagleView has accepted (and will bill) this order: recording it is the priority.
  let saved = false
  for (let attempt = 0; attempt < 3 && !saved; attempt++) {
    try {
      await markSubmitted(order.id, { reportId: placed.id, eagleviewOrderId: placed.orderId })
      saved = true
    } catch (err) {
      console.log("[eagleview-worker] could not save accepted order, retrying:", (err as Error).message)
      await sleep(500 * (attempt + 1))
    }
  }
  if (!saved) {
    await markSubmissionUncertain(
      order.id,
      `EagleView accepted the order (report ${placed.id}) but saving it failed`,
      placed.orderId,
    ).catch(() => {})
    return
  }

  try {
    const requestRepo = getMeasurementRequestRepository()
    if (order.request_id) {
      const request = await requestRepo.findById(order.request_id)
      annotateMockJob(placed.id, {
        address: display,
        postalCode: structured.zip,
        product: request?.product ?? "",
        color: request?.color ?? "",
      })
      await requestRepo.update(order.request_id, {
        jobId: placed.id,
        provider: placed.provider,
        status: "measurement_ordered",
      })
    }
  } catch (err) {
    // The order itself is safely recorded; this link is bookkeeping only.
    console.log("[eagleview-worker] could not link request to report:", (err as Error).message)
  }

  // The mock provider is ready instantly, so check it now. Real EagleView orders
  // take hours: the webhook (or the polling sweep) reports on them later.
  if (placed.provider === "mock") {
    await enqueueJob({
      type: "poll_status",
      orderId: order.id,
      reportId: placed.id,
      dedupeKey: `poll:${order.id}:initial`,
    })
  }
}

/* ------------------------------- Poll ------------------------------- */

async function pollStatusJob(job: JobRow): Promise<void> {
  const order = job.order_id ? await getOrderById(job.order_id) : undefined
  if (!order || !order.report_id) return
  if (["COMPLETED", "DOWNLOADING", "AVAILABLE", "FAILED"].includes(order.status)) return

  const provider = getMeasurementProvider()
  let codes: { statusId: number; subStatusId: number }
  if (provider.getReportStatusCodes) {
    codes = await provider.getReportStatusCodes(order.report_id)
  } else {
    const status = await provider.getStatus(order.report_id)
    codes = { statusId: status.status === "ready" ? 5 : 2, subStatusId: 0 }
  }

  await ingestStatusNotification({
    refId: order.ref_id,
    reportId: order.report_id,
    statusId: codes.statusId,
    subStatusId: codes.subStatusId,
    source: "poll",
  })
}

/* ---------------------------- Download ---------------------------- */

async function storeFile(order: OrderRow, reportId: string, kind: ReportFileKind, file: ReportFile): Promise<void> {
  const bytes = Buffer.from(file.base64, "base64")
  const safeName = file.filename.replace(/[^\w.\-]+/g, "_")
  const stored = await putReportObject(`eagleview/${order.ref_id}/${safeName}`, bytes, file.contentType)
  await saveReportFile({
    orderId: order.id,
    reportId,
    kind,
    storage: stored.storage,
    storageKey: stored.key,
    filename: file.filename,
    contentType: file.contentType,
    sizeBytes: stored.sizeBytes,
    sha256: stored.sha256,
  })
}

/**
 * Retrieve the report and save it. The order is only marked AVAILABLE once every
 * file is stored. Any failure releases the claim and throws, so the queue retries
 * with backoff; PlaceOrder is never involved.
 */
async function downloadReportJob(job: JobRow): Promise<void> {
  const reportId = job.report_id
  if (!reportId) return
  const order = job.order_id ? await getOrderById(job.order_id) : undefined

  // A completed report with no order row (ordered by hand in the EagleView portal): email it to the admin.
  if (!order) {
    const outcome = await handleReportCompleted(reportId)
    if (outcome.status !== "ready") throw new Error(`report ${outcome.status}`)
    return
  }

  if (order.status === "AVAILABLE") {
    await notifyAvailable(order)
    return
  }
  if (order.status === "FAILED") return

  const claimed = await claimDownload(order.id)
  // Another worker holds it, or the order is not COMPLETED yet (the sweep revives it if a worker dies).
  if (!claimed) return

  try {
    const provider = getMeasurementProvider()
    const status = await provider.getStatus(reportId)
    if (status.status === "failed") throw new PermanentJobError("EagleView reports the report as failed")
    if (status.status !== "ready") throw new Error("completion notified but the report files are not ready yet")

    await storeFile(claimed, reportId, "report_pdf", await provider.downloadReport(reportId))
    try {
      await storeFile(claimed, reportId, "measurements", await provider.downloadMaterials(reportId))
    } catch (err) {
      // The measurements file is secondary: tolerate it missing for the first few tries, then give up on it.
      if (claimed.download_attempts < 3) throw err
      console.log("[eagleview-worker] measurements file unavailable, continuing without it:", (err as Error).message)
    }

    await markAvailable(order.id)
  } catch (err) {
    await releaseDownload(order.id, (err as Error).message)
    throw err
  }

  const available = await getOrderById(order.id)
  if (available) await notifyAvailable(available)
}

/* ---------------------------- Notification ---------------------------- */

async function notifyAvailable(order: OrderRow): Promise<void> {
  if (order.notified_at) return
  if (!(await claimNotification(order.id))) return

  try {
    const requestRepo = getMeasurementRequestRepository()
    const request = order.request_id ? await requestRepo.findById(order.request_id) : undefined
    const contractors =
      request && request.contractorIds.length > 0 ? await getContractorRepository().findByIds(request.contractorIds) : []

    const links = [
      { label: "Roof measurement report (PDF)", kind: "report_pdf" },
      { label: "Measurements data", kind: "measurements" },
    ]
      .map((l) => `<li><a href="${absoluteUrl(`/api/admin/reports/${order.ref_id}?file=${l.kind}`)}">${l.label}</a></li>`)
      .join("")

    const preferred = contractors.length
      ? contractors.map((c) => `${c.company} (${c.email})`).join(", ")
      : "None selected — assign from the dashboard"

    await getEmailProvider().send({
      to: adminEmail(),
      subject: `Roof report ready — ${order.ref_id}`,
      html: `<p><strong>EagleView report received for order ${order.ref_id}.</strong></p>
        <ul>
          <li><strong>Address:</strong> ${request?.address || request?.postalCode || "n/a"}</li>
          <li><strong>Product / color:</strong> ${request?.product ?? "n/a"} / ${request?.color || "n/a"}</li>
          <li><strong>Homeowner email:</strong> ${request?.homeownerEmail ?? "not provided"}</li>
          <li><strong>Homeowner-preferred contractors:</strong> ${preferred}</li>
        </ul>
        <p>The report is stored securely${reportStorageKind() === "s3" ? " in Amazon S3" : ""}. Sign in as admin, then use these links (each opens a short-lived secure download):</p>
        <ul>${links}</ul>`,
    })
    await markNotified(order.id)
    if (request) await requestRepo.update(request.id, { status: "contractors_notified" })
  } catch (err) {
    await releaseNotification(order.id, (err as Error).message)
    throw err
  }
}

/* ------------------------------- Runner ------------------------------- */

async function runJob(job: JobRow): Promise<void> {
  try {
    if (job.job_type === "submit_order") await submitOrderJob(job)
    else if (job.job_type === "poll_status") await pollStatusJob(job)
    else await downloadReportJob(job)
    await finishJob(job)
  } catch (err) {
    const message = (err as Error).message
    console.log(`[eagleview-worker] ${job.job_type} job ${job.id} failed:`, message)

    if (err instanceof PermanentJobError) {
      if (job.order_id) {
        if (job.job_type === "submit_order") await markOrderFailed(job.order_id, message)
        else await flagForReview(job.order_id, message)
      }
      await retryJob({ ...job, attempts: job.max_attempts }, message, 0)
      return
    }

    const failedForGood = await retryJob(job, message, backoffMs(job.attempts))
    if (failedForGood && job.order_id) {
      if (job.job_type === "submit_order") {
        // Never reached EagleView after every retry: nothing was ordered or charged.
        await markOrderFailed(job.order_id, message)
      } else {
        await noteOrderError(job.order_id, message)
        if (job.job_type === "download_report") {
          await flagForReview(job.order_id, `Report download failed after all retries: ${message}`)
        }
      }
    }
  }
}

export interface RunJobsOptions {
  /** Stop claiming new work after this many ms (keeps us inside the function timeout). */
  budgetMs?: number
  /** Run the polling-fallback sweep first (cron only). */
  sweep?: boolean
}

export interface RunJobsResult {
  processed: number
  sweep?: { polls: number; stranded: number; uncertain: number }
}

export async function runJobs(options: RunJobsOptions = {}): Promise<RunJobsResult> {
  const deadline = Date.now() + (options.budgetMs ?? 45_000)
  const result: RunJobsResult = { processed: 0 }

  if (options.sweep) result.sweep = await sweepOrders(POLL_STALE_MINUTES)

  while (Date.now() < deadline) {
    const jobs = await claimJobs(MAX_CONCURRENT_JOBS, MAX_CONCURRENT_JOBS)
    if (jobs.length === 0) break
    await Promise.allSettled(jobs.map(runJob))
    result.processed += jobs.length
  }
  return result
}
