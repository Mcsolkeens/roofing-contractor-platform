import { readFileSync } from "node:fs"
import { join } from "node:path"
import { rootCertificates } from "node:tls"
import { Pool, type PoolClient } from "pg"

const auroraEnv = {
  accountId: "ROOFPITCH_NEW_AWS_ACCOUNT_ID",
  region: "ROOFPITCH_NEW_AWS_REGION",
  roleArn: "ROOFPITCH_NEW_AWS_ROLE_ARN",
  host: "ROOFPITCH_NEW_PGHOST",
  database: "ROOFPITCH_NEW_PGDATABASE",
  port: "ROOFPITCH_NEW_PGPORT",
  user: "ROOFPITCH_NEW_PGUSER",
} as const

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

/**
 * The pool is created lazily so importing this module never opens a connection.
 * DATABASE_URL remains available for local Postgres; Aurora uses only the
 * separately named RoofPitch connection so it cannot silently use the old one.
 */
let poolPromise: Promise<Pool> | null = null

async function createPool(): Promise<Pool> {
  const driver = (process.env.DATA_DRIVER || "aurora").toLowerCase()

  if (driver === "url" || driver === "local") {
    return new Pool({
      connectionString: requiredEnv("DATABASE_URL"),
      ssl: process.env.DATABASE_SSL === "false" ? undefined : { rejectUnauthorized: false },
      max: 10,
    })
  }

  if (!["aurora", "db", "postgres", "auto"].includes(driver)) {
    throw new Error(`Unsupported DATA_DRIVER: ${driver}`)
  }

  const accountId = requiredEnv(auroraEnv.accountId)
  const region = requiredEnv(auroraEnv.region)
  const roleArn = requiredEnv(auroraEnv.roleArn)
  const resourceArn = requiredEnv("ROOFPITCH_NEW_AWS_RESOURCE_ARN")
  const host = requiredEnv(auroraEnv.host)
  const roleAccountId = roleArn.split(":")[4]
  const resourceAccountId = resourceArn.split(":")[4]
  if (
    !/^\d{12}$/.test(accountId) ||
    roleAccountId !== accountId ||
    resourceAccountId !== accountId
  ) {
    throw new Error("New Aurora account ID does not match its AWS role/resource configuration")
  }
  const port = Number(process.env[auroraEnv.port] || "5432")
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid Aurora port in ${auroraEnv.port}`)
  }
  const user = process.env[auroraEnv.user] || "postgres"
  const database = process.env[auroraEnv.database] || "postgres"

  const { Signer } = await import("@aws-sdk/rds-signer")
  const { awsCredentialsProvider } = await import("@vercel/functions/oidc")
  const { attachDatabasePool } = await import("@vercel/functions")

  const signer = new Signer({
    credentials: awsCredentialsProvider({ roleArn, clientConfig: { region } }),
    region,
    hostname: host,
    username: user,
    port,
  })

  const pool = new Pool({
    host,
    database,
    port,
    user,
    password: () => signer.getAuthToken(),
    ssl: {
      ca: [...rootCertificates, readFileSync(join(process.cwd(), "certs/rds-global-bundle.pem"))],
      rejectUnauthorized: true,
    },
    max: 20,
  })
  attachDatabasePool(pool)
  return pool
}

function getPool(): Promise<Pool> {
  if (!poolPromise) poolPromise = createPool()
  return poolPromise
}

/** Single-statement query helper. */
export async function query<T extends Record<string, unknown> = Record<string, unknown>>(
  text: string,
  params?: unknown[],
) {
  const pool = await getPool()
  return pool.query<T>(text, params)
}

/** Quick connectivity probe used by the admin status endpoint. */
export async function pingDatabase(): Promise<{ ok: boolean; error?: string }> {
  try {
    await query("SELECT 1")
    return { ok: true }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}

/** Use for multi-statement transactions that need one dedicated connection. */
export async function withConnection<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const pool = await getPool()
  const client = await pool.connect()
  try {
    return await fn(client)
  } finally {
    client.release()
  }
}
