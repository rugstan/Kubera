// Helpers for reading many rows by id through PostgREST without hitting its
// limits. Pure (no server-only import) so tests use them directly.
//
// - `.in("col", ids)` puts every id in the request URL: 1,000 UUIDs is about
//   37 KB of query string, past what the API gateway accepts. Send ids in
//   chunks of IN_CHUNK_SIZE (about 3.7 KB of UUIDs per request), the way
//   lib/mail/store.ts `knownIds` does.
// - PostgREST caps every response at the project's max-rows setting (1,000 by
//   default), so a read that can return more rows than that must page.

/** Ids per `.in()` request. */
export const IN_CHUNK_SIZE = 100;

/** Rows per page for `selectAllPages`; at or under PostgREST's default max-rows. */
export const PAGE_SIZE = 1_000;

/** Splits a list into consecutive chunks of at most `size` items. */
export function chunk<T>(items: readonly T[], size: number = IN_CHUNK_SIZE): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new RangeError(`chunk size must be a positive integer, got ${size}`);
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

type PageResult = { data: unknown; error: { message: string } | null };

/**
 * Reads every page of a query built by `page(from, to)` (which must order by a
 * unique key so pages do not overlap). Each page starts after the rows the last
 * one returned, so a server-side row cap smaller than `pageSize` cannot skip rows.
 */
export async function selectAllPages<T>(what: string, page: (from: number, to: number) => PromiseLike<PageResult>, pageSize: number = PAGE_SIZE): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; ) {
    const { data, error } = await page(from, from + pageSize - 1);
    if (error) throw new Error(`${what} failed: ${error.message}`);
    const rows = (data ?? []) as T[];
    if (rows.length === 0) return out;
    out.push(...rows);
    from += rows.length;
  }
}
