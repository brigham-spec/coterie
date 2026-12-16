// SSRF guard for Vercel Blob URLs. The analyze-document action fetches a PDF by
// URL that the browser posts after a direct-to-storage upload, so the URL must be
// validated before we fetch it — otherwise a forged payload could point the
// server at an internal/arbitrary host. Vercel Blob serves public objects from
// "<storeId>.public.blob.vercel-storage.com" over https; we accept only that.
// Pure and side-effect-free so it can be unit-tested without a request.

const BLOB_HOST_SUFFIX = ".public.blob.vercel-storage.com";

export function isVercelBlobUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.hostname.endsWith(BLOB_HOST_SUFFIX);
}
