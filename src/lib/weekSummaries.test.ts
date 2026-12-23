import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { listWeekSummaries } from "./weekly.server";

type Row = {
  id: number;
  reporting_week: string;
  reporting_month: string | null;
  owner_id: string | null;
};

/** Serves `rows` through the count + ranged-select calls the page loader makes. */
function fakeClient(rows: Row[]) {
  return {
    from() {
      const state: { head?: boolean; range?: [number, number] } = {};
      const builder: any = {
        select(_c: string, o?: { head?: boolean }) {
          state.head = !!o?.head;
          return builder;
        },
        order: () => builder,
        range(from: number, to: number) {
          state.range = [from, to];
          return builder;
        },
        then(resolve: (v: any) => void) {
          if (state.head) return resolve({ count: rows.length, error: null });
          const [from, to] = state.range ?? [0, Infinity];
          return resolve({ data: rows.slice(from, to + 1), error: null });
        },
      };
      return builder;
    },
  } as any;
}

const week = (
  name: string,
  ids: number[],
  owner = "o1",
  month: string | null = "December 2026",
): Row[] =>
  ids.map((id) => ({ id, reporting_week: name, reporting_month: month, owner_id: owner }));

const byWeek = async (rows: Row[]) =>
  new Map((await listWeekSummaries(fakeClient(rows))).map((s) => [s.week, s]));

describe("listWeekSummaries", () => {
  it("lists each week once, with its row count and months", async () => {
    const s = await byWeek([
      ...week("Week 1 December 2026", [1, 2, 3]),
      ...week("Week 2 December 2026", [4, 5]),
    ]);
    assert.equal(s.size, 2);
    assert.equal(s.get("Week 1 December 2026")!.rows, 3);
    assert.deepEqual(s.get("Week 2 December 2026")!.months, ["December 2026"]);
  });

  it("a re-uploaded week (new row ids) gets a new fingerprint; other weeks keep theirs", async () => {
    const before = await byWeek([...week("W1", [1, 2]), ...week("W2", [3, 4])]);
    const after = await byWeek([...week("W1", [1, 2]), ...week("W2", [5, 6])]);
    assert.equal(after.get("W1")!.fingerprint, before.get("W1")!.fingerprint);
    assert.notEqual(after.get("W2")!.fingerprint, before.get("W2")!.fingerprint);
  });

  it("re-attributing a row to another owner changes the fingerprint", async () => {
    const before = await byWeek(week("W1", [1, 2], "o1"));
    const after = await byWeek([...week("W1", [1], "o1"), ...week("W1", [2], "o2")]);
    assert.notEqual(after.get("W1")!.fingerprint, before.get("W1")!.fingerprint);
  });

  it("a week without a month label has no months", async () => {
    const s = await byWeek(week("W1", [1], "o1", null));
    assert.deepEqual(s.get("W1")!.months, []);
  });
});
