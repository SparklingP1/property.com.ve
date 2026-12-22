"""Bolsa Inmobiliaria Caracas (bolsainmobiliariacaracas.com, a Wasi site).

A listing pool shared by member agencies, mostly Caracas. Discovery: the search
pages, 12 listings each, one property type and operation at a time; the menu on
every page gives the count per type. Plain HTTP, no browser. The site shows no
agent phone, only the pool's general e-mail address.
"""

from __future__ import annotations

import base64
import html as html_lib
import json
import logging
import math
import re
from typing import Optional

from facts import ListingFacts, clean_description, tidy_place
from polite_http import PoliteFetcher

logger = logging.getLogger(__name__)

SOURCE_ID = "bolsacaracas"
BRAND = "Bolsa Inmobiliaria Caracas"
BASE = "https://bolsainmobiliariacaracas.com"
MIN_DELAY = 3.0
PER_PAGE = 12
MAX_PAGES = 200

# search slug -> (Wasi type id, our property type)
TYPES = {
    "apartamento": (2, "apartment"), "penthouse": (21, "apartment"), "ph": (33, "apartment"),
    "duplex": (20, "apartment"), "casa": (1, "house"), "casa-campestre": (11, "house"),
    "casa-de-playa": (24, "house"), "chalet": (10, "house"), "cabana": (28, "house"),
    "terreno": (32, "land"), "anexo": (14, "annex"),
}
TYPE_BY_NAME = {k.replace("-", " "): v[1] for k, v in TYPES.items()} | {"cabaña": "house", "dúplex": "apartment"}
OPERATIONS = {"ventas": "for_sale", "alquileres": "for_rent"}
URL_RX = re.compile(r"^https://bolsainmobiliariacaracas\.com/[a-z0-9-]+/\d+$")
LINK_RX = re.compile(re.escape(BASE) + r"/[a-z0-9-]+/(\d{5,})(?=[\"'])")

# "Ciudad" values that are regions; the town is then in "Urbanización"
REGIONS = {"costa mirandina", "altos mirandinos", "parque nacional morrocoy", "valles del tuy",
           "margarita (sureste)", "margarita (noreste)"}
TOWNS = {
    "higuerote", "río chico", "rio chico", "san antonio de los altos", "los teques", "carrizal",
    "tacarigua de la laguna", "caucagua", "tucacas", "chichiriviche", "boca de aroa", "charallave",
    "cúa", "cua", "ocumare del tuy", "santa teresa del tuy", "san francisco de yare", "santa lucía",
    "pampatar", "porlamar", "la asunción", "la asuncion", "playa el agua", "juan griego", "juangriego",
}
MIN_SALE_PRICE = 5_000   # below this the source holds a placeholder ($1) or a price per m²
STATE_NAMES = {"la guaira": "Vargas", "miranda - dtto. capital": "Miranda"}
AMENITIES = {
    "ascensor": "elevator", "piscina": "pool", "vigilancia": "security", "garita de entrada": "security",
    "gimnasio": "gym", "salón comunal": "party_room", "cancha de tenis": "sports_court",
}


def classify_url(url: str) -> Optional[tuple]:
    """Discovery only walks home and land types; the type comes from the page."""
    return ("listing", "") if URL_RX.match(url) else None


def _text(fragment: str) -> str:
    return re.sub(r"\s+", " ", html_lib.unescape(re.sub(r"<[^>]+>", " ", fragment or ""))).strip()


def _menu_counts(page: str) -> dict:
    """{('casa', 'ventas'): 803, ...} from the menu shown on every page."""
    out = {}
    for slug, op, label in re.findall(
            r'href="' + re.escape(BASE) + r'/s/([a-z-]+)/(ventas|alquileres)\?[^"]*"[^>]*>([\s\S]*?)</a>', page):
        m = re.search(r"\((\d+)\)", _text(label))
        if m:
            out[(slug, op)] = int(m.group(1))
    return out


def discover(fetcher: PoliteFetcher) -> dict:
    """{'urls', 'total', 'complete'}. Raises if a page cannot be read
    (expiry must not run on a failed discovery)."""
    def page_of(slug: str, op: str, page: int) -> str:
        r = fetcher.get(f"{BASE}/s/{slug}/{op}?id_property_type={TYPES[slug][0]}"
                        f"&business_type%5B0%5D={OPERATIONS[op]}&page={page}")
        if not r.ok:
            raise RuntimeError(f"search {slug}/{op} page {page} failed: {r.status} {r.error}")
        return r.text

    counts = _menu_counts(page_of("apartamento", "ventas", 1))
    if not counts.get(("apartamento", "ventas")):
        raise RuntimeError("no listing counts in the menu")
    urls, reported, complete = {}, 0, True
    for op in OPERATIONS:
        for slug in TYPES:
            total = counts.get((slug, op), 0)   # types with nothing listed are not in the menu
            seen = {}
            for page in range(1, min(MAX_PAGES, math.ceil(total / PER_PAGE)) + 1):
                found = {m.group(1): m.group(0) for m in LINK_RX.finditer(page_of(slug, op, page))}
                if not found:
                    break
                seen.update(found)
            if len(seen) < min(0.97 * total, total - 2):
                complete = False
                logger.warning(f"[bolsacaracas] {slug}/{op}: {len(seen)} of {total} listings read")
            elif total:
                logger.info(f"[bolsacaracas] {slug}/{op}: {len(seen)} of {total}")
            reported += total
            for i, u in seen.items():
                urls.setdefault(i, u)
    return {"urls": list(urls.values()), "total": reported, "complete": complete}


def _num(v) -> Optional[float]:
    """'US$170,000' -> 170000; '1,250.5 m²' -> 1250.5."""
    m = re.search(r"\d[\d,]*(?:\.\d+)?", str(v or ""))
    n = float(m.group(0).replace(",", "")) if m else 0
    return n if n > 0 else None


def _area(v) -> Optional[float]:
    n = _num(v)
    return round(n * 10_000, 2) if n and "hect" in str(v).lower() else n


def _int(v) -> Optional[int]:
    n = _num(v)
    return int(n) if n else None


def _photos(page: str) -> list:
    """Largest version of each listing photo, in page order. The address is
    base64 JSON holding the file key and the size."""
    best = {}
    for url in re.findall(r"https://images?\.wasi\.co/[A-Za-z0-9+/=_-]+", page):
        token = url.rsplit(".co/", 1)[1]
        try:
            d = json.loads(base64.b64decode(token + "=" * (-len(token) % 4)))
            key, width = d["key"], d.get("edits", {}).get("resize", {}).get("width") or 0
        except (ValueError, KeyError, TypeError, AttributeError):
            continue
        if not str(key).startswith("inmuebles/"):
            continue   # logos and banners
        if key not in best or width > best[key][0]:
            best[key] = (width, url)
    return [u for _, u in best.values()]


def parse(url: str, page: str) -> Optional[ListingFacts]:
    """One listing page into facts. None if it is not a storable, live listing."""
    start = page.find("Detalles del inmueble")
    if start < 0:
        raise ValueError("listing details not found in the page")
    block = page[start:]
    fields: dict = {}
    for k, v in re.findall(r"<li[^>]*>\s*<strong>([^<]+?):?\s*</strong>([\s\S]*?)</li>", block[:12000]):
        fields.setdefault(_text(k).rstrip(":").lower(), []).append(_text(v))

    def one(*names):
        return next((fields[n][0] for n in names if fields.get(n) and fields[n][0]), None)

    ptype = TYPE_BY_NAME.get((one("tipo de inmueble") or "").lower())
    deal = (one("tipo de negocio") or "").lower()
    op = "sale" if "venta" in deal else "rent" if "alquiler" in deal else None
    if not ptype or not op or (one("país") or "Venezuela") != "Venezuela":
        return None
    title = _text((re.search(r"<title>([\s\S]*?)</title>", page) or [""])[0]).lower()
    if ptype == "land" and re.search(r"cementerio|funerari|camposanto", title + " " + url.lower()):
        return None   # burial plots

    f = ListingFacts(source=SOURCE_ID, source_url=url, property_type=ptype, transaction_type=op)
    word = "venta" if op == "sale" else "alquiler"
    m = re.search(r"Precio de " + word + r":?\s*<p class=\"precio\">([\s\S]*?)</p>([^<]*)", block)
    if m:
        f.price = _num(_text(m.group(1)))
        money = _text(m.group(1) + " " + m.group(2)).lower()
        if op == "rent" and re.search(r"diari|semanal", _text(m.group(0)).lower()):
            return None   # holiday lets: a daily price would read as a monthly one
        f.currency = "USD" if "us$" in money or "dólar" in money else "EUR" if "€" in money or "euro" in money else "VES"

        # Prices marked in bolívares are dollar prices with the wrong currency
        # picked ("Bs.1.200.000" for a flat): unknown, not guessed
        if f.currency == "VES" or (op == "sale" and f.price and f.price < MIN_SALE_PRICE):
            f.price, f.currency = None, "USD"   # shown as "price on request"

    built, land = _area(one("área construida")), _area(one("área terreno"))
    private = _area(one("área privada"))
    if ptype == "land":
        f.area_sqm = f.land_area_sqm = land or built
    else:
        f.area_sqm, f.land_area_sqm = built or private, land
        f.bedrooms = _int(one("habitaciones", "habitación"))
        f.bathrooms = _int(one("baños", "baño"))
        f.parking_spaces = _int(one("estacionamientos", "estacionamiento"))

    # "Estado" is both the state and new/used; the state line is sometimes missing
    conditions = {"usado": "used", "nuevo": "new"}
    states = fields.get("estado") or []
    state = tidy_place(next((v for v in states if v and v.lower() not in conditions), None))
    f.condition = next((conditions[v.lower()] for v in states if v.lower() in conditions), None)
    city, hood = tidy_place(one("ciudad")), tidy_place(one("urbanización", "zona", "sector"))
    if city and hood and city.lower() in REGIONS and hood.lower() in TOWNS:
        city, hood = hood, None
    elif (city or "").lower().startswith("margarita ("):
        city = "Margarita"
    f.city = city
    f.state = "Distrito Metropolitano" if city == "Caracas" else STATE_NAMES.get((state or "").lower(), state)
    if not f.state:
        raise ValueError("no state on the page")   # not stored; tried again next run
    f.neighborhood = hood if hood and hood.lower() != (city or "").lower() else None
    f.reference_code = one("código")

    text = _text(re.split(r"Descripci[oó]n Adicional", block)[0]).lower()
    features = text.split("características", 1)[1] if "características" in text else ""
    f.amenities = sorted({v for k, v in AMENITIES.items() if k in features})
    f.furnished = True if "amoblado" in features else None

    m = re.search(r'<script[^>]*ld\+json[^>]*>\s*(\{[\s\S]*?"@type"\s*:\s*"house"[\s\S]*?\})\s*</script>', page)
    if m:
        try:
            raw = json.loads(m.group(1), strict=False).get("description") or ""
        except ValueError:
            raw = ""
        raw = re.sub(r"<br\s*/?>|</(?:p|div|li|h\d)>", "\n", raw)
        f.description = clean_description(html_lib.unescape(re.sub(r"<[^>]+>", "", raw)))

    f.photo_urls = _photos(page)
    f.photo_count = len(f.photo_urls) or None
    f.first_photo_url = f.photo_urls[0] if f.photo_urls else None

    m = re.search(r"mailto:([^\"'?\s]+@[^\"'?\s]+)", page[page.find("UBICACIÓN Y CONTACTO"):] if "UBICACIÓN Y CONTACTO" in page else page)
    f.agent_name = BRAND
    f.agent_email = m.group(1) if m else None

    if f.price is None and not f.area_sqm and not f.bedrooms:
        return None
    return f
