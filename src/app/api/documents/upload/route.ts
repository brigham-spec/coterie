import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { NextResponse } from "next/server";

import { requireOrgContext } from "@/lib/auth";

// Client-upload token endpoint for document analysis. The browser uploads the
// PDF DIRECTLY to Vercel Blob (bypassing the ~4.5MB serverless request-body
// ceiling that was rejecting real offering memos / pitch decks before the
// analyze action could run). @vercel/blob's `upload()` calls this route first to
// mint a short-lived, scoped client token, then streams the file to storage.
//
// Auth: requireOrgContext() runs here, so an unauthenticated request throws and
// no token is issued. The token is locked to application/pdf and the analyzer's
// own 20MB cap, and the object gets a random suffix so blob URLs aren't
// guessable. The file is EPHEMERAL — analyzeDocumentAction deletes it right
// after reading it. onUploadCompleted is a no-op (we persist nothing here; the
// operator reviews and applies selected fields via the analyze flow).

export const runtime = "nodejs";

const MAX_PDF_BYTES = 20 * 1024 * 1024; // 20MB, matching analyzeDocumentAction.

export async function POST(request: Request): Promise<NextResponse> {
  const body = (await request.json()) as HandleUploadBody;

  try {
    const result = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async () => {
        // Fail-closed: throws UnauthenticatedError / NoActiveOrgError when there
        // is no session, so no token is minted for anonymous callers.
        await requireOrgContext();
        return {
          allowedContentTypes: ["application/pdf"],
          maximumSizeInBytes: MAX_PDF_BYTES,
          addRandomSuffix: true,
        };
      },
      onUploadCompleted: async () => {
        // Nothing to persist — the analyze action reads then deletes the blob.
      },
    });
    return NextResponse.json(result);
  } catch (err) {
    console.error("document upload token failed", err);
    return NextResponse.json(
      { error: "Upload not authorized." },
      { status: 401 },
    );
  }
}
