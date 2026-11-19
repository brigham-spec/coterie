// Builds the meeting recap we store (Meeting.summary) from Fireflies' several
// summary fields. Fireflies generates its summary asynchronously, so a meeting
// synced right after it ends can arrive with some fields still blank — hence the
// fallback chain, so a meeting is never shown as "No summary" when Fireflies has
// ANY recap content yet.
//
// The founder chose "narrative + bullets": the short_summary paragraph followed
// by the overview bullets, which reads well and stays skimmable. If only one of
// those is present we use it alone; if neither, the one-line gist; else null
// (truly nothing — the card then shows "No summary" until the next re-sync).

export type FirefliesSummaryFields = {
  overview: string | null;
  short_summary: string | null;
  gist: string | null;
};

export function buildMeetingRecap(
  summary: FirefliesSummaryFields | null,
): string | null {
  if (summary == null) return null;
  const narrative = (summary.short_summary ?? "").trim();
  const bullets = (summary.overview ?? "").trim();
  if (narrative !== "" && bullets !== "") return `${narrative}\n\n${bullets}`;
  const gist = (summary.gist ?? "").trim();
  return narrative || bullets || gist || null;
}
