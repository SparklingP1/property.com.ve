import { Metadata } from 'next';
import { notFound, permanentRedirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { getLocationListings, getLocationStats, resolveLocationSlugs, STATE_SLUG_ALIASES } from '@/lib/supabase/listing-queries';
import { ListingGrid } from '@/components/listings/listing-grid';
import { Link } from '@/i18n/navigation';
import { MapPin, Home, TrendingUp, Bed } from 'lucide-react';
import { RegisterCTA } from '@/components/common/register-cta';

interface CityPageProps {
  params: Promise<{ locale: string; state: string; city: string }>;
}

export async function generateMetadata({
  params,
}: CityPageProps): Promise<Metadata> {
  const { locale, state, city } = await params;
  const titleCase = (slug: string) => slug.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  const resolved = await resolveLocationSlugs(state, city);
  const cityName = resolved?.city?.[0] ?? titleCase(city);
  const stateName = resolved?.state[0] ?? titleCase(state);
  const t = await getTranslations({ locale, namespace: 'aggregate' });
  const baseUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://property.com.ve';
  const path = `/property/${state}/${city}`;

  const location = `${cityName}, ${stateName}`;

  return {
    title: t('realEstateIn', { location }),
    description: locale === 'es'
      ? `Apartamentos, casas y propiedades en venta en ${location}. Listados detallados con fotos, precios y servicios.`
      : `Find apartments, houses, and properties for sale in ${location}. Browse detailed listings with photos, prices, and amenities.`,
    alternates: {
      canonical: locale === 'es' ? `${baseUrl}${path}` : `${baseUrl}/en${path}`,
      languages: {
        es: `${baseUrl}${path}`,
        en: `${baseUrl}/en${path}`,
      },
    },
    openGraph: {
      title: t('realEstateIn', { location }),
      description: `Find apartments, houses, and properties for sale in ${cityName}.`,
      type: 'website',
      locale: locale === 'es' ? 'es_VE' : 'en_US',
      siteName: 'Property.com.ve',
    },
  };
}

export default async function CityPage({ params }: CityPageProps) {
  const { locale, state: stateSlug, city: citySlug } = await params;
  const t = await getTranslations('aggregate');
  const tNav = await getTranslations('nav');
  // Cached, lean stats (exact count, median USD price, facets) and a capped
  // card-columns grid. Only active sale listings.
  // Another source's name for a state we have a page for → that page.
  const aliasOf = STATE_SLUG_ALIASES[stateSlug];
  if (aliasOf) {
    const target = `/property/${aliasOf}/${citySlug}`;
    permanentRedirect(locale === 'en' ? `/en${target}` : target);
  }
  // Slug → every stored spelling ("Lechería", "Lecheria"); accents and
  // punctuation 404'd before Dec 2026.
  const resolved = await resolveLocationSlugs(stateSlug, citySlug);
  if (!resolved?.city) {
    notFound();
  }
  const filters = {
    state: resolved.state,
    city: resolved.city,
    transaction_type: 'sale' as const,
  };
  const [stats, listings] = await Promise.all([
    getLocationStats(filters),
    getLocationListings(filters, 50),
  ]);

  if (listings.length === 0) {
    notFound();
  }

  const cityName = resolved.city[0];
  const stateName = resolved.state[0];
  const totalListings = stats.total ?? listings.length;
  const medianPrice = stats.medianPrice ?? 0;
  const propertyTypes = stats.propertyTypes;
  const bedroomOptions = stats.bedroomOptions;
  const neighborhoods = stats.neighborhoods;

  const formatPrice = (price: number) => {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      maximumFractionDigits: 0,
    }).format(price);
  };

  return (
    <div className="min-h-screen bg-stone-50">
      {/* Header */}
      <div className="bg-gradient-to-br from-stone-900 via-stone-800 to-stone-900 text-stone-50 py-16">
        <div className="container">
          <div className="flex items-center gap-2 text-stone-400 text-sm mb-4">
            <Link href="/" className="hover:text-stone-200">{tNav('home')}</Link>
            <span>/</span>
            <Link href={`/property/${stateSlug}`} className="hover:text-stone-200">{stateName}</Link>
            <span>/</span>
            <span className="text-stone-200">{cityName}</span>
          </div>

          <h1 className="text-4xl md:text-5xl font-bold mb-4 tracking-tight">
            {t('realEstateIn', { location: `${cityName}, ${stateName}` })}
          </h1>
          <p className="text-stone-300 text-lg max-w-3xl">
            {t('propertiesForSaleIn', { location: cityName }).replace(' →', '')}
          </p>
        </div>
      </div>

      <div className="container py-12">
        {/* Stats */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-12">
          <div className="bg-white rounded-xl shadow-sm border border-stone-200 p-6">
            <div className="flex items-center gap-3 mb-2">
              <Home className="h-6 w-6 text-primary" />
              <h3 className="font-semibold text-stone-900">{t('totalProperties')}</h3>
            </div>
            <p className="text-3xl font-bold text-primary">{totalListings.toLocaleString(locale === 'en' ? 'en-US' : 'es-VE')}</p>
            <p className="text-sm text-stone-600 mt-1">{t('activeListings')}</p>
          </div>

          <div className="bg-white rounded-xl shadow-sm border border-stone-200 p-6">
            <div className="flex items-center gap-3 mb-2">
              <TrendingUp className="h-6 w-6 text-primary" />
              <h3 className="font-semibold text-stone-900">{t('medianPrice')}</h3>
            </div>
            <p className="text-3xl font-bold text-primary">
              {medianPrice > 0 ? formatPrice(medianPrice) : t('priceVaries')}
            </p>
            <p className="text-sm text-stone-600 mt-1">{t('medianPriceNote')}</p>
          </div>

          <div className="bg-white rounded-xl shadow-sm border border-stone-200 p-6">
            <div className="flex items-center gap-3 mb-2">
              <MapPin className="h-6 w-6 text-primary" />
              <h3 className="font-semibold text-stone-900">{t('neighborhoods')}</h3>
            </div>
            <p className="text-3xl font-bold text-primary">{neighborhoods.length || 'Multiple'}</p>
            <p className="text-sm text-stone-600 mt-1">{t('areasAvailable')}</p>
          </div>
        </div>

        {/* Property Types */}
        {Object.keys(propertyTypes).length > 0 && (
          <section className="mb-12">
            <h2 className="text-2xl font-bold mb-6 text-stone-900">{t('browseByPropertyType')}</h2>
            <div className="flex flex-wrap gap-3">
              {(Object.entries(propertyTypes) as [string, number][])
                .sort(([, a], [, b]) => b - a)
                .map(([type, count]) => (
                  <Link
                    key={type}
                    href={`/search?state=${encodeURIComponent(stateName)}&city=${encodeURIComponent(cityName)}&type=${type}`}
                    className="bg-white rounded-lg shadow-sm border border-stone-200 px-6 py-4 hover:shadow-md hover:border-primary transition-all"
                  >
                    <p className="font-semibold text-stone-900 capitalize text-lg">{type}</p>
                    <p className="text-sm text-stone-600">{count} {t('listings')}</p>
                  </Link>
                ))}
            </div>
          </section>
        )}

        {/* Bedrooms Filter */}
        {bedroomOptions.length > 0 && (
          <section className="mb-12">
            <h2 className="text-2xl font-bold mb-6 text-stone-900">{t('browseByBedrooms')}</h2>
            <div className="flex flex-wrap gap-3">
              {bedroomOptions.map((bedrooms) => (
                <Link
                  key={bedrooms}
                  href={`/search?state=${encodeURIComponent(stateName)}&city=${encodeURIComponent(cityName)}&bedrooms=${bedrooms}`}
                  className="bg-white rounded-lg shadow-sm border border-stone-200 px-6 py-3 hover:shadow-md hover:border-primary transition-all flex items-center gap-2"
                >
                  <Bed className="h-5 w-5 text-primary" />
                  <span className="font-medium text-stone-900">{bedrooms} {(bedrooms || 0) > 1 ? t('bedrooms') : t('bedroom')}</span>
                </Link>
              ))}
            </div>
          </section>
        )}

        {/* Neighborhoods */}
        {neighborhoods.length > 0 && (
          <section className="mb-12">
            <h2 className="text-2xl font-bold mb-6 text-stone-900">{t('popularNeighborhoods')}</h2>
            <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-4">
              {neighborhoods.slice(0, 10).map((neighborhood) => (
                <Link
                  key={neighborhood}
                  href={`/search?state=${encodeURIComponent(stateName)}&city=${encodeURIComponent(cityName)}&neighborhood=${encodeURIComponent(neighborhood)}`}
                  className="bg-white rounded-lg shadow-sm border border-stone-200 p-4 hover:shadow-md hover:border-primary transition-all text-center"
                >
                  <MapPin className="h-5 w-5 text-primary mx-auto mb-2" />
                  <p className="font-medium text-stone-900 text-sm">{neighborhood}</p>
                </Link>
              ))}
            </div>
          </section>
        )}

        <RegisterCTA location={cityName} />

        {/* Featured Listings */}
        <section className="mt-12">
          <h2 className="text-2xl font-bold mb-6 text-stone-900">
            {t('propertiesForSaleIn', { location: cityName }).replace(' →', '')}
          </h2>
          <ListingGrid listings={listings} />

          <div className="text-center mt-8">
            <Link
              href={`/search?state=${encodeURIComponent(stateName)}&city=${encodeURIComponent(cityName)}`}
              className="inline-block px-8 py-3 bg-primary text-white rounded-lg font-medium hover:bg-primary-700 transition-colors"
            >
              {t('viewAllIn', { location: cityName })}
            </Link>
          </div>
        </section>
      </div>
    </div>
  );
}
