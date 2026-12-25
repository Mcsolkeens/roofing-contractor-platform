/**
 * Background worker for the EagleView job queue.
 *
 * Triggered two ways, both through runJobs():
 *   - right after a submission or webhook (via after()), so work starts at once;
 *   - by the cron route every minute, which also runs the polling fallback.
 *
 * Concurrency is capped across ALL invocations (see claimJobs), so 100+ orders
 * an hour never means 100 simultaneous EagleView calls or open HTTP requests.
 */

import { getMeasurementProvider, annotateMockJob } from "@/lib/providers/measurement"
import { resolveEagleViewProducts } from "@/lib/quote-scope"
import { getMeasurementRequestRepository } from "@/lib/workflow/repository"
import { handleReportCompleted } from "@/lib/workflow/measurement-workflow"
import { ingestStatusNotification } from "@/lib/eagleview/ingest"
import {
  claimDelivery,
  claimJobs,
  enqueueJob,
  finishJob,
  getOrderById,
  markDelivered,
  markOrderFailed,
  markSubmitted,
  noteOrderError,
  releaseDelivery,
  retryJob,
  sweepOrders,
  type JobRow,
} from "@/lib/eagleview/orders"

const MAX_CONCURRENT_JOBS = Number(process.env.EAGLEVIEW_MAX_CONCURRENT_JOBS ?? 5)
const POLL_STALE_MINUTES = Number(process.env.EAGLEVIEW_POLL_STALE_MINUTES ?? 30)

/** Raised for errors a retry cannot fix (bad request, rejected order). */
class PermanentJobError extends Error {}

function backoffMs(attempts: number): number {
  return Math.min(30 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1))
}

/* ------------------------------ Handlers ------------------------------ */

async function submitOrderJob(job: JobRow): Promise<void> {
  const order = job.order_id ? await getOrderById(job.order_id) : undefined
  if (!order) return
  // Already placed with EagleView: never place a second (charged) order.
  if (order.report_id || order.status !== "pending") return

  const provider = getMeasurementProvider()
  const stored = order.address_json as { display?: string; structured?: Record<string, unknown> }
  const structured = (stored.structured ?? {}) as {
    address: string
    city: string
    state: string
    zip: string
  }
  const display = stored.display ?? structured.address

  let placed
  try {
    placed = await provider.createJob(display, structured, { scopes: order.scopes, refId: order.ref_id })
  } catch (err) {
    const message = (err as Error).message
    // A 4xx (other than timeout / rate limit) will fail identically on every retry.
    const status = Number(/\((\d{3})\)/.exec(message)?.[1])
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      throw new PermanentJobError(message)
    }
    throw err
  }
  if (!placed.id) throw new PermanentJobError("EagleView accepted the order but returned no report id")

  await markSubmitted(order.id, { reportId: placed.id, eagleviewOrderId: placed.orderId })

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

async function pollStatusJob(job: JobRow): Promise<void> {
  const order = job.order_id ? await getOrderById(job.order_id) : undefined
  if (!order || !order.report_id) return
  if (order.status === "delivered" || order.status === "failed") return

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

async function downloadReportJob(job: JobRow): Promise<"done" | { retryIn: number; reason: string }> {
  const reportId = job.report_id
  if (!reportId) return "done"
  const order = job.order_id ? await getOrderById(job.order_id) : undefined

  // A report we have no order row for (ordered by hand): deliver it once, no claim to track.
  if (!order) {
    const outcome = await handleReportCompleted(reportId)
    return outcome.status === "ready" ? "done" : { retryIn: 5 * 60_000, reason: `report ${outcome.status}` }
  }

  if (order.delivered_at) return "done"
  // Another worker is mid-delivery; the sweep revives this order if that worker dies.
  if (!(await claimDelivery(order.id))) return "done"

  try {
    const outcome = await handleReportCompleted(reportId)
    if (outcome.status !== "ready") {
      await releaseDelivery(order.id)
      return { retryIn: 5 * 60_000, reason: `report files not available yet (${outcome.status})` }
    }
    await markDelivered(order.id)
    return "done"
  } catch (err) {
    await releaseDelivery(order.id, (err as Error).message)
    throw err
  }
}

async function runJob(job: JobRow): Promise<void> {
  try {
    if (job.job_type === "submit_order") await submitOrderJob(job)
    else if (job.job_type === "poll_status") await pollStatusJob(job)
    else {
      const result = await downloadReportJob(job)
      if (result !== "done") {
        const failed = await retryJob(job, result.reason, result.retryIn)
        if (failed && job.order_id) await noteOrderError(job.order_id, result.reason)
        return
      }
    }
    await finishJob(job.id)
  } catch (err) {
    const message = (err as Error).message
    console.log(`[eagleview-worker] ${job.job_type} job ${job.id} failed:`, message)

    if (err instanceof PermanentJobError) {
      if (job.order_id) await markOrderFailed(job.order_id, message)
      await retryJob({ ...job, attempts: job.max_attempts }, message, 0)
      return
    }
    const failed = await retryJob(job, message, backoffMs(job.attempts))
    if (failed && job.order_id) {
      if (job.job_type === "submit_order") await markOrderFailed(job.order_id, message)
      else await noteOrderError(job.order_id, message)
    }
  }
}

/* ------------------------------- Runner ------------------------------- */

export interface RunJobsOptions {
  /** Stop claiming new work after this many ms (keeps us inside the function timeout). */
  budgetMs?: number
  /** Run the polling-fallback sweep first (cron only). */
  sweep?: boolean
}

export interface RunJobsResult {
  processed: number
  sweep?: { polls: number; stranded: number }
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
