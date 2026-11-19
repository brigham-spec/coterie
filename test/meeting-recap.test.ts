import { describe, expect, test } from "vitest";

import { buildMeetingRecap } from "@/lib/meeting-recap";

// The stored meeting recap is built from several Fireflies summary fields with a
// fallback chain, so a meeting is never blank when Fireflies has any recap yet.

describe("buildMeetingRecap", () => {
  test("narrative + bullets are joined when both present", () => {
    expect(
      buildMeetingRecap({
        short_summary: "A narrative paragraph.",
        overview: "- point one\n- point two",
        gist: "a gist",
      }),
    ).toBe("A narrative paragraph.\n\n- point one\n- point two");
  });

  test("narrative alone when overview is empty", () => {
    expect(
      buildMeetingRecap({
        short_summary: "Just the narrative.",
        overview: "",
        gist: "a gist",
      }),
    ).toBe("Just the narrative.");
  });

  test("bullets alone when narrative is empty", () => {
    expect(
      buildMeetingRecap({
        short_summary: null,
        overview: "- only bullets",
        gist: "a gist",
      }),
    ).toBe("- only bullets");
  });

  test("gist is the last-resort fallback", () => {
    expect(
      buildMeetingRecap({
        short_summary: "   ",
        overview: null,
        gist: "one-line gist",
      }),
    ).toBe("one-line gist");
  });

  test("null when Fireflies has no recap content at all", () => {
    expect(
      buildMeetingRecap({ short_summary: "", overview: null, gist: "   " }),
    ).toBeNull();
    expect(buildMeetingRecap(null)).toBeNull();
  });

  test("whitespace is trimmed from each field", () => {
    expect(
      buildMeetingRecap({
        short_summary: "  narrative  ",
        overview: "  - b  ",
        gist: null,
      }),
    ).toBe("narrative\n\n- b");
  });
});
