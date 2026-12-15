import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { supabaseFetch } from "./fetch";

let client: SupabaseClient | null | undefined;

/**
 * Service-role client for server routes only. Row Level Security denies the
 * anon role on every table, so this key must never reach the browser.
 */
export function supabaseAdmin(): SupabaseClient | null {
  if (client !== undefined) return client;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  // global.fetch adds a request timeout (lib/supabase/fetch.ts): supabase-js has none.
  client = url && key ? createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: supabaseFetch() } }) : null;
  return client;
}

export const DOCUMENT_BUCKET = "deal-documents";
