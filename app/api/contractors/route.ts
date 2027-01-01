import { NextResponse } from "next/server"
import {
  DuplicateContractorEmailError,
  getContractorRepository,
  normalizeFsa,
  type ContractorInput,
} from "@/lib/workflow/repository"
import { deleteContractorLogo, uploadContractorLogo } from "@/lib/providers/contractor-logos"
import { sanitizeWebsite, toPublicContractor } from "@/lib/public-contractors"

export const runtime = "nodejs"

/**
 * Public endpoint: list approved contractors near a postal code.
 * Used by the homeowner quiz to show real, admin-approved companies.
 */
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url)
  const postalCode = searchParams.get("postalCode") ?? ""
  const requestedLimit = Number(searchParams.get("limit") ?? 100)
  const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 100

  const repo = getContractorRepository()
  const contractors = postalCode
    ? await repo.findNearest(postalCode, limit)
    : (await repo.listByStatus("approved", { replica: true })).slice(0, limit)

  return NextResponse.json({
    contractors: contractors.map(toPublicContractor),
  })
}

/**
 * Public endpoint: a roofing company applies to be listed.
 * The application is stored with status "pending" for an admin to review.
 */
export async function POST(req: Request) {
  let body: Partial<ContractorInput> & { postalCode?: string; logoDataUrl?: string; onboarding?: Record<string, unknown> }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }

  const company = typeof body.company === "string" ? body.company.trim() : ""
  const contactName = typeof body.contactName === "string" ? body.contactName.trim() : ""
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : ""
  if (
    !company || company.length > 160 || !contactName || contactName.length > 120 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160
  ) {
    return NextResponse.json(
      { error: "Enter a valid company name, contact name, and email address." },
      { status: 400 },
    )
  }

  // Matching is done on the Forward Sortation Area (first 3 chars of a real
  // Canadian postal code). Require a postal code so a company is matched to the
  // right city — deriving it from a free-text city name does not work.
  const fsa = normalizeFsa(body.postalCode ?? body.postalPrefix ?? "")
  if (fsa.length < 2) {
    return NextResponse.json(
      { error: "A valid service-area postal code (e.g. P3A 1B2) is required." },
      { status: 400 },
    )
  }

  // Optional profile details. Keep the logo data URL to a sane size so we don't
  // store multi-MB payloads; the client also caps the file before uploading.
  const description =
    typeof body.description === "string" ? body.description.trim().slice(0, 1000) : undefined
  const yearValue = Number(body.yearEstablished)
  const yearEstablished =
    Number.isInteger(yearValue) && yearValue > 1800 && yearValue <= new Date().getFullYear()
      ? yearValue
      : undefined
  const logoDataUrl =
    typeof body.logoDataUrl === "string"
      ? body.logoDataUrl
      : typeof body.logoUrl === "string" && body.logoUrl.startsWith("data:image/")
        ? body.logoUrl
        : undefined

  const onboarding =
    body.onboarding && typeof body.onboarding === "object" && !Array.isArray(body.onboarding)
      ? body.onboarding
      : {}
  if (JSON.stringify(onboarding).length > 40_000) {
    return NextResponse.json({ error: "Application details are too large." }, { status: 400 })
  }
  const website = sanitizeWebsite(body.website) ?? undefined
  const phone = typeof body.phone === "string" ? body.phone.trim().slice(0, 40) : undefined
  const serviceArea = typeof body.serviceArea === "string" ? body.serviceArea.trim().slice(0, 120) : undefined
  const specialties = Array.isArray(body.specialties)
    ? body.specialties.filter((value): value is string => typeof value === "string").slice(0, 20).map((value) => value.trim().slice(0, 80))
    : []

  const repo = getContractorRepository()
  let logoKey: string | undefined
  try {
    if (logoDataUrl) {
      if (logoDataUrl.length > 1_500_000) {
        return NextResponse.json({ error: "Logo must be smaller than 1 MB." }, { status: 400 })
      }
      logoKey = (await uploadContractorLogo(logoDataUrl)).key
    }

    const contractor = await repo.create({
      company,
      contactName,
      email,
      phone,
      serviceArea,
      postalPrefix: fsa,
      specialties,
      description,
      yearEstablished,
      logoKey,
      website,
      onboarding,
    })

    return NextResponse.json(
      { ok: true, id: contractor.id, status: contractor.status },
      { status: 201 },
    )
  } catch (error) {
    if (logoKey) await deleteContractorLogo(logoKey).catch(() => undefined)
    if (error instanceof Error && error.name === "InvalidContractorLogoError") {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    if (error instanceof DuplicateContractorEmailError) {
      return NextResponse.json(
        {
          error: "This email address is already registered. Use a different business email, or contact support if you need to update your existing application.",
          code: "email_already_registered",
        },
        { status: 409 },
      )
    }
    return NextResponse.json(
      { error: "Application could not be saved. Please try again." },
      { status: 503 },
    )
  }
}
