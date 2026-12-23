import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts"
import { NextResponse } from "next/server"
import { awsCredentialsProvider } from "@vercel/functions/oidc"
import { query } from "@/lib/db"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const expectedAccountId = "756751966950"

function accountIdFromArn(arn: string | undefined): string | null {
  return arn?.split(":")[4] ?? null
}

function response(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  })
}

export async function GET() {
  if (process.env.VERCEL_ENV !== "preview") {
    return response({ error: "not_found" }, 404)
  }

  const configuredAccountId = process.env.ROOFPITCH_NEW_AWS_ACCOUNT_ID ?? null
  const region = process.env.ROOFPITCH_NEW_AWS_REGION
  const roleArn = process.env.ROOFPITCH_NEW_AWS_ROLE_ARN
  const resourceArn = process.env.ROOFPITCH_NEW_AWS_RESOURCE_ARN
  const roleAccountId = accountIdFromArn(roleArn)
  const resourceAccountId = accountIdFromArn(resourceArn)
  const resourceParts = resourceArn?.split(":") ?? []
  const clusterIdentifier = resourceParts[5] === "cluster" ? resourceParts[6] ?? null : null

  if (!region || !roleArn) {
    return response({
      environment: "preview",
      expectedAccountId,
      configuredAccountId,
      roleAccountId,
      resourceAccountId,
      region: region ?? null,
      error: "missing_aws_role_configuration",
    }, 503)
  }

  try {
    const credentials = awsCredentialsProvider({
      roleArn,
      clientConfig: { region },
    })
    const sts = new STSClient({ region, credentials })
    const identity = await sts.send(new GetCallerIdentityCommand({}))

    let databaseIdentity: Record<string, unknown>
    try {
      const result = await query<{
        database_name: string
        database_user: string
        server_port: number | null
      }>(
        "SELECT current_database() AS database_name, current_user AS database_user, inet_server_port() AS server_port",
      )
      databaseIdentity = { connected: true, ...result.rows[0] }
    } catch (error) {
      databaseIdentity = {
        connected: false,
        errorCode: error instanceof Error ? error.name : "DatabaseIdentityCheckFailed",
      }
    }

    return response({
      environment: "preview",
      expectedAccountId,
      stsAccountId: identity.Account ?? null,
      stsAccountMatchesTarget: identity.Account === expectedAccountId,
      configuredAccountId,
      roleAccountId,
      resourceAccountId,
      clusterIdentifier,
      region,
      databaseIdentity,
    })
  } catch (error) {
    return response({
      environment: "preview",
      expectedAccountId,
      configuredAccountId,
      roleAccountId,
      resourceAccountId,
      clusterIdentifier,
      region,
      stsErrorCode: error instanceof Error ? error.name : "AwsIdentityCheckFailed",
    }, 503)
  }
}
