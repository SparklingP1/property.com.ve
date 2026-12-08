import { getLocationSlugMap } from '@/lib/supabase/listing-queries';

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
    // Same slug map the pages use: every stored spelling of a place shares one
    // URL, and accented or bracketed names resolve (since Dec 2026).
    const { states, cities } = await getLocationSlugMap();
    for (const stateSlug of Object.keys(states)) {
      paths.push(`/property/${stateSlug}`);
    }
    // Towns with fewer than 3 listings stay reachable but out of the sitemap
    // (about half the towns; near-empty pages).
    for (const [key, entry] of Object.entries(cities)) {
      if (entry.count >= 3) paths.push(`/property/${key}`);
    }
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
