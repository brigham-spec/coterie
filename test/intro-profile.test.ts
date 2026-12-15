import { describe, it, expect } from "vitest";

import {
  asksMapFromRows,
  ASK_TEXT_MAX,
  MAX_ASKS_PER_COMPANY,
  toIntroProfile,
  type CompanyWithProfile,
} from "@/lib/intro-profile";

// Guards that the company's SECONDARY profile (synthesized from affiliations +
// documents) flows through toIntroProfile into the IntroCompanyProfile the engine
// reasons over — so the engine can weight it below the primary signal.

function company(over: Partial<CompanyWithProfile>): CompanyWithProfile {
  return {
    id: "c1",
    name: "Acme Mills",
    status: "member",
    industry: "Manufacturing",
    tier: null,
    lookingFor: "Capital",
    canOffer: "Precision machining",
    secondaryIndustry: null,
    secondaryCanOffer: null,
    secondaryLookingFor: null,
    networkTags: [],
    counties: [],
    contacts: [],
    projectLinks: [],
    ...over,
  };
}

describe("toIntroProfile", () => {
  it("passes the secondary triplet through to the intro profile", () => {
    const p = toIntroProfile(
      company({
        secondaryIndustry: "Logistics",
        secondaryCanOffer: "Fleet capacity",
        secondaryLookingFor: "Cold-storage partners",
      }),
    );
    expect(p.secondaryIndustry).toBe("Logistics");
    expect(p.secondaryCanOffer).toBe("Fleet capacity");
    expect(p.secondaryLookingFor).toBe("Cold-storage partners");
    // Primary signal is unchanged alongside it.
    expect(p.lookingFor).toBe("Capital");
    expect(p.canOffer).toBe("Precision machining");
  });

  it("keeps a missing secondary profile null (not surfaced)", () => {
    const p = toIntroProfile(company({}));
    expect(p.secondaryIndustry).toBeNull();
    expect(p.secondaryCanOffer).toBeNull();
    expect(p.secondaryLookingFor).toBeNull();
  });

  it("defaults openAsks to [] and threads a supplied list through", () => {
    expect(toIntroProfile(company({})).openAsks).toEqual([]);
    expect(
      toIntroProfile(company({}), ["Needs an Architect of Record"]).openAsks,
    ).toEqual(["Needs an Architect of Record"]);
  });
});

// asksMapFromRows (improvement #1) groups open action-item asks by the company
// each concerns, so both scans can fold a company's live commitments into its
// profile. Pure, so pinned directly here.
describe("asksMapFromRows", () => {
  it("attributes to the explicit companyId, else the owning contact's company", () => {
    const map = asksMapFromRows([
      { text: "Send the IDA draft", companyId: "c1", ownerContact: null },
      {
        text: "Introduce the CFO",
        companyId: null,
        ownerContact: { companyId: "c2" },
      },
    ]);
    expect(map.get("c1")).toEqual(["Send the IDA draft"]);
    expect(map.get("c2")).toEqual(["Introduce the CFO"]);
  });

  it("drops rows that resolve to no company and empty/blank text", () => {
    const map = asksMapFromRows([
      { text: "Orphan ask", companyId: null, ownerContact: null },
      { text: "   ", companyId: "c1", ownerContact: null },
      {
        text: "No company either",
        companyId: null,
        ownerContact: { companyId: null },
      },
    ]);
    expect(map.size).toBe(0);
  });

  it("trims text, bounds its length, and caps asks per company", () => {
    const long = "x".repeat(ASK_TEXT_MAX + 50);
    const rows = [
      { text: "  padded  ", companyId: "c1", ownerContact: null },
      { text: long, companyId: "c1", ownerContact: null },
    ];
    for (let i = 0; i < MAX_ASKS_PER_COMPANY + 3; i++)
      rows.push({ text: `extra ${i}`, companyId: "c1", ownerContact: null });
    const got = asksMapFromRows(rows).get("c1")!;
    expect(got[0]).toBe("padded");
    expect(got[1]).toHaveLength(ASK_TEXT_MAX);
    expect(got.length).toBe(MAX_ASKS_PER_COMPANY);
  });
});
