"use client";

import { startTransition, useActionState, useRef, useState } from "react";
import { upload } from "@vercel/blob/client";

import { Button } from "@/components/ui";
import { CollapsibleCard } from "@/components/collapsible-card";

import {
  analyzeDocumentAction,
  applyDocumentIntel,
  type AnalyzeDocumentState,
  type ApplyDocumentIntelState,
} from "./actions";

// Client shell for analyze-document (gap-audit cluster E). Two steps, two server
// actions: the PDF is uploaded DIRECTLY to Vercel Blob (via /api/documents/upload
// — this bypasses the ~4.5MB serverless request-body limit that was rejecting
// real decks), then Analyze posts only the blob URL to the server action (the AI
// seam — the bytes are fetched + read as a document block, key never crosses to
// the browser; the blob is deleted after) → review a checklist of extracted
// fields and apply only what's checked. The analysis is ephemeral; nothing is
// written until Apply.

const analyzeInitial: AnalyzeDocumentState = { status: "idle" };
const applyInitial: ApplyDocumentIntelState = { status: "idle" };

// The writable fields, in review order. `notesAppend` is appended, not overwritten.
const FIELDS = [
  { key: "lookingFor", label: "Looking for" },
  { key: "canOffer", label: "Can offer" },
  { key: "counties", label: "Counties / geography" },
  { key: "dealSize", label: "Deal size" },
  { key: "agencyContacts", label: "Agency contacts" },
  { key: "notesAppend", label: "Append to notes" },
] as const;

type FieldKey = (typeof FIELDS)[number]["key"];

export function AnalyzeDocument({ companyId }: { companyId: string }) {
  const [analyzeState, analyzeAction, analyzing] = useActionState(
    analyzeDocumentAction,
    analyzeInitial,
  );
  const [applyState, applyAction, applying] = useActionState(
    applyDocumentIntel,
    applyInitial,
  );
  const [dropped, setDropped] = useState<Partial<Record<FieldKey, boolean>>>({});
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const busy = uploading || analyzing;

  // Upload the chosen PDF straight to Vercel Blob, then hand the server action
  // only the blob URL (the big bytes never pass through the serverless request
  // body). On any upload failure we surface a plain message and stay on step 1.
  async function handleAnalyze(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setUploadError(null);
    const file = fileRef.current?.files?.[0];
    if (!file) {
      setUploadError("Choose a PDF to analyze.");
      return;
    }
    setUploading(true);
    try {
      const blob = await upload(file.name, file, {
        access: "public",
        handleUploadUrl: "/api/documents/upload",
      });
      const fd = new FormData();
      fd.set("companyId", companyId);
      fd.set("blobUrl", blob.url);
      fd.set("fileName", file.name);
      startTransition(() => analyzeAction(fd));
    } catch {
      setUploadError("Upload failed. Try again.");
    } finally {
      setUploading(false);
    }
  }

  const review =
    analyzeState.status === "ok" && applyState.status !== "applied"
      ? analyzeState
      : null;

  // Only the checked (non-dropped) non-empty fields are posted to the apply action.
  const selection = review
    ? FIELDS.reduce<Record<string, string>>((acc, f) => {
        const value = review.intel[f.key];
        if (value && !dropped[f.key]) acc[f.key] = value;
        return acc;
      }, {})
    : {};
  const selectedCount = Object.keys(selection).length;

  return (
    <CollapsibleCard id="company-analyze-document" title="Analyze a document">
      <div className="px-4 py-4">
        {review ? null : (
          <>
            <p className="mb-3 text-xs text-ink-3">
              Upload an offering memo, pitch deck, or investment summary. Claude
              reads it and proposes profile updates — review before anything is
              saved.
            </p>
            <form onSubmit={handleAnalyze} className="flex flex-wrap items-center gap-3">
              <input
                ref={fileRef}
                type="file"
                name="document"
                accept="application/pdf"
                required
                className="text-xs text-ink-2 file:mr-3 file:rounded-sm file:border file:border-line-2 file:bg-surface file:px-3 file:py-1.5 file:text-xs file:text-ink hover:file:border-gold-line"
              />
              <Button type="submit" variant="gold" disabled={busy}>
                {uploading ? "Uploading…" : analyzing ? "Reading…" : "Analyze document"}
              </Button>
            </form>
          </>
        )}

        {uploadError ? (
          <p className="mt-3 text-xs text-red-ink">{uploadError}</p>
        ) : analyzeState.status === "error" ? (
          <p className="mt-3 text-xs text-red-ink">{analyzeState.message}</p>
        ) : applyState.status === "applied" ? (
          <p className="text-xs text-ink-2">
            Document saved.
            {applyState.count > 0
              ? ` Applied ${applyState.count} field${applyState.count === 1 ? "" : "s"} to this profile.`
              : ""}
          </p>
        ) : null}

        {review ? (
          <form action={applyAction}>
            <input type="hidden" name="companyId" value={companyId} />
            <input type="hidden" name="fileName" value={review.fileName} />
            <input type="hidden" name="docSummary" value={review.intel.docSummary} />
            <input type="hidden" name="intel" value={JSON.stringify(selection)} />

            <p className="mb-3 text-[11px] text-ink-3">
              From <span className="text-ink-2">{review.fileName}</span>
            </p>
            {review.intel.docSummary ? (
              <p className="mb-3 text-[11.5px] leading-relaxed text-ink-2 italic">
                {review.intel.docSummary}
              </p>
            ) : null}

            <div className="space-y-2">
              {FIELDS.map((f) => {
                const value = review.intel[f.key];
                if (!value) return null;
                const checked = !dropped[f.key];
                return (
                  <label
                    key={f.key}
                    className="flex cursor-pointer gap-2 text-[11.5px] leading-relaxed text-ink-2"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setDropped((d) => ({ ...d, [f.key]: checked }))
                      }
                      className="mt-0.5 shrink-0"
                    />
                    <span>
                      <span className="text-[9px] font-medium tracking-[0.08em] text-ink-3 uppercase">
                        {f.label}
                      </span>
                      <br />
                      {value}
                    </span>
                  </label>
                );
              })}
            </div>

            <div className="mt-3 flex justify-end">
              <Button type="submit" variant="primary" disabled={applying}>
                {applying
                  ? "Saving…"
                  : selectedCount === 0
                    ? "Save document"
                    : `Save document + ${selectedCount} field${selectedCount === 1 ? "" : "s"}`}
              </Button>
            </div>
          </form>
        ) : null}
      </div>
    </CollapsibleCard>
  );
}
