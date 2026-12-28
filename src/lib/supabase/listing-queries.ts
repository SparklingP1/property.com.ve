/**
 * Cached, lean listing queries for public pages (server only).
 *
 * Every function is wrapped in `unstable_cache`, so a page view only reaches
 * Supabase when the cached entry is older than its revalidate window. The
 * scraper runs daily, so 6 hours keeps pages fresh enough while cutting the
 * per-visit queries that starved the Micro instance in July 2026.
 *
 * Only the anon key is used. Expired rows become readable to it through the
 * RLS policy in migration 024; before that they are simply not found (404).
 * Sale-stock filters (active, sale, not a duplicate) live in ./sale-stock.
 *
 * Errors THROW (never return null/[]): unstable_cache does not store a thrown
 * call, so a short Supabase outage gives a few 500s instead of hours of cached
 * 404s or empty pages. Pages let the error propagate (Next answers 500).
 */
import 'server-only';
import { unstable_cache } from 'next/cache';
import { createServiceClient } from './server';
import { hasDuplicateOfColumn, saleStock } from './sale-stock';
import {
  CARD_COLUMNS,
  LISTING_PAGE_COLUMNS,
  isSafeSlug,
  toPublicListing,
  type PublicListing,
} from '@/lib/listing-public';
import type { Listing } from '@/types/listing';
import { slugify } from '@/lib/slug';

/** 6 hours. Type × town pages, hubs, grids and listing pages. */
export const LISTINGS_REVALIDATE_SECONDS = 21600;

export const LISTINGS_CACHE_TAG = 'listings';

/** Prices outside this range are treated as errors for the median. */
const MEDIAN_MIN_PRICE = 1000;
const MEDIAN_MAX_PRICE = 20_000_000;

export interface LocationFilters {
  /** One name, or every stored spelling of one place (matched case-insensitively). */
  city?: string | string[] | null;
  state?: string | string[] | null;
  property_type?: string | null;
  bedrooms?: number | string | null;
  transaction_type?: 'sale' | 'rent';
  /** Set internally from hasDuplicateOfColumn(); part of the cache key. */
  exclude_duplicates?: boolean;
}

type Client = ReturnType<typeof createServiceClient>;

/** Throw a Supabase/PostgREST error so it is never cached as "no data". */
export function raise(where: string, error: { message: string; code?: string } | null): void {
  if (error) {
    throw new Error(`listing-queries ${where}: ${error.code ?? ''} ${error.message}`);
  }
}

// Supabase query builders are awkward to type generically; keep it local.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function applyFilters<Q extends { eq: any; ilike: any; is: any }>(query: Q, filters: LocationFilters): Q {
  let q = saleStock(query, {
    excludeDuplicates: !!filters.exclude_duplicates,
    transactionType: filters.transaction_type || 'sale',
  });
  q = nameFilter(q, 'city', filters.city);
  q = nameFilter(q, 'state', filters.state);
  if (filters.property_type) q = q.eq('property_type', filters.property_type);
  if (filters.bedrooms) q = q.eq('bedrooms', Number(filters.bedrooms));
  return q;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function nameFilter<Q extends { ilike: any; or?: any }>(q: Q, column: 'city' | 'state', value: string | string[] | null | undefined): Q {
  const names = (Array.isArray(value) ? value : value ? [value] : []).filter(Boolean);
  if (names.length === 0) return q;
  if (names.length === 1) return q.ilike(column, names[0]);
  // Several spellings of one place ("Lechería", "Lecheria"): any of them.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (q as any).or(names.map((n) => `${column}.ilike."${n}"`).join(','));
}

const nameKey = (value: string | string[] | null | undefined) =>
  (Array.isArray(value) ? [...value].sort() : value ? [value] : []).join('|').toLowerCase();

function filterKey(filters: LocationFilters): string {
  return JSON.stringify([
    filters.transaction_type || '',
    nameKey(filters.city),
    nameKey(filters.state),
    filters.property_type || '',
    filters.bedrooms ? String(filters.bedrooms) : '',
    filters.exclude_duplicates ? 'nodup' : '',
  ]);
}

async function exactCount(client: Client, filters: LocationFilters, priced = false): Promise<number> {
  let query = applyFilters(client.from('listings').select('id', { count: 'exact', head: true }), filters);
  if (priced) {
    query = query.eq('currency', 'USD').gte('price', MEDIAN_MIN_PRICE).lte('price', MEDIAN_MAX_PRICE);
  }
  const { count, error } = await query;
  raise('count', error);
  return count ?? 0;
}

/** Exact median USD price with two small queries (a count, then one row at the middle offset). */
async function medianPrice(client: Client, filters: LocationFilters): Promise<{ median: number | null; sample: number }> {
  const sample = await exactCount(client, filters, true);
  if (!sample) return { median: null, sample: sample ?? 0 };
  const mid = Math.floor((sample - 1) / 2);
  const take = sample % 2 === 0 ? 2 : 1;
  const { data, error } = await applyFilters(client.from('listings').select('price'), filters)
    .eq('currency', 'USD')
    .gte('price', MEDIAN_MIN_PRICE)
    .lte('price', MEDIAN_MAX_PRICE)
    .order('price', { ascending: true })
    .range(mid, mid + take - 1);
  raise('median', error);
  if (!data || data.length === 0) return { median: null, sample };
  const prices = data.map((row) => Number(row.price));
  return { median: prices.reduce((a, b) => a + b, 0) / prices.length, sample };
}

export interface LocationStats {
  /** Exact number of active listings matching the filters (null if the count failed). */
  total: number | null;
  medianPrice: number | null;
  medianSample: number;
  /** Counts per property type, from a lean sample of up to 1,000 rows. */
  propertyTypes: Record<string, number>;
  bedroomOptions: number[];
  neighborhoods: string[];
  cities: string[];
}

/**
 * Stats for a type × town page or a hub: exact count, median price and facet
 * values. Lean selects only; no full rows.
 */
export async function getLocationStats(input: LocationFilters): Promise<LocationStats> {
  const filters = { ...input, exclude_duplicates: await hasDuplicateOfColumn() };
  return unstable_cache(
    async (): Promise<LocationStats> => {
      const client = createServiceClient();
      const [total, median, facets] = await Promise.all([
        exactCount(client, filters),
        medianPrice(client, filters),
        applyFilters(client.from('listings').select('property_type, bedrooms, neighborhood, city'), filters)
          .order('last_seen_at', { ascending: false })
          .limit(1000),
      ]);

      const propertyTypes: Record<string, number> = {};
      const bedrooms = new Set<number>();
      const neighborhoods = new Map<string, number>();
      const cities = new Map<string, number>();
      raise('facets', facets.error);
      for (const row of facets.data || []) {
        if (row.property_type) propertyTypes[row.property_type] = (propertyTypes[row.property_type] || 0) + 1;
        if (row.bedrooms) bedrooms.add(row.bedrooms);
        if (row.neighborhood) neighborhoods.set(row.neighborhood, (neighborhoods.get(row.neighborhood) || 0) + 1);
        if (row.city) cities.set(row.city, (cities.get(row.city) || 0) + 1);
      }
      const byCount = (m: Map<string, number>) =>
        [...m.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);

      return {
        total,
        medianPrice: median.median,
        medianSample: median.sample,
        propertyTypes,
        bedroomOptions: [...bedrooms].sort((a, b) => a - b),
        neighborhoods: byCount(neighborhoods),
        cities: byCount(cities),
      };
    },
    ['location-stats-v1', filterKey(filters)],
    { revalidate: LISTINGS_REVALIDATE_SECONDS, tags: [LISTINGS_CACHE_TAG] }
  )();
}

/** Newest active listings for a grid, card columns only. */
export async function getLocationListings(input: LocationFilters, limit = 50): Promise<Listing[]> {
  const filters = { ...input, exclude_duplicates: await hasDuplicateOfColumn() };
  return unstable_cache(
    async () => {
      const client = createServiceClient();
      const { data, error } = await applyFilters(client.from('listings').select(CARD_COLUMNS), filters)
        .order('last_seen_at', { ascending: false })
        .limit(limit);
      raise('grid', error);
      return (data as unknown as Listing[]) || [];
    },
    ['location-listings-v1', filterKey(filters), String(limit)],
    { revalidate: LISTINGS_REVALIDATE_SECONDS, tags: [LISTINGS_CACHE_TAG] }
  )();
}

/**
 * Up to `limit` active listings like this one: same town and type first, then
 * the same state and type to fill the grid.
 */
export async function getSimilarActiveListings(params: {
  excludeId: string;
  city?: string | null;
  state?: string | null;
  propertyType?: string | null;
  transactionType?: 'sale' | 'rent' | null;
  limit?: number;
}): Promise<Listing[]> {
  const limit = params.limit ?? 6;
  const excludeDuplicates = await hasDuplicateOfColumn();
  return unstable_cache(
    async () => {
      const client = createServiceClient();
      const base = {
        property_type: params.propertyType || null,
        transaction_type: params.transactionType || 'sale',
        exclude_duplicates: excludeDuplicates,
      } as LocationFilters;

      const results: Listing[] = [];
      const seen = new Set<string>([params.excludeId]);
      const passes: LocationFilters[] = [];
      if (params.city) passes.push({ ...base, city: params.city, state: params.state || null });
      if (params.state) passes.push({ ...base, state: params.state });

      for (const filters of passes) {
        if (results.length >= limit) break;
        const { data, error } = await applyFilters(client.from('listings').select(CARD_COLUMNS), filters)
          .neq('id', params.excludeId)
          .order('last_seen_at', { ascending: false })
          .limit(limit + 6);
        raise('similar', error);
        for (const row of (data as unknown as Listing[]) || []) {
          if (results.length >= limit) break;
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          results.push(row);
        }
      }
      return results;
    },
    [
      'similar-listings-v1',
      params.excludeId,
      (params.city || '').toLowerCase(),
      (params.state || '').toLowerCase(),
      params.propertyType || '',
      params.transactionType || '',
      String(limit),
      excludeDuplicates ? 'nodup' : '',
    ],
    { revalidate: LISTINGS_REVALIDATE_SECONDS, tags: [LISTINGS_CACHE_TAG] }
  )();
}

/**
 * One listing by English or Spanish slug, active or not, through
 * toPublicListing (full content for live rows since 30 Nov 2026; the cache key
 * moved to v3 then, so pages stopped serving the stripped link-out rows).
 */
export async function getListingBySlugCached(slug: string): Promise<PublicListing | null> {
  if (!isSafeSlug(slug)) return null;
  const withDuplicateOf = await hasDuplicateOfColumn();
  return unstable_cache(
    async () => {
      // Anon key only. Live rows are readable (active = true); expired rows
      // once migration 024 is applied; hidden rentals never. Unreadable → null → 404.
      const client = createServiceClient();
      const { data, error } = await client
        .from('listings')
        .select(withDuplicateOf ? `${LISTING_PAGE_COLUMNS}, duplicate_of` : LISTING_PAGE_COLUMNS)
        .or(`url_slug.eq.${slug},url_slug_es.eq.${slug}`)
        .limit(1);
      raise('listing', error);
      const row = data?.[0] as Record<string, unknown> | undefined;
      return row ? toPublicListing(row) : null;
    },
    ['listing-by-slug-v3', slug, withDuplicateOf ? 'dup' : ''],
    { revalidate: LISTINGS_REVALIDATE_SECONDS, tags: [LISTINGS_CACHE_TAG] }
  )();
}

/** A live listing is read from its source every day; past this, its page says when it was last checked. */
const UNCHECKED_AFTER_MS = 3 * 86_400_000;

function isUnchecked(lastSeenAt: string | null | undefined): boolean {
  const seen = lastSeenAt ? Date.parse(lastSeenAt) : NaN;
  return !Number.isNaN(seen) && Date.now() - seen > UNCHECKED_AFTER_MS;
}

/**
 * The date a live listing was last read, if that is over 3 days ago; else null.
 * A page nobody opened for days is served from an old cache entry, so an old
 * cached date is confirmed against the live row (uncached) before it is shown.
 */
export async function getUncheckedSince(listing: {
  id: string;
  last_seen_at: string | null;
}): Promise<string | null> {
  if (!isUnchecked(listing.last_seen_at)) return null;
  const { data, error } = await createServiceClient()
    .from('listings')
    .select('last_seen_at')
    .eq('id', listing.id)
    .maybeSingle();
  if (error || !data) return null; // unknown: no line rather than a wrong one
  return isUnchecked(data.last_seen_at) ? data.last_seen_at : null;
}

/** Row from seo_page_content for a type × town page (by English or Spanish slug). */
export function getSeoPageContent(slug: string) {
  if (!isSafeSlug(slug)) return Promise.resolve(null);
  return unstable_cache(
    async () => {
      const client = createServiceClient();
      const { data, error } = await client
        .from('seo_page_content')
        .select('*')
        .or(`page_slug.eq."/${slug}",page_slug_es.eq."/${slug}"`)
        .limit(1);
      raise('seo_page_content', error);
      return data?.[0] ?? null;
    },
    ['seo-page-content-v1', slug],
    { revalidate: LISTINGS_REVALIDATE_SECONDS, tags: [LISTINGS_CACHE_TAG] }
  )();
}

/** URL fields of a listing by id (duplicate → canonical redirects). Anon key. */
export function getListingUrlFieldsById(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return Promise.resolve(null);
  return unstable_cache(
    async () => {
      const { data, error } = await createServiceClient()
        .from('listings')
        .select('id, state, city, bedrooms, property_type, neighborhood, transaction_type, url_slug, url_slug_es')
        .eq('id', id)
        .limit(1);
      raise('listing-by-id', error);
      return data?.[0] ?? null;
    },
    ['listing-url-by-id-v1', id],
    { revalidate: LISTINGS_REVALIDATE_SECONDS, tags: [LISTINGS_CACHE_TAG] }
  )();
}

/**
 * State slugs that are another source's name for a state we already have a
 * page for. Their listings fold into the main page and their URLs redirect
 * there permanently (Dec 2026). RE/MAX writes "Nueva Esparta (Isla de
 * Margarita)" and "Distrito Capital"; Rent-A-House writes "Nueva Esparta" and
 * "Distrito Metropolitano" (2,501 listings, the existing Caracas page).
 */
export const STATE_SLUG_ALIASES: Record<string, string> = {
  'nueva-esparta-isla-de-margarita': 'nueva-esparta',
  'distrito-capital': 'distrito-metropolitano',
  'distrito-capital-miranda': 'distrito-metropolitano',
  'la-guaira': 'vargas',
};

/** One URL slug and every stored spelling that slugifies to it. */
export interface LocationSlugEntry {
  /** Distinct spellings (case-insensitively): accented first, then the most common. */
  names: string[];
  /** Active sale listings across all spellings. */
  count: number;
}

export interface LocationSlugMap {
  /** stateSlug → entry */
  states: Record<string, LocationSlugEntry>;
  /** "stateSlug/citySlug" → entry */
  cities: Record<string, LocationSlugEntry>;
}

/**
 * Slug → stored names for every state and town with active sale stock, so
 * /property/tachira finds "Táchira" (and "Tachira") and
 * /property/nueva-esparta-isla-de-margarita finds "Nueva Esparta (Isla de
 * Margarita)". Before Dec 2026 the pages turned hyphens into spaces and matched
 * with ilike, which 404'd any name with an accent or punctuation. Pages through
 * all rows (PostgREST caps at 1,000) once per cache window.
 */
export const getLocationSlugMap = unstable_cache(
  async (): Promise<LocationSlugMap> => {
    const client = createServiceClient();
    const stateTally = new Map<string, Map<string, number>>();
    const cityTally = new Map<string, Map<string, number>>();
    const add = (tally: Map<string, Map<string, number>>, key: string, name: string) => {
      const names = tally.get(key) ?? new Map<string, number>();
      names.set(name, (names.get(name) ?? 0) + 1);
      tally.set(key, names);
    };
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await client
        .from('listings')
        .select('state, city')
        .eq('active', true)
        .eq('transaction_type', 'sale')
        .not('state', 'is', null)
        .order('id')
        .range(from, from + PAGE - 1);
      raise('location-slugs', error);
      for (const row of data || []) {
        const state = row.state as string | null;
        const rawSlug = state ? slugify(state) : '';
        const stateSlug = STATE_SLUG_ALIASES[rawSlug] ?? rawSlug;
        if (!state || !stateSlug) continue;
        add(stateTally, stateSlug, state);
        const city = row.city as string | null;
        const citySlug = city ? slugify(city) : '';
        if (city && citySlug) add(cityTally, `${stateSlug}/${citySlug}`, city);
      }
      if (!data || data.length < PAGE) break;
    }
    const toEntries = (tally: Map<string, Map<string, number>>) => {
      const out: Record<string, LocationSlugEntry> = {};
      for (const [key, names] of tally) {
        // Accented spelling first (correct Spanish, and the one shown on the
        // page), then the most common.
        const accented = (n: string) => (/[^\x00-\x7f]/.test(n) ? 1 : 0);
        const sorted = [...names].sort((a, b) => accented(b[0]) - accented(a[0]) || b[1] - a[1]);
        const seen = new Set<string>();
        const distinct: string[] = [];
        for (const [name] of sorted) {
          // ilike ignores case, so "CUBIRO" and "Cubiro" need one filter value.
          // Names with a quote or backslash cannot be quoted safely in a
          // PostgREST or() filter; none exist today.
          if (seen.has(name.toLowerCase()) || /["\\]/.test(name)) continue;
          seen.add(name.toLowerCase());
          distinct.push(name);
        }
        if (distinct.length) out[key] = { names: distinct, count: sorted.reduce((n, [, c]) => n + c, 0) };
      }
      return out;
    };
    return { states: toEntries(stateTally), cities: toEntries(cityTally) };
  },
  ['location-slug-map-v2'],
  { revalidate: LISTINGS_REVALIDATE_SECONDS, tags: [LISTINGS_CACHE_TAG] }
);

/**
 * Stored names for a /property/[state]/[city] URL, or null when the slug has
 * no active sale stock (the page then 404s, as it did before).
 */
export async function resolveLocationSlugs(
  stateSlug: string,
  citySlug?: string
): Promise<{ state: string[]; city: string[] | null } | null> {
  const { states, cities } = await getLocationSlugMap();
  const state = states[stateSlug];
  if (!state) return null;
  if (!citySlug) return { state: state.names, city: null };
  const city = cities[`${stateSlug}/${citySlug}`];
  if (!city) return null;
  return { state: state.names, city: city.names };
}
