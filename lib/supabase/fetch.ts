// Request timeouts for the Supabase clients. supabase-js sets none of its own,
// so a stalled PostgREST, Auth or Storage connection used to hold the request
// (and a slot on the single Node process) until nginx gave up at 120 s. Every
// other outbound call in the app already has an AbortSignal.timeout.
//
// Passed as `global.fetch` to createClient, so PostgREST, Auth and Storage
// calls all go through it. A signal the caller passes (for example through
// PostgREST's .abortSignal() or Storage's fetch parameters) is kept as is.

/** Database, Auth and Storage control calls (sign, info, list, move, remove). */
export const SUPABASE_TIMEOUT_MS = 10_000;

/**
 * Storage uploads and downloads move file bytes: up to 50 MB (the deal-documents
 * bucket limit, lib/checklists/uploads.ts) is read back for scanning and
 * extraction, and mail attachments and generated PDFs are uploaded.
 */
export const STORAGE_TRANSFER_TIMEOUT_MS = 120_000;

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/**
 * True for a Storage request that moves an object's bytes: a GET of an object
 * (download) or a request with a binary body (upload). Storage-js sends its
 * control calls (sign, list, move, remove) as JSON strings, and `info` is a GET
 * of metadata.
 */
export function isStorageTransfer(input: RequestInfo | URL, init?: RequestInit): boolean {
  const path = new URL(urlOf(input), "http://localhost").pathname;
  if (!path.includes("/storage/v1/")) return false;
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method === "GET") return /\/storage\/v1\/(?:object|render)\//.test(path) && !/\/storage\/v1\/object\/info\//.test(path);
  const body = init?.body ?? (input instanceof Request ? input.body : null);
  return body !== null && body !== undefined && typeof body !== "string";
}

export type SupabaseFetchOptions = {
  /** The fetch to wrap; defaults to the global fetch, looked up at call time. */
  fetch?: typeof fetch;
  timeoutMs?: number;
  transferTimeoutMs?: number;
};

/** A fetch for createClient's `global.fetch` that aborts a request that takes too long. */
export function supabaseFetch(opts: SupabaseFetchOptions = {}): typeof fetch {
  const timeoutMs = opts.timeoutMs ?? SUPABASE_TIMEOUT_MS;
  const transferTimeoutMs = opts.transferTimeoutMs ?? STORAGE_TRANSFER_TIMEOUT_MS;
  return (input, init) => {
    const base = opts.fetch ?? globalThis.fetch;
    // The caller's own signal wins: it already decides when to give up.
    if (init?.signal) return base(input, init);
    const ms = isStorageTransfer(input, init) ? transferTimeoutMs : timeoutMs;
    const timeout = AbortSignal.timeout(ms);
    // A Request carries a signal of its own; honour both.
    const signal = input instanceof Request ? AbortSignal.any([input.signal, timeout]) : timeout;
    return base(input, { ...init, signal }).catch((err: unknown) => {
      // postgrest-js retries a failed GET three more times (1, 2 and 4 s apart)
      // unless the failure is an abort, and it only recognises a timeout on the
      // caller's own signal. A timeout here is final, so report it as an abort:
      // a stalled read then fails after `ms`, not after about four times that.
      if (timeout.aborted) throw new DOMException(`Supabase request timed out after ${ms} ms`, "AbortError");
      throw err;
    });
  };
}
