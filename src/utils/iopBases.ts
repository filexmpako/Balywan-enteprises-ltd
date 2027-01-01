/**
 * Builds each owner's (MF's) IOP wakala base from the month's IOP report:
 * every wakala outside our base that their tills earned REWARD serving is
 * added to their IOP wakala list, so they keep serving it next month.
 *
 * A wakala never leaves a base this way: one already in any owner's IOP list
 * stays with that owner, and nothing is removed (staff can still move or
 * delete an entry by hand on the owner's page).
 */
import type { BaseWakala, Owner, WakalaEntry } from "../types";
import { normalizeMsisdn } from "./msisdn";
import { iopRewardAgents, type IopReportRow } from "./iopReport";

export interface IopBaseUpdate {
  /** Wakala added across all owners. */
  added: number;
  /** Owners whose IOP list grew. */
  owners: number;
  /** Reward wakala already in an owner's IOP list (kept where they are). */
  kept: number;
}

const readList = <T>(key: string): T[] => {
  try {
    const list = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};

/**
 * The owners list with `rows`' reward wakala added to their IOP lists, and
 * what changed. Pure: the caller saves the list.
 */
export function withIopBasesFromReport(
  owners: Owner[],
  tills: any[],
  baseWakalas: BaseWakala[],
  rows: IopReportRow[],
  month: string,
  today: string,
): { owners: Owner[]; update: IopBaseUpdate } {
  // Whoever already holds a wakala keeps it; our own base wakala are never IOP.
  const holder = new Map<string, string>();
  for (const o of owners)
    for (const w of o.iopWakalas ?? []) holder.set(normalizeMsisdn(w.msisdn), o.id);
  const ours = new Set<string>();
  for (const w of baseWakalas) ours.add(normalizeMsisdn(w.msisdn));
  for (const o of owners) for (const w of o.baseWakalas ?? []) ours.add(normalizeMsisdn(w.msisdn));

  const additions = new Map<string, WakalaEntry[]>();
  let kept = 0;
  for (const a of iopRewardAgents(rows, { owners, tills, baseWakalas })) {
    if (!a.agent || ours.has(a.agent)) continue;
    if (holder.has(a.agent)) {
      kept++;
      continue;
    }
    holder.set(a.agent, a.ownerId);
    const list = additions.get(a.ownerId) ?? [];
    list.push({
      id: `iop-${a.agent}`,
      name: a.agent,
      msisdn: a.agent,
      region: "",
      dateAdded: today,
      source: "iop-report",
      iopReportMonth: month,
      ...(a.agentSa ? { parentSa: a.agentSa } : {}),
    });
    additions.set(a.ownerId, list);
  }

  let added = 0;
  const next = owners.map((o) => {
    const more = additions.get(o.id);
    if (!more?.length) return o;
    added += more.length;
    const iopWakalas = [...(o.iopWakalas ?? []), ...more];
    return { ...o, iopWakalas, wakalas: (o.baseWakalas?.length ?? 0) + iopWakalas.length };
  });
  return { owners: next, update: { added, owners: additions.size, kept } };
}

/** Adds the report's reward wakala to the owners' IOP lists on this device and the server. */
export function addIopBasesFromReport(
  rows: IopReportRow[],
  month: string,
  today: string,
): IopBaseUpdate {
  const { owners, update } = withIopBasesFromReport(
    readList<Owner>("ownersList"),
    readList<any>("tillsList"),
    readList<BaseWakala>("baseWakalaIndex"),
    rows,
    month,
    today,
  );
  // The owners list is written through to the server like any owner edit.
  if (update.added > 0) localStorage.setItem("ownersList", JSON.stringify(owners));
  return update;
}
