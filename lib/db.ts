import { readFileSync } from "node:fs"
import { join } from "node:path"
import { rootCertificates } from "node:tls"
import { Pool, type PoolClient } from "pg"
import { attachPoolToRuntime, awsCredentials } from "@/lib/aws/credentials"
import { appEnvironment, isProductionEnv } from "@/lib/runtime-env"

/**
 * Production talks to the dedicated Aurora cluster (ROOFPITCH_NEW_* variables).
 * Preview and Development use their own database (ROOFPITCH_PREVIEW_* variables)
 * and can never read the production variables, so a Preview deployment cannot
 * touch production data even if both sets exist in the project.
 */
function envPrefix(): string {
  return isProductionEnv() ? "ROOFPITCH_NEW_" : "ROOFPITCH_PREVIEW_"
}

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

/**
 * Production defaults to Aurora. Preview and Development use the plain-URL
 * database (Neon) whenever a DATABASE_URL is present, so they never need the
 * Aurora variables. DATA_DRIVER=memory still forces the in-memory store anywhere.
 */
export function resolveDataDriver(): string {
  const explicit = process.env.DATA_DRIVER?.toLowerCase()
  if (explicit === "memory") return "memory"
  if (!isProductionEnv() && previewDatabaseUrl()) return "url"
  return explicit || "aurora"
}

/**
 * Connection string for the plain-URL (Neon) database. Preview and Development
 * read DATABASE_URL, then the Neon integration's NEON_DATABASE_URL. It refuses
 * anything that looks like the production Aurora cluster so a copied variable
 * can never point a Preview deployment at production data.
 */
export function previewDatabaseUrl(): string | undefined {
  const url = process.env.DATABASE_URL?.trim() || process.env.NEON_DATABASE_URL?.trim()
  if (!url) return undefined
  if (isProductionEnv()) return url
  const productionHost = process.env.ROOFPITCH_NEW_PGHOST?.trim()
  let host = ""
  try {
    host = new URL(url).hostname
  } catch {
    throw new Error("DATABASE_URL is not a valid connection string")
  }
  if (host.endsWith(".rds.amazonaws.com") || (productionHost && host === productionHost)) {
    throw new Error("Refusing to connect a non-production deployment to the production Aurora cluster")
  }
  return url
}

function connectionUrl(): string {
  const url = previewDatabaseUrl()
  if (!url) throw new Error("Missing required environment variable: DATABASE_URL (or NEON_DATABASE_URL)")
  return url
}

interface AuroraTarget {
  prefix: string
  accountId: string
  region: string
  roleArn: string
  writerHost: string
  readerHost: string
  database: string
  port: number
  user: string
}

/**
 * Aurora exposes a writer (cluster) endpoint and a reader (cluster-ro) endpoint.
 * The reader endpoint is derived from the writer host unless a ..._PGHOST_RO
 * variable overrides it.
 */
function deriveReaderHost(writerHost: string, explicit?: string): string {
  if (explicit) return explicit
  if (writerHost.includes(".cluster-") && !writerHost.includes(".cluster-ro-")) {
    return writerHost.replace(".cluster-", ".cluster-ro-")
  }
  return writerHost
}

export function resolveAuroraTarget(): AuroraTarget {
  const prefix = envPrefix()
  const accountId = requiredEnv(`${prefix}AWS_ACCOUNT_ID`)
  const region = requiredEnv(`${prefix}AWS_REGION`)
  const roleArn = requiredEnv(`${prefix}AWS_ROLE_ARN`)
  const resourceArn = requiredEnv(`${prefix}AWS_RESOURCE_ARN`)
  const writerHost = requiredEnv(`${prefix}PGHOST`)

  if (
    !/^\d{12}$/.test(accountId) ||
    roleArn.split(":")[4] !== accountId ||
    resourceArn.split(":")[4] !== accountId
  ) {
    throw new Error(`${prefix}AWS_ACCOUNT_ID does not match its AWS role/resource configuration`)
  }

  const port = Number(process.env[`${prefix}PGPORT`] || "5432")
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid Aurora port in ${prefix}PGPORT`)
  }

  return {
    prefix,
    accountId,
    region,
    roleArn,
    writerHost,
    readerHost: deriveReaderHost(writerHost, process.env[`${prefix}PGHOST_RO`]),
    database: process.env[`${prefix}PGDATABASE`] || "postgres",
    port,
    user: process.env[`${prefix}PGUSER`] || "postgres",
  }
}

/** Non-secret description of where this deployment connects, for the admin status page. */
export function describeDatabaseTarget() {
  const environment = appEnvironment()
  const driver = resolveDataDriver()
  if (driver === "url" || driver === "local") {
    try {
      const host = new URL(connectionUrl()).hostname
      return {
        environment,
        configured: true as const,
        accountId: null,
        region: null,
        writerEndpoint: host,
        readerEndpoint: host,
      }
    } catch (err) {
      return { environment, configured: false as const, error: (err as Error).message }
    }
  }
  try {
    const target = resolveAuroraTarget()
    return {
      environment,
      configured: true as const,
      accountId: target.accountId,
      region: target.region,
      writerEndpoint: target.writerHost,
      readerEndpoint: target.readerHost,
    }
  } catch (err) {
    return { environment, configured: false as const, error: (err as Error).message }
  }
}

type Role = "writer" | "reader"

const pools: Partial<Record<Role, Promise<Pool>>> = {}

async function createAuroraPool(role: Role): Promise<Pool> {
  const target = resolveAuroraTarget()
  const host = role === "reader" ? target.readerHost : target.writerHost

  const { Signer } = await import("@aws-sdk/rds-signer")

  const signer = new Signer({
    credentials: awsCredentials({ roleArn: target.roleArn, region: target.region }),
    region: target.region,
    hostname: host,
    username: target.user,
    port: target.port,
  })

  const pool = new Pool({
    host,
    database: target.database,
    port: target.port,
    user: target.user,
    password: () => signer.getAuthToken(),
    ssl: {
      ca: [...rootCertificates, readFileSync(join(process.cwd(), "certs/rds-global-bundle.pem"))],
      rejectUnauthorized: true,
    },
    max: 20,
  })
  await attachPoolToRuntime(pool)
  return pool
}

async function createPool(role: Role): Promise<Pool> {
  const driver = resolveDataDriver()

  if (driver === "url" || driver === "local") {
    return new Pool({
      connectionString: connectionUrl(),
      ssl: process.env.DATABASE_SSL === "false" ? undefined : { rejectUnauthorized: false },
      max: 10,
    })
  }

  if (!["aurora", "db", "postgres", "auto"].includes(driver)) {
    throw new Error(`Unsupported DATA_DRIVER: ${driver}`)
  }

  return createAuroraPool(role)
}

function getPool(role: Role): Promise<Pool> {
  if (!pools[role]) {
    const created = createPool(role)
    pools[role] = created
    // A failed setup must not be cached forever; the next call retries.
    created.catch(() => {
      if (pools[role] === created) delete pools[role]
    })
  }
  return pools[role] as Promise<Pool>
}

/** Writer endpoint. Use for every insert, update and delete, and for reads that must see just-written data. */
export async function query<T extends Record<string, unknown> = Record<string, unknown>>(
  text: string,
  params?: unknown[],
) {
  const pool = await getPool("writer")
  return pool.query<T>(text, params)
}

/**
 * Reader endpoint. Use for read-only traffic that tolerates a few milliseconds of
 * replica lag (public contractor search and profiles). If the reader is
 * unreachable the query is retried on the writer so the site stays up.
 */
export async function queryRead<T extends Record<string, unknown> = Record<string, unknown>>(
  text: string,
  params?: unknown[],
) {
  try {
    const pool = await getPool("reader")
    return await pool.query<T>(text, params)
  } catch (err) {
    console.log(`[v0] Reader endpoint failed, retrying on writer: ${(err as Error).message}`)
    const pool = await getPool("writer")
    return pool.query<T>(text, params)
  }
}

async function ping(role: Role): Promise<{ ok: boolean; error?: string }> {
  try {
    const pool = await getPool(role)
    await pool.query("SELECT 1")
    return { ok: true }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}

/** Connectivity probes used by the admin status endpoint. */
export const pingDatabase = () => ping("writer")
export const pingReader = () => ping("reader")

/** Use for multi-statement transactions that need one dedicated writer connection. */
export async function withConnection<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const pool = await getPool("writer")
  const client = await pool.connect()
  try {
    return await fn(client)
  } finally {
    client.release()
  }
}
