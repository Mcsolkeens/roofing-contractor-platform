/**
 * EagleView order tracking + background job queue (all database access).
 *
 * Two identifiers are kept side by side:
 *   ref_id    - OUR reference ("RP-XXXXXXXXXX"), generated before we call EagleView,
 *               shown to the homeowner and echoed back by EagleView as `RefId`.
 *   report_id - EagleView's own report id, known only once PlaceOrder succeeds.
 *
 * The queue is a Postgres table claimed with FOR UPDATE SKIP LOCKED, so any
 * number of serverless invocations can work it at once without double-processing.
 */

import { randomInt } from "node:crypto"
import { query } from "@/lib/db"
import { useAurora } from "@/lib/workflow/repository"

export type OrderStatus = "pending" | "submitted" | "processing" | "completed" | "delivered" | "failed"
export type JobType = "submit_order" | "poll_status" | "download_report"

export interface OrderRow {
  id: string
  ref_id: string
  request_id: string | null
  provider: string
  eagleview_order_id: string | null
  report_id: string | null
  primary_product_id: number | null
  delivery_product_id: number | null
  addon_product_ids: number[]
  scopes: string[]
  address_json: Record<string, unknown>
  status: OrderStatus
  eagleview_status_id: number | null
  eagleview_sub_status_id: number | null
  last_error: string | null
  submitted_at: Date | null
  completed_at: Date | null
  delivered_at: Date | null
  delivery_started_at: Date | null
  last_checked_at: Date | null
  created_at: Date
  updated_at: Date
  [key: string]: unknown
}

export interface JobRow {
  id: string
  job_type: JobType
  order_id: string | null
  report_id: string | null
  dedupe_key: string
  status: "queued" | "running" | "done" | "failed"
  attempts: number
  max_attempts: number
  run_after: Date
  last_error: string | null
  [key: string]: unknown
}

/** True when orders can be tracked in the database (false for DATA_DRIVER=memory). */
export function orderTrackingEnabled(): boolean {
  return useAurora()
}

/** Unambiguous alphabet (no 0/O/1/I) so a reference can be read over the phone. */
const REF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

export function generateRefId(): string {
  let out = ""
  for (let i = 0; i < 10; i++) out += REF_ALPHABET[randomInt(REF_ALPHABET.length)]
  return `RP-${out}`
}

/* ------------------------------ Orders ------------------------------ */

export interface CreateOrderInput {
  requestId: string
  provider: string
  scopes: string[]
  address: Record<string, unknown>
  primaryProductId: number
  deliveryProductId: number
  addOnProductIds: number[]
}

export async function createOrder(input: CreateOrderInput): Promise<OrderRow> {
  // The reference is random, so a collision is astronomically unlikely, but the
  // UNIQUE constraint is the real guarantee: retry on a clash.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const { rows } = await query<OrderRow>(
        `INSERT INTO eagleview_orders
           (ref_id, request_id, provider, scopes, address_json,
            primary_product_id, delivery_product_id, addon_product_ids)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [
          generateRefId(),
          input.requestId,
          input.provider,
          input.scopes,
          JSON.stringify(input.address),
          input.primaryProductId,
          input.deliveryProductId,
          input.addOnProductIds,
        ],
      )
      return rows[0]
    } catch (err) {
      if ((err as { code?: string }).code !== "23505") throw err
    }
  }
  throw new Error("Could not generate a unique order reference")
}

export async function getOrderById(id: string): Promise<OrderRow | undefined> {
  const { rows } = await query<OrderRow>(`SELECT * FROM eagleview_orders WHERE id = $1`, [id])
  return rows[0]
}

export async function getOrderByRef(refId: string): Promise<OrderRow | undefined> {
  const { rows } = await query<OrderRow>(`SELECT * FROM eagleview_orders WHERE ref_id = $1`, [refId])
  return rows[0]
}

export async function getOrderByReportId(reportId: string): Promise<OrderRow | undefined> {
  const { rows } = await query<OrderRow>(`SELECT * FROM eagleview_orders WHERE report_id = $1`, [reportId])
  return rows[0]
}

/** Records EagleView's ids after PlaceOrder. Never moves a status backwards. */
export async function markSubmitted(
  orderId: string,
  ids: { reportId: string; eagleviewOrderId?: string },
): Promise<void> {
  await query(
    `UPDATE eagleview_orders SET
       report_id = COALESCE(report_id, $2),
       eagleview_order_id = COALESCE($3, eagleview_order_id),
       status = CASE WHEN status = 'pending' THEN 'submitted' ELSE status END,
       submitted_at = COALESCE(submitted_at, now()),
       last_checked_at = COALESCE(last_checked_at, now()),
       last_error = NULL,
       updated_at = now()
     WHERE id = $1`,
    [orderId, ids.reportId, ids.eagleviewOrderId || null],
  )
}

/**
 * Attach EagleView's report id to an order found by our RefId. Covers a webhook
 * that arrives before our PlaceOrder response was saved.
 */
export async function linkReport(orderId: string, reportId: string): Promise<void> {
  await query(`UPDATE eagleview_orders SET report_id = $2, updated_at = now() WHERE id = $1 AND report_id IS NULL`, [
    orderId,
    reportId,
  ])
}

/** EagleView StatusId 5 = Completed; everything else is treated as still processing. */
export async function applyStatus(
  orderId: string,
  statusId: number,
  subStatusId: number,
): Promise<OrderRow | undefined> {
  const completed = statusId === 5
  const { rows } = await query<OrderRow>(
    `UPDATE eagleview_orders SET
       eagleview_status_id = CASE WHEN eagleview_status_id = 5 THEN eagleview_status_id ELSE $2 END,
       eagleview_sub_status_id = CASE WHEN eagleview_status_id = 5 THEN eagleview_sub_status_id ELSE $3 END,
       status = CASE
         WHEN status = 'delivered' THEN status
         WHEN $4::boolean THEN 'completed'
         WHEN status IN ('pending','submitted') THEN 'processing'
         ELSE status END,
       completed_at = CASE WHEN $4::boolean AND completed_at IS NULL THEN now() ELSE completed_at END,
       last_checked_at = now(),
       updated_at = now()
     WHERE id = $1 RETURNING *`,
    [orderId, statusId, subStatusId, completed],
  )
  return rows[0]
}

/**
 * Atomically claim the right to deliver this order's report. Returns false when
 * it is already delivered or another worker claimed it within the last 10 minutes.
 */
export async function claimDelivery(orderId: string): Promise<boolean> {
  const { rowCount } = await query(
    `UPDATE eagleview_orders SET delivery_started_at = now()
     WHERE id = $1 AND delivered_at IS NULL
       AND (delivery_started_at IS NULL OR delivery_started_at < now() - interval '10 minutes')`,
    [orderId],
  )
  return (rowCount ?? 0) > 0
}

export async function releaseDelivery(orderId: string, error?: string): Promise<void> {
  await query(
    `UPDATE eagleview_orders SET delivery_started_at = NULL,
       last_error = COALESCE($2, last_error), updated_at = now()
     WHERE id = $1 AND delivered_at IS NULL`,
    [orderId, error?.slice(0, 500) ?? null],
  )
}

export async function markDelivered(orderId: string): Promise<void> {
  await query(
    `UPDATE eagleview_orders SET status = 'delivered', delivered_at = COALESCE(delivered_at, now()),
       last_error = NULL, updated_at = now() WHERE id = $1`,
    [orderId],
  )
}

export async function markOrderFailed(orderId: string, error: string): Promise<void> {
  await query(
    `UPDATE eagleview_orders SET status = 'failed', last_error = $2, updated_at = now()
     WHERE id = $1 AND status <> 'delivered'`,
    [orderId, error.slice(0, 500)],
  )
}

export async function noteOrderError(orderId: string, error: string): Promise<void> {
  await query(`UPDATE eagleview_orders SET last_error = $2, updated_at = now() WHERE id = $1`, [
    orderId,
    error.slice(0, 500),
  ])
}

/* ------------------------------ Events ------------------------------ */

/**
 * Logs a status notification. `dedupeKey` makes it idempotent: returns false when
 * this exact notification was already recorded (a replay).
 */
export async function recordEvent(event: {
  orderId: string | null
  refId: string
  reportId: string
  source: "webhook" | "poll"
  statusId: number
  subStatusId: number
  dedupeKey: string | null
}): Promise<boolean> {
  const { rowCount } = await query(
    `INSERT INTO eagleview_order_events
       (order_id, ref_id, report_id, source, status_id, sub_status_id, dedupe_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [event.orderId, event.refId, event.reportId, event.source, event.statusId, event.subStatusId, event.dedupeKey],
  )
  return (rowCount ?? 0) > 0
}

/* ------------------------------- Jobs ------------------------------- */

export async function enqueueJob(job: {
  type: JobType
  orderId: string | null
  reportId?: string | null
  dedupeKey: string
  maxAttempts?: number
  runAfterMs?: number
}): Promise<void> {
  // One job per dedupe key. A job that previously exhausted its retries is
  // revived; queued, running and finished jobs are left alone.
  await query(
    `INSERT INTO eagleview_jobs (job_type, order_id, report_id, dedupe_key, max_attempts, run_after)
     VALUES ($1,$2,$3,$4,$5, now() + ($6::int * interval '1 millisecond'))
     ON CONFLICT (dedupe_key) DO UPDATE
       SET status = 'queued', attempts = 0, run_after = now(), last_error = NULL, finished_at = NULL
       WHERE eagleview_jobs.status = 'failed'`,
    [job.type, job.orderId, job.reportId ?? null, job.dedupeKey, job.maxAttempts ?? 8, job.runAfterMs ?? 0],
  )
}

/**
 * Claim due jobs. Also reclaims jobs whose worker died mid-run (running for over
 * 10 minutes) and caps how many jobs run at once across all invocations.
 */
export async function claimJobs(limit: number, maxConcurrent: number): Promise<JobRow[]> {
  const { rows } = await query<JobRow>(
    `UPDATE eagleview_jobs SET status = 'running', locked_at = now(), attempts = attempts + 1
     WHERE id IN (
       SELECT id FROM eagleview_jobs
       WHERE (status = 'queued' AND run_after <= now())
          OR (status = 'running' AND locked_at < now() - interval '10 minutes')
       ORDER BY run_after
       LIMIT LEAST(
         $1::int,
         GREATEST(0, $2::int - (SELECT count(*) FROM eagleview_jobs
                                WHERE status = 'running' AND locked_at >= now() - interval '10 minutes'))
       )
       FOR UPDATE SKIP LOCKED
     )
     RETURNING *`,
    [limit, maxConcurrent],
  )
  return rows
}

export async function finishJob(id: string): Promise<void> {
  await query(`UPDATE eagleview_jobs SET status = 'done', finished_at = now(), last_error = NULL WHERE id = $1`, [id])
}

/** Re-queue with a delay, or mark failed once attempts are exhausted. Returns true if it failed for good. */
export async function retryJob(job: JobRow, error: string, delayMs: number): Promise<boolean> {
  const exhausted = job.attempts >= job.max_attempts
  await query(
    exhausted
      ? `UPDATE eagleview_jobs SET status = 'failed', finished_at = now(), last_error = $2 WHERE id = $1`
      : `UPDATE eagleview_jobs SET status = 'queued', run_after = now() + ($3::int * interval '1 millisecond'),
           last_error = $2 WHERE id = $1`,
    exhausted ? [job.id, error.slice(0, 500)] : [job.id, error.slice(0, 500), delayMs],
  )
  return exhausted
}

/**
 * Safety net for missed or lost notifications. Queues a status poll for orders
 * EagleView has not reported on recently, re-queues completed-but-undelivered
 * orders that lost their job, and revives long-failed download jobs.
 */
export async function sweepOrders(staleMinutes: number, limit = 200): Promise<{ polls: number; stranded: number }> {
  const polls = await query(
    `INSERT INTO eagleview_jobs (job_type, order_id, report_id, dedupe_key)
     SELECT 'poll_status', id, report_id,
            'poll:' || id || ':' || floor(extract(epoch FROM now()) / ($1::int * 60))::bigint
     FROM eagleview_orders
     WHERE status IN ('submitted','processing') AND report_id IS NOT NULL
       AND COALESCE(last_checked_at, submitted_at, created_at) < now() - make_interval(mins => $1::int)
     ORDER BY created_at
     LIMIT $2
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [staleMinutes, limit],
  )

  const stranded = await query(
    `INSERT INTO eagleview_jobs (job_type, order_id, report_id, dedupe_key)
     SELECT 'download_report', id, report_id, 'download:' || report_id
     FROM eagleview_orders
     WHERE status = 'completed' AND delivered_at IS NULL AND report_id IS NOT NULL
       AND updated_at < now() - interval '15 minutes'
     ORDER BY created_at
     LIMIT $1
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [limit],
  )

  await query(
    `UPDATE eagleview_jobs SET status = 'queued', attempts = 0, run_after = now(), finished_at = NULL
     WHERE job_type = 'download_report' AND status = 'failed'
       AND finished_at < now() - interval '6 hours'
       AND order_id IN (SELECT id FROM eagleview_orders WHERE delivered_at IS NULL)`,
  )

  return { polls: polls.rowCount ?? 0, stranded: stranded.rowCount ?? 0 }
}

/* ------------------------------ Reporting ------------------------------ */

export async function queueSummary(): Promise<{
  orders: Record<string, number>
  jobs: Record<string, number>
}> {
  const [orders, jobs] = await Promise.all([
    query<{ status: string; n: string }>(`SELECT status, count(*)::text AS n FROM eagleview_orders GROUP BY status`),
    query<{ status: string; n: string }>(`SELECT status, count(*)::text AS n FROM eagleview_jobs GROUP BY status`),
  ])
  const toMap = (rows: { status: string; n: string }[]) => Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]))
  return { orders: toMap(orders.rows), jobs: toMap(jobs.rows) }
}
