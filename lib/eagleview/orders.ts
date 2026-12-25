/**
 * EagleView order tracking + background job queue (all database access).
 *
 * Two identifiers are kept side by side:
 *   ref_id    - OUR reference ("RP-XXXXXXXXXX"), generated before we call EagleView,
 *               shown to the homeowner and echoed back by EagleView as `RefId`.
 *   report_id - EagleView's own report id, known only once PlaceOrder succeeds.
 *
 * Order lifecycle (RoofPitch status):
 *   SUBMITTING   sending the order to EagleView
 *   SUBMITTED    EagleView accepted the order
 *   PROCESSING   EagleView is preparing the report
 *   COMPLETED    report is ready to retrieve
 *   DOWNLOADING  RoofPitch is retrieving and storing the report
 *   AVAILABLE    report saved to storage and ready for use
 *   FAILED       the order was refused or could not be processed
 *
 * Money safety: PlaceOrder is attempted AT MOST ONCE per order. If the outcome is
 * unknown (timeout, 5xx, network drop) the order stays SUBMITTING with
 * needs_review = true and is never submitted again automatically.
 *
 * The queue is a Postgres table claimed with FOR UPDATE SKIP LOCKED, so any
 * number of serverless invocations can work it at once without double-processing.
 */

import { randomInt } from "node:crypto"
import { query } from "@/lib/db"
import { useAurora } from "@/lib/workflow/repository"

export type OrderStatus =
  | "SUBMITTING"
  | "SUBMITTED"
  | "PROCESSING"
  | "COMPLETED"
  | "DOWNLOADING"
  | "AVAILABLE"
  | "FAILED"
export type JobType = "submit_order" | "poll_status" | "download_report"
export type ReportFileKind = "report_pdf" | "measurements"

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
  needs_review: boolean
  review_reason: string | null
  download_attempts: number
  submit_started_at: Date | null
  submitted_at: Date | null
  completed_at: Date | null
  available_at: Date | null
  notified_at: Date | null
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

export interface ReportFileRow {
  id: string
  order_id: string
  report_id: string
  file_kind: ReportFileKind
  storage: "s3" | "db"
  storage_key: string
  filename: string
  content_type: string
  size_bytes: string
  sha256: string
  created_at: Date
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

/**
 * EagleView StatusIds that mean the order will never produce a report (e.g.
 * cancelled/rejected). Configure with a comma list once confirmed against your
 * account; empty by default so an unknown code never fails a paid order.
 */
function failedStatusIds(): number[] {
  return (process.env.EAGLEVIEW_FAILED_STATUS_IDS ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n))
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
            primary_product_id, delivery_product_id, addon_product_ids, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'SUBMITTING') RETURNING *`,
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

/* ---- Submission (exactly-once PlaceOrder) ---- */

/**
 * Take the one-and-only right to call PlaceOrder for this order. Returns the
 * order when this caller won the claim, otherwise undefined (already attempted,
 * in flight, or already has a report). The claim is NOT released after an
 * ambiguous failure, which is what prevents duplicate paid orders.
 */
export async function claimSubmission(orderId: string): Promise<OrderRow | undefined> {
  const { rows } = await query<OrderRow>(
    `UPDATE eagleview_orders SET submit_started_at = now(), updated_at = now()
     WHERE id = $1 AND status = 'SUBMITTING' AND report_id IS NULL
       AND submit_started_at IS NULL AND NOT needs_review
     RETURNING *`,
    [orderId],
  )
  return rows[0]
}

/** PlaceOrder provably never reached EagleView (rate limit, auth failure): safe to try again. */
export async function releaseSubmission(orderId: string, error: string): Promise<void> {
  await query(
    `UPDATE eagleview_orders SET submit_started_at = NULL, last_error = $2, updated_at = now()
     WHERE id = $1 AND report_id IS NULL`,
    [orderId, error.slice(0, 500)],
  )
}

/**
 * PlaceOrder's outcome is unknown. Hold the order for a person: it stays
 * SUBMITTING and is never re-submitted automatically. A webhook or poll that
 * proves EagleView has the order clears the flag by itself.
 */
export async function markSubmissionUncertain(
  orderId: string,
  reason: string,
  eagleviewOrderId?: string,
): Promise<void> {
  await query(
    `UPDATE eagleview_orders SET needs_review = true, review_reason = $2, last_error = $2,
       eagleview_order_id = COALESCE($3, eagleview_order_id), updated_at = now()
     WHERE id = $1 AND report_id IS NULL AND status = 'SUBMITTING'`,
    [orderId, `Submission outcome unknown: ${reason}`.slice(0, 500), eagleviewOrderId ?? null],
  )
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
       status = CASE WHEN status = 'SUBMITTING' THEN 'SUBMITTED' ELSE status END,
       needs_review = false, review_reason = NULL,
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

/** Order refused by EagleView, or abandoned. Never overwrites a report we already hold. */
export async function markOrderFailed(orderId: string, error: string): Promise<void> {
  await query(
    `UPDATE eagleview_orders SET status = 'FAILED', last_error = $2, updated_at = now()
     WHERE id = $1 AND status IN ('SUBMITTING','SUBMITTED','PROCESSING')`,
    [orderId, error.slice(0, 500)],
  )
}

export async function flagForReview(orderId: string, reason: string): Promise<void> {
  await query(
    `UPDATE eagleview_orders SET needs_review = true, review_reason = $2, updated_at = now() WHERE id = $1`,
    [orderId, reason.slice(0, 500)],
  )
}

export async function noteOrderError(orderId: string, error: string): Promise<void> {
  await query(`UPDATE eagleview_orders SET last_error = $2, updated_at = now() WHERE id = $1`, [
    orderId,
    error.slice(0, 500),
  ])
}

/* ---- Status updates (webhook + polling) ---- */

/**
 * Applies an EagleView status. StatusId 5 = Completed. A status never moves
 * backwards: COMPLETED/DOWNLOADING/AVAILABLE ignore later "processing" updates.
 * Any notification also proves EagleView holds the order, so it clears an
 * "unknown submission" flag.
 */
export async function applyStatus(
  orderId: string,
  statusId: number,
  subStatusId: number,
): Promise<OrderRow | undefined> {
  const completed = statusId === 5
  const failed = failedStatusIds().includes(statusId)
  const { rows } = await query<OrderRow>(
    `UPDATE eagleview_orders SET
       eagleview_status_id = CASE WHEN eagleview_status_id = 5 THEN eagleview_status_id ELSE $2 END,
       eagleview_sub_status_id = CASE WHEN eagleview_status_id = 5 THEN eagleview_sub_status_id ELSE $3 END,
       status = CASE
         WHEN status IN ('DOWNLOADING','AVAILABLE') THEN status
         WHEN $4::boolean THEN 'COMPLETED'
         WHEN status = 'COMPLETED' THEN status
         WHEN $5::boolean THEN 'FAILED'
         WHEN status IN ('SUBMITTING','SUBMITTED') THEN 'PROCESSING'
         ELSE status END,
       needs_review = CASE WHEN status = 'SUBMITTING' THEN false ELSE needs_review END,
       review_reason = CASE WHEN status = 'SUBMITTING' THEN NULL ELSE review_reason END,
       submitted_at = COALESCE(submitted_at, now()),
       completed_at = CASE WHEN $4::boolean AND completed_at IS NULL THEN now() ELSE completed_at END,
       last_error = CASE WHEN $5::boolean THEN 'EagleView reported status ' || $2::text ELSE last_error END,
       last_checked_at = now(),
       updated_at = now()
     WHERE id = $1 RETURNING *`,
    [orderId, statusId, subStatusId, completed, failed],
  )
  return rows[0]
}

/* ---- Report retrieval ---- */

/**
 * Take the right to download this order's report: COMPLETED -> DOWNLOADING. A
 * DOWNLOADING order whose worker vanished (over 10 minutes) can be re-claimed.
 */
export async function claimDownload(orderId: string): Promise<OrderRow | undefined> {
  const { rows } = await query<OrderRow>(
    `UPDATE eagleview_orders SET status = 'DOWNLOADING', delivery_started_at = now(),
       download_attempts = download_attempts + 1, updated_at = now()
     WHERE id = $1 AND (status = 'COMPLETED'
        OR (status = 'DOWNLOADING' AND delivery_started_at < now() - interval '10 minutes'))
     RETURNING *`,
    [orderId],
  )
  return rows[0]
}

/** Download failed: back to COMPLETED so the retry can claim it. No new EagleView order is involved. */
export async function releaseDownload(orderId: string, error: string): Promise<void> {
  await query(
    `UPDATE eagleview_orders SET status = 'COMPLETED', delivery_started_at = NULL,
       last_error = $2, updated_at = now()
     WHERE id = $1 AND status = 'DOWNLOADING'`,
    [orderId, error.slice(0, 500)],
  )
}

export async function markAvailable(orderId: string): Promise<void> {
  await query(
    `UPDATE eagleview_orders SET status = 'AVAILABLE', available_at = COALESCE(available_at, now()),
       delivery_started_at = NULL, last_error = NULL, needs_review = false, review_reason = NULL,
       updated_at = now()
     WHERE id = $1`,
    [orderId],
  )
}

export async function saveReportFile(file: {
  orderId: string
  reportId: string
  kind: ReportFileKind
  storage: "s3" | "db"
  storageKey: string
  filename: string
  contentType: string
  sizeBytes: number
  sha256: string
}): Promise<void> {
  await query(
    `INSERT INTO eagleview_report_files
       (order_id, report_id, file_kind, storage, storage_key, filename, content_type, size_bytes, sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (order_id, file_kind) DO UPDATE SET
       storage = EXCLUDED.storage, storage_key = EXCLUDED.storage_key, filename = EXCLUDED.filename,
       content_type = EXCLUDED.content_type, size_bytes = EXCLUDED.size_bytes, sha256 = EXCLUDED.sha256`,
    [
      file.orderId,
      file.reportId,
      file.kind,
      file.storage,
      file.storageKey,
      file.filename,
      file.contentType,
      file.sizeBytes,
      file.sha256,
    ],
  )
}

export async function getReportFileByRef(refId: string, kind: ReportFileKind): Promise<ReportFileRow | undefined> {
  const { rows } = await query<ReportFileRow>(
    `SELECT f.* FROM eagleview_report_files f
     JOIN eagleview_orders o ON o.id = f.order_id
     WHERE o.ref_id = $1 AND f.file_kind = $2`,
    [refId, kind],
  )
  return rows[0]
}

/* ---- Notification (email) ---- */

/** Claim the notification so duplicate jobs or webhook replays never send two emails. */
export async function claimNotification(orderId: string): Promise<boolean> {
  const { rowCount } = await query(
    `UPDATE eagleview_orders SET notify_claimed_at = now()
     WHERE id = $1 AND status = 'AVAILABLE' AND notified_at IS NULL
       AND (notify_claimed_at IS NULL OR notify_claimed_at < now() - interval '10 minutes')`,
    [orderId],
  )
  return (rowCount ?? 0) > 0
}

export async function releaseNotification(orderId: string, error: string): Promise<void> {
  await query(
    `UPDATE eagleview_orders SET notify_claimed_at = NULL, last_error = $2, updated_at = now()
     WHERE id = $1 AND notified_at IS NULL`,
    [orderId, error.slice(0, 500)],
  )
}

export async function markNotified(orderId: string): Promise<void> {
  await query(
    `UPDATE eagleview_orders SET notified_at = COALESCE(notified_at, now()), last_error = NULL, updated_at = now()
     WHERE id = $1`,
    [orderId],
  )
}

/* ---- Manual recovery (admin) ---- */

/**
 * Re-submit an order that was FAILED, or whose submission outcome was unknown.
 * This CAN create a second paid order when the first one actually went through,
 * so callers must have an explicit human confirmation.
 */
export async function resetForResubmit(orderId: string): Promise<boolean> {
  const { rowCount } = await query(
    `UPDATE eagleview_orders SET status = 'SUBMITTING', submit_started_at = NULL, needs_review = false,
       review_reason = NULL, last_error = NULL, updated_at = now()
     WHERE id = $1 AND report_id IS NULL AND (status = 'FAILED' OR (status = 'SUBMITTING' AND needs_review))`,
    [orderId],
  )
  return (rowCount ?? 0) > 0
}

/** Admin found the real EagleView report for an uncertain order: attach it and resume normal tracking. */
export async function attachExistingReport(
  orderId: string,
  reportId: string,
  eagleviewOrderId?: string,
): Promise<boolean> {
  const { rowCount } = await query(
    `UPDATE eagleview_orders SET report_id = $2, eagleview_order_id = COALESCE($3, eagleview_order_id),
       status = 'SUBMITTED', needs_review = false, review_reason = NULL, last_error = NULL,
       submitted_at = COALESCE(submitted_at, now()), updated_at = now()
     WHERE id = $1 AND report_id IS NULL AND status IN ('SUBMITTING','FAILED')`,
    [orderId, reportId, eagleviewOrderId ?? null],
  )
  return (rowCount ?? 0) > 0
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
 * Safety net for missed or lost notifications and lost jobs. It never submits an
 * order to EagleView; it only:
 *  - queues a status poll for orders EagleView has not reported on recently,
 *  - re-queues COMPLETED / stuck DOWNLOADING / un-notified AVAILABLE orders,
 *  - revives download jobs that exhausted their retries more than 6 hours ago,
 *  - flags submissions that have been in flight for 15+ minutes as uncertain.
 */
export async function sweepOrders(
  staleMinutes: number,
  limit = 200,
): Promise<{ polls: number; stranded: number; uncertain: number }> {
  const polls = await query(
    `INSERT INTO eagleview_jobs (job_type, order_id, report_id, dedupe_key)
     SELECT 'poll_status', id, report_id,
            'poll:' || id || ':' || floor(extract(epoch FROM now()) / ($1::int * 60))::bigint
     FROM eagleview_orders
     WHERE status IN ('SUBMITTED','PROCESSING') AND report_id IS NOT NULL
       AND COALESCE(last_checked_at, submitted_at, created_at) < now() - make_interval(mins => $1::int)
     ORDER BY created_at
     LIMIT $2
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [staleMinutes, limit],
  )

  // A finished ('done') job does not block this: if the order still is not
  // AVAILABLE and notified, the work is revived.
  const stranded = await query(
    `INSERT INTO eagleview_jobs (job_type, order_id, report_id, dedupe_key)
     SELECT 'download_report', id, report_id, 'download:' || report_id
     FROM eagleview_orders
     WHERE report_id IS NOT NULL AND updated_at < now() - interval '15 minutes'
       AND (status = 'COMPLETED'
         OR (status = 'DOWNLOADING' AND delivery_started_at < now() - interval '15 minutes')
         OR (status = 'AVAILABLE' AND notified_at IS NULL))
     ORDER BY created_at
     LIMIT $1
     ON CONFLICT (dedupe_key) DO UPDATE
       SET status = 'queued', attempts = 0, run_after = now(), last_error = NULL, finished_at = NULL
       WHERE eagleview_jobs.status = 'done'`,
    [limit],
  )

  await query(
    `UPDATE eagleview_jobs SET status = 'queued', attempts = 0, run_after = now(), finished_at = NULL
     WHERE job_type = 'download_report' AND status = 'failed'
       AND finished_at < now() - interval '6 hours'
       AND order_id IN (SELECT id FROM eagleview_orders WHERE status <> 'AVAILABLE' OR notified_at IS NULL)`,
  )

  const uncertain = await query(
    `UPDATE eagleview_orders SET needs_review = true,
       review_reason = 'Submission outcome unknown: no confirmation from EagleView after 15 minutes',
       updated_at = now()
     WHERE status = 'SUBMITTING' AND report_id IS NULL AND NOT needs_review
       AND submit_started_at IS NOT NULL AND submit_started_at < now() - interval '15 minutes'`,
  )

  return { polls: polls.rowCount ?? 0, stranded: stranded.rowCount ?? 0, uncertain: uncertain.rowCount ?? 0 }
}

/* ------------------------------ Reporting ------------------------------ */

export async function queueSummary(): Promise<{
  orders: Record<string, number>
  jobs: Record<string, number>
  needsReview: number
}> {
  const [orders, jobs, review] = await Promise.all([
    query<{ status: string; n: string }>(`SELECT status, count(*)::text AS n FROM eagleview_orders GROUP BY status`),
    query<{ status: string; n: string }>(`SELECT status, count(*)::text AS n FROM eagleview_jobs GROUP BY status`),
    query<{ n: string }>(`SELECT count(*)::text AS n FROM eagleview_orders WHERE needs_review`),
  ])
  const toMap = (rows: { status: string; n: string }[]) => Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]))
  return { orders: toMap(orders.rows), jobs: toMap(jobs.rows), needsReview: Number(review.rows[0]?.n ?? 0) }
}

export async function listOrdersNeedingReview(limit = 50): Promise<OrderRow[]> {
  const { rows } = await query<OrderRow>(
    `SELECT * FROM eagleview_orders WHERE needs_review OR status = 'FAILED' ORDER BY updated_at DESC LIMIT $1`,
    [limit],
  )
  return rows
}
