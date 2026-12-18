/**
 * The fact-key taxonomy (design section 6.3).
 *
 * Every fact's `key` must be one of these. WP0 holds the keys the address and
 * parcel adapter emits, plus one key per source-registry group; later packages
 * add keys here as their adapters need them.
 */

export const FACT_GROUPS = [
  "address",
  "parcel",
  "land",
  "planning",
  "hazard",
  "development",
  "sales",
  "property",
  "strata",
  "schools",
  "places",
  "transport",
  "terrain",
  "infrastructure",
  "safety",
  "people",
  "connectivity",
  "market",
  "news",
  "document",
] as const;

export type FactGroup = (typeof FACT_GROUPS)[number];

export interface FactKeyDef {
  readonly group: FactGroup;
  /** Unit of a numeric value, or null when the value has no unit. */
  readonly unit: string | null;
  readonly description: string;
}

export const FACT_KEYS = {
  // Address and parcel: emitted by the nsw-address adapter (WP0).
  "address.formatted": {
    group: "address",
    unit: null,
    description: "The address as the NSW geocoder formats it",
  },
  "address.geocode": {
    group: "address",
    unit: null,
    description: "Address point: { lat, lng, crs }",
  },
  "address.propid": {
    group: "address",
    unit: null,
    description: "NSW property id (propid); a list when the address matches several",
  },
  "address.lga": {
    group: "address",
    unit: null,
    description: "Local government area (council)",
  },
  "address.postcode": {
    group: "address",
    unit: null,
    description: "Postcode",
  },
  "parcel.lot_plan": {
    group: "parcel",
    unit: null,
    description: "Lot/plan of the property's own lot, e.g. 501//DP1108696",
  },
  "land.area": {
    group: "land",
    unit: "m2",
    description: "Area of the property's own lot, from the plan",
  },
  "strata.plan_number": {
    group: "strata",
    unit: null,
    description: "Strata plan number, e.g. SP89502; a list when the address spans several plans",
  },

  // One key per remaining group; their adapters arrive in WP1 and later.
  "planning.zone": {
    group: "planning",
    unit: null,
    description: "Land zoning under the LEP: { code, name }, e.g. R2 Low Density Residential",
  },
  // Planning controls: emitted by the planning adapter (WP1a).
  "planning.epi": {
    group: "planning",
    unit: null,
    description: "The local environmental plan (LEP) that applies at the address point",
  },
  "planning.fsr": {
    group: "planning",
    unit: ":1",
    description: "Maximum floor space ratio on the LEP map (n:1); \"none\" where the map sets none here",
  },
  "planning.height_m": {
    group: "planning",
    unit: "m",
    description: "Maximum building height on the LEP map; \"none\" where the map sets none here",
  },
  "planning.min_lot_size_m2": {
    group: "planning",
    unit: "m2",
    description: "Minimum lot size for subdivision on the LEP map; \"none\" where the map sets none here",
  },
  "planning.heritage_item": {
    group: "planning",
    unit: null,
    description: "Whether the property is a heritage item on the LEP: { status: none | listed, items }",
  },
  "planning.heritage_conservation_area": {
    group: "planning",
    unit: null,
    description: "Whether the property is in a heritage conservation area: { status: none | in_area, areas }",
  },
  "planning.heritage_nearby": {
    group: "planning",
    unit: null,
    description: "Heritage items and conservation areas within 100 m of the lot, with distance from the lot",
  },
  "hazard.flood": {
    group: "hazard",
    unit: null,
    description:
      "LEP flood planning map: { status: affected | edge | none, categories }; unknown where the layer has no map for the area, never 'none'",
  },
  "hazard.bushfire": {
    group: "hazard",
    unit: null,
    description: "Bushfire prone land (certified council map): { status, categories }; 'none' only where the map is shown to be loaded",
  },
  "hazard.acid_sulfate": {
    group: "hazard",
    unit: null,
    description: "LEP acid sulfate soils class: { status, categories }; unknown where the LEP has no map in the layer",
  },
  "hazard.aircraft_noise": {
    group: "hazard",
    unit: null,
    description: "LEP aircraft noise (ANEF) contour: { status, categories }; unknown where the LEP has no map in the layer",
  },
  "hazard.coastal": {
    group: "hazard",
    unit: null,
    description: "Coastal zone (SEPP Resilience and Hazards 2021 coastal management areas): { status, categories }",
  },
  "development.subject_das": {
    group: "development",
    unit: null,
    description: "Development applications on the property's lot or address in the last 3 years (NSW Planning Portal applications only)",
  },
  "development.nearby_das": {
    group: "development",
    unit: null,
    description: "Development applications within 200 m in the last 3 years, nearest first (NSW Planning Portal applications only)",
  },
  "sales.history": {
    group: "sales",
    unit: null,
    description: "Past sales of this property: [{ date, price, dealing, area_m2 }]",
  },
  "sales.land_value": {
    group: "sales",
    unit: "AUD",
    description: "Latest Valuer General land value (base date in the note)",
  },
  "sales.land_value_history": {
    group: "sales",
    unit: "AUD",
    description: "Valuer General land values by base date: [{ base_date, land_value }]",
  },
  "property.bedrooms": {
    group: "property",
    unit: null,
    description: "Number of bedrooms",
  },
  "strata.levy_quarterly": {
    group: "strata",
    unit: "AUD",
    description: "Total strata levies per quarter",
  },
  "strata.building_sales": {
    group: "strata",
    unit: null,
    description: "The latest unit sale the Valuer General holds per strata building: [{ propid, unit, date, price, dealing }]",
  },
  "strata.building_land_values": {
    group: "strata",
    unit: "AUD",
    description: "Land value of the strata site per building parcel: [{ propid, area_m2, land_value, base_date, basis }]",
  },
  "schools.primary_catchment": {
    group: "schools",
    unit: null,
    description: "Public primary school whose catchment contains the address: { school, use_id, catch_type }",
  },
  "schools.secondary_catchment": {
    group: "schools",
    unit: null,
    description: "Public high schools whose catchments contain the address (co-ed and single-sex zones overlap)",
  },
  "schools.future_catchment": {
    group: "schools",
    unit: null,
    description: "Announced catchment changes covering the address, with the first year they apply; { status: 'none' } if none",
  },
  "schools.nearby": {
    group: "schools",
    unit: null,
    description: "Operational schools within 2 km by type, nearest first: { within_m, primary, combined, secondary }",
  },
  "places.nearby": {
    group: "places",
    unit: null,
    description: "How many shops, parks, gyms, childcare and medical places are mapped within 2 km, by type",
  },
  "places.supermarkets": {
    group: "places",
    unit: null,
    description: "Every supermarket within 2 km, nearest first, with name and brand: { within_m, count, nearest: [{ name, distance_m }] }",
  },
  "places.shopping_centres": {
    group: "places",
    unit: null,
    description: "Shopping centres within 2 km: count and the nearest few: { within_m, count, nearest: [{ name, distance_m }] }",
  },
  "places.parks": {
    group: "places",
    unit: null,
    description: "Parks within 2 km: count and the nearest few: { within_m, count, nearest: [{ name, distance_m }] }",
  },
  "places.gyms": {
    group: "places",
    unit: null,
    description: "Gyms within 2 km: count and the nearest few: { within_m, count, nearest: [{ name, distance_m }] }",
  },
  "places.childcare": {
    group: "places",
    unit: null,
    description: "Childcare centres and preschools within 2 km: count and the nearest few: { within_m, count, nearest: [{ name, distance_m }] }",
  },
  "places.gps": {
    group: "places",
    unit: null,
    description: "GPs within 2 km: count and the nearest few: { within_m, count, nearest: [{ name, distance_m }] }",
  },
  "places.medical_centres": {
    group: "places",
    unit: null,
    description: "Medical centres and clinics within 2 km: count and the nearest few: { within_m, count, nearest: [{ name, distance_m }] }",
  },
  "places.pharmacies": {
    group: "places",
    unit: null,
    description: "Pharmacies within 2 km: count and the nearest few: { within_m, count, nearest: [{ name, distance_m }] }",
  },
  "places.places_of_worship": {
    group: "places",
    unit: null,
    description: "Places of worship within 2 km: count and the nearest few, with religion: { within_m, count, nearest: [{ name, distance_m }] }",
  },
  "transport.commute": {
    group: "transport",
    unit: null,
    description: "Commute times to named destinations",
  },
  "transport.main_roads": {
    group: "transport",
    unit: null,
    description: "Motorway, trunk, primary and secondary roads within 200 m: { within_m, roads: [{ name, ref, class, distance_m }] }",
  },
  "transport.rail_lines": {
    group: "transport",
    unit: null,
    description: "Railway and light rail lines within 200 m: { within_m, lines: [{ name, kind, distance_m }] }",
  },
  "transport.nearest_station": {
    group: "transport",
    unit: null,
    description: "Nearest train or metro station: { name, kind, distance_m }",
  },
  "terrain.elevation": {
    group: "terrain",
    unit: "m",
    description: "Ground elevation at the lot's centroid, metres AHD (the address point when the lot is not found)",
  },
  "terrain.elevation_range": {
    group: "terrain",
    unit: "m",
    description: "Lowest and highest ground on the lot, metres AHD: { min, max }",
  },
  "terrain.slope_pct": {
    group: "terrain",
    unit: "%",
    description: "Average slope across the lot, from a plane fitted through elevation samples",
  },
  "terrain.aspect": {
    group: "terrain",
    unit: null,
    description: "Direction the lot falls towards: { degrees, direction } (8-point compass), or 'flat'",
  },
  "infrastructure.transmission_line_distance": {
    group: "infrastructure",
    unit: "m",
    description: "Distance to the nearest high-voltage transmission line",
  },
  "safety.crime_rate": {
    group: "safety",
    unit: null,
    description: "Recorded incidents per 100,000 people in the LGA against the NSW rate, by offence (BOCSAR, latest year)",
  },
  "safety.crime_trend": {
    group: "safety",
    unit: null,
    description: "Recorded incidents in the suburb, the last 24 months against the 24 before, by main offence group (BOCSAR)",
  },
  "people.population": {
    group: "people",
    unit: "persons",
    description: "Usual residents of the suburb (ABS 2021 Census, SAL)",
  },
  "people.median_age": {
    group: "people",
    unit: "years",
    description: "Median age of the suburb's residents (ABS 2021 Census, SAL)",
  },
  "people.median_household_income": {
    group: "people",
    unit: "AUD/week",
    description: "Median total household income in the suburb (ABS 2021 Census, SAL)",
  },
  "people.household_composition": {
    group: "people",
    unit: null,
    description: "Households in the suburb: family, lone person and group, with shares and average size (ABS 2021 Census, SAL)",
  },
  "people.dwelling_structure": {
    group: "people",
    unit: null,
    description: "Occupied dwellings in the suburb: separate house, semi/terrace/townhouse, flat, with shares (ABS 2021 Census, SAL)",
  },
  "people.tenure": {
    group: "people",
    unit: null,
    description: "Occupied dwellings in the suburb owned outright, with a mortgage or rented, with owner and renter shares (ABS 2021 Census, SAL)",
  },
  "people.languages": {
    group: "people",
    unit: null,
    description: "Top 5 languages used at home in the suburb and the Mandarin and Cantonese shares (ABS 2021 Census, SAL)",
  },
  "connectivity.nbn_type": {
    group: "connectivity",
    unit: null,
    description: "NBN technology type at the address",
  },
  "market.cash_rate": {
    group: "market",
    unit: null,
    description: "RBA cash rate target (area: Australia): rate in %, as-of date, and the changes in the last 12 months",
  },
  "market.rent_median": {
    group: "market",
    unit: "AUD/week",
    description: "Median weekly rent of new bonds in the property's postcode in the latest month, by dwelling type and bedrooms (NSW Fair Trading)",
  },
  "news.recent": {
    group: "news",
    unit: null,
    description: "Recent suburb and LGA news items, with links",
  },
  "document.contract": {
    group: "document",
    unit: null,
    description: "The contract for sale: form edition and special conditions",
  },
} as const satisfies Record<string, FactKeyDef>;

export type FactKey = keyof typeof FACT_KEYS;

export const FACT_KEY_LIST = Object.keys(FACT_KEYS) as [FactKey, ...FactKey[]];

export function isFactKey(value: string): value is FactKey {
  return Object.hasOwn(FACT_KEYS, value);
}
