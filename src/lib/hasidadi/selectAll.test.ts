import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { selectAll } from "./repo.server";

/** A minimal stand-in for the Supabase query builder over an ordered table. */
function fakeClient(table: { id: number; kind: string }[], opts: { growAfterCount?: number } = {}) {
  const rows = [...table];
  const calls = { pages: 0 };
  const client = {
    from() {
      const state: { head?: boolean; kind?: string; range?: [number, number] } = {};
      const filtered = () => rows.filter((r) => state.kind === undefined || r.kind === state.kind);
      const builder: any = {
        select(_cols: string, options?: { count?: string; head?: boolean }) {
          state.head = !!options?.head;
          return builder;
        },
        eq(_col: string, value: string) {
          state.kind = value;
          return builder;
        },
        order() {
          return builder;
        },
        range(from: number, to: number) {
          state.range = [from, to];
          return builder;
        },
        then(resolve: (v: any) => void) {
          if (state.head) {
            const count = filtered().length;
            // Rows written after the count must still be read.
            if (opts.growAfterCount) {
              const start = rows.length;
              for (let i = 0; i < opts.growAfterCount; i++) rows.push({ id: start + i, kind: "a" });
            }
            return resolve({ count, error: null });
          }
          calls.pages++;
          const [from, to] = state.range ?? [0, Infinity];
          return resolve({ data: filtered().slice(from, to + 1), error: null });
        },
      };
      return builder;
    },
  };
  return { client: client as any, calls };
}

const make = (n: number, kind = "a") => Array.from({ length: n }, (_, id) => ({ id, kind }));

describe("selectAll", () => {
  it("reads every row of a multi-page table, in order", async () => {
    const { client, calls } = fakeClient(make(2500));
    const rows = await selectAll(client, "t", "*", "id");
    assert.deepEqual(
      rows.map((r) => r.id),
      make(2500).map((r) => r.id),
    );
    assert.equal(calls.pages, 3);
  });

  it("an empty table returns no rows", async () => {
    const { client } = fakeClient([]);
    assert.deepEqual(await selectAll(client, "t", "*", "id"), []);
  });

  it("an exact multiple of the page size checks one more page", async () => {
    const { client, calls } = fakeClient(make(2000));
    assert.equal((await selectAll(client, "t", "*", "id")).length, 2000);
    assert.equal(calls.pages, 3);
  });

  it("rows added after the count are still read", async () => {
    const { client } = fakeClient(make(1000), { growAfterCount: 1500 });
    assert.equal((await selectAll(client, "t", "*", "id")).length, 2500);
  });

  it("applies the filter to the count and to every page", async () => {
    const { client } = fakeClient([...make(1200, "a"), ...make(300, "b")]);
    const rows = await selectAll(client, "t", "*", "id", (q) => q.eq("kind", "b"));
    assert.equal(rows.length, 300);
    assert.ok(rows.every((r) => r.kind === "b"));
  });
});
