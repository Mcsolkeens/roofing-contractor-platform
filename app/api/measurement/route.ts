import { NextResponse } from "next/server"
import { buildOrderAddress, formatAddress, parseFreeTextAddress } from "@/lib/address"
import { startMeasurementRequest } from "@/lib/workflow/measurement-workflow"
import { kickWorker } from "@/lib/eagleview/dispatch"

export const runtime = "nodejs"
export const maxDuration = 60

export async function POST(request: Request) {
  try {
    const body = await request.json()
    const { postalCode, product, color, address, street, city, region, homeownerEmail, contractorIds, scopes } =
      body ?? {}

    if (!postalCode || !product) {
      return NextResponse.json({ error: "postalCode and product are required" }, { status: 400 })
    }

    // `scopes` decides which EagleView report + add-ons get ordered. Trust only
    // the ids we recognise; normalizeScopes() runs inside the workflow/provider.
    const rawScopes = Array.isArray(scopes) ? scopes.filter((s) => typeof s === "string") : []
    if (rawScopes.length === 0) {
      return NextResponse.json({ error: "at least one scope is required" }, { status: 400 })
    }

    // The property address must be complete: EagleView measures a specific
    // building. Separate fields are preferred; a single free-text line is still
    // parsed for older clients. Country comes from the postal code, never a default.
    const hasSeparateFields = Boolean(street || city || region)
    const parts = hasSeparateFields ? { street, city, region } : parseFreeTextAddress(address, postalCode)
    const resolved = buildOrderAddress({ ...parts, postalCode })
    if (!resolved.ok) {
      return NextResponse.json({ error: resolved.error, field: resolved.field }, { status: 400 })
    }
    const orderAddress = resolved.value

    const started = await startMeasurementRequest({
      address: formatAddress(orderAddress),
      postalCode: orderAddress.zip,
      orderAddress,
      product,
      color: color ?? "",
      scopes: rawScopes,
      homeownerEmail,
      contractorIds: Array.isArray(contractorIds) ? contractorIds : undefined,
    })

    // Start placing the EagleView order right away; the per-minute cron picks up
    // anything this does not finish.
    if (started.refId) {
      kickWorker("api/measurement", 30_000)
    }

    // Deliberately do NOT return report/materials URLs. The roof report is an
    // internal document emailed to the RoofPitch admin; the homeowner only ever
    // sees a confirmation that their request was received, plus their order reference.
    return NextResponse.json({ ok: true, refId: started.refId ?? null }, { status: 202 })
  } catch (err) {
    console.log("[v0] [api/measurement] error:", (err as Error).message)
    return NextResponse.json({ error: "Could not start measurement request" }, { status: 500 })
  }
}
