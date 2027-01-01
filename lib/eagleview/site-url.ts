/** Placeholder shown until the app has a public production domain. */
export const WEBHOOK_PLACEHOLDER_ORIGIN = "https://YOUR-DOMAIN.com"

export const WEBHOOK_PATH = "/api/webhooks/eagleview/OrderStatusUpdate"

/**
 * The public origin of this deployment, without a trailing slash. It is only ever
 * read from configuration you set on purpose, in this order:
 *   APP_BASE_URL, then NEXT_PUBLIC_SITE_URL.
 * No hosting-provider URL (such as a *.vercel.app deployment address) is used as
 * a fallback, so a throwaway preview URL can never be shown as, or registered as,
 * the EagleView callback. Returns null when neither is set.
 */
export function getPublicOrigin(): string | null {
  const configured = (process.env.APP_BASE_URL ?? process.env.NEXT_PUBLIC_SITE_URL)?.trim()
  if (!configured) return null
  return parseOrigin(configured)
}

/** Only an absolute http(s) URL is a usable origin; anything else is treated as not configured. */
function parseOrigin(value: string): string | null {
  try {
    const url = new URL(value)
    if (url.protocol !== "https:" && url.protocol !== "http:") return null
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`
  } catch {
    return null
  }
}

/** True when APP_BASE_URL / NEXT_PUBLIC_SITE_URL is set but is not a valid http(s) URL. */
export function publicOriginIsInvalid(): boolean {
  const configured = (process.env.APP_BASE_URL ?? process.env.NEXT_PUBLIC_SITE_URL)?.trim()
  return Boolean(configured) && parseOrigin(configured as string) === null
}

/**
 * The URL to register in the EagleView developer portal. EAGLEVIEW_WEBHOOK_URL
 * overrides everything (use it when the callback lives behind a different host or
 * path than the site, such as an API Gateway address). Nothing in the app ever
 * registers this URL with EagleView automatically.
 */
export function getWebhookUrl(): { url: string; isPlaceholder: boolean; source: string } {
  const override = process.env.EAGLEVIEW_WEBHOOK_URL?.trim()
  if (override) return { url: override, isPlaceholder: false, source: "EAGLEVIEW_WEBHOOK_URL" }
  const origin = getPublicOrigin()
  return origin
    ? { url: `${origin}${WEBHOOK_PATH}`, isPlaceholder: false, source: "APP_BASE_URL / NEXT_PUBLIC_SITE_URL" }
    : {
        url: `${WEBHOOK_PLACEHOLDER_ORIGIN}${WEBHOOK_PATH}`,
        isPlaceholder: true,
        source: publicOriginIsInvalid() ? "placeholder (APP_BASE_URL is set but is not a valid http(s) URL)" : "placeholder",
      }
}

/** Absolute link for emails; falls back to a relative path when no origin is known. */
export function absoluteUrl(path: string): string {
  const origin = getPublicOrigin()
  return origin ? `${origin}${path}` : path
}
