/**
 * The job queue the EagleView business logic talks to.
 *
 * The worker, ingest and workflow code only use this interface, never the SQL.
 * Today the implementation is the Postgres table `eagleview_jobs`
 * (EAGLEVIEW_QUEUE=db, the default). To move to Amazon SQS, add a class that
 * implements JobQueue, return it from getJobQueue() for EAGLEVIEW_QUEUE=sqs,
 * and nothing in worker.ts, ingest.ts or the order logic has to change.
 *
 * Contract every implementation must keep:
 *  - enqueue is idempotent per dedupeKey (SQS: use a FIFO queue with the dedupe
 *    key as MessageDeduplicationId, or keep the dedupe check in the database);
 *  - claim never returns more than `maxConcurrent` in-flight jobs in total;
 *  - a claimed job that is never completed or retried becomes claimable again
 *    (SQS: the visibility timeout);
 *  - retry returns true when the job has used all its attempts and is dead.
 */

import {
  claimJobs as dbClaimJobs,
  enqueueJob as dbEnqueueJob,
  finishJob as dbFinishJob,
  retryJob as dbRetryJob,
  type JobRow,
  type JobType,
} from "@/lib/eagleview/orders"

export type { JobRow, JobType }

export interface EnqueueJobInput {
  type: JobType
  orderId: string | null
  reportId?: string | null
  dedupeKey: string
  maxAttempts?: number
  runAfterMs?: number
}

export interface JobQueue {
  readonly kind: string
  enqueue(job: EnqueueJobInput): Promise<void>
  claim(limit: number, maxConcurrent: number): Promise<JobRow[]>
  complete(job: JobRow): Promise<void>
  retry(job: JobRow, error: string, delayMs: number): Promise<boolean>
}

class DatabaseJobQueue implements JobQueue {
  readonly kind = "db"
  enqueue = (job: EnqueueJobInput) => dbEnqueueJob(job)
  claim = (limit: number, maxConcurrent: number) => dbClaimJobs(limit, maxConcurrent)
  complete = (job: JobRow) => dbFinishJob(job.id)
  retry = (job: JobRow, error: string, delayMs: number) => dbRetryJob(job, error, delayMs)
}

let queue: JobQueue | undefined

export function getJobQueue(): JobQueue {
  if (queue) return queue
  const kind = (process.env.EAGLEVIEW_QUEUE ?? "db").toLowerCase()
  if (kind === "db") {
    queue = new DatabaseJobQueue()
    return queue
  }
  throw new Error(`EAGLEVIEW_QUEUE=${kind} has no implementation yet. Supported: db. Implement JobQueue for SQS in lib/eagleview/queue.ts.`)
}

export const enqueueJob = (job: EnqueueJobInput) => getJobQueue().enqueue(job)
export const claimJobs = (limit: number, maxConcurrent: number) => getJobQueue().claim(limit, maxConcurrent)
export const finishJob = (job: JobRow) => getJobQueue().complete(job)
export const retryJob = (job: JobRow, error: string, delayMs: number) => getJobQueue().retry(job, error, delayMs)
