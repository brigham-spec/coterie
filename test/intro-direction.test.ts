import { describe, it, expect } from "vitest";

import {
  INTRO_DIRECTIONS,
  giverTaker,
  isGiverParty,
  normalizeGiverParty,
} from "@/lib/intro-direction";

// Direction vocabulary (intro plan #2): marks which party is the giver. The
// write boundary coerces anything outside "a"/"b" to null (not captured), and
// giverTaker resolves the marker to the giver/taker pair for display.

describe("isGiverParty", () => {
  it("accepts only the two captured markers", () => {
    expect(isGiverParty("a")).toBe(true);
    expect(isGiverParty("b")).toBe(true);
  });

  it("rejects blank, mutual, and out-of-vocabulary values", () => {
    expect(isGiverParty("")).toBe(false);
    expect(isGiverParty("A")).toBe(false);
    expect(isGiverParty("mutual")).toBe(false);
    expect(isGiverParty("c")).toBe(false);
  });
});

describe("normalizeGiverParty", () => {
  it("passes valid markers through", () => {
    expect(normalizeGiverParty("a")).toBe("a");
    expect(normalizeGiverParty("b")).toBe("b");
  });

  it("coerces blank / forged values to null (fail-closed)", () => {
    expect(normalizeGiverParty("")).toBeNull();
    expect(normalizeGiverParty("both")).toBeNull();
    expect(normalizeGiverParty("0")).toBeNull();
  });
});

describe("giverTaker", () => {
  it("maps 'a' to partyA giving and 'b' to partyB giving", () => {
    expect(giverTaker("a", "Acme", "Globex")).toEqual({
      giver: "Acme",
      taker: "Globex",
    });
    expect(giverTaker("b", "Acme", "Globex")).toEqual({
      giver: "Globex",
      taker: "Acme",
    });
  });

  it("returns null when direction is uncaptured or unknown", () => {
    expect(giverTaker(null, "Acme", "Globex")).toBeNull();
    expect(giverTaker("", "Acme", "Globex")).toBeNull();
    expect(giverTaker("mutual", "Acme", "Globex")).toBeNull();
  });
});

describe("INTRO_DIRECTIONS", () => {
  it("leads with the not-specified default then the two party options", () => {
    expect(INTRO_DIRECTIONS.map((d) => d.value)).toEqual(["", "a", "b"]);
  });
});
