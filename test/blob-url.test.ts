import { describe, it, expect } from "vitest";

import { isVercelBlobUrl } from "@/lib/blob-url";

// The analyze-document action fetches a PDF by the URL the browser posts after a
// direct-to-storage upload. isVercelBlobUrl is the SSRF guard: only https URLs on
// the Vercel Blob public host are allowed through.

describe("isVercelBlobUrl", () => {
  it("accepts an https Vercel Blob public URL", () => {
    expect(
      isVercelBlobUrl(
        "https://abc123.public.blob.vercel-storage.com/doc-xYz.pdf",
      ),
    ).toBe(true);
  });

  it("rejects non-https schemes", () => {
    expect(
      isVercelBlobUrl("http://abc123.public.blob.vercel-storage.com/doc.pdf"),
    ).toBe(false);
    expect(
      isVercelBlobUrl("file:///etc/passwd"),
    ).toBe(false);
  });

  it("rejects other hosts (internal / arbitrary / look-alike)", () => {
    expect(isVercelBlobUrl("https://localhost/doc.pdf")).toBe(false);
    expect(isVercelBlobUrl("https://169.254.169.254/latest/meta-data")).toBe(
      false,
    );
    expect(isVercelBlobUrl("https://evil.com/doc.pdf")).toBe(false);
    // Suffix look-alike that is NOT a subdomain of the blob host.
    expect(
      isVercelBlobUrl("https://public.blob.vercel-storage.com.evil.com/x"),
    ).toBe(false);
  });

  it("rejects malformed / empty input", () => {
    expect(isVercelBlobUrl("")).toBe(false);
    expect(isVercelBlobUrl("not a url")).toBe(false);
  });
});
