import { NextResponse } from "next/server"
import { getContractorLogo } from "@/lib/providers/contractor-logos"
import { getContractorRepository } from "@/lib/workflow/repository"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

interface LogoRouteProps {
  params: Promise<{ id: string }>
}

export async function GET(_request: Request, { params }: LogoRouteProps) {
  const { id } = await params
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 })
  }

  const contractor = await getContractorRepository().getById(id)
  if (contractor?.status !== "approved" || !contractor.logoKey) {
    return NextResponse.json({ error: "Not found" }, { status: 404 })
  }

  let logo
  try {
    logo = await getContractorLogo(contractor.logoKey)
  } catch {
    return NextResponse.json({ error: "Logo is temporarily unavailable." }, { status: 503 })
  }
  if (!logo) return NextResponse.json({ error: "Not found" }, { status: 404 })

  return new Response(logo.bytes, {
    headers: {
      "Content-Type": logo.contentType,
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  })
}
