import { NextResponse } from "next/server"
import { isAuthenticated } from "@/lib/admin-auth"
import { getReportFileByRef, type ReportFileKind } from "@/lib/eagleview/orders"
import { readStoredDbObject, signedDownloadUrl } from "@/lib/eagleview/report-store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const KINDS: ReportFileKind[] = ["report_pdf", "measurements"]

/**
 * Secure download of a stored EagleView report. Admin-only. For S3 it redirects
 * to a short-lived (5 minute) signed URL, so the bucket itself is never public.
 * GET /api/admin/reports/RP-XXXXXXXXXX?file=report_pdf|measurements
 */
export async function GET(request: Request, { params }: { params: Promise<{ ref: string }> }) {
  if (!(await isAuthenticated())) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  }

  const { ref } = await params
  const kind = (new URL(request.url).searchParams.get("file") ?? "report_pdf") as ReportFileKind
  if (!KINDS.includes(kind)) return NextResponse.json({ error: "Unknown file" }, { status: 400 })

  const file = await getReportFileByRef(ref, kind)
  if (!file) return NextResponse.json({ error: "Report file not found" }, { status: 404 })

  if (file.storage === "s3") {
    const url = await signedDownloadUrl({
      key: file.storage_key,
      filename: file.filename,
      contentType: file.content_type,
    })
    return NextResponse.redirect(url, 302)
  }

  const stored = await readStoredDbObject(file.storage_key)
  if (!stored) return NextResponse.json({ error: "Report file missing from storage" }, { status: 404 })
  return new NextResponse(Buffer.from(stored.base64, "base64"), {
    headers: {
      "Content-Type": file.content_type,
      "Content-Disposition": `attachment; filename="${file.filename.replace(/"/g, "")}"`,
      "Cache-Control": "private, no-store",
    },
  })
}
