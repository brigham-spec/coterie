// Giver / taker scoreboard (intro plan #3). Folds the directed introductions
// (those whose `giverParty` is captured) into a per-company tally of how many
// intros each company GAVE (provided the help/access) vs TOOK (had the need).
// Pure and side-effect-free — unit-tested directly and reused by the ledger
// surface. Undirected intros (giverParty null) don't score, so the board only
// reflects connections where direction was actually recorded.

import { giverTaker } from "./intro-direction";

export type ScoreboardCompany = { id: string; name: string };

export type ScoreboardRow = {
  giverParty: string | null;
  partyACompany: ScoreboardCompany;
  partyBCompany: ScoreboardCompany;
};

export type ScoreboardEntry = {
  companyId: string;
  companyName: string;
  given: number;
  taken: number;
};

export function giverTakerScoreboard(
  rows: readonly ScoreboardRow[],
): ScoreboardEntry[] {
  const byId = new Map<string, ScoreboardEntry>();
  const bump = (c: ScoreboardCompany, key: "given" | "taken") => {
    const entry = byId.get(c.id);
    if (entry == null) {
      byId.set(c.id, {
        companyId: c.id,
        companyName: c.name,
        given: key === "given" ? 1 : 0,
        taken: key === "taken" ? 1 : 0,
      });
    } else {
      entry[key] += 1;
    }
  };

  for (const r of rows) {
    const dir = giverTaker(r.giverParty, r.partyACompany, r.partyBCompany);
    if (dir == null) continue;
    bump(dir.giver, "given");
    bump(dir.taker, "taken");
  }

  // Most active givers first, then most-taken, then name for a stable order.
  return [...byId.values()].sort(
    (a, b) =>
      b.given - a.given ||
      b.taken - a.taken ||
      a.companyName.localeCompare(b.companyName),
  );
}
