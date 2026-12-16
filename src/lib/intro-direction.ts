// Canonical introduction DIRECTION vocabulary (intro plan #2). An Introduction
// records two parties; `giverParty` marks which one is the GIVER — the side
// providing the help, access, or capability — vs the taker, the side with the
// need. "a" = partyA gives, "b" = partyB gives, null = direction not captured
// (or mutual). Defined here once and reused by the log form, the ledger badge,
// the write boundary, and (later) the giver/taker scoreboard.

export type GiverParty = "a" | "b";

export type IntroDirectionOption = { value: string; label: string };

/// Options for the "Who's the giver?" control. The empty value is the
/// not-captured default; the party labels are generic because the two parties
/// are chosen elsewhere on the form (their names aren't known statically here).
export const INTRO_DIRECTIONS: readonly IntroDirectionOption[] = [
  { value: "", label: "Not specified" },
  { value: "a", label: "First party is the giver" },
  { value: "b", label: "Second party is the giver" },
];

/// Whether a value is a captured direction. Used at the write boundary to
/// coerce anything else (blank, forged, legacy) to null.
export function isGiverParty(value: string): value is GiverParty {
  return value === "a" || value === "b";
}

/// Coerce a raw form value to the stored shape: a valid "a"/"b", else null
/// (not captured). Fail-closed — never persists an out-of-vocabulary marker.
export function normalizeGiverParty(value: string): GiverParty | null {
  return isGiverParty(value) ? value : null;
}

/// Resolve a stored marker to the giver/taker pair given both party labels.
/// null marker (or anything unknown) → null, so callers render no direction.
export function giverTaker<T>(
  giverParty: string | null,
  partyA: T,
  partyB: T,
): { giver: T; taker: T } | null {
  if (giverParty === "a") return { giver: partyA, taker: partyB };
  if (giverParty === "b") return { giver: partyB, taker: partyA };
  return null;
}
