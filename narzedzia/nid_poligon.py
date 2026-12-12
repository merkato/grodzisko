#!/usr/bin/env python3
"""Poligon zabytku z rejestru NID na podstawie identyfikatora INSPIRE.

    python nid_poligon.py PL.1.9.ZIPOZ.NID_A_26_AR.21909 -o stradow.geojson
    python nid_poligon.py --plik identyfikatory.txt -o stanowiska.geojson

Wystarczy Python 3.9 lub nowszy, bez dodatkowych bibliotek. Wynik to GeoJSON w układzie PL-1992 (EPSG:2180),
a z opcją --wgs84 w stopniach. QGIS otwiera oba. Identyfikator jest w adresie strony zabytku na zabytek.pl
i w plikach „Rejestr zabytków” na dane.gov.pl; można też podać cały taki adres.

Jak to działa
    NID nie udostępnia geometrii do pobrania (WFS), tylko obraz mapy (WMS). Ta usługa potrafi jednak dwie rzeczy:
    1. przyjmuje styl SLD z filtrem, więc narysuje tylko zabytek o podanym INSPIREID,
    2. oddaje rysunek jako SVG, czyli wektor z kolejnymi wierzchołkami, a nie piksele.
    Pierwsze zapytanie obejmuje całą Polskę i mówi, gdzie leży zabytek. Następne zawężają okno do jego obrysu.
    Usługa pomija szczegóły mniejsze od piksela, dlatego ostatni rysunek ma piksel znacznie mniejszy
    niż dokładność danych. Na końcu piksele są przeliczane na metry.

Co sprawdzić w wyniku
    dokladnosc_polozenia  ocena NID. „przybliżony” i „niepewny” to obrys orientacyjny, nie granica stanowiska.
    piksel_m              rozdzielczość odczytu w metrach.
    Część zabytków ma w rejestrze tylko punkt albo linię. Wtedy taka jest też geometria w wyniku.

Dane: Narodowy Instytut Dziedzictwa, CC BY 4.0. Przy wykorzystaniu podaj źródło. Wynik nie zastępuje decyzji o wpisie.
"""
from __future__ import annotations

import argparse
import json
import math
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape

WMS = "https://usluga.zabytek.gov.pl/{}/Service.svc/get"
LIST = "https://api.zabytek.gov.pl/nidrestapi/api/data/geoportal/otwarteDaneZestawienieZra?format=json"
REGISTERS = {"A": ("INSPIRE_AMD", "Archaeological_Monuments"),      # zabytki archeologiczne
             "N": ("INSPIRE_IMD", "Immovable_Monuments")}           # zabytki nieruchome
ID = re.compile(r"PL\.1\.9\.ZIPOZ\.NID_([A-Z])_\d+_[A-Z]+\.\d+")
POLAND = (140000.0, 120000.0, 880000.0, 860000.0)                   # kwadrat w EPSG:2180
PIXELS = 10000                                                      # bok rysunku; powyżej kilkunastu tysięcy usługa odmawia
SMALLEST = 50.0                                                     # najmniejsze okno w metrach
PAUSE = 0.3                                                         # przerwa między zapytaniami, żeby nie obciążać usługi

# Usługa rysuje tylko te obiekty, które pasują do rodzaju symbolu.
SYMBOLS = {
    "polygon": '<PolygonSymbolizer><Fill><CssParameter name="fill">#ff0000</CssParameter></Fill></PolygonSymbolizer>',
    "line": '<LineSymbolizer><Stroke><CssParameter name="stroke">#ff0000</CssParameter></Stroke></LineSymbolizer>',
    "point": '<PointSymbolizer><Graphic><Mark><WellKnownName>square</WellKnownName><Fill><CssParameter name="fill">#ff0000'
             '</CssParameter></Fill></Mark><Size>6</Size></Graphic></PointSymbolizer>',
}
SLD = ('<StyledLayerDescriptor version="1.0.0" xmlns="http://www.opengis.net/sld" xmlns:ogc="http://www.opengis.net/ogc">'
       "<NamedLayer><Name>{layer}</Name><UserStyle><FeatureTypeStyle><Rule><ogc:Filter><ogc:PropertyIsEqualTo>"
       "<ogc:PropertyName>INSPIREID</ogc:PropertyName><ogc:Literal>{id}</ogc:Literal></ogc:PropertyIsEqualTo></ogc:Filter>"
       "{symbol}</Rule></FeatureTypeStyle></UserStyle></NamedLayer></StyledLayerDescriptor>")


class NidError(Exception):
    """Błąd z komunikatem dla użytkownika."""


# ---------- usługa ----------
def fetch(url: str, tries: int = 3) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "nid-poligon/1.0"})
    for left in range(tries - 1, -1, -1):
        try:
            with urllib.request.urlopen(request, timeout=60) as r:
                return r.read()
        except (urllib.error.URLError, OSError) as e:
            if not left:
                raise NidError(f"usługa NID nie odpowiada ({e})") from e
            time.sleep(2)


def drawing(identifier: str, register: str, kind: str, box: tuple) -> ET.Element:
    """Rysunek SVG jednego zabytku w podanym oknie."""
    path, layer = REGISTERS[register]
    time.sleep(PAUSE)
    text = fetch(WMS.format(path) + "?" + urllib.parse.urlencode({
        # w wersji 1.1.1 pierwsza współrzędna to wschód; w 1.3.0 kolejność byłaby odwrotna
        "SERVICE": "WMS", "VERSION": "1.1.1", "REQUEST": "GetMap", "SRS": "EPSG:2180", "FORMAT": "image/svg+xml",
        "BBOX": ",".join(f"{v:.3f}" for v in box), "WIDTH": PIXELS, "HEIGHT": PIXELS,
        "SLD_BODY": SLD.format(layer=layer, id=escape(identifier), symbol=SYMBOLS[kind])}))
    try:
        root = ET.fromstring(text)
    except ET.ParseError as e:
        raise NidError("usługa NID zwróciła nieczytelną odpowiedź") from e
    if not root.tag.endswith("}svg"):
        raise NidError("usługa NID odmówiła: " + " ".join("".join(root.itertext()).split())[:200])
    return root


# ---------- SVG → współrzędne ----------
def path_parts(d: str) -> list[list[tuple[float, float]]]:
    """Ścieżka SVG jako lista łamanych w pikselach. Duża litera to współrzędne, mała: przesunięcia."""
    parts, x, y = [], 0.0, 0.0
    for command, text in re.findall(r"([A-Za-z])([^A-Za-z]*)", d):
        if command in "Zz":
            x, y = parts[-1][0]
            continue
        if command not in "MmLl":
            raise NidError(f"nieznane polecenie „{command}” w rysunku z usługi")
        v = [float(n) for n in re.findall(r"-?(?:\d+\.?\d*|\.\d+)", text)]
        if command in "Mm":
            parts.append([])
        for a, b in zip(v[::2], v[1::2]):
            x, y = (a, b) if command.isupper() else (x + a, y + b)
            parts[-1].append((x, y))
    return parts


def shapes(svg: ET.Element, kind: str, box: tuple) -> list[list[list[tuple[float, float]]]]:
    """Obiekty z rysunku w metrach; każdy to lista łamanych albo [[punkt]]."""
    west, south, east, north = box
    sx, sy = (east - west) / PIXELS, (north - south) / PIXELS
    href = "{http://www.w3.org/1999/xlink}href"
    paths = {e.get("id"): e.get("d", "") for e in svg.iter("{http://www.w3.org/2000/svg}path")}
    found = {}
    for use in svg.iter("{http://www.w3.org/2000/svg}use"):
        at = re.search(r"translate\(\s*(-?[\d.]+)[\s,]+(-?[\d.]+)", use.get("transform", ""))
        d = paths.get((use.get(href) or use.get("href") or "")[1:])
        if kind == "point" and at:
            parts = [[(float(at[1]), float(at[2]))]]
        elif kind != "point" and d:                                 # ten sam obrys bywa rysowany drugi raz, jako ramka
            parts = path_parts(d)
        else:
            continue
        parts = [[(west + x * sx, north - y * sy) for x, y in p] for p in parts]
        found[repr(parts)] = parts
    return list(found.values())


def extent(objects: list) -> tuple:
    xs, ys = zip(*(p for o in objects for part in o for p in part))
    return min(xs), min(ys), max(xs), max(ys)


def read(identifier: str, register: str, kind: str) -> tuple[list, float] | None:
    """Obiekty i rozmiar piksela w metrach albo None, gdy w rejestrze nie ma obiektu tego rodzaju."""
    box = POLAND
    while True:
        objects = shapes(drawing(identifier, register, kind, box), kind, box)
        pixel = (box[2] - box[0]) / PIXELS
        if not objects:
            if box is POLAND:
                return None
            raise NidError("obrys zniknął przy przybliżaniu, spróbuj ponownie")
        w, s, e, n = extent(objects)
        # zapas musi objąć także niedokładność bieżącego rysunku, bo usługa przycina to, co wystaje za okno
        side = max(max(e - w, n - s) * 1.2 + 40 * pixel, SMALLEST)
        if side > (box[2] - box[0]) * 0.8:
            return objects, pixel
        x, y = (w + e) / 2, (s + n) / 2
        box = (x - side / 2, y - side / 2, x + side / 2, y + side / 2)


# ---------- geometria ----------
def area(ring: list) -> float:
    """Pole ze znakiem; dodatnie, gdy pierścień biegnie przeciwnie do ruchu wskazówek zegara."""
    x0, y0 = ring[0]
    return sum((a[0] - x0) * (b[1] - y0) - (b[0] - x0) * (a[1] - y0) for a, b in zip(ring, ring[1:])) / 2


def inside(ring: list, point: tuple) -> bool:
    x, y = point
    return sum((a[1] > y) != (b[1] > y) and x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]
               for a, b in zip(ring, ring[1:])) % 2 == 1


def polygons(parts: list, pixel: float) -> list:
    """Pierścienie jednego obiektu → poligony z dziurami."""
    rings = []
    for p in parts:
        p = [(round(x, 2), round(y, 2)) for x, y in p]
        ring = [q for i, q in enumerate(p) if not i or q != p[i - 1]]
        # usługa zaokrągla kolejne kroki, więc obrys domyka się z małą luką
        if len(ring) > 2 and math.dist(ring[0], ring[-1]) < max(0.1, pixel):
            ring.pop()
        if len(ring) > 2:
            rings.append(ring + ring[:1])
    rings.sort(key=lambda r: -abs(area(r)))
    out = []
    for i, ring in enumerate(rings):
        around = [o for o in rings[:i] if inside(o, ring[0])]
        hole = len(around) % 2 == 1
        ring = ring if (area(ring) > 0) != hole else ring[::-1]     # obrys w lewo, dziury w prawo, jak chce GeoJSON
        if hole:
            next(p for p in out if p["outer"] is around[-1])["rings"].append(ring)
        else:
            out.append({"outer": rings[i], "rings": [ring]})
    return [p["rings"] for p in out]


def geometry(objects: list, kind: str, pixel: float) -> dict:
    if kind == "polygon":
        name, items = "Polygon", [p for o in objects for p in polygons(o, pixel)]
    elif kind == "line":
        name, items = "LineString", [[(round(x, 2), round(y, 2)) for x, y in part] for o in objects for part in o if len(part) > 1]
    else:
        name, items = "Point", [(round(x, 2), round(y, 2)) for o in objects for part in o for x, y in part]
    if not items:
        raise NidError("obrys w rejestrze jest pusty")
    return {"type": name, "coordinates": items[0]} if len(items) == 1 else {"type": f"Multi{name}", "coordinates": items}


def wgs84(x: float, y: float) -> tuple[float, float]:
    """PL-1992 → długość i szerokość geograficzna (odwrotne odwzorowanie Gaussa-Krügera, elipsoida GRS80)."""
    f = 1 / 298.257222101
    n = f / (2 - f)
    radius = 6378137 / (1 + n) * (1 + n**2 / 4 + n**4 / 64) * 0.9993
    xi, eta = (y + 5300000) / radius, (x - 500000) / radius
    b = (n / 2 - 2 * n**2 / 3 + 37 * n**3 / 96, n**2 / 48 + n**3 / 15, 17 * n**3 / 480)
    xi, eta = (xi - sum(c * math.sin(2 * k * xi) * math.cosh(2 * k * eta) for k, c in enumerate(b, 1)),
               eta - sum(c * math.cos(2 * k * xi) * math.sinh(2 * k * eta) for k, c in enumerate(b, 1)))
    chi = math.asin(math.sin(xi) / math.cosh(eta))
    d = (2 * n - 2 * n**2 / 3 - 2 * n**3, 7 * n**2 / 3 - 8 * n**3 / 5, 56 * n**3 / 15)
    lat = chi + sum(c * math.sin(2 * k * chi) for k, c in enumerate(d, 1))
    return round(19 + math.degrees(math.atan2(math.sinh(eta), math.cos(xi))), 8), round(math.degrees(lat), 8)


def convert(c):
    return wgs84(*c) if isinstance(c[0], float) else [convert(i) for i in c]


# ---------- całość ----------
def descriptions() -> dict:
    """Opisy zabytków archeologicznych z otwartych danych NID, jeden plik (3 MB) na całe uruchomienie."""
    return {r["inspireId"]: r for r in json.loads(fetch(LIST))["data"]}


def monument(identifier: str, about: dict | None = None) -> dict:
    """Zabytek jako obiekt GeoJSON w EPSG:2180."""
    match = ID.search(identifier)
    if not match:
        raise NidError("to nie jest identyfikator INSPIRE, np. PL.1.9.ZIPOZ.NID_A_26_AR.21909")
    identifier, register = match[0], match[1]
    if register not in REGISTERS:
        raise NidError("to nie jest numer z rejestru zabytków; dla samej ewidencji NID nie udostępnia obrysów")
    for kind in SYMBOLS:
        if result := read(identifier, register, kind):
            break
    else:
        raise NidError("w usłudze NID nie ma położenia zabytku o tym numerze")
    objects, pixel = result
    shape = geometry(objects, kind, pixel)
    properties = {"inspire_id": identifier}
    if row := (about or {}).get(identifier):
        properties |= {re.sub(r"[A-Z]", lambda m: "_" + m[0].lower(), k): v for k, v in row.items() if k != "inspireId"}
    if kind == "polygon":
        all_rings = [shape["coordinates"]] if shape["type"] == "Polygon" else shape["coordinates"]
        properties["powierzchnia_m2"] = round(sum(area(r) for p in all_rings for r in p))
    properties |= {"piksel_m": round(pixel, 3), "zrodlo": "Narodowy Instytut Dziedzictwa, CC BY 4.0",
                   "pobrano": time.strftime("%Y-%m-%d"),
                   "strona": f"https://zabytek.pl/pl/obiekty/zabytek?inspire_id={identifier}&rejestr=rejestr-zabytkow"}
    return {"type": "Feature", "id": identifier, "properties": properties, "geometry": shape}


def main() -> int:
    p = argparse.ArgumentParser(description="Poligony zabytków z rejestru NID na podstawie identyfikatorów INSPIRE.")
    p.add_argument("id", nargs="*", help="identyfikator INSPIRE albo adres strony zabytku")
    p.add_argument("--plik", help="plik tekstowy lub CSV, z którego zostaną wybrane wszystkie identyfikatory")
    p.add_argument("-o", "--wynik", help="plik GeoJSON; bez tej opcji wynik trafia na ekran")
    p.add_argument("--wgs84", action="store_true", help="współrzędne w stopniach zamiast EPSG:2180")
    a = p.parse_args()
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    wanted = list(a.id)
    if a.plik:
        try:
            with open(a.plik, encoding="utf-8", errors="replace") as f:
                wanted += [m[0] for m in ID.finditer(f.read())]
        except OSError as e:
            p.error(f"nie można odczytać pliku: {e}")
    if not wanted:
        p.error("podaj identyfikator albo --plik")

    about, features, failed = {}, [], 0
    if any("NID_A_" in w for w in wanted):
        try:
            about = descriptions()
        except (NidError, ValueError, KeyError) as e:
            print(f"Bez opisów stanowisk: {e}", file=sys.stderr)
    for identifier in dict.fromkeys(wanted):
        try:
            f = monument(identifier, about)
        except NidError as e:
            failed += 1
            print(f"{identifier}: {e}", file=sys.stderr)
            continue
        q = f["properties"]
        size = f", {q['powierzchnia_m2'] / 10000:.2f} ha" if "powierzchnia_m2" in q else ""
        print(f"{f['id']}: {q.get('nazwa', 'bez opisu')}, {f['geometry']['type']}{size}"
              f", położenie: {q.get('dokladnosc_polozenia', 'brak oceny')}", file=sys.stderr)
        if a.wgs84:
            f["geometry"]["coordinates"] = convert(f["geometry"]["coordinates"])
        features.append(f)
    if not features:
        return 1
    result = {"type": "FeatureCollection", "features": features}
    if not a.wgs84:
        result["crs"] = {"type": "name", "properties": {"name": "urn:ogc:def:crs:EPSG::2180"}}
    text = json.dumps(result, ensure_ascii=False)
    if a.wynik:
        with open(a.wynik, "w", encoding="utf-8") as f:
            f.write(text)
        print(f"Zapisano {len(features)} w {a.wynik}", file=sys.stderr)
    else:
        print(text)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
