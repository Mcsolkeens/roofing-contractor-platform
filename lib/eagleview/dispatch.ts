import { after } from "next/server"
import { runJobs } from "@/lib/eagleview/worker"

/**
 * Starts the worker straight after a request instead of waiting for the next
 * scheduled run. This is only a latency optimisation: the scheduler (cron today,
 * EventBridge later) and the polling sweep still pick up anything it misses.
 *
 * It uses Next.js after(), which works on any Node host that runs `next start`.
 * Where it is unavailable the work simply runs un-awaited, and
 * EAGLEVIEW_INLINE_WORKER=false switches it off so only the scheduler runs jobs
 * (the right setting for Lambda, where work after the response can be frozen).
 */
export function runInBackground(label: string, task: () => Promise<unknown>): void {
  if (process.env.EAGLEVIEW_INLINE_WORKER === "false") return
  const guarded = () =>
    task().catch((err) => {
      console.log(`[${label}] background task failed:`, (err as Error).message)
    })
  try {
    after(guarded)
  } catch {
    void guarded()
  }
}

export function kickWorker(label: string, budgetMs: number): void {
  runInBackground(label, () => runJobs({ budgetMs }))
}
