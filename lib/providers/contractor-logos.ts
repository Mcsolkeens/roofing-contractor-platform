import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3"
import { randomUUID } from "node:crypto"
import { s3Client, s3Settings, type S3Settings } from "@/lib/aws/s3"

const MAX_LOGO_BYTES = 1_000_000
const MIME_EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
} as const

type LogoContentType = keyof typeof MIME_EXTENSIONS

export class InvalidContractorLogoError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "InvalidContractorLogoError"
  }
}

function requiredSettings(): S3Settings {
  const settings = s3Settings()
  if (!settings) {
    throw new Error("S3 is not configured: set REPORT_S3_BUCKET and REPORT_S3_REGION (and REPORT_S3_ROLE_ARN on Vercel)")
  }
  return settings
}

function getS3Client(): S3Client {
  return s3Client(requiredSettings())
}

function bucketName(): string {
  return requiredSettings().bucket
}

function parseLogo(dataUrl: string): { bytes: Buffer; contentType: LogoContentType } {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl)
  if (!match) throw new InvalidContractorLogoError("Logo must be a PNG, JPEG, or WebP image.")

  const contentType = match[1] as LogoContentType
  const bytes = Buffer.from(match[2], "base64")
  if (bytes.length === 0 || bytes.length > MAX_LOGO_BYTES || bytes.toString("base64") !== match[2]) {
    throw new InvalidContractorLogoError("Logo must be smaller than 1 MB and use valid image data.")
  }

  const validSignature =
    (contentType === "image/png" && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ||
    (contentType === "image/jpeg" && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) ||
    (contentType === "image/webp" && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP")
  if (!validSignature) throw new InvalidContractorLogoError("Logo content does not match its image type.")

  return { bytes, contentType }
}

export async function uploadContractorLogo(dataUrl: string): Promise<{ key: string }> {
  const { bytes, contentType } = parseLogo(dataUrl)
  const key = `contractor-logos/${randomUUID()}.${MIME_EXTENSIONS[contentType]}`
  await getS3Client().send(
    new PutObjectCommand({
      Bucket: bucketName(),
      Key: key,
      Body: bytes,
      ContentType: contentType,
      CacheControl: "public, max-age=31536000, immutable",
    }),
  )
  return { key }
}

export async function getContractorLogo(key: string): Promise<{ bytes: Uint8Array; contentType: LogoContentType } | undefined> {
  if (!/^contractor-logos\/[0-9a-f-]{36}\.(?:png|jpg|webp)$/.test(key)) return undefined
  const result = await getS3Client().send(new GetObjectCommand({ Bucket: bucketName(), Key: key }))
  if (!result.Body) return undefined
  const contentType = result.ContentType as LogoContentType | undefined
  if (!contentType || !(contentType in MIME_EXTENSIONS)) return undefined
  return { bytes: await result.Body.transformToByteArray(), contentType }
}

export async function deleteContractorLogo(key: string): Promise<void> {
  if (!/^contractor-logos\/[0-9a-f-]{36}\.(?:png|jpg|webp)$/.test(key)) return
  await getS3Client().send(new DeleteObjectCommand({ Bucket: bucketName(), Key: key }))
}
