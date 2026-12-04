import { createServiceClient } from '@/lib/supabase/server';
import { slugify } from '@/lib/slug';

/**
 * Location-based aggregate pages sitemap with hreflang
 * Points to /property/[state] and /property/[state]/[city] pages
 * Regenerated every 6 hours
 */
export const revalidate = 21600; // 6 hours

export async function GET() {
  const baseUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://property.com.ve';

  const paths: string[] = [];

  try {
    const supabase = createServiceClient();

    // PostgREST returns at most 1,000 rows per request, so page through the
    // whole sale stock (before 4 Dec 2026 only the first 1,000 rows counted).
    const rows: { state: string | null; city: string | null }[] = [];
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('listings')
        .select('state, city')
        .eq('active', true)
        .eq('transaction_type', 'sale')
        .not('state', 'is', null)
        .order('id')
        .range(from, from + PAGE - 1);
      if (error) throw new Error(error.message);
      rows.push(...(data || []));
      if (!data || data.length < PAGE) break;
    }

    // The location pages match the slug back to the name with dashes as
    // spaces (case-insensitive), so names with accents or punctuation
    // ("Táchira", "Nueva Esparta (Isla de Margarita)") 404 today. Keep them out
    // until the pages resolve them.
    const resolves = (name: string | null) =>
      !!name && slugify(name).replace(/-/g, ' ') === name.trim().toLowerCase();

    const uniqueStates = [...new Set(rows.map((r) => r.state))];
    uniqueStates.forEach((state) => {
      if (state && resolves(state)) {
        paths.push(`/property/${slugify(state)}`);
      }
    });

    // Towns with fewer than 3 listings stay reachable but out of the sitemap
    // (about half the towns; near-empty pages).
    const cityCounts = new Map<string, number>();
    rows.forEach((r) => {
      if (resolves(r.city) && resolves(r.state)) {
        const key = `${r.city}|${r.state}`;
        cityCounts.set(key, (cityCounts.get(key) || 0) + 1);
      }
    });
    const uniqueCities = [...cityCounts].filter(([, n]) => n >= 3).map(([k]) => k);

    uniqueCities.forEach((cityState) => {
      const [city, state] = cityState.split('|');
      if (city && state) {
        paths.push(`/property/${slugify(state)}/${slugify(city)}`);
      }
    });
  } catch (error) {
    // Throw: on revalidation Next keeps serving the previous sitemap instead
    // of caching an empty one for 6 h.
    console.error('Sitemap: Unable to fetch locations from Supabase', error);
    throw error;
  }

  const now = new Date().toISOString();

  const urls = paths.flatMap((path) => {
    const esUrl = `${baseUrl}${path}`;
    const enUrl = `${baseUrl}/en${path}`;
    const priority = path.split('/').length > 3 ? 0.7 : 0.8; // city = 0.7, state = 0.8
    const hreflang = `
    <xhtml:link rel="alternate" hreflang="es" href="${esUrl}" />
    <xhtml:link rel="alternate" hreflang="en" href="${enUrl}" />`;

    return [
      `  <url>
    <loc>${esUrl}</loc>
    <lastmod>${now}</lastmod>
    <changefreq>daily</changefreq>
    <priority>${priority}</priority>${hreflang}
  </url>`,
      `  <url>
    <loc>${enUrl}</loc>
    <lastmod>${now}</lastmod>
    <changefreq>daily</changefreq>
    <priority>${priority}</priority>${hreflang}
  </url>`,
    ];
  });

  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:xhtml="http://www.w3.org/1999/xhtml">
${urls.join('\n')}
</urlset>`;

  return new Response(sitemap, {
    headers: {
      'Content-Type': 'application/xml',
      'Cache-Control': 'public, max-age=21600, stale-while-revalidate=3600',
    },
  });
}
