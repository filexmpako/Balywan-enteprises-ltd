import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { packRows, unpackRows } from "./rowPacking";

describe("packRows / unpackRows", () => {
  it("round-trips rows exactly, keeping key order, nulls and nested values", () => {
    const rows = [
      { "Transaction ID": "T1", "Volume (TZS)": 5000, "Servicing Date": "2026-10-01", note: null },
      { "Transaction ID": "T2", "Volume (TZS)": -20, "Servicing Date": "2026-10-02", note: "x" },
      { "Servicing Date": "2026-10-03", "Transaction ID": "T3", extra: { a: [1, 2] } },
      {},
    ];
    const back = unpackRows(packRows(rows));
    assert.deepEqual(back, rows);
    assert.deepEqual(
      back.map((r) => Object.keys(r)),
      rows.map((r) => Object.keys(r)),
    );
  });

  it("sends each distinct key order once", () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ a: i, b: String(i) }));
    const packed = packRows(rows);
    assert.equal(packed.shapes.length, 1);
    assert.deepEqual(packed.rows[5], [0, 5, "5"]);
  });

  it("unpacks nothing to an empty list", () => {
    assert.deepEqual(unpackRows(null), []);
    assert.deepEqual(unpackRows(packRows([])), []);
  });
});
