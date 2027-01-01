import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, it } from "node:test"
import { getPublicOrigin, getWebhookUrl, publicOriginIsInvalid, WEBHOOK_PATH } from "@/lib/eagleview/site-url"

const savedEnv = { ...process.env }

beforeEach(() => {
  delete process.env.APP_BASE_URL
  delete process.env.NEXT_PUBLIC_SITE_URL
  delete process.env.EAGLEVIEW_WEBHOOK_URL
})

afterEach(() => {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, savedEnv)
})

describe("public origin and webhook URL", () => {
  it("builds the webhook URL from a valid APP_BASE_URL and trims trailing slashes", () => {
    process.env.APP_BASE_URL = "https://example.com/"
    assert.equal(getPublicOrigin(), "https://example.com")
    assert.deepEqual(getWebhookUrl(), {
      url: `https://example.com${WEBHOOK_PATH}`,
      isPlaceholder: false,
      source: "APP_BASE_URL / NEXT_PUBLIC_SITE_URL",
    })
  })

  it("ignores a value that is not a URL instead of building a garbage webhook URL", () => {
    process.env.APP_BASE_URL = "aGVsbG8tdGhpcy1pcy1ub3QtYS11cmwtYXQtYWxsLTEyMzQ="
    assert.equal(getPublicOrigin(), null)
    assert.equal(publicOriginIsInvalid(), true)
    const webhook = getWebhookUrl()
    assert.equal(webhook.isPlaceholder, true)
    assert.match(webhook.source, /not a valid http\(s\) URL/)
  })

  it("ignores non-http schemes", () => {
    process.env.APP_BASE_URL = "ftp://example.com"
    assert.equal(getPublicOrigin(), null)
  })

  it("is a plain placeholder, not flagged invalid, when nothing is configured", () => {
    assert.equal(publicOriginIsInvalid(), false)
    assert.equal(getWebhookUrl().source, "placeholder")
  })

  it("lets EAGLEVIEW_WEBHOOK_URL override everything", () => {
    process.env.APP_BASE_URL = "not a url"
    process.env.EAGLEVIEW_WEBHOOK_URL = "https://gateway.example.com/hook"
    assert.deepEqual(getWebhookUrl(), {
      url: "https://gateway.example.com/hook",
      isPlaceholder: false,
      source: "EAGLEVIEW_WEBHOOK_URL",
    })
  })
})
