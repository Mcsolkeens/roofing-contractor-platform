/**
 * Property address handling for measurement orders.
 *
 * Pure functions with no runtime imports, so they can be used by the homeowner
 * form, the API route, the EagleView provider and the tests alike.
 *
 * The country is never assumed: it is derived from the postal code format
 * (Canadian "A1A 1A1" or US ZIP), and the province/state must belong to that
 * country. Anything that cannot be resolved is reported as an error instead of
 * being sent to EagleView with guessed values.
 */

export type CountryCode = "CA" | "US"

/** A fully resolved, orderable address (EagleView "ReportAddresses" parts). */
export interface OrderAddress {
  /** Street line only (number and street), without city or region. */
  address: string
  city: string
  /** Two-letter province or state code. */
  state: string
  /** Normalized postal code ("M5V 2T6" or "90210" / "90210-1234"). */
  zip: string
  country: CountryCode
}

export const CA_PROVINCES: Record<string, string> = {
  AB: "Alberta",
  BC: "British Columbia",
  MB: "Manitoba",
  NB: "New Brunswick",
  NL: "Newfoundland and Labrador",
  NS: "Nova Scotia",
  NT: "Northwest Territories",
  NU: "Nunavut",
  ON: "Ontario",
  PE: "Prince Edward Island",
  QC: "Quebec",
  SK: "Saskatchewan",
  YT: "Yukon",
}

export const US_STATES: Record<string, string> = {
  AL: "Alabama",
  AK: "Alaska",
  AZ: "Arizona",
  AR: "Arkansas",
  CA: "California",
  CO: "Colorado",
  CT: "Connecticut",
  DE: "Delaware",
  DC: "District of Columbia",
  FL: "Florida",
  GA: "Georgia",
  HI: "Hawaii",
  ID: "Idaho",
  IL: "Illinois",
  IN: "Indiana",
  IA: "Iowa",
  KS: "Kansas",
  KY: "Kentucky",
  LA: "Louisiana",
  ME: "Maine",
  MD: "Maryland",
  MA: "Massachusetts",
  MI: "Michigan",
  MN: "Minnesota",
  MS: "Mississippi",
  MO: "Missouri",
  MT: "Montana",
  NE: "Nebraska",
  NV: "Nevada",
  NH: "New Hampshire",
  NJ: "New Jersey",
  NM: "New Mexico",
  NY: "New York",
  NC: "North Carolina",
  ND: "North Dakota",
  OH: "Ohio",
  OK: "Oklahoma",
  OR: "Oregon",
  PA: "Pennsylvania",
  RI: "Rhode Island",
  SC: "South Carolina",
  SD: "South Dakota",
  TN: "Tennessee",
  TX: "Texas",
  UT: "Utah",
  VT: "Vermont",
  VA: "Virginia",
  WA: "Washington",
  WV: "West Virginia",
  WI: "Wisconsin",
  WY: "Wyoming",
}

/** Provinces a Canadian postal code can belong to, by its first letter. */
const CA_POSTAL_FIRST_LETTER: Record<string, string[]> = {
  A: ["NL"],
  B: ["NS"],
  C: ["PE"],
  E: ["NB"],
  G: ["QC"],
  H: ["QC"],
  J: ["QC"],
  K: ["ON"],
  L: ["ON"],
  M: ["ON"],
  N: ["ON"],
  P: ["ON"],
  R: ["MB"],
  S: ["SK"],
  T: ["AB"],
  V: ["BC"],
  X: ["NT", "NU"],
  Y: ["YT"],
}

// Canadian postal codes never use D, F, I, O, Q or U, and never start with D, F, I, O, Q, U, W or Z.
const CA_POSTAL = /^([ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z])[ -]?(\d[ABCEGHJ-NPRSTV-Z]\d)$/
const US_POSTAL = /^(\d{5})(?:-(\d{4}))?$/

const COUNTRY_WORDS = new Set(["canada", "ca", "usa", "us", "u.s.", "u.s.a.", "united states", "united states of america"])

const MAX_STREET = 120
const MAX_CITY = 60

function clean(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : ""
}

function foldAccents(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
}

/** Country implied by the postal code format, or null when it is neither Canadian nor US. */
export function detectCountry(postalCode: string): CountryCode | null {
  const p = clean(postalCode).toUpperCase()
  if (CA_POSTAL.test(p)) return "CA"
  if (US_POSTAL.test(p)) return "US"
  return null
}

/** "m5v2t6" -> "M5V 2T6"; ZIPs pass through. Returns null when the format is invalid for the country. */
export function normalizePostalCode(postalCode: string, country: CountryCode): string | null {
  const p = clean(postalCode).toUpperCase()
  if (country === "CA") {
    const m = CA_POSTAL.exec(p)
    return m ? `${m[1]} ${m[2]}` : null
  }
  const m = US_POSTAL.exec(p)
  return m ? (m[2] ? `${m[1]}-${m[2]}` : m[1]) : null
}

/** Accepts "ON", "on", "Ontario", "Québec" and returns the two-letter code, or null if it is not a region of the country. */
export function normalizeRegion(region: string, country: CountryCode): string | null {
  const table = country === "CA" ? CA_PROVINCES : US_STATES
  const raw = foldAccents(clean(region)).replace(/\./g, "")
  if (!raw) return null
  const code = raw.toUpperCase()
  if (code.length === 2 && table[code]) return code
  const lower = raw.toLowerCase()
  if (country === "CA" && lower === "newfoundland") return "NL"
  for (const [abbr, name] of Object.entries(table)) {
    if (name.toLowerCase() === lower) return abbr
  }
  return null
}

export type AddressField = "street" | "city" | "region" | "postalCode"

export type AddressResult =
  | { ok: true; value: OrderAddress }
  | { ok: false; field: AddressField; error: string }

export interface AddressInput {
  street?: unknown
  city?: unknown
  region?: unknown
  postalCode?: unknown
}

/** Validates the parts a homeowner typed and resolves the country from the postal code. */
export function buildOrderAddress(input: AddressInput): AddressResult {
  const street = clean(input.street)
  const city = clean(input.city)
  const regionRaw = clean(input.region)
  const postalRaw = clean(input.postalCode)

  if (!street) return { ok: false, field: "street", error: "Enter the street address of the property." }
  if (street.length > MAX_STREET) return { ok: false, field: "street", error: "That street address is too long." }
  if (!/\d/.test(street)) {
    return { ok: false, field: "street", error: "Include the street number, for example 123 King St W." }
  }
  if (!city) return { ok: false, field: "city", error: "Enter the city or town." }
  if (city.length > MAX_CITY) return { ok: false, field: "city", error: "That city name is too long." }

  const country = detectCountry(postalRaw)
  if (!country) {
    return {
      ok: false,
      field: "postalCode",
      error: "Enter a valid Canadian postal code (for example M5V 2T6) or a US ZIP code (for example 90210).",
    }
  }
  const zip = normalizePostalCode(postalRaw, country)
  if (!zip) return { ok: false, field: "postalCode", error: "That postal code is not valid." }

  const state = normalizeRegion(regionRaw, country)
  if (!state) {
    return {
      ok: false,
      field: "region",
      error: country === "CA" ? "Choose a Canadian province or territory." : "Choose a US state.",
    }
  }
  if (country === "CA") {
    const allowed = CA_POSTAL_FIRST_LETTER[zip[0]]
    if (allowed && !allowed.includes(state)) {
      return {
        ok: false,
        field: "region",
        error: `The postal code ${zip} does not match ${CA_PROVINCES[state]}. Check the province and postal code.`,
      }
    }
  }

  return { ok: true, value: { address: street, city, state, zip, country } }
}

/** One-line form for display, emails and storage: "123 King St W, Toronto, ON M5V 2T6". */
export function formatAddress(a: OrderAddress): string {
  return `${a.address}, ${a.city}, ${a.state} ${a.zip}`
}

/**
 * Best-effort split of a single free-text line ("123 King St W, Toronto, ON") into parts.
 * Only used for requests that arrive without separate fields; the result still
 * goes through buildOrderAddress, so an incomplete line is rejected, not guessed.
 */
export function parseFreeTextAddress(raw: unknown, postalCode: unknown): Required<Omit<AddressInput, "postalCode">> {
  const parts = clean(raw)
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)

  while (parts.length > 1 && COUNTRY_WORDS.has(parts[parts.length - 1].toLowerCase())) parts.pop()

  const street = parts[0] ?? ""
  let city = ""
  let region = ""

  if (parts.length >= 3) {
    // "street, city, region [postal]"
    region = stripPostal(parts[parts.length - 1])
    city = parts[parts.length - 2]
  } else if (parts.length === 2) {
    // "street, city" or "street, region"
    city = stripPostal(parts[1])
  }

  const fromPostal = detectCountry(clean(postalCode))
  if (!region && fromPostal && parts.length === 2 && normalizeRegion(city, fromPostal)) {
    region = city
    city = ""
  }
  return { street, city, region }
}

function stripPostal(part: string): string {
  return part
    .replace(/\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z][ -]?\d[ABCEGHJ-NPRSTV-Z]\d\b/i, "")
    .replace(/\b\d{5}(?:-\d{4})?\b/, "")
    .trim()
}

/**
 * Last line of defence before anything is sent to EagleView: returns a message
 * when the address is not complete and self-consistent, or null when it is.
 * Never fills in a missing country, city or state.
 */
export function orderableAddressError(addr: Partial<Record<keyof OrderAddress, unknown>> | undefined): string | null {
  const country = addr?.country
  if (country !== "CA" && country !== "US") {
    return "the address has no valid country (expected CA or US)"
  }
  const result = buildOrderAddress({
    street: addr?.address,
    city: addr?.city,
    region: addr?.state,
    postalCode: addr?.zip,
  })
  if (!result.ok) return `the ${result.field} is not valid: ${result.error}`
  if (result.value.country !== country) {
    return `the country ${String(country)} does not match the postal code ${result.value.zip}`
  }
  return null
}
