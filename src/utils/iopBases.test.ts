import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { withIopBasesFromReport } from "./iopBases";
import { iopRewardAgents, type IopReportRow } from "./iopReport";
import { calculateIopReportSettlement, type ActivityRules } from "./activityRules";

const owners: any[] = [
  {
    id: "juma",
    name: "JUMA",
    baseWakalas: [
      { id: "b1", name: "OWN SHOP", msisdn: "255700000009", region: "", dateAdded: "" },
    ],
  },
  {
    id: "bakari",
    name: "BAKARI",
    iopWakalas: [{ id: "x", name: "KEPT", msisdn: "255711000003", region: "", dateAdded: "" }],
  },
];
const tills = [
  { transactionTill: "255740000001", ownerId: "juma" },
  { transactionTill: "255740000002", ownerId: "bakari" },
];
const row = (
  till: string,
  agent: string,
  status: "REWARD" | "CLAWBACK",
  revisedAmount: number,
  agentSa = "OTHER SA",
): IopReportRow => ({
  till,
  agent,
  status,
  revisedAmount,
  tillName: "",
  cicoValue: 0,
  cicoRatio: 0,
  servicingSa: "",
  agentSa,
});
const rows = [
  row("255740000001", "255711000001", "REWARD", 500), // Juma only
  row("255740000001", "255711000002", "REWARD", 100), // both: Bakari earned more
  row("255740000002", "255711000002", "REWARD", 300),
  row("255740000001", "255711000003", "REWARD", 900), // already in Bakari's IOP base
  row("255740000001", "255700000009", "REWARD", 50), // one of our own base wakala
  row("255799999999", "255711000004", "REWARD", 70), // company / unknown till: no MF
  row("255788888888", "255700000009", "CLAWBACK", 40), // clawbacks never add anyone
  row("255740000001", "255711000005", "REWARD", 0), // revised to 0: earned nothing
];

describe("MF IOP wakala bases from the IOP report", () => {
  const { owners: next, update } = withIopBasesFromReport(
    owners,
    tills,
    [],
    rows,
    "2026-11",
    "01/01/2027",
  );
  const iop = (id: string) => next.find((o) => o.id === id)!.iopWakalas!.map((w) => w.msisdn);

  it("adds each reward wakala to the MF whose tills earned the most from it", () => {
    assert.deepEqual(iop("juma"), ["255711000001"]);
    assert.deepEqual(iop("bakari"), ["255711000003", "255711000002"]);
  });
  it("keeps a wakala that is already in a base where it is, and never adds our own base wakala", () => {
    assert.equal(update.kept, 1);
    assert.ok(!iop("juma").includes("255711000003"));
    assert.ok(!iop("juma").includes("255700000009"));
    assert.deepEqual(update, { added: 2, owners: 2, kept: 1 });
  });
  it("records where an added wakala came from", () => {
    const w = next.find((o) => o.id === "juma")!.iopWakalas![0];
    assert.equal(w.source, "iop-report");
    assert.equal(w.iopReportMonth, "2026-11");
    assert.equal(w.parentSa, "OTHER SA");
  });
  it("running it again adds nothing (no wakala leaves or moves)", () => {
    const again = withIopBasesFromReport(next, tills, [], rows, "2026-11", "01/01/2027");
    assert.equal(again.update.added, 0);
    assert.deepEqual(again.owners, next);
  });
  it("a wakala whose REVISED AMOUNT is 0 is not added", () => {
    assert.ok(!iop("juma").includes("255711000005"));
  });
  it("company tills add nobody", () => {
    assert.ok(
      !iopRewardAgents(rows, { owners, tills, baseWakalas: [] }).some(
        (a) => a.agent === "255711000004",
      ),
    );
  });
});

describe("IOP report gain / penalty", () => {
  const rules = { iopReportRate: 5 } as ActivityRules;
  it("(Reward − Clawback) × the IOP report rate (5%): positive is a gain, negative a penalty", () => {
    assert.equal(calculateIopReportSettlement(3_110_150_800, 3_747_895_252, rules), -31887222.6);
    assert.equal(calculateIopReportSettlement(2_000_000, 1_000_000, rules), 50_000);
    assert.equal(calculateIopReportSettlement(1, 1, rules), 0);
  });
});
