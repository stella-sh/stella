type Box = { type: string; start: number; end: number };

const readBoxes = (bytes: Buffer, start: number, end: number): Box[] => {
  const boxes: Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    const declared = bytes.readUInt32BE(offset);
    const header = declared === 1 ? 16 : 8;
    if (offset + header > end) break;
    const size =
      declared === 0 ? end - offset : declared === 1 ? Number(bytes.readBigUInt64BE(offset + 8)) : declared;
    if (size < header || offset + size > end) break;
    boxes.push({
      type: bytes.toString("latin1", offset + 4, offset + 8),
      start: offset + header,
      end: offset + size,
    });
    offset += size;
  }
  return boxes;
};

const propertyIndexesOf = (bytes: Buffer, ipma: Box, itemId: number): number[] => {
  const wideIds = bytes[ipma.start]! > 0;
  const wideIndexes = (bytes[ipma.start + 3]! & 1) === 1;
  let entries = bytes.readUInt32BE(ipma.start + 4);
  let offset = ipma.start + 8;
  for (; entries > 0 && offset < ipma.end; entries -= 1) {
    const id = wideIds ? bytes.readUInt32BE(offset) : bytes.readUInt16BE(offset);
    offset += wideIds ? 4 : 2;
    const count = bytes[offset]!;
    offset += 1;
    const indexes = Array.from({ length: count }, (_, index) =>
      wideIndexes ? bytes.readUInt16BE(offset + index * 2) & 0x7fff : bytes[offset + index]! & 0x7f,
    );
    if (id === itemId) return indexes;
    offset += count * (wideIndexes ? 2 : 1);
  }
  return [];
};

const TURNED = [1, 8, 3, 6] as const;
const TURNED_AND_MIRRORED = [2, 7, 4, 5] as const;

/** The EXIF orientation (1-8) that a HEIC file's rotate and mirror properties amount to. */
export const getHeicOrientation = (bytes: Buffer): number => {
  const child = (boxes: Box[], type: string) => boxes.find((box) => box.type === type);
  const meta = child(readBoxes(bytes, 0, bytes.length), "meta");
  if (!meta) return 1;
  const parts = readBoxes(bytes, meta.start + 4, meta.end);
  const pitm = child(parts, "pitm");
  const iprp = child(parts, "iprp");
  if (!pitm || !iprp) return 1;
  const primaryId =
    bytes[pitm.start] === 0 ? bytes.readUInt16BE(pitm.start + 4) : bytes.readUInt32BE(pitm.start + 4);
  const tables = readBoxes(bytes, iprp.start, iprp.end);
  const ipco = child(tables, "ipco");
  if (!ipco) return 1;
  const properties = readBoxes(bytes, ipco.start, ipco.end);
  let turns = 0;
  let mirrored = false;
  const applied = tables
    .filter((box) => box.type === "ipma")
    .flatMap((ipma) => propertyIndexesOf(bytes, ipma, primaryId));
  for (const index of applied) {
    const property = properties[index - 1];
    if (!property) continue;
    const value = bytes[property.start] ?? 0;
    if (property.type === "irot") turns += mirrored ? -(value & 3) : value & 3;
    if (property.type === "imir") {
      if ((value & 1) === 0) turns += 2;
      mirrored = !mirrored;
    }
  }
  return (mirrored ? TURNED_AND_MIRRORED : TURNED)[((turns % 4) + 4) % 4]!;
};