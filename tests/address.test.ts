import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  buildOrderAddress,
  detectCountry,
  formatAddress,
  orderableAddressError,
  parseFreeTextAddress,
} from "@/lib/address"

const toronto = { street: "123 King St W", city: "Toronto", region: "ON", postalCode: "M5V 2T6" }

describe("buildOrderAddress", () => {
  it("resolves a Canadian address and derives the country from the postal code", () => {
    const result = buildOrderAddress(toronto)
    assert.deepEqual(result, {
      ok: true,
      value: { address: "123 King St W", city: "Toronto", state: "ON", zip: "M5V 2T6", country: "CA" },
    })
  })

  it("resolves a US address with a ZIP code", () => {
    const result = buildOrderAddress({ street: "1600 Pennsylvania Ave NW", city: "Washington", region: "DC", postalCode: "20500" })
    assert.deepEqual(result, {
      ok: true,
      value: { address: "1600 Pennsylvania Ave NW", city: "Washington", state: "DC", zip: "20500", country: "US" },
    })
  })

  it("normalizes postal code spacing and case, and region names", () => {
    const ca = buildOrderAddress({ ...toronto, region: "ontario", postalCode: "m5v2t6" })
    assert.equal(ca.ok && ca.value.state, "ON")
    assert.equal(ca.ok && ca.value.zip, "M5V 2T6")

    const quebec = buildOrderAddress({ street: "10 Rue Sainte-Catherine", city: "Montréal", region: "Québec", postalCode: "H2X 1K4" })
    assert.equal(quebec.ok && quebec.value.state, "QC")
  })

  it("accepts ZIP+4", () => {
    const result = buildOrderAddress({ street: "1 Main St", city: "Austin", region: "Texas", postalCode: "73301-1234" })
    assert.equal(result.ok && result.value.zip, "73301-1234")
  })

  it("rejects a missing street, street number or city", () => {
    assert.deepEqual(buildOrderAddress({ ...toronto, street: "" }).ok, false)
    const noNumber = buildOrderAddress({ ...toronto, street: "King St W" })
    assert.equal(!noNumber.ok && noNumber.field, "street")
    const noCity = buildOrderAddress({ ...toronto, city: " " })
    assert.equal(!noCity.ok && noCity.field, "city")
  })

  it("rejects a postal code that is neither Canadian nor US", () => {
    for (const postalCode of ["", "12", "SW1A 1AA", "D1A 1A1", "M5V2T"]) {
      const result = buildOrderAddress({ ...toronto, postalCode })
      assert.equal(!result.ok && result.field, "postalCode", postalCode)
    }
  })

  it("rejects a region that does not belong to the postal code's country", () => {
    const usStateWithCanadianPostal = buildOrderAddress({ ...toronto, region: "CA" })
    assert.equal(!usStateWithCanadianPostal.ok && usStateWithCanadianPostal.field, "region")
    const provinceWithUsZip = buildOrderAddress({ street: "1 Main St", city: "Austin", region: "ON", postalCode: "73301" })
    assert.equal(!provinceWithUsZip.ok && provinceWithUsZip.field, "region")
    const missing = buildOrderAddress({ ...toronto, region: "" })
    assert.equal(!missing.ok && missing.field, "region")
  })

  it("rejects a province that contradicts the postal code", () => {
    const result = buildOrderAddress({ ...toronto, region: "BC" })
    assert.equal(!result.ok && result.field, "region")
  })

  it("does not throw on non-string input", () => {
    assert.equal(buildOrderAddress({ street: 5, city: null, region: {}, postalCode: undefined }).ok, false)
  })
})

describe("detectCountry and formatAddress", () => {
  it("detects the country from the postal code format only", () => {
    assert.equal(detectCountry("K1A 0B1"), "CA")
    assert.equal(detectCountry("90210"), "US")
    assert.equal(detectCountry("nonsense"), null)
  })

  it("formats one display line", () => {
    const result = buildOrderAddress(toronto)
    assert.equal(result.ok && formatAddress(result.value), "123 King St W, Toronto, ON M5V 2T6")
  })
})

describe("parseFreeTextAddress", () => {
  it("splits a full one-line Canadian address", () => {
    const parts = parseFreeTextAddress("123 King St W, Toronto, ON, Canada", "M5V 2T6")
    assert.deepEqual(parts, { street: "123 King St W", city: "Toronto", region: "ON" })
  })

  it("drops the postal code glued to the region", () => {
    const parts = parseFreeTextAddress("123 King St W, Toronto, ON M5V 2T6", "M5V 2T6")
    assert.equal(parts.region, "ON")
  })

  it("leaves parts empty instead of guessing, so validation rejects it", () => {
    const parts = parseFreeTextAddress("123 King St W", "M5V 2T6")
    assert.deepEqual(parts, { street: "123 King St W", city: "", region: "" })
    assert.equal(buildOrderAddress({ ...parts, postalCode: "M5V 2T6" }).ok, false)
    assert.equal(buildOrderAddress({ ...parseFreeTextAddress("", "M5V 2T6"), postalCode: "M5V 2T6" }).ok, false)
  })
})

describe("orderableAddressError", () => {
  const complete = { address: "123 King St W", city: "Toronto", state: "ON", zip: "M5V 2T6", country: "CA" }

  it("accepts a complete, consistent address", () => {
    assert.equal(orderableAddressError(complete), null)
  })

  it("never accepts a missing or unknown country", () => {
    assert.match(orderableAddressError({ ...complete, country: undefined }) ?? "", /country/)
    assert.match(orderableAddressError({ ...complete, country: "FR" }) ?? "", /country/)
    assert.match(orderableAddressError(undefined) ?? "", /country/)
  })

  it("rejects a country that contradicts the postal code", () => {
    assert.match(orderableAddressError({ ...complete, country: "US" }) ?? "", /country|region|state/i)
  })

  it("rejects an empty city or state", () => {
    assert.notEqual(orderableAddressError({ ...complete, city: "" }), null)
    assert.notEqual(orderableAddressError({ ...complete, state: "" }), null)
  })
})
