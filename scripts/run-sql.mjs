// Runs a .sql file against the named RoofPitch Aurora connection.
// Usage: node --env-file-if-exists=/vercel/share/.env.project scripts/run-sql.mjs scripts/001-setup-schema.sql
import { readFileSync } from "node:fs"
import path from "node:path"
import { rootCertificates } from "node:tls"
import pg from "pg"
import { Signer } from "@aws-sdk/rds-signer"

// Vercel OIDC is used only when running on Vercel (or when forced). Anywhere
// else the AWS SDK default credential chain applies (instance profile, SSO, etc.).
const useVercelOidc = () => {
  const mode = process.env.AWS_CREDENTIALS_MODE
  if (mode === "vercel-oidc") return true
  if (mode === "default") return false
  return Boolean(process.env.VERCEL || process.env.VERCEL_OIDC_TOKEN)
}

const file = process.argv[2]
if (!file) {
  console.error("Usage: run-sql.mjs <path-to-sql>")
  process.exit(1)
}

const requiredEnv = (name) => {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

async function main() {
  const explicitDriver = process.env.DATA_DRIVER?.toLowerCase()
  const isProduction = (process.env.APP_ENV ?? process.env.VERCEL_ENV) === "production"
  // Same rule as lib/db.ts: outside production, DATABASE_URL then NEON_DATABASE_URL.
  const plainUrl = process.env.DATABASE_URL?.trim() || process.env.NEON_DATABASE_URL?.trim()
  const driver =
    !isProduction && plainUrl && explicitDriver !== "memory" ? "url" : explicitDriver || "aurora"
  const useUrl = driver === "url" || driver === "local"
  if (!useUrl && !["aurora", "db", "postgres", "auto"].includes(driver)) {
    throw new Error(`Unsupported DATA_DRIVER: ${driver}`)
  }
  let pool

  if (useUrl) {
    if (!plainUrl) throw new Error("Missing DATABASE_URL (or NEON_DATABASE_URL)")
    const host = new URL(plainUrl).hostname
    const productionHost = process.env.ROOFPITCH_NEW_PGHOST?.trim()
    if (!isProduction && (host.endsWith(".rds.amazonaws.com") || (productionHost && host === productionHost))) {
      throw new Error("Refusing to run against the production Aurora cluster from a non-production environment")
    }
    console.log(`[run-sql] target: ${host} (plain URL database), file: ${file}`)
    pool = new pg.Pool({
      connectionString: plainUrl,
      ssl: process.env.DATABASE_SSL === "false" ? undefined : { rejectUnauthorized: false },
      max: 4,
    })
  } else {
    if (!process.argv.includes("--confirm-aurora")) {
      throw new Error(
        `Target is the Aurora cluster ${process.env.ROOFPITCH_NEW_PGHOST ?? "(unset)"}. Re-run with --confirm-aurora to apply changes there.`,
      )
    }
    const accountId = requiredEnv("ROOFPITCH_NEW_AWS_ACCOUNT_ID")
    const region = requiredEnv("ROOFPITCH_NEW_AWS_REGION")
    const roleArn = requiredEnv("ROOFPITCH_NEW_AWS_ROLE_ARN")
    const resourceArn = requiredEnv("ROOFPITCH_NEW_AWS_RESOURCE_ARN")
    const roleAccountId = roleArn.split(":")[4]
    const resourceAccountId = resourceArn.split(":")[4]
    if (
      !/^\d{12}$/.test(accountId) ||
      roleAccountId !== accountId ||
      resourceAccountId !== accountId
    ) {
      throw new Error("New Aurora account ID does not match its AWS role/resource configuration")
    }
    const host = requiredEnv("ROOFPITCH_NEW_PGHOST")
    const port = Number(process.env.ROOFPITCH_NEW_PGPORT || "5432")
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Invalid Aurora port in ROOFPITCH_NEW_PGPORT")
    }
    const user = process.env.ROOFPITCH_NEW_PGUSER || "postgres"
    const database = process.env.ROOFPITCH_NEW_PGDATABASE || "postgres"
    let credentials
    if (useVercelOidc()) {
      const { awsCredentialsProvider } = await import("@vercel/functions/oidc")
      credentials = awsCredentialsProvider({ roleArn, clientConfig: { region } })
    }
    const signer = new Signer({
      credentials,
      region,
      hostname: host,
      username: user,
      port,
    })

    pool = new pg.Pool({
      host,
      database,
      port,
      user,
      password: () => signer.getAuthToken(),
      ssl: {
        ca: [...rootCertificates, readFileSync(path.join(process.cwd(), "certs/rds-global-bundle.pem"))],
        rejectUnauthorized: true,
      },
      max: 4,
    })
  }

  try {
    const sql = readFileSync(file, "utf8")
    await pool.query(sql)
    console.log(`[run-sql] OK: executed ${file}`)
  } finally {
    await pool.end()
  }
}

main().catch((err) => {
  console.error("[run-sql] FAILED:", err.message)
  process.exit(2)
})
