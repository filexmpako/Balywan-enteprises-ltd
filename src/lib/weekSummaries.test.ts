import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { listWeekSummaries } from "./weekly.server";
import { transactionsFingerprint } from "./hasidadi/repo.server";

/** Fails if a loader returns to downloading table rows for its update check. */
function aggregateClient(data: unknown, error: { message: string } | null = null) {
  const calls: { name: string; args: unknown }[] = [];
  return {
    calls,
    client: {
      from() { throw new Error("Update checks must not download table rows"); },
      async rpc(name: string, args?: unknown) {
        calls.push({ name, args });
        return { data, error };
      },
    } as any,
  };
}

describe("compact report update checks", () => {
  it("reads weekly summaries in one call and preserves month labels and fingerprints", async () => {
    const { client, calls } = aggregateClient([
      { week: "W1", months: ["December 2026"], rows: "4017", fingerprint: "4017:abc" },
      { week: "W2", months: [], rows: 3, fingerprint: "3:def" },
    ]);
    assert.deepEqual(await listWeekSummaries(client), [
      { week: "W1", months: ["December 2026"], rows: 4017, fingerprint: "4017:abc" },
      { week: "W2", months: [], rows: 3, fingerprint: "3:def" },
    ]);
    assert.deepEqual(calls, [{ name: "weekly_servicing_summaries", args: undefined }]);
  });

  it("passes the selected Daily MGT month in one call", async () => {
    const { client, calls } = aggregateClient("29211:abc");
    assert.equal(await transactionsFingerprint(client, "2026-10"), "29211:abc");
    assert.deepEqual(calls, [{ name: "daily_transactions_fingerprint", args: { p_period: "2026-10" } }]);
  });

  it("keeps the all-months read when no month is selected", async () => {
    const { client, calls } = aggregateClient("0:empty");
    assert.equal(await transactionsFingerprint(client), "0:empty");
    assert.deepEqual(calls[0]?.args, { p_period: null });
  });

  it("reports failed update checks instead of treating them as empty reports", async () => {
    const { client } = aggregateClient(null, { message: "unavailable" });
    await assert.rejects(listWeekSummaries(client), /Weekly report update check: unavailable/);
    await assert.rejects(transactionsFingerprint(client), /Daily MGT update check: unavailable/);
  });

  it("rejects a missing Daily MGT fingerprint rather than accepting a stale cache", async () => {
    const { client } = aggregateClient(null);
    await assert.rejects(transactionsFingerprint(client), /returned no fingerprint/);
  });
});
