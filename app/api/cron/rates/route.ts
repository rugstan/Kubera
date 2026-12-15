import { revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { fetchMarketSnapshot, sameSnapshot, type StoredSnapshot } from "@/lib/rates";
import { safeEqual } from "@/lib/security";
import { supabaseAdmin } from "@/lib/supabase/server";

// Runs every 15 minutes (ops/vps/cron.d-corin; daily on Vercel, vercel.json)
// with `Authorization: Bearer $CRON_SECRET`.
//
// FRED publishes once per business day, so most runs find nothing new. The job
// reads FRED directly (not the cached snapshot the pages use), compares it with
// the last stored snapshot, and only on a change stores a rate_snapshots row
// and marks the "rates" cache tag stale. The pages then pick up new figures
// within one run of FRED publishing; between changes they stay cached, and the
// "rates" cacheLife profile (next.config.ts, an hour) is the fallback if this
// job stops running.
//
// "max" marks the rates entry stale rather than expiring it: the next visit to
// a page with the rate ticker is answered from the cached static page while it
// regenerates in the background. `{ expire: 0 }` made that visit wait for a
// render, and on the [slug] routes it was answered from the generic fallback
// shell plus a per-request resume (`Cache-Control: private, no-store`, about
// 60% more HTML) on most crawler visits.
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || !safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const fresh = await fetchMarketSnapshot();
  // A snapshot with fallback figures (FRED unreachable or a series missing) is
  // never stored and never replaces the live figures the pages are showing.
  if (!fresh.live) return NextResponse.json({ ok: true, asOf: fresh.asOf, live: false, changed: false });

  const db = supabaseAdmin();
  // Without a database there is nothing to compare with: refresh as before.
  let changed = true;
  if (db) {
    const { data, error } = await db.from("rate_snapshots").select("as_of, live, benchmarks").order("captured_at", { ascending: false }).order("id", { ascending: false }).limit(1).maybeSingle();
    // A failed lookup counts as a change: refreshing needlessly is harmless, missing new rates is not.
    if (error) console.error("rate snapshot lookup failed", error.message);
    else if (data) changed = !sameSnapshot(data as StoredSnapshot, fresh);
  }

  if (changed) {
    if (db) {
      const { error } = await db.from("rate_snapshots").insert({ as_of: fresh.asOf, live: fresh.live, benchmarks: fresh.benchmarks });
      if (error) console.error("rate snapshot insert failed", error.message);
    }
    revalidateTag("rates", "max");
  }
  return NextResponse.json({ ok: true, asOf: fresh.asOf, live: fresh.live, changed });
}
