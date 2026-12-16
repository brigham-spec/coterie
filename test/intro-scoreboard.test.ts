import { describe, it, expect } from "vitest";

import {
  giverTakerScoreboard,
  type ScoreboardRow,
} from "@/lib/intro-scoreboard";

// The scoreboard (intro plan #3) tallies intros GIVEN vs TAKEN per company over
// the directed introductions, reusing giverTaker to resolve each row's giver and
// taker company. Undirected intros (giverParty null) never score.

const acme = { id: "a", name: "Acme" };
const globex = { id: "b", name: "Globex" };
const initech = { id: "c", name: "Initech" };

function row(giverParty: string | null, a = acme, b = globex): ScoreboardRow {
  return { giverParty, partyACompany: a, partyBCompany: b };
}

describe("giverTakerScoreboard", () => {
  it("credits the giver and taker company per directed intro", () => {
    const board = giverTakerScoreboard([row("a"), row("b")]);
    const byId = new Map(board.map((e) => [e.companyId, e]));
    // Intro 1: Acme gives, Globex takes. Intro 2: Globex gives, Acme takes.
    expect(byId.get("a")).toMatchObject({ given: 1, taken: 1 });
    expect(byId.get("b")).toMatchObject({ given: 1, taken: 1 });
  });

  it("ignores undirected intros (giverParty null or unknown)", () => {
    expect(giverTakerScoreboard([row(null), row("")])).toEqual([]);
  });

  it("aggregates a company across many intros", () => {
    const board = giverTakerScoreboard([
      row("a", acme, globex),
      row("a", acme, initech),
      row("b", initech, acme), // partyB (Acme) gives
    ]);
    const acmeEntry = board.find((e) => e.companyId === "a")!;
    expect(acmeEntry.given).toBe(3);
    expect(acmeEntry.taken).toBe(0);
  });

  it("ranks by given desc, then taken desc, then name", () => {
    const board = giverTakerScoreboard([
      row("a", acme, globex), // Acme gives, Globex takes
      row("a", initech, globex), // Initech gives, Globex takes
      row("a", initech, acme), // Initech gives, Acme takes
    ]);
    // Initech: given 2. Acme: given 1. Globex: given 0, taken 2.
    expect(board.map((e) => e.companyName)).toEqual([
      "Initech",
      "Acme",
      "Globex",
    ]);
  });
});
