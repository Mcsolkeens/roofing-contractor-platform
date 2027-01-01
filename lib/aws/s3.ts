import { S3Client } from "@aws-sdk/client-s3"
import { awsCredentials, awsCredentialsMode } from "@/lib/aws/credentials"

/**
 * S3 settings for report and logo storage.
 *
 * Portable names (preferred): REPORT_S3_BUCKET, REPORT_S3_REGION, REPORT_S3_ROLE_ARN.
 * The Vercel integration's AWS_S3_* names are still read as a fallback.
 * The role ARN is only needed for Vercel OIDC; on EC2 or Lambda the instance or
 * execution role is used instead.
 */
export interface S3Settings {
  bucket: string
  region: string
  roleArn?: string
}

export function s3Settings(): S3Settings | null {
  const bucket = process.env.REPORT_S3_BUCKET ?? process.env.AWS_S3_S3_BUCKET_NAME
  const region = process.env.REPORT_S3_REGION ?? process.env.AWS_S3_AWS_REGION
  const roleArn = process.env.REPORT_S3_ROLE_ARN ?? process.env.AWS_S3_AWS_ROLE_ARN
  if (!bucket || !region) return null
  if (!roleArn && awsCredentialsMode() === "vercel-oidc") return null
  return { bucket, region, roleArn }
}

let cachedClient: S3Client | null = null

export function s3Client(settings: S3Settings): S3Client {
  cachedClient ??= new S3Client({
    region: settings.region,
    credentials: awsCredentials({ roleArn: settings.roleArn, region: settings.region }),
  })
  return cachedClient
}
