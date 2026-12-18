import type { Rings } from "./geo.ts";

/**
 * Just enough of the ESRI shapefile format to find which polygons contain a point:
 * polygon records (.shp type 5) with their bounding boxes, and the matching dBase (.dbf)
 * attribute rows. Records are read lazily: the rings are only decoded for a record
 * whose box contains the point.
 */

export interface ShapeRecord {
  /** 0-based record index, the same in .shp and .dbf. */
  index: number;
  /** [xmin, ymin, xmax, ymax] */
  box: [number, number, number, number];
  rings(): Rings;
  attributes(): Record<string, string>;
  /** The dBase row as text (field=value pairs), for citing. */
  rowText(): string;
}

export function readShapefile(shp: Buffer, dbf: Buffer): ShapeRecord[] {
  if (shp.readInt32BE(0) !== 9994) throw new Error("Not a shapefile (.shp file code).");
  const shapeType = shp.readInt32LE(32);
  if (shapeType !== 5) throw new Error(`Shapefile type ${shapeType} is not polygon (5).`);
  const table = readDbf(dbf);
  const records: ShapeRecord[] = [];
  let offset = 100;
  const end = shp.readInt32BE(24) * 2;
  let index = 0;
  while (offset + 8 <= end) {
    const length = shp.readInt32BE(offset + 4) * 2;
    const content = offset + 8;
    const type = shp.readInt32LE(content);
    const i = index;
    if (type === 5) {
      const box: [number, number, number, number] = [
        shp.readDoubleLE(content + 4),
        shp.readDoubleLE(content + 12),
        shp.readDoubleLE(content + 20),
        shp.readDoubleLE(content + 28),
      ];
      records.push({
        index: i,
        box,
        rings: () => polygonRings(shp, content),
        attributes: () => table.row(i),
        rowText: () =>
          Object.entries(table.row(i))
            .map(([k, v]) => `${k}=${v}`)
            .join(" "),
      });
    }
    offset = content + length;
    index++;
  }
  return records;
}

function polygonRings(shp: Buffer, content: number): Rings {
  const numParts = shp.readInt32LE(content + 36);
  const numPoints = shp.readInt32LE(content + 40);
  const partsAt = content + 44;
  const pointsAt = partsAt + numParts * 4;
  const rings: Rings = [];
  for (let p = 0; p < numParts; p++) {
    const start = shp.readInt32LE(partsAt + p * 4);
    const stop = p + 1 < numParts ? shp.readInt32LE(partsAt + (p + 1) * 4) : numPoints;
    const ring: [number, number][] = [];
    for (let k = start; k < stop; k++) ring.push([shp.readDoubleLE(pointsAt + k * 16), shp.readDoubleLE(pointsAt + k * 16 + 8)]);
    rings.push(ring);
  }
  return rings;
}

interface DbfField {
  name: string;
  length: number;
}

export function readDbf(dbf: Buffer): { count: number; fields: DbfField[]; row(index: number): Record<string, string> } {
  const count = dbf.readUInt32LE(4);
  const headerLength = dbf.readUInt16LE(8);
  const recordLength = dbf.readUInt16LE(10);
  const fields: DbfField[] = [];
  for (let o = 32; o < headerLength - 1 && dbf[o] !== 0x0d; o += 32) {
    fields.push({ name: dbf.toString("latin1", o, o + 11).replace(/\0.*$/s, ""), length: dbf[o + 16]! });
  }
  return {
    count,
    fields,
    row(index) {
      let p = headerLength + index * recordLength + 1; // skip the deletion flag
      const row: Record<string, string> = {};
      for (const f of fields) {
        row[f.name] = dbf.toString("latin1", p, p + f.length).trim();
        p += f.length;
      }
      return row;
    },
  };
}

/**
 * A copy of a shapefile with only the chosen records (raw bytes copied, record numbers
 * and lengths fixed). For trimmed test fixtures; also returns the matching .dbf.
 */
export function subsetShapefile(shp: Buffer, dbf: Buffer, keep: (index: number) => boolean): { shp: Buffer; dbf: Buffer } {
  const header = Buffer.from(shp.subarray(0, 100));
  const parts: Buffer[] = [];
  const end = shp.readInt32BE(24) * 2;
  let offset = 100;
  let index = 0;
  let kept = 0;
  const keptIndexes: number[] = [];
  while (offset + 8 <= end) {
    const length = shp.readInt32BE(offset + 4) * 2;
    if (keep(index)) {
      const record = Buffer.from(shp.subarray(offset, offset + 8 + length));
      record.writeInt32BE(++kept, 0);
      parts.push(record);
      keptIndexes.push(index);
    }
    offset += 8 + length;
    index++;
  }
  const body = Buffer.concat(parts);
  header.writeInt32BE((100 + body.length) / 2, 24);

  const headerLength = dbf.readUInt16LE(8);
  const recordLength = dbf.readUInt16LE(10);
  const dbfHeader = Buffer.from(dbf.subarray(0, headerLength));
  dbfHeader.writeUInt32LE(keptIndexes.length, 4);
  const rows = keptIndexes.map((i) => dbf.subarray(headerLength + i * recordLength, headerLength + (i + 1) * recordLength));
  return { shp: Buffer.concat([header, body]), dbf: Buffer.concat([dbfHeader, ...rows, Buffer.from([0x1a])]) };
}
