/**
 * The one place that decides how this app authenticates to AWS.
 *
 *   vercel-oidc  Vercel exchanges its OIDC token for the role in <roleArn>. The
 *                @vercel/functions package is loaded lazily, only in this mode.
 *   default      The AWS SDK default credential chain: the EC2 instance profile,
 *                the Lambda execution role, an ECS task role, or local profiles.
 *                On AWS, attach the needed permissions to that role and no
 *                role ARN or keys are needed in the app.
 *
 * AWS_CREDENTIALS_MODE forces a mode. Otherwise it is vercel-oidc when running
 * on Vercel (the VERCEL variable is set) and default everywhere else.
 */

export interface AwsCredentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  expiration?: Date
}
export type AwsCredentialsProvider = () => Promise<AwsCredentials>

export type AwsCredentialsMode = "vercel-oidc" | "default"

export function awsCredentialsMode(): AwsCredentialsMode {
  const explicit = process.env.AWS_CREDENTIALS_MODE
  if (explicit === "vercel-oidc" || explicit === "default") return explicit
  return process.env.VERCEL ? "vercel-oidc" : "default"
}

/** Returns undefined in default mode, which makes the AWS SDK use its own credential chain. */
export function awsCredentials(options: { roleArn?: string; region: string }): AwsCredentialsProvider | undefined {
  if (awsCredentialsMode() === "default") return undefined
  const { roleArn, region } = options
  if (!roleArn) throw new Error("A role ARN is required to use Vercel OIDC federation")

  let inner: AwsCredentialsProvider | undefined
  return async () => {
    if (!inner) {
      const { awsCredentialsProvider } = await import("@vercel/functions/oidc")
      inner = awsCredentialsProvider({ roleArn, clientConfig: { region } }) as AwsCredentialsProvider
    }
    return inner()
  }
}

/** Vercel keeps pooled database connections alive across function suspends; elsewhere this does nothing. */
export async function attachPoolToRuntime(pool: unknown): Promise<void> {
  if (awsCredentialsMode() !== "vercel-oidc") return
  const { attachDatabasePool } = await import("@vercel/functions")
  attachDatabasePool(pool as Parameters<typeof attachDatabasePool>[0])
}
