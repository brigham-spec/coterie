import { describe, it, expect } from "vitest";

import {
  DISMISS_REVISIT_DAYS,
  INTRO_DISMISS_REASONS,
  isDismissalActive,
  isIntroDismissReason,
} from "@/lib/intro-dismissal";

// Unit test for the intro-dismissal vocabulary. Pure logic, no DB. Guards the
// reason set the dashboard disposition picker and the dismissIntro write-boundary
// both speak through.

const DAY_MS = 86_400_000;

describe("intro-dismissal vocabulary", () => {
  it("defines the four disposition reasons in order", () => {
    expect(INTRO_DISMISS_REASONS.map((r) => r.value)).toEqual([
      "not_relevant",
      "competitor",
      "wrong_timing",
      "other",
    ]);
    expect(INTRO_DISMISS_REASONS.map((r) => r.label)).toEqual([
      "Not relevant",
      "Competitor",
      "Wrong timing",
      "Other",
    ]);
  });

  it("validates reason membership for the write boundary", () => {
    expect(isIntroDismissReason("not_relevant")).toBe(true);
    expect(isIntroDismissReason("competitor")).toBe(true);
    expect(isIntroDismissReason("wrong_timing")).toBe(true);
    expect(isIntroDismissReason("other")).toBe(true);
    expect(isIntroDismissReason("already_connected")).toBe(false);
    expect(isIntroDismissReason("mystery")).toBe(false);
    expect(isIntroDismissReason("")).toBe(false);
  });
});

// Reason-aware expiry (improvement #5). isDismissalActive is the single gate the
// four exclusion sites consult, so the revisit-window math and the permanent-vs-
// temporary reason split are pinned here.
describe("isDismissalActive", () => {
  const now = new Date("2026-06-01T00:00:00Z");

  it("keeps non-timing reasons permanent regardless of age", () => {
    const ancient = new Date(now.getTime() - 10 * 365 * DAY_MS);
    for (const r of ["not_relevant", "competitor", "other"])
      expect(isDismissalActive(r, ancient, now)).toBe(true);
  });

  it("keeps a fresh wrong_timing dismissal active inside the window", () => {
    const recent = new Date(now.getTime() - (DISMISS_REVISIT_DAYS - 1) * DAY_MS);
    expect(isDismissalActive("wrong_timing", recent, now)).toBe(true);
  });

  it("lapses a wrong_timing dismissal past the revisit window", () => {
    const old = new Date(now.getTime() - (DISMISS_REVISIT_DAYS + 1) * DAY_MS);
    expect(isDismissalActive("wrong_timing", old, now)).toBe(false);
  });

  it("treats the exact window boundary as lapsed (strict <)", () => {
    const edge = new Date(now.getTime() - DISMISS_REVISIT_DAYS * DAY_MS);
    expect(isDismissalActive("wrong_timing", edge, now)).toBe(false);
  });

  it("fails closed on a missing timestamp (stays active)", () => {
    expect(isDismissalActive("wrong_timing", null, now)).toBe(true);
  });
});
