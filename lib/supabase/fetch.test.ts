// Request timeouts for every Supabase client: a stalled PostgREST, Auth or
// Storage call is aborted (10 s; 120 s for Storage uploads and downloads), and a
// signal the caller passes is left alone.
import { createClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STORAGE_TRANSFER_TIMEOUT_MS, SUPABASE_TIMEOUT_MS, isStorageTransfer, supabaseFetch } from "./fetch";

vi.mock("server-only", () => ({}));

const BASE = "https://project.supabase.co";

/** A fetch that never answers on its own: it settles only when its signal aborts. */
function hangingFetch() {
  const seen: { url: string; init?: RequestInit }[] = [];
  const fn = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input instanceof Request ? input.url : input), init });
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return; // would hang forever: the tests below never take this path
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  return { fn: fn as unknown as typeof fetch, seen };
}

const okFetch = () => vi.fn(async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("isStorageTransfer", () => {
  it("is true for object downloads and binary uploads only", () => {
    expect(isStorageTransfer(`${BASE}/storage/v1/object/deal-documents/lead/rent-roll.pdf`)).toBe(true);
    expect(isStorageTransfer(`${BASE}/storage/v1/object/authenticated/deal-documents/a.pdf`, { method: "GET" })).toBe(true);
    expect(isStorageTransfer(`${BASE}/storage/v1/object/deal-documents/a.pdf`, { method: "POST", body: new Blob(["%PDF"]) })).toBe(true);
    expect(isStorageTransfer(`${BASE}/storage/v1/object/deal-documents/a.pdf`, { method: "PUT", body: new Uint8Array(4) })).toBe(true);

    // Control calls: signed URLs, metadata, listing, moves and removals are JSON or metadata GETs.
    expect(isStorageTransfer(`${BASE}/storage/v1/object/sign/deal-documents/a.pdf`, { method: "POST", body: '{"expiresIn":60}' })).toBe(false);
    expect(isStorageTransfer(`${BASE}/storage/v1/object/info/deal-documents/a.pdf`, { method: "GET" })).toBe(false);
    expect(isStorageTransfer(`${BASE}/storage/v1/object/list/deal-documents`, { method: "POST", body: "{}" })).toBe(false);
    expect(isStorageTransfer(`${BASE}/storage/v1/object/move`, { method: "POST", body: "{}" })).toBe(false);
    expect(isStorageTransfer(`${BASE}/storage/v1/object/deal-documents/a.pdf`, { method: "HEAD" })).toBe(false);
    expect(isStorageTransfer(`${BASE}/storage/v1/bucket`, { method: "GET" })).toBe(false);

    // Database and Auth.
    expect(isStorageTransfer(`${BASE}/rest/v1/leads?select=id`)).toBe(false);
    expect(isStorageTransfer(`${BASE}/auth/v1/user`, { method: "GET" })).toBe(false);
  });
});

describe("supabaseFetch", () => {
  it("picks 10 s for database, Auth and Storage control calls and 120 s for uploads and downloads", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const f = supabaseFetch({ fetch: okFetch() });
    await f(`${BASE}/rest/v1/leads?select=id`, { method: "GET" });
    await f(`${BASE}/auth/v1/user`, { method: "GET" });
    await f(`${BASE}/storage/v1/object/sign/deal-documents/a.pdf`, { method: "POST", body: "{}" });
    await f(`${BASE}/storage/v1/object/deal-documents/a.pdf`, { method: "GET" });
    await f(`${BASE}/storage/v1/object/deal-documents/a.pdf`, { method: "POST", body: new Blob(["x"]) });
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([SUPABASE_TIMEOUT_MS, SUPABASE_TIMEOUT_MS, SUPABASE_TIMEOUT_MS, STORAGE_TRANSFER_TIMEOUT_MS, STORAGE_TRANSFER_TIMEOUT_MS]);
    expect(SUPABASE_TIMEOUT_MS).toBe(10_000);
    expect(STORAGE_TRANSFER_TIMEOUT_MS).toBe(120_000);
  });

  it("aborts a request that stalls", async () => {
    const { fn } = hangingFetch();
    const started = Date.now();
    await expect(supabaseFetch({ fetch: fn, timeoutMs: 30 })(`${BASE}/rest/v1/leads`, { method: "GET" })).rejects.toMatchObject({ name: "AbortError", message: "Supabase request timed out after 30 ms" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("passes other failures through unchanged", async () => {
    const reset = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    const failing = vi.fn(async () => {
      throw reset;
    }) as unknown as typeof fetch;
    await expect(supabaseFetch({ fetch: failing })(`${BASE}/rest/v1/leads`)).rejects.toBe(reset);
  });

  it("keeps a signal the caller passes instead of adding its own", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const { fn, seen } = hangingFetch();
    const controller = new AbortController();
    const pending = supabaseFetch({ fetch: fn, timeoutMs: 30 })(`${BASE}/rest/v1/leads`, { method: "GET", signal: controller.signal });
    expect(seen[0]!.init!.signal).toBe(controller.signal);
    expect(timeout).not.toHaveBeenCalled();
    // Not aborted at 30 ms: only the caller decides.
    await new Promise((r) => setTimeout(r, 60));
    controller.abort(new Error("caller gave up"));
    await expect(pending).rejects.toThrow("caller gave up");
  });

  it("honours both a Request's own signal and the timeout", async () => {
    const { fn, seen } = hangingFetch();
    const controller = new AbortController();
    const pending = supabaseFetch({ fetch: fn, timeoutMs: 5_000 })(new Request(`${BASE}/rest/v1/leads`, { signal: controller.signal }));
    controller.abort(new Error("request aborted"));
    await expect(pending).rejects.toThrow("request aborted");
    expect(seen[0]!.init!.signal).not.toBe(controller.signal);
  });

  it("uses the global fetch at call time by default", async () => {
    const stub = okFetch();
    vi.stubGlobal("fetch", stub);
    await supabaseFetch()(`${BASE}/rest/v1/leads`);
    expect(stub).toHaveBeenCalledTimes(1);
  });
});

describe("through supabase-js", () => {
  it("turns a stalled query into one error after the timeout, not a hang or a string of retries", async () => {
    const { fn, seen } = hangingFetch();
    const client = createClient(BASE, "service-key", { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: supabaseFetch({ fetch: fn, timeoutMs: 30 }) } });
    const started = Date.now();
    const { data, error } = await client.from("leads").select("id");
    expect(data).toBeNull();
    expect(error?.message).toContain("Supabase request timed out after 30 ms");
    // postgrest-js would otherwise retry the GET three times, 1, 2 and 4 s apart.
    expect(seen).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(900);
  });

  it("passes .abortSignal() through to the request", async () => {
    const { fn, seen } = hangingFetch();
    const client = createClient(BASE, "service-key", { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: supabaseFetch({ fetch: fn, timeoutMs: 30 }) } });
    const controller = new AbortController();
    // The builder is lazy: .then() sends the request.
    const pending = client
      .from("leads")
      .select("id")
      .abortSignal(controller.signal)
      .then((r) => r);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]!.init!.signal).toBe(controller.signal);
    // Still waiting well past the 30 ms timeout: only the caller's signal ends it.
    await new Promise((r) => setTimeout(r, 80));
    controller.abort();
    expect((await pending).error).not.toBeNull();
    expect(seen).toHaveLength(1);
  });

  it("gives Storage downloads and uploads the long timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetchImpl = vi.fn(async () => new Response(new Blob(["%PDF"]), { status: 200 })) as unknown as typeof fetch;
    const client = createClient(BASE, "service-key", { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: supabaseFetch({ fetch: fetchImpl }) } });
    await client.storage.from("deal-documents").download("lead/rent-roll.pdf");
    await client.storage.from("deal-documents").upload("lead/new.pdf", new Uint8Array([37, 80, 68, 70]), { contentType: "application/pdf" });
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([STORAGE_TRANSFER_TIMEOUT_MS, STORAGE_TRANSFER_TIMEOUT_MS]);
  });
});

describe("the app's Supabase clients", () => {
  const timeoutFor = async (run: () => Promise<unknown>) => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })));
    await run();
    return timeout.mock.calls.map(([ms]) => ms);
  };

  it("supabaseAdmin() times out its requests", async () => {
    vi.resetModules();
    vi.stubEnv("SUPABASE_URL", BASE);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
    const { supabaseAdmin } = await import("./server");
    expect(await timeoutFor(() => Promise.resolve(supabaseAdmin()!.from("leads").select("id")))).toEqual([SUPABASE_TIMEOUT_MS]);
  });

  it("the signed-in staff client and the Auth provider time out their requests", async () => {
    vi.resetModules();
    vi.stubEnv("AUTH_PROVIDER", "supabase");
    vi.stubEnv("SUPABASE_URL", BASE);
    vi.stubEnv("SUPABASE_ANON_KEY", "anon-key");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
    const { authServices } = await import("@/lib/auth/server");
    const services = authServices()!;
    expect(services.mode).toBe("supabase");
    expect(await timeoutFor(() => Promise.resolve(services.userClient("user-token")!.from("deals").select("id")))).toEqual([SUPABASE_TIMEOUT_MS]);
    expect(await timeoutFor(() => services.provider.getSession({ accessToken: "a.b.c", refreshToken: "r", expiresAt: Math.floor(Date.now() / 1000) + 3_600 }))).toContain(SUPABASE_TIMEOUT_MS);
  });
});
