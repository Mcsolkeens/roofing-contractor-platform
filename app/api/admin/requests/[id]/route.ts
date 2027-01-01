import { NextResponse } from "next/server"
import { isAuthenticated } from "@/lib/admin-auth"
import { getMeasurementRequestRepository } from "@/lib/workflow/repository"

/** Permanently remove a homeowner measurement request (spam or test submissions). */
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await isAuthenticated())) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  }
  const { id } = await params
  const removed = await getMeasurementRequestRepository().remove(id)
  if (!removed) return NextResponse.json({ error: "not_found" }, { status: 404 })
  return NextResponse.json({ ok: true })
}
