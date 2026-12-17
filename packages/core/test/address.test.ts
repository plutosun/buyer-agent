import { describe, expect, it } from "vitest";
import { AddressParseError, addressSlug, formatAddress, parseAddress } from "../src/index.ts";

describe("parseAddress", () => {
  it("parses the house listing", () => {
    const parsed = parseAddress("6 Creigan Rd, Bradbury NSW");
    expect(parsed).toEqual({
      unit: null,
      houseNumber: "6",
      roadName: "Creigan",
      roadType: "Road",
      suburb: "Bradbury",
      state: "NSW",
      postcode: null,
    });
    expect(addressSlug(parsed)).toBe("6-creigan-road-bradbury-nsw");
    expect(formatAddress(parsed)).toBe("6 Creigan Road, Bradbury NSW");
  });

  it("parses the apartment listing with a unit and a number range", () => {
    const parsed = parseAddress("42/459-463 Church St, Parramatta NSW 2150");
    expect(parsed).toMatchObject({
      unit: "42",
      houseNumber: "459-463",
      roadName: "Church",
      roadType: "Street",
      suburb: "Parramatta",
      postcode: "2150",
    });
    expect(addressSlug(parsed)).toBe("42-459-463-church-street-parramatta-nsw");
  });

  it("accepts lower case, multi-word roads and suburbs, and no state", () => {
    const parsed = parseAddress("12a old windsor rd, castle hill");
    expect(parsed).toMatchObject({
      houseNumber: "12A",
      roadName: "Old Windsor",
      roadType: "Road",
      suburb: "Castle Hill",
      state: "NSW",
    });
  });

  it("keeps a road without a type", () => {
    expect(parseAddress("1 The Boulevarde, Strathfield NSW")).toMatchObject({
      roadName: "The Boulevarde",
      roadType: "",
    });
  });

  it("rejects an address without a comma or outside NSW", () => {
    expect(() => parseAddress("6 Creigan Rd Bradbury")).toThrow(AddressParseError);
    expect(() => parseAddress("1 Collins St, Melbourne VIC 3000")).toThrow(/Only NSW/);
  });
});
