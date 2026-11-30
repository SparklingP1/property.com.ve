import { createServiceClient } from '@/lib/supabase/server';
import { getListingUrlForLocale } from '@/lib/slug';
import { hasDuplicateOfColumn, saleStock } from '@/lib/supabase/sale-stock';

/**
 * Every live for-sale listing page (Spanish + English, with hreflang).
 * Owner decision 27 Nov 2026: listing pages are part of the site's search
 * footprint. Expired listings are left out (their pages are noindex, then 410).
 * Regenerated every 6 hours. ~10K listings × 2 locales, well under the
 * 50,000-URL limit; split into an index if live stock passes ~24K.
 */
export const revalidate = 21600; // 6 hours

const PAGE = 1000; // PostgREST max rows per request

export async function GET() {
  const baseUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://property.com.ve';
  const supabase = createServiceClient();
  const excludeDuplicates = await hasDuplicateOfColumn();

  type Row = {
    id: string;
    state: string | null;
    city: string | null;
    bedrooms: number | null;
    property_type: string | null;
    neighborhood: string | null;
    transaction_type: string | null;
    url_slug: string | null;
    url_slug_es: string | null;
    scraped_at: string | null;
  };
  const rows: Row[] = [];
  for (let from = 0; ; from += PAGE) {
    const query = supabase
      .from('listings')
      .select('id, state, city, bedrooms, property_type, neighborhood, transaction_type, url_slug, url_slug_es, scraped_at');
    const { data, error } = await saleStock(query, { excludeDuplicates })
      .order('id')
      .range(from, from + PAGE - 1);
    if (error) {
      // Throw: on revalidation Next keeps serving the previous sitemap.
      console.error('Sitemap: unable to fetch listings', error);
      throw new Error(error.message);
    }
    rows.push(...((data as Row[]) || []));
    if (!data || data.length < PAGE) break;
  }

  const urls = rows.flatMap((row) => {
    const esUrl = `${baseUrl}${getListingUrlForLocale(row, 'es')}`;
    const enUrl = `${baseUrl}/en${getListingUrlForLocale(row, 'en')}`;
    const lastmod = row.scraped_at ? `\n    <lastmod>${new Date(row.scraped_at).toISOString()}</lastmod>` : '';
    const hreflang = `
    <xhtml:link rel="alternate" hreflang="es" href="${esUrl}" />
    <xhtml:link rel="alternate" hreflang="en" href="${enUrl}" />`;
    return [esUrl, enUrl].map(
      (loc) => `  <url>
    <loc>${loc}</loc>${lastmod}${hreflang}
  </url>`
    );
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
