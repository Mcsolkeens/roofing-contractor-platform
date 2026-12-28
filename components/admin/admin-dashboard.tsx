"use client"

import { useState } from "react"
import useSWR from "swr"
import { useRouter } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Check, X, Clock, LogOut, MapPin, Mail, Phone, FileText, Send, Paperclip, RefreshCw } from "lucide-react"
import type { Contractor, ContractorStatus, MeasurementRequest } from "@/lib/workflow/repository"
import type { SentEmail } from "@/lib/providers/email"
import { ReviewOrdersPanel } from "@/components/admin/review-orders-panel"

type Filter = ContractorStatus | "all"

const fetcher = (url: string) => fetch(url).then((r) => r.json())

const filters: { id: Filter; label: string }[] = [
  { id: "pending", label: "Pending" },
  { id: "approved", label: "Approved" },
  { id: "rejected", label: "Rejected" },
  { id: "all", label: "All" },
]

const statusStyles: Record<ContractorStatus, string> = {
  pending: "bg-accent/20 text-accent-foreground",
  approved: "bg-primary/10 text-primary",
  rejected: "bg-destructive/10 text-destructive",
}

export function AdminDashboard() {
  const router = useRouter()
  const [filter, setFilter] = useState<Filter>("pending")
  const { data, isLoading, mutate } = useSWR<{
    contractors: Contractor[]
    requests: MeasurementRequest[]
    emails: SentEmail[]
  }>(`/api/admin/contractors?status=${filter}`, fetcher, { refreshInterval: 5000 })

  const { data: status } = useSWR<{
    persistent: boolean
    driver: string
    repositoryDriver?: "postgres" | "memory"
    repositoryReason?: string
    runtimeFallback?: boolean
    error?: string
  }>(
    "/api/admin/status",
    fetcher,
    { refreshInterval: 15000 },
  )

  const [busyId, setBusyId] = useState<string | null>(null)
  const [processing, setProcessing] = useState(false)
  const [processMsg, setProcessMsg] = useState<string | null>(null)
  const [testing, setTesting] = useState(false)

  async function sendTestEmail() {
    setTesting(true)
    setProcessMsg(null)
    try {
      const res = await fetch("/api/admin/test-report-email", { method: "POST" })
      const data = (await res.json()) as { ok?: boolean; sentTo?: string; error?: string }
      setProcessMsg(
        data.ok
          ? `Test report email sent to ${data.sentTo} with both PDFs attached.`
          : `Test email failed: ${data.error ?? "unknown error"}`,
      )
      mutate()
    } catch {
      setProcessMsg("Test email failed. Try again.")
    } finally {
      setTesting(false)
    }
  }

  async function processJobs() {
    setProcessing(true)
    setProcessMsg(null)
    try {
      const res = await fetch("/api/admin/process-jobs", { method: "POST" })
      const data = (await res.json()) as { checked?: number; results?: { status: string }[] }
      const ready = (data.results ?? []).filter((r) => r.status === "ready").length
      setProcessMsg(
        `Checked ${data.checked ?? 0} in progress · ${ready} report${ready === 1 ? "" : "s"} delivered.`,
      )
      mutate()
    } catch {
      setProcessMsg("Could not process jobs. Try again.")
    } finally {
      setProcessing(false)
    }
  }

  async function setStatus(id: string, status: ContractorStatus) {
    setBusyId(id)
    await fetch(`/api/admin/contractors/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    })
    setBusyId(null)
    mutate()
  }

  async function setVerification(
    id: string,
    field: "verifiedBusiness" | "verifiedIko" | "verifiedBp" | "verifiedInsurance" | "verifiedWsib",
    value: boolean,
  ) {
    setBusyId(id)
    await fetch(`/api/admin/contractors/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verification: { [field]: value } }),
    })
    setBusyId(null)
    mutate()
  }

  async function logout() {
    await fetch("/api/admin/login", { method: "DELETE" })
    router.refresh()
  }

  const contractors = data?.contractors ?? []
  const requests = data?.requests ?? []
  const emails = data?.emails ?? []

  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-heading text-3xl font-bold tracking-tight">Contractor applications</h1>
          <p className="mt-1 text-muted-foreground">
            Review companies that applied to be listed, and approve the ones you trust.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={processJobs} disabled={processing} className="gap-2">
            <RefreshCw className={`h-4 w-4 ${processing ? "animate-spin" : ""}`} />
            {processing ? "Processing…" : "Process pending reports"}
          </Button>
          <Button variant="outline" onClick={sendTestEmail} disabled={testing} className="gap-2">
            <Send className={`h-4 w-4 ${testing ? "animate-pulse" : ""}`} />
            {testing ? "Sending…" : "Send test report email"}
          </Button>
          <Button variant="outline" onClick={logout} className="gap-2">
            <LogOut className="h-4 w-4" /> Sign out
          </Button>
        </div>
      </header>
      {processMsg && (
        <p className="mt-3 rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">{processMsg}</p>
      )}

      {status && !status.persistent && (
        <div className="mt-4 rounded-lg border border-accent/40 bg-accent/10 px-4 py-3 text-sm">
          <p className="font-medium text-foreground">Temporary storage — data will not persist</p>
          <p className="mt-1 text-muted-foreground text-pretty">
            New registrations and approvals reset when the server restarts. Reports still generate
            and email.
            {status.repositoryReason
              ? ` Reason: ${status.repositoryReason}.`
              : status.runtimeFallback
                ? " The database was configured but a call to it failed, so reads fell back to memory."
                : status.error
                  ? ` The database could not be reached: ${status.error}`
                  : ""}
          </p>
        </div>
      )}
      {status?.persistent && (
        <p className="mt-4 flex items-center gap-1.5 text-sm text-primary">
          <Check className="h-4 w-4" /> Database connected — data is saved permanently.
        </p>
      )}

      {/* Filter tabs */}
      <div className="mt-8 flex flex-wrap gap-2">
        {filters.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => setFilter(f.id)}
            className={`rounded-full px-4 py-2 text-sm font-medium transition-colors ${
              filter === f.id
                ? "bg-primary text-primary-foreground"
                : "bg-card text-muted-foreground hover:text-foreground"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Contractor list */}
      <div className="mt-6 grid gap-4">
        {isLoading && <p className="text-muted-foreground">Loading…</p>}
        {!isLoading && contractors.length === 0 && (
          <div className="rounded-xl border border-dashed border-border bg-card p-10 text-center text-muted-foreground">
            No contractors in this view.
          </div>
        )}
        {contractors.map((c) => (
          <div
            key={c.id}
            className="rounded-xl border border-border bg-card p-5 sm:flex sm:items-start sm:justify-between"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-3">
                {c.logoUrl ? <img src={c.logoUrl} alt={`${c.company} logo`} className="size-10 rounded-md border border-border object-contain p-1" /> : <span className="flex size-10 items-center justify-center rounded-md bg-secondary text-xs font-bold text-muted-foreground" aria-hidden="true">{c.company.slice(0, 2).toUpperCase()}</span>}
                <h3 className="font-heading text-lg font-bold">{c.company}</h3>
                <span
                  className={`rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ${statusStyles[c.status]}`}
                >
                  {c.status}
                </span>
              </div>
              <p className="mt-1 text-sm text-muted-foreground">{c.contactName}</p>
              <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <Mail className="h-4 w-4" /> {c.email}
                </span>
                {c.phone && (
                  <span className="inline-flex items-center gap-1.5">
                    <Phone className="h-4 w-4" /> {c.phone}
                  </span>
                )}
                {c.serviceArea && (
                  <span className="inline-flex items-center gap-1.5">
                    <MapPin className="h-4 w-4" /> {c.serviceArea}
                  </span>
                )}
              </div>
              {c.specialties.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {c.specialties.map((s) => (
                    <span
                      key={s}
                      className="rounded-md bg-secondary px-2 py-0.5 text-xs capitalize text-secondary-foreground"
                    >
                      {s}
                    </span>
                  ))}
                </div>
              )}
              {c.description && <p className="mt-3 max-w-3xl text-sm text-muted-foreground">{c.description}</p>}
              <details className="mt-4 rounded-lg border border-border p-3">
                <summary className="cursor-pointer text-sm font-medium">Review submitted profile details</summary>
                <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
                  {c.yearEstablished && <div><dt className="text-muted-foreground">Established</dt><dd>{c.yearEstablished}</dd></div>}
                  {c.website && <div><dt className="text-muted-foreground">Website</dt><dd>{c.website}</dd></div>}
                  {Object.entries(c.onboarding ?? {}).map(([key, value]) => (
                    <div key={key}>
                      <dt className="capitalize text-muted-foreground">{key.replace(/([A-Z])/g, " $1")}</dt>
                      <dd>{Array.isArray(value) ? value.join(", ") : typeof value === "boolean" ? value ? "Yes" : "No" : String(value || "Not provided")}</dd>
                    </div>
                  ))}
                </dl>
              </details>
              <div className="mt-4 rounded-lg border border-border p-3">
                <p className="text-sm font-semibold">Mark credentials verified</p>
                <p className="mt-1 text-xs text-muted-foreground">Only enable these after checking the supporting evidence.</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  {([
                    ["verifiedBusiness", "Business"],
                    ["verifiedIko", "IKO ROOFPRO"],
                    ["verifiedBp", "BP"],
                    ["verifiedInsurance", "Insurance"],
                    ["verifiedWsib", "WSIB"],
                  ] as const).map(([field, label]) => {
                    const isVerified = c[field]
                    return (
                      <Button
                        key={field}
                        type="button"
                        size="sm"
                        variant={isVerified ? "default" : "outline"}
                        disabled={busyId === c.id}
                        onClick={() => setVerification(c.id, field, !isVerified)}
                        aria-pressed={isVerified}
                      >
                        {isVerified ? "Verified" : "Verify"} {label}
                      </Button>
                    )
                  })}
                </div>
              </div>
            </div>

            <div className="mt-4 flex shrink-0 gap-2 sm:mt-0 sm:pl-4">
              {c.status !== "approved" && (
                <Button
                  onClick={() => setStatus(c.id, "approved")}
                  disabled={busyId === c.id}
                  className="gap-1.5 bg-primary text-primary-foreground hover:bg-primary/90"
                >
                  <Check className="h-4 w-4" /> Approve
                </Button>
              )}
              {c.status !== "rejected" && (
                <Button
                  variant="outline"
                  onClick={() => setStatus(c.id, "rejected")}
                  disabled={busyId === c.id}
                  className="gap-1.5"
                >
                  <X className="h-4 w-4" /> Reject
                </Button>
              )}
              {c.status !== "pending" && (
                <Button
                  variant="ghost"
                  onClick={() => setStatus(c.id, "pending")}
                  disabled={busyId === c.id}
                  className="gap-1.5"
                >
                  <Clock className="h-4 w-4" /> Reset
                </Button>
              )}
            </div>
          </div>
        ))}
      </div>

      <ReviewOrdersPanel />

      {/* Recent homeowner requests */}
      <h2 className="mt-12 font-heading text-2xl font-bold tracking-tight">Recent quote requests</h2>
      <p className="mt-1 text-muted-foreground">
        Measurement requests homeowners have submitted, newest first.
      </p>
      <div className="mt-4 overflow-hidden rounded-xl border border-border bg-card">
        <table className="w-full text-sm">
          <thead className="bg-secondary/60 text-left text-muted-foreground">
            <tr>
              <th className="px-4 py-3 font-medium">Postal</th>
              <th className="px-4 py-3 font-medium">Product</th>
              <th className="px-4 py-3 font-medium">Matched</th>
              <th className="px-4 py-3 font-medium">Status</th>
              <th className="px-4 py-3 font-medium">Report</th>
            </tr>
          </thead>
          <tbody>
            {requests.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">
                  No requests yet. Submit one from the homepage to see it here.
                </td>
              </tr>
            )}
            {requests.map((r) => (
              <tr key={r.id} className="border-t border-border">
                <td className="px-4 py-3 font-medium">{r.postalCode}</td>
                <td className="px-4 py-3 capitalize">{r.product}</td>
                <td className="px-4 py-3">{r.contractorIds.length}</td>
                <td className="px-4 py-3">
                  <span className="rounded-full bg-secondary px-2.5 py-0.5 text-xs">
                    {r.status.replace(/_/g, " ")}
                  </span>
                </td>
                <td className="px-4 py-3">
                  {r.reportUrl ? (
                    <div className="flex items-center gap-3">
                      <a
                        href={r.reportUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-primary hover:underline"
                      >
                        <FileText className="h-4 w-4" /> Report
                      </a>
                      {r.materialsUrl && (
                        <a
                          href={r.materialsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-primary hover:underline"
                        >
                          <FileText className="h-4 w-4" /> Materials
                        </a>
                      )}
                    </div>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Sent notifications */}
      <h2 className="mt-12 font-heading text-2xl font-bold tracking-tight">Report emails</h2>
      <p className="mt-1 text-muted-foreground">
        Roof reports delivered to the RoofPitch inbox, newest first.{" "}
        {emails.length === 0
          ? ""
          : emails[0].provider === "console"
            ? "Running in simulation mode — add RESEND_API_KEY to send real email."
            : "Delivering via Resend."}
      </p>
      <div className="mt-4 grid gap-3">
        {emails.length === 0 && (
          <div className="rounded-xl border border-dashed border-border bg-card p-10 text-center text-muted-foreground">
            No notifications sent yet.
          </div>
        )}
        {emails.map((m) => (
          <div key={m.id} className="rounded-xl border border-border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium">
                <Send className="h-4 w-4 text-primary" />
                {m.subject}
              </div>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                  m.delivered ? "bg-primary/10 text-primary" : "bg-destructive/10 text-destructive"
                }`}
              >
                {m.delivered ? "sent" : "failed"}
              </span>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              To: {m.to.join(", ")} · {new Date(m.sentAt).toLocaleString("en-CA")}
            </p>
            {m.attachments.length > 0 && (
              <p className="mt-1 inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Paperclip className="h-3.5 w-3.5" /> {m.attachments.join(", ")}
              </p>
            )}
            {m.note && <p className="mt-1 text-xs text-muted-foreground">{m.note}</p>}
          </div>
        ))}
      </div>
    </div>
  )
}
