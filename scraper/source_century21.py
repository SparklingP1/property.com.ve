"""Century 21 Venezuela (century21.com.ve).

Discovery: the public results pages, 100 listings each, with the data as JSON
in the HTML. The site stops serving results after about 15 pages, so we walk
one property type and operation at a time (each well under 1,500 listings).
Offices, shops and other commercial types are never requested. Listing pages
also carry the full record as JSON: plain HTTP, no browser.
"""

from __future__ import annotations

import json
import logging
import re
from typing import Optional

from facts import ListingFacts, clean_description, tidy_place
from polite_http import PoliteFetcher

logger = logging.getLogger(__name__)

SOURCE_ID = "century21"
BRAND = "Century 21"
BASE = "https://www.century21.com.ve"
MIN_DELAY = 5.0
PER_PAGE = 100
BROKEN_PAGE_500 = True  # some live listings answer 500 on the source's own site
MAX_PAGES = 15          # the site returns an empty page beyond this

# results-page filter -> what we walk
TYPE_FILTERS = ("apartamento", "penthouse", "casa", "town-house", "terreno")
OPERATIONS = ("venta", "alquiler")

# the record's own subtype -> our property type
SUBTYPE = {
    "departamento": "apartment",
    "penthouse": "apartment",
    "casa": "house",
    "town_house": "house",
    "town-house": "house",
    "terreno": "land",
}
URL_RX = re.compile(r"^https://www\.century21\.com\.ve/propiedad/\d+$")

# Names the site already has a state page for (Rent-A-House's spelling)
STATE_NAMES = {"la guaira": "Vargas"}

AMENITIES = {
    "ascensor": "elevator", "piscina": "pool", "seguridad": "security", "seguridad24h": "security",
    "garitaVigilancia": "security", "gimnasio": "gym", "salonDeFiestas": "party_room",
    "salonFiestas": "party_room", "centroDeDeportes": "sports_court",
}


def classify_url(url: str) -> Optional[tuple]:
    """Discovery only walks home and land types, so every listing URL is
    storable; the type itself comes from the page."""
    return ("listing", "") if URL_RX.match(url) else None


def _json_after(html: str, marker: str) -> Optional[dict]:
    """The JSON object that starts at the brace of `data: {` + marker."""
    m = re.search(r"data:\s*(?=\{\s*\"" + re.escape(marker) + r"\")", html)
    if not m:
        return None
    return json.JSONDecoder().raw_decode(html[m.end():])[0]


def _total(value) -> int:
    return int(re.sub(r"\D", "", str(value or "")) or 0)


def discover(fetcher: PoliteFetcher) -> dict:
    """{'urls', 'total', 'complete'}. Raises if a segment cannot be read
    (expiry must not run on a failed discovery)."""
    urls, reported, complete = {}, 0, True
    for op in OPERATIONS:
        for t in TYPE_FILTERS:
            seg = f"{BASE}/v/resultados/tipo_{t}/operacion_{op}"
            seen, total, page = set(), 0, 1
            while True:
                r = fetcher.get(seg if page == 1 else f"{seg}/pagina_{page}")
                if not r.ok:
                    raise RuntimeError(f"results {t}/{op} page {page} failed: {r.status} {r.error}")
                data = _json_after(r.text, "pathContacto")
                rows = (data or {}).get("results") or []
                if page == 1:
                    if data is None and op == "venta":
                        # every type has sales; rentals of a type can be genuinely empty
                        complete = False
                        logger.warning(f"[century21] {t}/{op}: no results data on the page")
                    total = _total((data or {}).get("totalHits"))
                seen.update(int(x["id"]) for x in rows if x.get("id"))
                if not rows or page * PER_PAGE >= total or page >= MAX_PAGES:
                    break
                page += 1
            if len(seen) < min(0.97 * total, total - 2):   # a listing can move between pages mid-walk
                complete = False
                logger.warning(f"[century21] {t}/{op}: {len(seen)} of {total} listings read")
            logger.info(f"[century21] {t}/{op}: {len(seen)} of {total}, pages {page}")
            reported += total
            urls.update({f"{BASE}/propiedad/{i}": None for i in seen})
    return {"urls": list(urls), "total": reported, "complete": complete}


def _num(v) -> Optional[float]:
    try:
        n = float(str(v).replace(",", "."))
    except (TypeError, ValueError):
        return None
    return n if n > 0 else None


def _int(v) -> Optional[int]:
    n = _num(v)
    return int(n) if n else None


def _place(name) -> Optional[str]:
    return tidy_place(re.sub(r"^sector\s+", "", str(name or ""), flags=re.I))


def parse(url: str, html: str) -> Optional[ListingFacts]:
    """One listing page into facts. None if it is not a storable, live listing."""
    data = _json_after(html, "siteKey")
    e = (data or {}).get("entity") or {}
    if not e:
        raise ValueError("listing data not found in the page")
    ptype = SUBTYPE.get(e.get("subtipoPropiedad") or "")
    op = {"venta": "sale", "renta": "rent"}.get(e.get("tipoOperacion") or "")
    if not ptype or not op or e.get("status") != "enPromocion" or e.get("mostrarEnInternet") is False:
        return None

    f = ListingFacts(source=SOURCE_ID, source_url=url, property_type=ptype, transaction_type=op)
    if not e.get("ocultarPrecioInternet"):
        f.price = _num(e.get("precio")) or _num(e.get("precioRenta" if op == "rent" else "precioVenta"))
    f.currency = e.get("moneda") or "USD"

    unit = 10_000 if e.get("unidadDeMedida") == "ha" else 1
    land, built = _num(e.get("m2T")), _num(e.get("m2C"))
    land = round(land * unit, 2) if land else None
    if ptype == "land":
        f.area_sqm = f.land_area_sqm = land
    elif ptype == "house":
        f.area_sqm, f.land_area_sqm = built, land
    else:
        f.area_sqm = built or land
    if ptype != "land":
        f.bedrooms = _int(e.get("recamaras"))
        f.bathrooms = _int(e.get("banios"))
        f.parking_spaces = _int(e.get("estacionamientos"))

    f.city = _place(e.get("municipio"))
    state = tidy_place(e.get("estado"))
    if f.city == "Caracas":
        state = "Distrito Metropolitano"   # one Caracas page, not one per municipality's state
    f.state = STATE_NAMES.get((state or "").lower(), state)
    for name in (e.get("colonia2"), e.get("colonia")):
        hood = _place(name)
        if hood and hood.lower() != (f.city or "").lower():
            f.neighborhood = hood
            break
    f.reference_code = str(e.get("idAvisoSistec") or e.get("id"))

    try:
        fields = json.loads(e.get("caracteristicasJSON") or "{}").get("campos") or []
    except (ValueError, AttributeError):
        fields = []
    on = {c.get("nombre") for c in fields if c.get("valor") is True}
    f.amenities = sorted({v for k, v in AMENITIES.items() if k in on}
                         | ({"elevator"} if _int(e.get("numeroElevadores")) else set()))
    f.furnished = True if "amoblado" in on else None

    f.description = clean_description(e.get("descripcion"))
    f.description_en = clean_description(e.get("descripcionIngles"))

    photos = [p for p in data.get("fotos") or [] if isinstance(p, dict)]
    f.photo_urls = list(dict.fromkeys(u for u in (p.get("large2") or p.get("large") for p in photos) if u))
    f.photo_count = len(f.photo_urls) or None
    f.first_photo_url = (photos[0].get("large") or photos[0].get("large2")) if photos else None

    a = data.get("asesor") or {}
    f.agent_name = tidy_place(" ".join(x for x in (a.get("nombre"), a.get("apellidoP"), a.get("apellidoM")) if x))
    office = re.sub(r"\s+", " ", (data.get("oficina") or {}).get("nombre") or "").strip()
    if f.agent_name and office:
        f.agent_name += f" · {office}"
    # Contacts only where the agent lets the source show them
    if e.get("mostrarTelCelularEnInternet") is not False:
        f.agent_phone = a.get("celular") or None
        f.agent_whatsapp = a.get("whatsapp") or None
    if not f.agent_phone and e.get("mostrarTelOfnaEnInternet"):
        f.agent_phone = (data.get("oficina") or {}).get("telefono") or None
    if e.get("mostrarEmailEnInternet") is not False:
        f.agent_email = a.get("email") or None

    if f.price is None and not f.area_sqm and not f.bedrooms:
        return None
    return f
