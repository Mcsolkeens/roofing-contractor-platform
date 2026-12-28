/**
 * Data access for RoofPitch.
 *
 * Two interchangeable implementations behind the same interfaces:
 *   - InMemory*  : no database, resets on restart. Great for local UI testing
 *                  and the v0 preview.
 *   - Db*        : Amazon Aurora PostgreSQL (or any Postgres via DATABASE_URL).
 *
 * Pick with DATA_DRIVER = "aurora" | "memory" (defaults to "memory" when no
 * database is configured). The workflow and API routes only ever see the
 * interfaces, so switching drivers changes nothing else.
 */

import { previewDatabaseUrl, query, queryRead, resolveDataDriver } from "@/lib/db"
import { isProductionEnv } from "@/lib/runtime-env"

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type ContractorStatus = "pending" | "approved" | "rejected"

export interface Contractor {
  id: string
  company: string
  contactName: string
  email: string
  phone?: string
  serviceArea?: string
  postalPrefix?: string
  specialties: string[]
  /** Short "about us" / company description shown on the profile. */
  description?: string
  /** Year the company was established, e.g. 2008. */
  yearEstablished?: number
  /** Legacy logo URL retained for profiles created before S3 storage. */
  logoUrl?: string
  /** Private S3 object key for the company logo. */
  logoKey?: string
  website?: string
  onboarding?: Record<string, unknown>
  verifiedBusiness: boolean
  verifiedIko: boolean
  verifiedBp: boolean
  verifiedInsurance: boolean
  verifiedWsib: boolean
  status: ContractorStatus
  createdAt: string
}

export type ContractorVerification = Pick<
  Contractor,
  "verifiedBusiness" | "verifiedIko" | "verifiedBp" | "verifiedInsurance" | "verifiedWsib"
>

export interface ContractorInput {
  company: string
  contactName: string
  email: string
  phone?: string
  serviceArea?: string
  postalPrefix?: string
  specialties: string[]
  description?: string
  yearEstablished?: number
  logoUrl?: string
  logoKey?: string
  website?: string
  onboarding?: Record<string, unknown>
}

export type RequestStatus =
  | "created"
  | "measurement_ordered"
  | "measurement_ready"
  | "contractors_notified"
  | "failed"

export interface MeasurementRequest {
  id: string
  address: string
  postalCode: string
  product: string
  color: string
  homeownerEmail?: string
  status: RequestStatus
  jobId?: string
  provider?: string
  contractorIds: string[]
  reportUrl?: string
  materialsUrl?: string
  createdAt: string
}

/* ------------------------------------------------------------------ */
/* Interfaces                                                          */
/* ------------------------------------------------------------------ */

/** Thrown by `ContractorRepository.create` when another contractor already uses the email (case-insensitive). */
export class DuplicateContractorEmailError extends Error {
  constructor() {
    super("A contractor with this email address already exists.")
    this.name = "DuplicateContractorEmailError"
  }
}

export interface ContractorRepository {
  create(input: ContractorInput): Promise<Contractor>
  /** Pass `replica: true` for public, read-only listings that may be served by the Aurora reader endpoint. */
  listByStatus(status: ContractorStatus | "all", opts?: { replica?: boolean }): Promise<Contractor[]>
  getById(id: string): Promise<Contractor | undefined>
  setStatus(id: string, status: ContractorStatus): Promise<Contractor>
  setVerification(id: string, verification: Partial<ContractorVerification>): Promise<Contractor>
  remove(id: string): Promise<boolean>
  findNearest(postalCode: string, limit: number): Promise<Contractor[]>
  findByIds(ids: string[]): Promise<Contractor[]>
}

export interface MeasurementRequestRepository {
  create(
    input: Omit<MeasurementRequest, "id" | "createdAt" | "status" | "contractorIds">,
  ): Promise<MeasurementRequest>
  update(id: string, patch: Partial<MeasurementRequest>): Promise<MeasurementRequest>
  setMatches(id: string, contractorIds: string[]): Promise<void>
  findById(id: string): Promise<MeasurementRequest | undefined>
  findByJobId(jobId: string): Promise<MeasurementRequest | undefined>
  listRecent(limit: number): Promise<MeasurementRequest[]>
  remove(id: string): Promise<boolean>
  /** Requests whose measurement was ordered but is not yet finished. */
  listInProgress(): Promise<MeasurementRequest[]>
}

/**
 * Normalized Forward Sortation Area — the first 3 chars of a Canadian postal
 * code (e.g. "P3E 2C6" -> "P3E"). The FSA identifies a specific geographic area.
 */
export function normalizeFsa(postal: string): string {
  return postal.replace(/\s+/g, "").toUpperCase().slice(0, 3)
}

/**
 * Metro/city "area key" = the letter+digit portion of the FSA (e.g. "P3" =
 * Greater Sudbury, "M5" = downtown Toronto). This is the granularity we match
 * on: precise enough to separate cities, broad enough to cover a whole metro.
 */
function areaKey(postal: string): string {
  return normalizeFsa(postal).slice(0, 2)
}

/* ================================================================== */
/* In-memory implementation                                            */
/* ================================================================== */

// Four approved contractors in each of four metros so the end-to-end flow can be
// tested anywhere. Matching is by "area key" = first 2 chars of the FSA
// (M5 = downtown Toronto, P3 = Greater Sudbury, K1 = central Ottawa,
// V6 = Vancouver). Any postal code in one of these areas returns these companies.
const seedContractors: Omit<Contractor, keyof ContractorVerification>[] = [
  // ---- Toronto (area key M5) ----
  { id: "c1", company: "Summit Roofing Co.", contactName: "Dave Nguyen", email: "leads@summitroofing.example", phone: "416-555-0110", serviceArea: "Downtown Toronto", postalPrefix: "M5V", specialties: ["shingles", "metal"], status: "approved", createdAt: new Date().toISOString() },
  { id: "c2", company: "Maple Leaf Exteriors", contactName: "Sarah Bianchi", email: "quotes@mapleleaf.example", phone: "416-555-0134", serviceArea: "Downtown Toronto", postalPrefix: "M5H", specialties: ["shingles", "flat"], status: "approved", createdAt: new Date().toISOString() },
  { id: "c3", company: "Lakeshore Roofing", contactName: "Marco Silva", email: "info@lakeshoreroof.example", phone: "416-555-0142", serviceArea: "Toronto Waterfront", postalPrefix: "M5A", specialties: ["shingles", "metal"], status: "approved", createdAt: new Date().toISOString() },
  { id: "c4", company: "Harbourfront Exteriors", contactName: "Amy Wong", email: "hello@harbourfront.example", phone: "416-555-0188", serviceArea: "Central Toronto", postalPrefix: "M5T", specialties: ["flat", "metal"], status: "approved", createdAt: new Date().toISOString() },

  // ---- Greater Sudbury (area key P3) ----
  { id: "c5", company: "Northern Peak Roofers", contactName: "Tom Reyes", email: "hello@northernpeak.example", phone: "705-555-0177", serviceArea: "Greater Sudbury", postalPrefix: "P3A", specialties: ["metal", "shingles"], status: "approved", createdAt: new Date().toISOString() },
  { id: "c6", company: "Nickel City Roofing", contactName: "Julie Tremblay", email: "quotes@nickelcityroof.example", phone: "705-555-0181", serviceArea: "Sudbury", postalPrefix: "P3B", specialties: ["shingles", "flat"], status: "approved", createdAt: new Date().toISOString() },
  { id: "c7", company: "Laurentian Exteriors", contactName: "Ken Blais", email: "office@laurentianext.example", phone: "705-555-0193", serviceArea: "Sudbury South", postalPrefix: "P3C", specialties: ["shingles", "metal"], status: "approved", createdAt: new Date().toISOString() },
  { id: "c8", company: "Boreal Roofing Co.", contactName: "Rita Cormier", email: "info@borealroof.example", phone: "705-555-0166", serviceArea: "New Sudbury", postalPrefix: "P3E", specialties: ["metal", "flat"], status: "approved", createdAt: new Date().toISOString() },

  // ---- Ottawa (area key K1) ----
  { id: "c9", company: "Capital Roofing", contactName: "Sam Okoye", email: "leads@capitalroofing.example", phone: "613-555-0110", serviceArea: "Downtown Ottawa", postalPrefix: "K1P", specialties: ["shingles", "metal"], status: "approved", createdAt: new Date().toISOString() },
  { id: "c10", company: "Rideau Roofers", contactName: "Claire Dubois", email: "quotes@rideauroofers.example", phone: "613-555-0124", serviceArea: "Rideau, Ottawa", postalPrefix: "K1N", specialties: ["shingles", "flat"], status: "approved", createdAt: new Date().toISOString() },
  { id: "c11", company: "ByWard Exteriors", contactName: "Hassan Ali", email: "office@bywardext.example", phone: "613-555-0137", serviceArea: "ByWard Market", postalPrefix: "K1S", specialties: ["metal", "shingles"], status: "approved", createdAt: new Date().toISOString() },
  { id: "c12", company: "Parliament Roofing", contactName: "Nina Roy", email: "hello@parliamentroof.example", phone: "613-555-0149", serviceArea: "Central Ottawa", postalPrefix: "K1Y", specialties: ["flat", "metal"], status: "approved", createdAt: new Date().toISOString() },

  // ---- Vancouver (area key V6) ----
  { id: "c13", company: "Pacific Crest Roofing", contactName: "Leo Chan", email: "leads@pacificcrest.example", phone: "604-555-0110", serviceArea: "Downtown Vancouver", postalPrefix: "V6B", specialties: ["shingles", "metal"], status: "approved", createdAt: new Date().toISOString() },
  { id: "c14", company: "Gastown Roofers", contactName: "Maya Patel", email: "quotes@gastownroofers.example", phone: "604-555-0122", serviceArea: "Gastown", postalPrefix: "V6E", specialties: ["flat", "shingles"], status: "approved", createdAt: new Date().toISOString() },
  { id: "c15", company: "Coastal Exteriors", contactName: "Derek Lam", email: "office@coastalext.example", phone: "604-555-0135", serviceArea: "West End", postalPrefix: "V6G", specialties: ["metal", "shingles"], status: "approved", createdAt: new Date().toISOString() },
  { id: "c16", company: "Granville Roofing Co.", contactName: "Sophie Nguyen", email: "hello@granvilleroof.example", phone: "604-555-0147", serviceArea: "Yaletown", postalPrefix: "V6Z", specialties: ["shingles", "flat"], status: "approved", createdAt: new Date().toISOString() },
]

const memContractors: Contractor[] = seedContractors.map((contractor) => ({
  ...contractor,
  verifiedBusiness: false,
  verifiedIko: false,
  verifiedBp: false,
  verifiedInsurance: false,
  verifiedWsib: false,
}))
const memRequests = new Map<string, MeasurementRequest>()

export class InMemoryContractorRepository implements ContractorRepository {
  async create(input: ContractorInput): Promise<Contractor> {
    const email = input.email.toLowerCase()
    if (memContractors.some((existing) => existing.email.toLowerCase() === email)) {
      throw new DuplicateContractorEmailError()
    }
    const contractor: Contractor = {
      id: `c_${Date.now()}`,
      ...input,
      verifiedBusiness: false,
      verifiedIko: false,
      verifiedBp: false,
      verifiedInsurance: false,
      verifiedWsib: false,
      status: "pending",
      createdAt: new Date().toISOString(),
    }
    memContractors.unshift(contractor)
    return contractor
  }

  async listByStatus(status: ContractorStatus | "all"): Promise<Contractor[]> {
    const all = [...memContractors].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return status === "all" ? all : all.filter((c) => c.status === status)
  }

  async getById(id: string): Promise<Contractor | undefined> {
    return memContractors.find((c) => c.id === id)
  }

  async remove(id: string): Promise<boolean> {
    const index = memContractors.findIndex((c) => c.id === id)
    if (index === -1) return false
    memContractors.splice(index, 1)
    return true
  }

  async setStatus(id: string, status: ContractorStatus): Promise<Contractor> {
    const c = memContractors.find((x) => x.id === id)
    if (!c) throw new Error(`Contractor ${id} not found`)
    c.status = status
    return c
  }

  async setVerification(id: string, verification: Partial<ContractorVerification>): Promise<Contractor> {
    const contractor = memContractors.find((item) => item.id === id)
    if (!contractor) throw new Error(`Contractor ${id} not found`)
    Object.assign(contractor, verification)
    return contractor
  }

  async findNearest(postalCode: string, limit: number): Promise<Contractor[]> {
    const area = areaKey(postalCode)
    const fsa = normalizeFsa(postalCode)
    if (area.length < 2) return []
    const approved = memContractors.filter((c) => c.status === "approved")
    // Only contractors serving the same metro area. No broad fallback: an area
    // with no approved company returns nothing (the UI shows "none yet").
    const inArea = approved.filter((c) => areaKey(c.postalPrefix ?? "") === area)
    // Exact FSA matches rank first, then the rest of the metro area.
    inArea.sort((a, b) => {
      const aExact = normalizeFsa(a.postalPrefix ?? "") === fsa ? 0 : 1
      const bExact = normalizeFsa(b.postalPrefix ?? "") === fsa ? 0 : 1
      return aExact - bExact
    })
    return inArea.slice(0, limit)
  }

  async findByIds(ids: string[]): Promise<Contractor[]> {
    return memContractors.filter((c) => ids.includes(c.id))
  }
}

export class InMemoryMeasurementRequestRepository implements MeasurementRequestRepository {
  async create(
    input: Omit<MeasurementRequest, "id" | "createdAt" | "status" | "contractorIds">,
  ): Promise<MeasurementRequest> {
    const request: MeasurementRequest = {
      ...input,
      id: `req_${Date.now()}`,
      status: "created",
      contractorIds: [],
      createdAt: new Date().toISOString(),
    }
    memRequests.set(request.id, request)
    return request
  }

  async update(id: string, patch: Partial<MeasurementRequest>): Promise<MeasurementRequest> {
    const existing = memRequests.get(id)
    if (!existing) throw new Error(`Request ${id} not found`)
    const updated = { ...existing, ...patch }
    memRequests.set(id, updated)
    return updated
  }

  async setMatches(id: string, contractorIds: string[]): Promise<void> {
    const existing = memRequests.get(id)
    if (existing) existing.contractorIds = contractorIds
  }

  async findById(id: string): Promise<MeasurementRequest | undefined> {
    return memRequests.get(id)
  }

  async findByJobId(jobId: string): Promise<MeasurementRequest | undefined> {
    return Array.from(memRequests.values()).find((r) => r.jobId === jobId)
  }

  async listRecent(limit: number): Promise<MeasurementRequest[]> {
    return Array.from(memRequests.values())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
  }

  async remove(id: string): Promise<boolean> {
    return memRequests.delete(id)
  }

  async listInProgress(): Promise<MeasurementRequest[]> {
    return Array.from(memRequests.values()).filter(
      (r) => r.status === "measurement_ordered" && Boolean(r.jobId),
    )
  }
}

/* ================================================================== */
/* Aurora / Postgres implementation                                    */
/* ================================================================== */

interface ContractorRow {
  id: string
  company: string
  contact_name: string
  email: string
  phone: string | null
  service_area: string | null
  postal_prefix: string | null
  specialties: string[]
  description: string | null
  year_established: number | null
  logo_url: string | null
  logo_key: string | null
  website: string | null
  onboarding: Record<string, unknown> | null
  verified_business: boolean
  verified_iko: boolean
  verified_bp: boolean
  verified_insurance: boolean
  verified_wsib: boolean
  status: ContractorStatus
  created_at: Date
  // Index signature so this satisfies pg's QueryResultRow constraint.
  [key: string]: unknown
}

function mapContractor(r: ContractorRow): Contractor {
  return {
    id: r.id,
    company: r.company,
    contactName: r.contact_name,
    email: r.email,
    phone: r.phone ?? undefined,
    serviceArea: r.service_area ?? undefined,
    postalPrefix: r.postal_prefix ?? undefined,
    specialties: r.specialties ?? [],
    description: r.description ?? undefined,
    yearEstablished: r.year_established ?? undefined,
    logoUrl: r.logo_url ?? undefined,
    logoKey: r.logo_key ?? undefined,
    website: r.website ?? undefined,
    onboarding: r.onboarding ?? {},
    verifiedBusiness: r.verified_business ?? false,
    verifiedIko: r.verified_iko ?? false,
    verifiedBp: r.verified_bp ?? false,
    verifiedInsurance: r.verified_insurance ?? false,
    verifiedWsib: r.verified_wsib ?? false,
    status: r.status,
    createdAt: r.created_at.toISOString(),
  }
}

export class DbContractorRepository implements ContractorRepository {
  async create(input: ContractorInput): Promise<Contractor> {
    // Without a unique index the NOT EXISTS guard is the duplicate check; two
    // simultaneous submissions can still both pass it until the index is added.
    // SQLSTATE 23505 is handled below so the index will surface the same error.
    try {
      const { rows } = await query<ContractorRow>(
        `INSERT INTO contractors (
           company, contact_name, email, phone, service_area, postal_prefix, specialties,
           description, year_established, logo_url, logo_key, website, onboarding
         )
         SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text[],
                $8::text, $9::integer, $10::text, $11::text, $12::text, $13::jsonb
         WHERE NOT EXISTS (SELECT 1 FROM contractors WHERE lower(email) = lower($3::text))
         RETURNING *`,
        [
          input.company,
          input.contactName,
          input.email,
          input.phone ?? null,
          input.serviceArea ?? null,
          input.postalPrefix ?? null,
          input.specialties,
          input.description ?? null,
          input.yearEstablished ?? null,
          input.logoUrl ?? null,
          input.logoKey ?? null,
          input.website ?? null,
          JSON.stringify(input.onboarding ?? {}),
        ],
      )
      if (!rows[0]) throw new DuplicateContractorEmailError()
      return mapContractor(rows[0])
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new DuplicateContractorEmailError()
      throw err
    }
  }

  async listByStatus(status: ContractorStatus | "all", opts?: { replica?: boolean }): Promise<Contractor[]> {
    const run = opts?.replica ? queryRead : query
    const { rows } =
      status === "all"
        ? await run<ContractorRow>(`SELECT * FROM contractors ORDER BY created_at DESC`)
        : await run<ContractorRow>(
            `SELECT * FROM contractors WHERE status = $1 ORDER BY created_at DESC`,
            [status],
          )
    return rows.map(mapContractor)
  }

  async getById(id: string): Promise<Contractor | undefined> {
    const { rows } = await queryRead<ContractorRow>(`SELECT * FROM contractors WHERE id = $1`, [id])
    return rows[0] ? mapContractor(rows[0]) : undefined
  }

  async remove(id: string): Promise<boolean> {
    const { rows } = await query<{ id: string }>(`DELETE FROM contractors WHERE id = $1 RETURNING id`, [id])
    return rows.length > 0
  }

  async setStatus(id: string, status: ContractorStatus): Promise<Contractor> {
    const { rows } = await query<ContractorRow>(
      `UPDATE contractors SET status = $2, updated_at = now() WHERE id = $1 RETURNING *`,
      [id, status],
    )
    if (!rows[0]) throw new Error(`Contractor ${id} not found`)
    return mapContractor(rows[0])
  }

  async setVerification(id: string, verification: Partial<ContractorVerification>): Promise<Contractor> {
    const columns: Record<keyof ContractorVerification, string> = {
      verifiedBusiness: "verified_business",
      verifiedIko: "verified_iko",
      verifiedBp: "verified_bp",
      verifiedInsurance: "verified_insurance",
      verifiedWsib: "verified_wsib",
    }
    const fields: string[] = []
    const values: unknown[] = []
    for (const [key, column] of Object.entries(columns) as [keyof ContractorVerification, string][]) {
      const value = verification[key]
      if (typeof value === "boolean") {
        values.push(value)
        fields.push(`${column} = $${values.length}`)
      }
    }
    if (!fields.length) throw new Error("At least one verification value is required")
    values.push(id)
    const { rows } = await query<ContractorRow>(
      `UPDATE contractors SET ${fields.join(", ")}, updated_at = now() WHERE id = $${values.length} RETURNING *`,
      values,
    )
    if (!rows[0]) throw new Error(`Contractor ${id} not found`)
    return mapContractor(rows[0])
  }

  async findNearest(postalCode: string, limit: number): Promise<Contractor[]> {
    const area = areaKey(postalCode) // e.g. "P3"
    const fsa = normalizeFsa(postalCode) // e.g. "P3E"
    if (area.length < 2) return []
    // Only approved contractors whose service area (FSA) is in the same metro
    // area (letter+digit). No broad fallback — an unserved area returns none.
    // Exact FSA matches are ranked first.
    const { rows } = await queryRead<ContractorRow>(
      `SELECT * FROM contractors
       WHERE status = 'approved'
         AND UPPER(LEFT(postal_prefix, 2)) = $1
       ORDER BY (UPPER(LEFT(postal_prefix, 3)) = $2) DESC, created_at DESC
       LIMIT $3`,
      [area, fsa, limit],
    )
    return rows.map(mapContractor)
  }

  async findByIds(ids: string[]): Promise<Contractor[]> {
    if (ids.length === 0) return []
    const { rows } = await queryRead<ContractorRow>(
      `SELECT * FROM contractors WHERE id = ANY($1::uuid[])`,
      [ids],
    )
    return rows.map(mapContractor)
  }
}

interface RequestRow {
  id: string
  address: string
  postal_code: string
  product: string
  color: string | null
  homeowner_email: string | null
  status: RequestStatus
  job_id: string | null
  provider: string | null
  report_url: string | null
  materials_url: string | null
  created_at: Date
  // Index signature so this satisfies pg's QueryResultRow constraint.
  [key: string]: unknown
}

async function mapRequest(r: RequestRow): Promise<MeasurementRequest> {
  const { rows } = await query<{ contractor_id: string }>(
    `SELECT contractor_id FROM request_contractors WHERE request_id = $1`,
    [r.id],
  )
  return {
    id: r.id,
    address: r.address,
    postalCode: r.postal_code,
    product: r.product,
    color: r.color ?? "",
    homeownerEmail: r.homeowner_email ?? undefined,
    status: r.status,
    jobId: r.job_id ?? undefined,
    provider: r.provider ?? undefined,
    contractorIds: rows.map((x) => x.contractor_id),
    reportUrl: r.report_url ?? undefined,
    materialsUrl: r.materials_url ?? undefined,
    createdAt: r.created_at.toISOString(),
  }
}

export class DbMeasurementRequestRepository implements MeasurementRequestRepository {
  async create(
    input: Omit<MeasurementRequest, "id" | "createdAt" | "status" | "contractorIds">,
  ): Promise<MeasurementRequest> {
    const { rows } = await query<RequestRow>(
      `INSERT INTO measurement_requests (address, postal_code, product, color, homeowner_email)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [input.address, input.postalCode, input.product, input.color, input.homeownerEmail ?? null],
    )
    return mapRequest(rows[0])
  }

  async update(id: string, patch: Partial<MeasurementRequest>): Promise<MeasurementRequest> {
    const fields: string[] = []
    const values: unknown[] = []
    let i = 1
    const col: Record<string, string> = {
      status: "status",
      jobId: "job_id",
      provider: "provider",
      reportUrl: "report_url",
      materialsUrl: "materials_url",
    }
    for (const [key, dbCol] of Object.entries(col)) {
      const v = (patch as Record<string, unknown>)[key]
      if (v !== undefined) {
        fields.push(`${dbCol} = $${i++}`)
        values.push(v)
      }
    }
    if (fields.length === 0) {
      const current = await this.findById(id)
      if (!current) throw new Error(`Request ${id} not found`)
      return current
    }
    values.push(id)
    const { rows } = await query<RequestRow>(
      `UPDATE measurement_requests SET ${fields.join(", ")}, updated_at = now()
       WHERE id = $${i} RETURNING *`,
      values,
    )
    if (!rows[0]) throw new Error(`Request ${id} not found`)
    return mapRequest(rows[0])
  }

  async setMatches(id: string, contractorIds: string[]): Promise<void> {
    for (const cid of contractorIds) {
      await query(
        `INSERT INTO request_contractors (request_id, contractor_id)
         VALUES ($1,$2) ON CONFLICT DO NOTHING`,
        [id, cid],
      )
    }
  }

  async findById(id: string): Promise<MeasurementRequest | undefined> {
    const { rows } = await query<RequestRow>(`SELECT * FROM measurement_requests WHERE id = $1`, [id])
    return rows[0] ? mapRequest(rows[0]) : undefined
  }

  async findByJobId(jobId: string): Promise<MeasurementRequest | undefined> {
    const { rows } = await query<RequestRow>(
      `SELECT * FROM measurement_requests WHERE job_id = $1`,
      [jobId],
    )
    return rows[0] ? mapRequest(rows[0]) : undefined
  }

  async listRecent(limit: number): Promise<MeasurementRequest[]> {
    const { rows } = await query<RequestRow>(
      `SELECT * FROM measurement_requests ORDER BY created_at DESC LIMIT $1`,
      [limit],
    )
    return Promise.all(rows.map(mapRequest))
  }

  async remove(id: string): Promise<boolean> {
    await query(
      `DELETE FROM report_files
       WHERE starts_with(key, 'reports/' || (SELECT job_id FROM measurement_requests WHERE id = $1) || '/')`,
      [id],
    )
    const { rows } = await query<{ id: string }>(
      `DELETE FROM measurement_requests WHERE id = $1 RETURNING id`,
      [id],
    )
    return rows.length > 0
  }

  async listInProgress(): Promise<MeasurementRequest[]> {
    const { rows } = await query<RequestRow>(
      `SELECT * FROM measurement_requests
       WHERE status = 'measurement_ordered' AND job_id IS NOT NULL
       ORDER BY created_at ASC`,
    )
    return Promise.all(rows.map(mapRequest))
  }
}

/* ------------------------------------------------------------------ */
/* Factories                                                           */
/* ------------------------------------------------------------------ */

/**
 * Why the repositories are (or are not) backed by Postgres. Preview and
 * Development resolve the plain-URL database through previewDatabaseUrl(), the
 * same function the connection pool uses, so selection and connection can never
 * disagree. Production keeps requiring DATABASE_URL for the url/local drivers and
 * uses the Aurora target for aurora/db/postgres/auto.
 */
function selectRepositoryDriver(): { postgres: boolean; reason?: string } {
  const driver = resolveDataDriver()
  if (driver === "memory") return { postgres: false, reason: "DATA_DRIVER=memory" }
  if (driver === "url" || driver === "local") {
    const hasUrl = isProductionEnv() ? Boolean(process.env.DATABASE_URL) : Boolean(previewDatabaseUrl())
    return hasUrl
      ? { postgres: true }
      : { postgres: false, reason: `DATA_DRIVER=${driver} but no database URL (DATABASE_URL or NEON_DATABASE_URL) is set` }
  }
  if (driver === "aurora" || driver === "db" || driver === "postgres" || driver === "auto") return { postgres: true }
  throw new Error(`Unsupported DATA_DRIVER: ${driver}`)
}

export function useAurora(): boolean {
  const selection = selectRepositoryDriver()
  if (!selection.postgres) warnMemoryOnce(selection.reason ?? "no database configured")
  return selection.postgres
}

/** What the repositories are actually doing right now, for the admin status endpoint. */
export function repositoryStatus(): {
  driver: "postgres" | "memory"
  reason?: string
  runtimeFallback: boolean
} {
  const selection = selectRepositoryDriver()
  if (!selection.postgres) return { driver: "memory", reason: selection.reason, runtimeFallback: false }
  return { driver: "postgres", runtimeFallback: dbUnavailable }
}

const warnedMemoryReasons = new Set<string>()

/** Non-production only: tell the operator once per process that data is not being persisted. */
function warnMemoryOnce(reason: string) {
  if (isProductionEnv() || warnedMemoryReasons.has(reason)) return
  warnedMemoryReasons.add(reason)
  console.warn(`[roofpitch] WARNING: using in-memory storage, data will not persist (${reason}).`)
}

/**
 * Once a database call fails (e.g. Aurora IAM/OIDC not yet trusted by AWS), we
 * remember it for the lifetime of this process and route straight to the
 * in-memory store — so the site keeps working instead of 500ing. Serverless
 * cold starts reset this flag, so the DB is automatically retried once the AWS
 * trust policy is fixed; no redeploy needed.
 */
let dbUnavailable = false

/**
 * Read methods may fall back to seeded in-memory data while Aurora is being
 * provisioned. Writes always fail visibly so the app never claims data was saved
 * when it only exists in a process-local map.
 */
function withFallback<T extends object>(primary: T, fallback: T): T {
  return new Proxy(primary, {
    get(target, prop, receiver) {
      const primaryValue = Reflect.get(target, prop, receiver)
      if (typeof primaryValue !== "function") return primaryValue
      const fallbackValue = Reflect.get(fallback, prop, fallback)
      return async (...args: unknown[]) => {
        const readMethods = new Set([
          "listByStatus", "getById", "findNearest", "findByIds",
          "findById", "findByJobId", "listRecent", "listInProgress",
        ])
        // Production must never show homeowners demo data: fail visibly instead.
        const canUseFallback =
          readMethods.has(String(prop)) && !isProductionEnv()
        if (dbUnavailable && canUseFallback) {
          return (fallbackValue as (...a: unknown[]) => unknown).apply(fallback, args)
        }
        try {
          return await (primaryValue as (...a: unknown[]) => Promise<unknown>).apply(target, args)
        } catch (err) {
          if (err instanceof DuplicateContractorEmailError) throw err
          dbUnavailable = true
          if (!canUseFallback) throw err
          warnMemoryOnce(`database call ${String(prop)} failed: ${(err as Error).message}`)
          return (fallbackValue as (...a: unknown[]) => unknown).apply(fallback, args)
        }
      }
    },
  })
}

export function getContractorRepository(): ContractorRepository {
  if (!useAurora()) return new InMemoryContractorRepository()
  return withFallback(new DbContractorRepository(), new InMemoryContractorRepository())
}

export function getMeasurementRequestRepository(): MeasurementRequestRepository {
  if (!useAurora()) return new InMemoryMeasurementRequestRepository()
  return withFallback(new DbMeasurementRequestRepository(), new InMemoryMeasurementRequestRepository())
}
