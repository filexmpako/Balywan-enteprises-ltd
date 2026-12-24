/**
 * A compact, lossless wire format for large lists of flat-ish objects: each
 * distinct key order ("shape") is sent once, and each row as its shape's
 * index followed by its values. Spreadsheet rows repeat the same long column
 * names in every row; this sends them once per shape instead.
 */
export interface PackedRows {
  shapes: string[][];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- any row value, as the unpacked rows
  rows: any[][];
}

export function packRows(list: readonly Record<string, unknown>[]): PackedRows {
  const shapes: string[][] = [];
  const shapeIndex = new Map<string, number>();
  const rows: unknown[][] = [];
  for (const item of list) {
    const keys = Object.keys(item);
    const signature = keys.join("\u0000");
    let index = shapeIndex.get(signature);
    if (index === undefined) {
      index = shapes.length;
      shapes.push(keys);
      shapeIndex.set(signature, index);
    }
    const row: PackedRows["rows"][number] = [index];
    for (const key of keys) row.push(item[key]);
    rows.push(row);
  }
  return { shapes, rows };
}

export function unpackRows(packed: PackedRows | null | undefined): Record<string, unknown>[] {
  if (!packed) return [];
  return packed.rows.map((row) => {
    const keys = packed.shapes[row[0] as number];
    const item: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i++) item[keys[i]] = row[i + 1];
    return item;
  });
}
