/**
 * Durable storage for downloaded EagleView reports.
 *
 * Amazon S3 is used when the S3 integration's variables are present
 * (AWS_S3_S3_BUCKET_NAME, AWS_S3_AWS_ROLE_ARN, AWS_S3_AWS_REGION); otherwise the
 * files go to the database (report_files) so local development still works.
 * Set EAGLEVIEW_REPORT_STORAGE=db to force the database.
 *
 * S3 access uses Vercel OIDC federation, so there are no static AWS keys.
 * Files are never public: emails link to an authenticated app route, which hands
 * out a short-lived signed S3 URL.
 */

import { createHash } from "node:crypto"
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"
import { awsCredentialsProvider } from "@vercel/functions/oidc"
import { DbStorageProvider, readDbObject } from "@/lib/providers/storage"

export interface StoredObjectInfo {
  storage: "s3" | "db"
  key: string
  sizeBytes: number
  sha256: string
}

const SIGNED_URL_TTL_SECONDS = 300

function s3Settings() {
  const bucket = process.env.AWS_S3_S3_BUCKET_NAME
  const roleArn = process.env.AWS_S3_AWS_ROLE_ARN
  const region = process.env.AWS_S3_AWS_REGION
  return bucket && roleArn && region ? { bucket, roleArn, region } : null
}

export function reportStorageKind(): "s3" | "db" {
  if (process.env.EAGLEVIEW_REPORT_STORAGE === "db") return "db"
  return s3Settings() ? "s3" : "db"
}

let cachedClient: S3Client | null = null

function s3Client(settings: NonNullable<ReturnType<typeof s3Settings>>): S3Client {
  cachedClient ??= new S3Client({
    region: settings.region,
    credentials: awsCredentialsProvider({
      roleArn: settings.roleArn,
      clientConfig: { region: settings.region },
    }),
  })
  return cachedClient
}

/** Upload (or overwrite) one report file. Safe to repeat: the same key is simply replaced. */
export async function putReportObject(key: string, bytes: Buffer, contentType: string): Promise<StoredObjectInfo> {
  if (bytes.length === 0) throw new Error("Refusing to store an empty report file")
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  const settings = reportStorageKind() === "s3" ? s3Settings() : null

  if (settings) {
    await s3Client(settings).send(
      new PutObjectCommand({
        Bucket: settings.bucket,
        Key: key,
        Body: bytes,
        ContentType: contentType,
        ServerSideEncryption: "AES256",
      }),
    )
    return { storage: "s3", key, sizeBytes: bytes.length, sha256 }
  }

  await new DbStorageProvider().put(key, { base64: bytes.toString("base64"), contentType })
  return { storage: "db", key, sizeBytes: bytes.length, sha256 }
}

/** A short-lived S3 download URL (about 5 minutes). */
export async function signedDownloadUrl(file: { key: string; filename: string; contentType: string }): Promise<string> {
  const settings = s3Settings()
  if (!settings) throw new Error("S3 is not configured")
  return getSignedUrl(
    s3Client(settings),
    new GetObjectCommand({
      Bucket: settings.bucket,
      Key: file.key,
      ResponseContentType: file.contentType,
      ResponseContentDisposition: `attachment; filename="${file.filename.replace(/"/g, "")}"`,
    }),
    { expiresIn: SIGNED_URL_TTL_SECONDS },
  )
}

/** Reads a database-stored file (the non-S3 fallback). */
export async function readStoredDbObject(key: string) {
  return readDbObject(key)
}
