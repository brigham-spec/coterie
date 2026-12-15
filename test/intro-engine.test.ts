import { describe, it, expect } from "vitest";

import {
  applyIntroAsk,
  eligibleCandidateIds,
  candidateSignalScore,
  focusRelevanceScore,
  prioritizeCandidates,
  prioritizeForFocus,
  collaboratingPairs,
  parseSuggestions,
  pairKey,
  parseProactivePairings,
  introScopeStatuses,
  INTRO_ASK_MAX,
  type IntroCompanyProfile,
} from "@/lib/intro-engine";

// Unit test for the per-member introduction engine's PURE surface (slice 11.4b).
// No DB, no Anthropic call — guards the eligibility filter, the signal heuristic
// used to bound the prompt, and the defensive parser that rejects hallucinated or
// malformed model output. The AI call itself (generateIntroSuggestions) is the
// single impure seam and is exercised at runtime, not here.

function profile(over: Partial<IntroCompanyProfile>): IntroCompanyProfile {
  return {
    id: "x",
    name: "X",
    status: "member",
    industry: null,
    tier: null,
    lookingFor: null,
    canOffer: null,
    secondaryIndustry: null,
    secondaryCanOffer: null,
    secondaryLookingFor: null,
    networkTags: [],
    counties: [],
    primaryContact: null,
    projects: [],
    openAsks: [],
    ...over,
  };
}

describe("eligibleCandidateIds", () => {
  it("excludes the focus itself and already-introduced companies", () => {
    const out = eligibleCandidateIds(
      "focus",
      ["focus", "a", "b", "c"],
      new Set(["b"]),
    );
    expect(out).toEqual(["a", "c"]);
  });

  it("returns everything when nothing is introduced and focus is absent", () => {
    expect(eligibleCandidateIds("focus", ["a", "b"], new Set())).toEqual([
      "a",
      "b",
    ]);
  });
});

describe("introScopeStatuses", () => {
  it("adds prospects only for the full-network scope", () => {
    expect(introScopeStatuses("full")).toContain("prospect");
    expect(introScopeStatuses("members")).not.toContain("prospect");
  });

  it("defaults an unknown/forged scope to the conservative members pool", () => {
    expect(introScopeStatuses("")).toEqual(introScopeStatuses("members"));
    expect(introScopeStatuses("everything")).not.toContain("prospect");
  });
});

describe("applyIntroAsk", () => {
  it("leaves the focus unchanged for a blank or whitespace ask", () => {
    const p = profile({ lookingFor: "capital" });
    expect(applyIntroAsk(p, "")).toBe(p);
    expect(applyIntroAsk(p, "   ")).toBe(p);
  });

  it("uses the ask as the primary lookingFor when none is on file", () => {
    const out = applyIntroAsk(profile({ lookingFor: null }), "  raising a fund  ");
    expect(out.lookingFor).toBe("raising a fund");
  });

  it("leads with the ask and keeps the standing lookingFor as context", () => {
    const out = applyIntroAsk(profile({ lookingFor: "office space" }), "raising a fund");
    expect(out.lookingFor).toBe("raising a fund (also on file: office space)");
  });

  it("bounds the ask to INTRO_ASK_MAX characters", () => {
    const out = applyIntroAsk(profile({}), "x".repeat(INTRO_ASK_MAX + 50));
    expect(out.lookingFor).toBe("x".repeat(INTRO_ASK_MAX));
  });

  it("does not mutate the input profile", () => {
    const p = profile({ lookingFor: "office space" });
    applyIntroAsk(p, "raising a fund");
    expect(p.lookingFor).toBe("office space");
  });
});

describe("candidateSignalScore", () => {
  it("is zero for an empty profile", () => {
    expect(candidateSignalScore(profile({}))).toBe(0);
  });

  it("rewards needs, offers, tags, projects, and a contact, capping tags/projects at 3", () => {
    const p = profile({
      lookingFor: "capital",
      canOffer: "land",
      networkTags: ["a", "b", "c", "d"],
      projects: [
        { name: "p1", stage: "concept", role: "developer" },
        { name: "p2", stage: "concept", role: "developer" },
        { name: "p3", stage: "concept", role: "developer" },
        { name: "p4", stage: "concept", role: "developer" },
      ],
      primaryContact: { name: "Jo", title: null },
    });
    // 2 + 2 + min(4,3) + min(4,3) + 1 = 11
    expect(candidateSignalScore(p)).toBe(11);
  });

  it("ignores whitespace-only needs/offers", () => {
    expect(
      candidateSignalScore(profile({ lookingFor: "   ", canOffer: "" })),
    ).toBe(0);
  });

  it("weights open asks heavily and caps their contribution at 3 asks", () => {
    // One open ask = +2 (even on an otherwise empty profile).
    expect(candidateSignalScore(profile({ openAsks: ["needs an AOR"] }))).toBe(2);
    // Capped at min(n,3)*2 = 6.
    expect(
      candidateSignalScore(profile({ openAsks: ["a", "b", "c", "d", "e"] })),
    ).toBe(6);
  });
});

describe("prioritizeCandidates", () => {
  it("sorts by signal desc, breaks ties by name, and caps to the limit", () => {
    const strong = profile({ id: "s", name: "Strong", lookingFor: "x", canOffer: "y" });
    const weak = profile({ id: "w", name: "Weak" });
    const midB = profile({ id: "b", name: "Beta", lookingFor: "x" });
    const midA = profile({ id: "a", name: "Alpha", lookingFor: "x" });
    const out = prioritizeCandidates([weak, midB, strong, midA], 3);
    expect(out.map((c) => c.id)).toEqual(["s", "a", "b"]);
  });
});

describe("focusRelevanceScore", () => {
  it("counts the focus's need met by a candidate's offer", () => {
    const focus = profile({ lookingFor: "seeking construction financing" });
    const cand = profile({ canOffer: "construction financing for developers" });
    // "construction" + "financing" overlap (stopwords/short words dropped).
    expect(focusRelevanceScore(focus, cand)).toBe(2);
  });

  it("counts the reverse direction — focus offer meeting a candidate need", () => {
    const focus = profile({ canOffer: "warehouse logistics space" });
    const cand = profile({ lookingFor: "warehouse logistics capacity" });
    expect(focusRelevanceScore(focus, cand)).toBe(2);
  });

  it("matches against a candidate's industry, tags, and secondary offer", () => {
    const focus = profile({ lookingFor: "solar permitting help" });
    const cand = profile({
      industry: "solar",
      networkTags: ["permitting"],
    });
    expect(focusRelevanceScore(focus, cand)).toBe(2);
  });

  it("is zero when nothing overlaps or both sides are blank", () => {
    expect(
      focusRelevanceScore(
        profile({ lookingFor: "capital" }),
        profile({ canOffer: "legal services" }),
      ),
    ).toBe(0);
    expect(focusRelevanceScore(profile({}), profile({}))).toBe(0);
  });

  it("ignores short/stopword tokens so generic prose doesn't match", () => {
    const focus = profile({ lookingFor: "we are looking for help with the" });
    const cand = profile({ canOffer: "we can help with the" });
    expect(focusRelevanceScore(focus, cand)).toBe(0);
  });

  it("treats a focus open ask as a need met by a candidate's offer", () => {
    const focus = profile({ openAsks: ["needs an architect of record"] });
    const cand = profile({ canOffer: "architect of record services" });
    // "architect" + "record" overlap (stopwords/short words dropped).
    expect(focusRelevanceScore(focus, cand)).toBe(2);
  });

  it("treats a candidate open ask as a need the focus's offer can fill", () => {
    const focus = profile({ canOffer: "construction financing" });
    const cand = profile({ openAsks: ["needs construction financing"] });
    expect(focusRelevanceScore(focus, cand)).toBe(2);
  });
});

describe("prioritizeForFocus", () => {
  it("floats a thin exact-match candidate above fleshed-out non-matches", () => {
    const focus = profile({ id: "f", name: "Focus", lookingFor: "construction financing" });
    // Thin profile (signal 2) but a direct match to the focus's need.
    const match = profile({ id: "m", name: "Match", canOffer: "construction financing" });
    // Rich profile (high signal) but no overlap with the focus.
    const rich = profile({
      id: "r",
      name: "Rich",
      lookingFor: "legal advice",
      canOffer: "legal services",
      networkTags: ["a", "b", "c"],
      projects: [
        { name: "p1", stage: "concept", role: "developer" },
        { name: "p2", stage: "concept", role: "developer" },
      ],
      primaryContact: { name: "Jo", title: null },
    });
    const out = prioritizeForFocus(focus, [rich, match], 2);
    expect(out.map((c) => c.id)).toEqual(["m", "r"]);
  });

  it("breaks relevance ties by signal, then name, and caps to the limit", () => {
    const focus = profile({ lookingFor: "capital" });
    // All irrelevant → relevance 0; signal then name decides.
    const strong = profile({ id: "s", name: "Strong", canOffer: "x" });
    const midB = profile({ id: "b", name: "Beta" });
    const midA = profile({ id: "a", name: "Alpha" });
    const out = prioritizeForFocus(focus, [midB, strong, midA], 2);
    expect(out.map((c) => c.id)).toEqual(["s", "a"]);
  });
});

describe("parseSuggestions", () => {
  const valid = new Set(["a", "b"]);

  it("parses a clean array, dropping hallucinated ids and sorting by score", () => {
    const raw = JSON.stringify([
      { companyId: "a", companyName: "A", score: 3, talkingPoints: ["one"] },
      { companyId: "ghost", companyName: "Ghost", score: 5 },
      { companyId: "b", companyName: "B", score: 5 },
    ]);
    const out = parseSuggestions(raw, valid);
    expect(out.map((s) => s.companyId)).toEqual(["b", "a"]);
  });

  it("tolerates prose and markdown fences around the array", () => {
    const raw =
      'Here you go:\n```json\n[{"companyId":"a","companyName":"A","score":4}]\n```\nDone.';
    const out = parseSuggestions(raw, valid);
    expect(out).toHaveLength(1);
    expect(out[0].companyId).toBe("a");
  });

  it("clamps score into 3..5 and trims talking points to 3", () => {
    const raw = JSON.stringify([
      {
        companyId: "a",
        companyName: "A",
        score: 9,
        talkingPoints: ["1", "  ", "2", "3", "4"],
      },
    ]);
    const [s] = parseSuggestions(raw, valid);
    expect(s.score).toBe(5);
    expect(s.talkingPoints).toEqual(["1", "2", "3"]);
  });

  it("floors a below-vocabulary score to the weakest real rung (3)", () => {
    const raw = JSON.stringify([{ companyId: "a", companyName: "A", score: 1 }]);
    const [s] = parseSuggestions(raw, valid);
    expect(s.score).toBe(3);
  });

  it("returns [] for non-JSON, non-array, or absent-array input", () => {
    expect(parseSuggestions("not json at all", valid)).toEqual([]);
    expect(parseSuggestions("{}", valid)).toEqual([]);
    expect(parseSuggestions('{"companyId":"a"}', valid)).toEqual([]);
  });

  it("drops entries with a non-finite score", () => {
    const raw = JSON.stringify([
      { companyId: "a", companyName: "A", score: "oops" },
    ]);
    expect(parseSuggestions(raw, valid)).toEqual([]);
  });
});

describe("pairKey", () => {
  it("is orientation-independent", () => {
    expect(pairKey("a", "b")).toBe(pairKey("b", "a"));
    expect(pairKey("a", "b")).toBe("a|b");
  });
});

describe("collaboratingPairs", () => {
  it("emits every distinct within-project company pair, orientation-independent", () => {
    const pairs = collaboratingPairs([
      { projectId: "p1", companyId: "a" },
      { projectId: "p1", companyId: "b" },
      { projectId: "p1", companyId: "c" },
      { projectId: "p2", companyId: "a" },
      { projectId: "p2", companyId: "d" },
    ]);
    expect(pairs).toEqual(
      new Set([
        pairKey("a", "b"),
        pairKey("a", "c"),
        pairKey("b", "c"),
        pairKey("a", "d"),
      ]),
    );
  });

  it("ignores off-network links (null company) and a single-company project", () => {
    const pairs = collaboratingPairs([
      { projectId: "p1", companyId: "a" },
      { projectId: "p1", companyId: null },
      { projectId: "p2", companyId: "b" },
    ]);
    expect(pairs.size).toBe(0);
  });

  it("does not pair a company with itself across two roles on one project", () => {
    const pairs = collaboratingPairs([
      { projectId: "p1", companyId: "a" },
      { projectId: "p1", companyId: "a" },
    ]);
    expect(pairs.size).toBe(0);
  });
});

describe("parseProactivePairings", () => {
  const valid = new Set(["a", "b", "c"]);
  const noExclusions = new Set<string>();

  function pairing(over: Record<string, unknown>) {
    return {
      companyAId: "a",
      companyAName: "A",
      companyBId: "b",
      companyBName: "B",
      score: 4,
      ...over,
    };
  }

  it("parses valid pairings and sorts by score desc", () => {
    const raw = JSON.stringify([
      pairing({ companyAId: "a", companyBId: "b", score: 3 }),
      pairing({ companyAId: "b", companyBId: "c", score: 5 }),
    ]);
    const out = parseProactivePairings(raw, valid, noExclusions);
    expect(out.map((p) => p.score)).toEqual([5, 3]);
  });

  it("drops pairings with a hallucinated, self, or duplicate-of-self id", () => {
    const raw = JSON.stringify([
      pairing({ companyAId: "a", companyBId: "ghost" }),
      pairing({ companyAId: "a", companyBId: "a" }),
    ]);
    expect(parseProactivePairings(raw, valid, noExclusions)).toEqual([]);
  });

  it("excludes already-made / dismissed pairs regardless of orientation", () => {
    const excluded = new Set([pairKey("a", "b")]);
    const raw = JSON.stringify([
      pairing({ companyAId: "b", companyBId: "a", score: 5 }),
      pairing({ companyAId: "a", companyBId: "c", score: 4 }),
    ]);
    const out = parseProactivePairings(raw, valid, excluded);
    expect(out.map((p) => pairKey(p.companyAId, p.companyBId))).toEqual([
      pairKey("a", "c"),
    ]);
  });

  it("de-duplicates a repeated pair, keeping the higher score", () => {
    const raw = JSON.stringify([
      pairing({ companyAId: "a", companyBId: "b", score: 3 }),
      pairing({ companyAId: "b", companyBId: "a", score: 5 }),
    ]);
    const out = parseProactivePairings(raw, valid, noExclusions);
    expect(out).toHaveLength(1);
    expect(out[0].score).toBe(5);
  });

  it("clamps score into 3..5 and trims talking points to 3", () => {
    const raw = JSON.stringify([
      pairing({ score: 9, talkingPoints: ["1", " ", "2", "3", "4"] }),
    ]);
    const [p] = parseProactivePairings(raw, valid, noExclusions);
    expect(p.score).toBe(5);
    expect(p.talkingPoints).toEqual(["1", "2", "3"]);
  });

  it("floors a below-vocabulary score to the weakest real rung (3)", () => {
    const raw = JSON.stringify([pairing({ score: 1 })]);
    const [p] = parseProactivePairings(raw, valid, noExclusions);
    expect(p.score).toBe(3);
  });

  it("carries trimmed urgencyTrigger/window, or '' when absent", () => {
    const raw = JSON.stringify([
      pairing({
        companyAId: "a",
        companyBId: "b",
        urgencyTrigger: "  closed a round  ",
        window: " site sells in 3 weeks ",
      }),
      pairing({ companyAId: "b", companyBId: "c" }),
    ]);
    const out = parseProactivePairings(raw, valid, noExclusions);
    const byKey = new Map(
      out.map((p) => [
        pairKey(p.companyAId, p.companyBId),
        { t: p.urgencyTrigger, w: p.window },
      ]),
    );
    expect(byKey.get(pairKey("a", "b"))).toEqual({
      t: "closed a round",
      w: "site sells in 3 weeks",
    });
    expect(byKey.get(pairKey("b", "c"))).toEqual({ t: "", w: "" });
  });

  it("carries a trimmed clusterNote, or '' when absent", () => {
    const raw = JSON.stringify([
      pairing({ companyAId: "a", companyBId: "b", clusterNote: "  add C  " }),
      pairing({ companyAId: "b", companyBId: "c" }),
    ]);
    const out = parseProactivePairings(raw, valid, noExclusions);
    const byKey = new Map(
      out.map((p) => [pairKey(p.companyAId, p.companyBId), p.clusterNote]),
    );
    expect(byKey.get(pairKey("a", "b"))).toBe("add C");
    expect(byKey.get(pairKey("b", "c"))).toBe("");
  });

  it("returns [] for non-JSON or non-array input", () => {
    expect(parseProactivePairings("nope", valid, noExclusions)).toEqual([]);
    expect(parseProactivePairings("{}", valid, noExclusions)).toEqual([]);
  });
});
