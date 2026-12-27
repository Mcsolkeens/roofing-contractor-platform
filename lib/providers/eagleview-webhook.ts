import { createRemoteJWKSet, jwtVerify } from "jose"
import { isProductionEnv } from "@/lib/runtime-env"

const JWKS_URL = new URL("https://evkeys.eagleview.com/auth/jwks.json")
const jwks = createRemoteJWKSet(JWKS_URL)

/** EagleView StatusId for a completed report (Measurement Orders webhook docs). */
export const EAGLEVIEW_STATUS_COMPLETED = 5

export interface OrderStatusUpdate {
  statusId: number
  subStatusId: number
  refId: string
  reportId: string
}

export class WebhookAuthError extends Error {}

function configuredClientIds(): string[] {
  // Outside production only the sandbox client is accepted, so a callback signed
  // for the production client can never drive a Preview deployment.
  const ids = isProductionEnv()
    ? [process.env.EAGLEVIEW_PROD_CLIENT_ID, process.env.EAGLEVIEW_CLIENT_ID]
    : [process.env.EAGLEVIEW_CLIENT_ID]
  return ids
    .map((v) => v?.trim())
    .filter((v): v is string => Boolean(v))
}

function sameParams(a: string, b: string): boolean {
  const left = new URLSearchParams(a.replace(/^\?/, ""))
  const right = new URLSearchParams(b.replace(/^\?/, ""))
  const keys = new Set([...left.keys(), ...right.keys()])
  for (const key of keys) {
    if (left.get(key) !== right.get(key)) return false
  }
  return true
}

/**
 * Verifies an EagleView OrderStatusUpdate callback. Fails closed: any problem
 * with the JWT (missing, bad signature, expired, wrong client, or a query
 * string that differs from the signed one) throws WebhookAuthError.
 */
export async function verifyOrderStatusUpdate(request: Request): Promise<OrderStatusUpdate> {
  const header = request.headers.get("authorization") ?? ""
  const token = header.replace(/^Bearer\s+/i, "").trim()
  if (!token) throw new WebhookAuthError("missing bearer token")

  let payload: Record<string, unknown>
  try {
    const verified = await jwtVerify(token, jwks)
    payload = verified.payload as Record<string, unknown>
  } catch {
    throw new WebhookAuthError("token signature or expiry invalid")
  }

  const clientIds = configuredClientIds()
  const target = payload.x_target_client
  if (typeof target !== "string" || !clientIds.includes(target)) {
    throw new WebhookAuthError("token was issued for a different client")
  }

  const url = new URL(request.url)
  const signedQuery = payload.x_query_parameter
  if (typeof signedQuery !== "string") throw new WebhookAuthError("token has no signed query")
  const decoded = Buffer.from(signedQuery, "base64").toString("utf8")
  if (!sameParams(decoded, url.search)) throw new WebhookAuthError("query string does not match the signed one")

  const statusId = Number(url.searchParams.get("StatusId"))
  const subStatusId = Number(url.searchParams.get("SubStatusId"))
  const reportId = url.searchParams.get("ReportId")?.trim()
  if (!Number.isInteger(statusId) || !reportId) throw new WebhookAuthError("missing StatusId or ReportId")

  return {
    statusId,
    subStatusId: Number.isInteger(subStatusId) ? subStatusId : 0,
    refId: url.searchParams.get("RefId") ?? "",
    reportId,
  }
}
