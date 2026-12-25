/** Placeholder shown until the app has a public production domain. */
export const WEBHOOK_PLACEHOLDER_ORIGIN = "https://YOUR-DOMAIN.com"

export const WEBHOOK_PATH = "/api/webhooks/eagleview/OrderStatusUpdate"

/**
 * The public origin of this deployment, without a trailing slash.
 * Order of preference: an explicit NEXT_PUBLIC_SITE_URL (your custom domain),
 * then Vercel's production domain, then the current deployment URL.
 * Returns null when running locally with none of these set.
 */
export function getPublicOrigin(): string | null {
  const explicit = process.env.NEXT_PUBLIC_SITE_URL?.trim()
  if (explicit) return explicit.replace(/\/+$/, "")
  const production = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim()
  if (production) return `https://${production}`
  const deployment = process.env.VERCEL_URL?.trim()
  if (deployment) return `https://${deployment}`
  return null
}

/** The URL to register in the EagleView developer portal. */
export function getWebhookUrl(): { url: string; isPlaceholder: boolean } {
  const origin = getPublicOrigin()
  return origin
    ? { url: `${origin}${WEBHOOK_PATH}`, isPlaceholder: false }
    : { url: `${WEBHOOK_PLACEHOLDER_ORIGIN}${WEBHOOK_PATH}`, isPlaceholder: true }
}

/** Absolute link for emails; falls back to a relative path when no origin is known. */
export function absoluteUrl(path: string): string {
  const origin = getPublicOrigin()
  return origin ? `${origin}${path}` : path
}
