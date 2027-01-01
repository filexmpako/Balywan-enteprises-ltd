import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  IOP_SA_UNNAMED,
  IOP_UNASSIGNED,
  iopAgentsForOwner,
  iopCicoByAgent,
  iopSheetRows,
  packIopRow,
  parseIopReportRows,
  summarizeIopReport,
  unpackIopRow,
} from "./iopReport";

const sheet = [
  {
    "TRANSACTION TILL": "255656136184",
    "RETAIL AGENT MSISDN": "255711000001",
    SERV_STATUS: "REWARD",
    MGT_TILL_Name: "MGT 4",
    " CICO VALUE ": "6,000,000",
    " CICO RATIO ": "3",
    " REVISED AMOUNT ": "2,000,000",
  },
  {
    "TRANSACTION TILL": "255656136184",
    "RETAIL AGENT MSISDN": "255711000001",
    SERV_STATUS: "REWARD",
    MGT_TILL_Name: "MGT 4",
    " CICO VALUE ": "6,000,000",
    " CICO RATIO ": "3",
    " REVISED AMOUNT ": "2,000,000",
  },
  {
    "TRANSACTION TILL": "255716857098",
    "RETAIL AGENT MSISDN": "255711000002",
    SERV_STATUS: "REWARD",
    MGT_TILL_Name: "COMPANY",
    " CICO VALUE ": "1",
    " CICO RATIO ": "1",
    " REVISED AMOUNT ": "500,000",
  },
  {
    "TRANSACTION TILL": "255779000000",
    "RETAIL AGENT MSISDN": "255675208239",
    SERV_STATUS: "CLAWBACK",
    MGT_TILL_Name: "OTHER CO",
    " CICO VALUE ": "1",
    " CICO RATIO ": "1",
    " REVISED AMOUNT ": "700,000",
  },
  {
    "TRANSACTION TILL": "255779000000",
    "RETAIL AGENT MSISDN": "255675208240",
    SERV_STATUS: "CLAWBACK",
    MGT_TILL_Name: "OTHER CO",
    " CICO VALUE ": "1",
    " CICO RATIO ": "1",
    " REVISED AMOUNT ": "300,000",
  },
  {
    "TRANSACTION TILL": "255779000000",
    "RETAIL AGENT MSISDN": "255675208240",
    SERV_STATUS: "OTHER",
    MGT_TILL_Name: "",
    " CICO VALUE ": "",
    " CICO RATIO ": "",
    " REVISED AMOUNT ": "9",
  },
];
const registries = {
  owners: [
    { id: "mw", name: "MWALE", iopWakalas: [{ msisdn: "0711000001", name: "JUMA SHOP" }] },
  ] as any,
  tills: [
    { transactionTill: "255656136184", assignedOwner: "MWALE" },
    { transactionTill: "255716857098", assignedOwner: "ASIA" },
  ],
  baseWakalas: [
    { msisdn: "255675208239", ownerName: "MWALE", fullName: "NEEMA AGENCY" },
    { msisdn: "255675208240", ownerName: null },
  ] as any,
};

describe("IOP report", () => {
  const rows = parseIopReportRows(sheet);
  const s = summarizeIopReport(rows, registries);
  const mw = s.byOwner.find((o) => o.ownerId === "mw")!;
  const un = s.byOwner.find((o) => o.ownerId === IOP_UNASSIGNED)!;

  it("reads REWARD / CLAWBACK rows, padded headers and comma numbers", () => {
    assert.equal(rows.length, 5);
    assert.equal(rows[0].revisedAmount, 2_000_000);
    assert.equal(rows[0].cicoValue, 6_000_000);
  });
  it("rewards go to the transaction till owner; identical rows each count", () => {
    assert.equal(mw.reward, 4_000_000);
    assert.equal(mw.rewardRows, 2);
  });
  it("a company till reward counts only in the company total", () => {
    assert.equal(s.companyReward, 500_000);
    assert.equal(un.reward, 500_000);
  });
  it("clawbacks go to the wakala's owner, unassigned when it has none", () => {
    assert.equal(mw.clawback, 700_000);
    assert.equal(s.unassignedClawback, 300_000);
    assert.deepEqual([s.reward, s.clawback], [4_500_000, 1_000_000]);
  });
  it("a missing required column is reported", () => {
    assert.throws(() => parseIopReportRows([{ SERV_STATUS: "REWARD" }]), /TRANSACTION TILL/);
  });
  it("lists an owner's reward and clawback agents, one line per agent", () => {
    const a = iopAgentsForOwner(rows, registries, "mw");
    assert.deepEqual(a.reward, [
      {
        agent: "255711000001",
        name: "JUMA SHOP",
        tills: ["MGT 4"],
        servicings: 2,
        revised: 4_000_000,
        cicoValue: 6_000_000,
        sas: [],
      },
    ]);
    assert.deepEqual(a.clawback, [
      {
        agent: "255675208239",
        name: "NEEMA AGENCY",
        tills: ["OTHER CO"],
        servicings: 1,
        revised: 700_000,
        cicoValue: 1,
        sas: [],
      },
    ]);
    assert.deepEqual(iopAgentsForOwner(rows, registries, "nobody"), { reward: [], clawback: [] });
  });
  it("reads each agent's CICO VALUE", () => {
    assert.equal(iopCicoByAgent(rows).get("255711000001"), 6_000_000);
  });
});

describe("IOP report: title row and SA names", () => {
  const grid = [
    ["IOP TILLS RAW DATA - SA_OUR COMPANY", "", "", "", "", ""],
    [
      "TRANSACTION TILL",
      "RETAIL AGENT MSISDN",
      "SERV_STATUS",
      "servicing_sa_name",
      "owner_name",
      "REVISED AMOUNT",
    ],
    ["255700000001", "255711111111", "REWARD", "OUR COMPANY", "OTHER SA A", 100],
    ["255799999999", "255722222222", "CLAWBACK", "OTHER SA A", "OUR COMPANY", 40],
    ["255799999998", "255733333333", "CLAWBACK", "OTHER SA B", "OUR COMPANY", 25],
    ["255700000001", "255744444444", "REWARD", "OUR COMPANY", "", 10],
    ["", "", "", "", "", ""],
  ];

  it("finds the header row below a title row", () => {
    const rows = parseIopReportRows(iopSheetRows(grid));
    assert.equal(rows.length, 4);
    assert.equal(rows[0].till, "255700000001");
    assert.equal(rows[1].servicingSa, "OTHER SA A");
    assert.equal(rows[0].agentSa, "OTHER SA A");
  });

  it("still reads a file whose headers are in the first row", () => {
    const rows = parseIopReportRows(iopSheetRows(grid.slice(1)));
    assert.equal(rows.length, 4);
  });

  it("totals reward by the wakala SA and clawback by the serving SA", () => {
    const rows = parseIopReportRows(iopSheetRows(grid));
    const s = summarizeIopReport(rows, { owners: [], tills: [], baseWakalas: [] });
    const a = s.bySa.find((x) => x.name === "OTHER SA A")!;
    assert.deepEqual([a.reward, a.clawback, a.rewardRows, a.clawbackRows], [100, 40, 1, 1]);
    assert.equal(s.bySa.find((x) => x.name === "OTHER SA B")!.clawback, 25);
    // A row with no SA name is kept under the unnamed line, listed last.
    assert.equal(s.bySa[s.bySa.length - 1].name, IOP_SA_UNNAMED);
    assert.equal(s.bySa[s.bySa.length - 1].reward, 10);
  });

  it("round-trips the SA names and reads reports stored without them", () => {
    const [row] = parseIopReportRows(iopSheetRows(grid));
    assert.deepEqual(unpackIopRow(packIopRow(row)), row);
    const old = unpackIopRow(["255700000001", "255711111111", "R", "Till", 5, 1, 100]);
    assert.equal(old.servicingSa, "");
    assert.equal(old.agentSa, "");
    const s = summarizeIopReport([old], { owners: [], tills: [], baseWakalas: [] });
    assert.deepEqual(s.bySa, []);
  });
});
