/**
 * A small parser for the NSW street addresses the CLI is given, e.g.
 * "6 Creigan Rd, Bradbury NSW" or "42/459-463 Church St, Parramatta NSW 2150".
 * It splits the address into the parts the NSW geocoder takes. It is not a
 * general address parser: it expects "[unit/]number road type, suburb [state] [postcode]".
 */

export interface ParsedAddress {
  unit: string | null;
  /** "6", "459-463", "12A". */
  houseNumber: string;
  /** "Creigan", "Church", "Old Windsor". */
  roadName: string;
  /** Full form: "Road", "Street". Empty when the address has none (e.g. "The Boulevarde"). */
  roadType: string;
  suburb: string;
  state: string;
  postcode: string | null;
}

/** Common road-type abbreviations, mapped to the full form the geocoder returns. */
const ROAD_TYPES: Record<string, string> = {
  rd: "Road",
  st: "Street",
  ave: "Avenue",
  av: "Avenue",
  dr: "Drive",
  cres: "Crescent",
  cr: "Crescent",
  ct: "Court",
  pl: "Place",
  pde: "Parade",
  hwy: "Highway",
  ln: "Lane",
  cl: "Close",
  tce: "Terrace",
  blvd: "Boulevard",
  bvd: "Boulevard",
  cct: "Circuit",
  gr: "Grove",
  gve: "Grove",
  wy: "Way",
  esp: "Esplanade",
  sq: "Square",
  pkwy: "Parkway",
  cir: "Circle",
  rdg: "Ridge",
};
const FULL_ROAD_TYPES = new Set(
  [
    ...Object.values(ROAD_TYPES),
    "Mews",
    "Row",
    "Walk",
    "Loop",
    "Rise",
    "Glen",
    "Gardens",
    "Retreat",
    "Promenade",
    "Track",
    "Trail",
    "View",
    "Vista",
  ].map((t) => t.toLowerCase()),
);

const STATES = new Set(["NSW", "ACT", "VIC", "QLD", "SA", "WA", "TAS", "NT"]);

export class AddressParseError extends Error {
  override name = "AddressParseError";
}

function titleCase(text: string): string {
  return text
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function normaliseRoadType(token: string): string | null {
  const lower = token.toLowerCase().replace(/\.$/, "");
  if (ROAD_TYPES[lower]) return ROAD_TYPES[lower];
  if (FULL_ROAD_TYPES.has(lower)) return titleCase(lower);
  return null;
}

export function parseAddress(input: string): ParsedAddress {
  const text = input.trim().replace(/\s+/g, " ");
  const comma = text.indexOf(",");
  if (comma < 0) {
    throw new AddressParseError(
      `Expected "number road, suburb", with a comma before the suburb: "${input}"`,
    );
  }
  const streetPart = text.slice(0, comma).trim();
  const localityPart = text.slice(comma + 1).replace(/,/g, " ").trim();

  // [unit/]number road-words
  const street = /^(?:(?:unit|apt|apartment|u)\s*)?(?:([0-9]+[a-z]?)\s*\/\s*)?([0-9]+[a-z]?(?:\s*-\s*[0-9]+[a-z]?)?)\s+(.+)$/i.exec(
    streetPart,
  );
  if (!street) {
    throw new AddressParseError(`Expected "[unit/]number road" before the comma: "${streetPart}"`);
  }
  const unit = street[1] ? street[1].toUpperCase() : null;
  const houseNumber = street[2]!.replace(/\s+/g, "").toUpperCase();
  const roadWords = street[3]!.split(" ");
  let roadType = "";
  if (roadWords.length > 1) {
    const normalised = normaliseRoadType(roadWords[roadWords.length - 1]!);
    if (normalised) {
      roadType = normalised;
      roadWords.pop();
    }
  }
  const roadName = titleCase(roadWords.join(" "));

  // suburb [state] [postcode]
  const localityWords = localityPart.split(" ").filter(Boolean);
  let postcode: string | null = null;
  let state = "NSW";
  const last = localityWords[localityWords.length - 1];
  if (last && /^[0-9]{4}$/.test(last)) {
    postcode = last;
    localityWords.pop();
  }
  const maybeState = localityWords[localityWords.length - 1]?.toUpperCase();
  if (maybeState && STATES.has(maybeState)) {
    state = maybeState;
    localityWords.pop();
  }
  if (localityWords.length === 0) {
    throw new AddressParseError(`No suburb after the comma: "${input}"`);
  }
  if (state !== "NSW") {
    throw new AddressParseError(`Only NSW addresses are supported, got ${state}: "${input}"`);
  }
  return {
    unit,
    houseNumber,
    roadName,
    roadType,
    suburb: titleCase(localityWords.join(" ")),
    state,
    postcode,
  };
}

/** "42/459-463 Church Street, Parramatta NSW 2150" */
export function formatAddress(address: ParsedAddress): string {
  const number = address.unit ? `${address.unit}/${address.houseNumber}` : address.houseNumber;
  const road = [address.roadName, address.roadType].filter(Boolean).join(" ");
  const locality = [address.suburb, address.state, address.postcode].filter(Boolean).join(" ");
  return `${number} ${road}, ${locality}`;
}

/** "6-creigan-road-bradbury-nsw", "42-459-463-church-street-parramatta-nsw" */
export function addressSlug(address: ParsedAddress): string {
  return slugify(
    [address.unit, address.houseNumber, address.roadName, address.roadType, address.suburb, address.state]
      .filter(Boolean)
      .join(" "),
  );
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
