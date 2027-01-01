import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, it } from "node:test"
import { EagleViewProvider, OrderRejectedError, type EagleViewAddress } from "@/lib/providers/measurement"

interface RecordedCall {
  url: string
  body: unknown
}

const realFetch = globalThis.fetch
const savedEnv = { ...process.env }
let calls: RecordedCall[] = []

/** Replaces fetch so no test can reach EagleView: it answers the token and PlaceOrder calls locally. */
function stubFetch() {
  calls = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const raw = init?.body
    calls.push({
      url,
      body: typeof raw === "string" ? JSON.parse(raw) : raw instanceof URLSearchParams ? raw.toString() : undefined,
    })
    if (url.includes("/oauth2/")) {
      return new Response(JSON.stringify({ access_token: "test-token", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response(JSON.stringify({ OrderId: 111, ReportIds: [222] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch
}

function placeOrderCalls() {
  return calls.filter((c) => c.url.endsWith("/v2/Order/PlaceOrder"))
}

function sentAddress() {
  const [call] = placeOrderCalls()
  assert.ok(call, "PlaceOrder was not called")
  const reports = (call.body as { OrderReports: Array<{ ReportAddresses: Array<Record<string, unknown>> }> }).OrderReports
  return reports[0].ReportAddresses[0]
}

const toronto: EagleViewAddress = { address: "123 King St W", city: "Toronto", state: "ON", zip: "M5V 2T6", country: "CA" }
const chicago: EagleViewAddress = { address: "233 S Wacker Dr", city: "Chicago", state: "IL", zip: "60606", country: "US" }

beforeEach(() => {
  process.env.APP_ENV = "development"
  process.env.EAGLEVIEW_CLIENT_ID = "test-client"
  process.env.EAGLEVIEW_CLIENT_SECRET = "test-secret"
  delete process.env.EAGLEVIEW_API_KEY
  delete process.env.EAGLEVIEW_API_BASE
  delete process.env.EAGLEVIEW_ENV
  delete process.env.EAGLEVIEW_PROMO_CODE
  stubFetch()
})

afterEach(() => {
  globalThis.fetch = realFetch
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, savedEnv)
})

describe("EagleViewProvider.createJob address handling", () => {
  it("sends a Canadian address with its own city, province and country", async () => {
    const job = await new EagleViewProvider().createJob("123 King St W, Toronto, ON M5V 2T6", toronto, {
      scopes: ["roof"],
      refId: "RP-TEST0001",
    })

    assert.deepEqual(sentAddress(), {
      Address: "123 King St W",
      City: "Toronto",
      State: "ON",
      Zip: "M5V 2T6",
      Country: "CA",
      AddressType: 1,
    })
    assert.equal(job.id, "222")
    assert.equal(job.orderId, "111")
  })

  it("sends a US address as US without any Canadian values", async () => {
    await new EagleViewProvider().createJob("233 S Wacker Dr, Chicago, IL 60606", chicago, { scopes: ["roof"] })
    const address = sentAddress()
    assert.equal(address.Country, "US")
    assert.equal(address.State, "IL")
    assert.equal(address.City, "Chicago")
    assert.equal(address.Zip, "60606")
  })

  it("does not send the promo code when none is configured", async () => {
    await new EagleViewProvider().createJob("x", toronto, { scopes: ["roof"] })
    assert.equal("PromoCode" in (placeOrderCalls()[0].body as object), false)
  })

  it("uses the sandbox host outside production", async () => {
    await new EagleViewProvider().createJob("x", toronto, { scopes: ["roof"] })
    assert.equal(placeOrderCalls()[0].url, "https://sandbox.apicenter.eagleview.com/v2/Order/PlaceOrder")
  })

  it("refuses an order with no structured address, before any request is made", async () => {
    await assert.rejects(() => new EagleViewProvider().createJob("123 King St W", undefined, { scopes: ["roof"] }), OrderRejectedError)
    assert.equal(calls.length, 0)
  })

  it("refuses an address without a country instead of defaulting to one", async () => {
    await assert.rejects(
      () => new EagleViewProvider().createJob("x", { ...toronto, country: undefined }, { scopes: ["roof"] }),
      (err: unknown) => err instanceof OrderRejectedError && /country/.test(err.message),
    )
    assert.equal(calls.length, 0)
  })

  it("refuses an address with an empty city or state", async () => {
    for (const broken of [{ ...toronto, city: "" }, { ...toronto, state: "" }]) {
      await assert.rejects(() => new EagleViewProvider().createJob("x", broken, { scopes: ["roof"] }), OrderRejectedError)
    }
    assert.equal(calls.length, 0)
  })

  it("refuses a country that contradicts the postal code", async () => {
    await assert.rejects(
      () => new EagleViewProvider().createJob("x", { ...toronto, country: "US" }, { scopes: ["roof"] }),
      OrderRejectedError,
    )
    assert.equal(calls.length, 0)
  })
})
