"use client"

import { useState } from "react"
import useSWR from "swr"
import { AlertTriangle, CheckCircle2, RotateCcw, Link2, Download } from "lucide-react"
import { Button } from "@/components/ui/button"

type AttentionOrder = {
  refId: string
  status: string
  reportId: string | null
  needsReview: boolean
  reason: string | null
  updatedAt: string
}

type EagleViewAdmin = {
  attention: AttentionOrder[]
  error?: string
}

const fetcher = (url: string) => fetch(url).then((r) => r.json())

async function post(body: Record<string, unknown>) {
  const res = await fetch("/api/admin/eagleview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null
  return { ok: res.ok && data?.ok !== false, error: data?.error }
}

export function ReviewOrdersPanel() {
  const { data, isLoading, mutate } = useSWR<EagleViewAdmin>("/api/admin/eagleview", fetcher, {
    refreshInterval: 10000,
  })
  const [busyRef, setBusyRef] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [confirmRef, setConfirmRef] = useState<string | null>(null)
  const [attachRef, setAttachRef] = useState<string | null>(null)
  const [reportId, setReportId] = useState("")

  const orders = data?.attention ?? []

  async function run(refId: string, body: Record<string, unknown>, success: string) {
    setBusyRef(refId)
    setMessage(null)
    try {
      const result = await post({ refId, ...body })
      setMessage(result.ok ? success : (result.error ?? "That action could not be applied to this order."))
    } catch {
      setMessage("Request failed. Try again.")
    } finally {
      setBusyRef(null)
      setConfirmRef(null)
      setAttachRef(null)
      setReportId("")
      mutate()
    }
  }

  async function runWorker() {
    setBusyRef("worker")
    setMessage(null)
    try {
      await post({ action: "run" })
      setMessage("Worker ran once. Orders below refresh automatically.")
    } catch {
      setMessage("Could not run the worker. Try again.")
    } finally {
      setBusyRef(null)
      mutate()
    }
  }

  return (
    <section aria-labelledby="review-orders-heading" className="mt-12">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="review-orders-heading" className="font-heading text-2xl font-bold tracking-tight">
            Orders needing review
          </h2>
          <p className="mt-1 max-w-2xl text-muted-foreground text-pretty">
            EagleView orders that failed or whose outcome is unknown. Each order keeps its RoofPitch
            reference, so any action below stays linked to the original homeowner request.
          </p>
        </div>
        <Button variant="outline" onClick={runWorker} disabled={busyRef === "worker"}>
          {busyRef === "worker" ? "Running…" : "Run worker now"}
        </Button>
      </div>

      {message && (
        <p role="status" className="mt-3 rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">
          {message}
        </p>
      )}

      <div className="mt-4 grid gap-3">
        {isLoading && <p className="text-muted-foreground">Loading…</p>}
        {!isLoading && data?.error && (
          <p className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">
            {data.error}
          </p>
        )}
        {!isLoading && !data?.error && orders.length === 0 && (
          <div className="flex items-center gap-2 rounded-xl border border-dashed border-border bg-card p-6 text-muted-foreground">
            <CheckCircle2 className="h-5 w-5 text-primary" aria-hidden="true" />
            Nothing needs review right now.
          </div>
        )}

        {orders.map((o) => {
          const busy = busyRef === o.refId
          const hasReport = Boolean(o.reportId)
          return (
            <article key={o.refId} className="rounded-xl border border-border bg-card p-5">
              <div className="flex flex-wrap items-center gap-3">
                <AlertTriangle className="h-4 w-4 text-accent-foreground" aria-hidden="true" />
                <span className="font-mono text-sm font-semibold tracking-wide">{o.refId}</span>
                <span className="rounded-full bg-secondary px-2.5 py-0.5 text-xs capitalize">
                  {o.status.toLowerCase().replace(/_/g, " ")}
                </span>
                <span className="text-xs text-muted-foreground">
                  Updated {new Date(o.updatedAt).toLocaleString()}
                </span>
              </div>
              {o.reason && (
                <p className="mt-3 break-words text-sm text-muted-foreground text-pretty">{o.reason}</p>
              )}

              <div className="mt-4 flex flex-wrap items-center gap-2">
                {hasReport ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => run(o.refId, { action: "retry_download" }, "Download re-queued.")}
                    className="gap-1.5"
                  >
                    <Download className="h-4 w-4" /> Retry download
                  </Button>
                ) : (
                  <>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setAttachRef(attachRef === o.refId ? null : o.refId)
                        setConfirmRef(null)
                      }}
                      className="gap-1.5"
                    >
                      <Link2 className="h-4 w-4" /> Attach EagleView report
                    </Button>
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        setConfirmRef(confirmRef === o.refId ? null : o.refId)
                        setAttachRef(null)
                      }}
                      className="gap-1.5"
                    >
                      <RotateCcw className="h-4 w-4" /> Resubmit
                    </Button>
                  </>
                )}
              </div>

              {attachRef === o.refId && (
                <form
                  className="mt-4 flex flex-wrap items-end gap-2"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (reportId.trim()) {
                      void run(o.refId, { action: "attach_report", reportId }, "Report attached. Tracking resumed.")
                    }
                  }}
                >
                  <label className="flex flex-col gap-1 text-sm">
                    <span className="text-muted-foreground">EagleView report ID for {o.refId}</span>
                    <input
                      value={reportId}
                      onChange={(e) => setReportId(e.target.value)}
                      inputMode="numeric"
                      className="h-9 w-56 rounded-md border border-input bg-background px-3 text-sm"
                    />
                  </label>
                  <Button type="submit" size="sm" disabled={busy || !reportId.trim()}>
                    Attach
                  </Button>
                </form>
              )}

              {confirmRef === o.refId && (
                <div className="mt-4 rounded-lg border border-accent/40 bg-accent/10 p-4 text-sm">
                  <p className="font-medium text-foreground">Confirm EagleView has no order for this reference</p>
                  <p className="mt-1 text-muted-foreground text-pretty">
                    Search EagleView for reference {o.refId}. If an order exists, attach its report instead.
                    Resubmitting when an order already exists creates a second, paid order.
                  </p>
                  <div className="mt-3 flex gap-2">
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        run(o.refId, { action: "resubmit", confirm: true }, "Order re-queued. Run the worker to submit it.")
                      }
                    >
                      {busy ? "Working…" : "Yes, resubmit"}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmRef(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              )}
            </article>
          )
        })}
      </div>
    </section>
  )
}
