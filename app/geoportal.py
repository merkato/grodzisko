"""Klient usług GUGiK: skorowidze LIDAR (WFS), pobieranie LAZ, wyszukiwarka adresów."""
from __future__ import annotations

import os
import re
import threading
import time
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlparse

import httpx
from shapely.geometry import Polygon
from shapely.ops import unary_union

WFS = "https://mapy.geoportal.gov.pl/wss/service/PZGIK/DanePomiaroweLidar{system}/WFS/Skorowidze"
UUG = "https://services.gugik.gov.pl/uug/"
SYSTEMS = ("KRON86", "EVRF2007")
LAZ_HOST = "opendata.geoportal.gov.pl"
GML = "{http://www.opengis.net/gml/3.2}"
GUGIK = "{http://www.gugik.gov.pl}"
PAGE = 500

client = httpx.Client(timeout=httpx.Timeout(60, connect=15), follow_redirects=False,
                      headers={"User-Agent": "grodzisko/0.1"},
                      limits=httpx.Limits(max_connections=16))


class GeoportalError(RuntimeError):
    pass


@dataclass(frozen=True)
class Tile:
    url: str
    sheet: str
    system: str          # układ wysokości
    year: int
    date: str
    density: float       # pkt/m² według metadanych
    crs: str             # układ XY
    ring: tuple          # ((e, n), ...)

    @property
    def filename(self) -> str:
        return Path(urlparse(self.url).path).name


def _get(url: str, params: dict | None = None, tries: int = 3) -> httpx.Response:
    for attempt in range(tries):
        try:
            r = client.get(url, params=params)
            r.raise_for_status()
            return r
        except httpx.HTTPError as exc:
            if attempt == tries - 1:
                raise GeoportalError(f"Geoportal nie odpowiada ({type(exc).__name__})") from exc
            time.sleep(1.5 * (attempt + 1))
    raise AssertionError


@lru_cache(maxsize=4)
def _layers(system: str, _day: int) -> tuple[str, ...]:
    """Nazwy warstw (po jednej na rok) – czytane z usługi, więc nowe lata pojawią się same."""
    r = _get(WFS.format(system=system), {"SERVICE": "WFS", "REQUEST": "GetCapabilities"})
    return tuple(sorted(set(re.findall(r"<(?:wfs:)?Name>([^<]*LIDAR\d{4})</", r.text))))


def parse_features(xml: bytes, system: str) -> list[Tile]:
    tiles = []
    root = ET.fromstring(xml)
    if root.tag.endswith("ExceptionReport"):
        raise GeoportalError("Geoportal zwrócił błąd skorowidza")
    for member in root.iter("{http://www.opengis.net/wfs/2.0}member"):
        for feat in member:
            def text(name: str) -> str:
                el = feat.find(GUGIK + name)
                return "".join(el.itertext()).strip() if el is not None else ""
            url, pos = text("url_do_pobrania"), feat.find(f".//{GML}posList")
            parsed = urlparse(url)
            if pos is None or parsed.hostname != LAZ_HOST or not parsed.path.lower().endswith((".laz", ".las")):
                continue
            v = [float(t) for t in (pos.text or "").split()]
            number = re.search(r"\d+(?:[.,]\d+)?", text("char_przestrz"))
            tiles.append(Tile(
                url="https://" + LAZ_HOST + parsed.path, sheet=text("godlo"), system=system,
                year=int(text("akt_rok") or 0), date=text("akt_data"),
                density=float(number.group().replace(",", ".")) if number else 0.0,
                crs=text("uklad_xy"),
                ring=tuple(zip(v[1::2], v[0::2])),  # usługa podaje N,E → zapisujemy E,N
            ))
    return tiles


def _query(system: str, layer: str, bbox: tuple) -> list[Tile]:
    w, s, e, n = bbox
    out: list[Tile] = []
    while True:
        r = _get(WFS.format(system=system), {
            "SERVICE": "WFS", "VERSION": "2.0.0", "REQUEST": "GetFeature", "TYPENAMES": layer,
            "COUNT": PAGE, "STARTINDEX": len(out), "SRSNAME": "urn:ogc:def:crs:EPSG::2180",
            "BBOX": f"{s:.1f},{w:.1f},{n:.1f},{e:.1f},urn:ogc:def:crs:EPSG::2180"})
        page = parse_features(r.content, system)
        out += page
        if len(page) < PAGE:
            return out


@lru_cache(maxsize=64)
def _find(bbox: tuple, day: int) -> tuple[Tile, ...]:
    with ThreadPoolExecutor(8) as ex:
        layers = list(ex.map(lambda s: _layers(s, day), SYSTEMS))
        jobs = [ex.submit(_query, s, layer, bbox) for s, ls in zip(SYSTEMS, layers) for layer in ls]
        found = {t.url: t for j in jobs for t in j.result()}
    return tuple(found.values())


@lru_cache(maxsize=4096)
def file_size(url: str) -> int:
    r = client.head(url)
    r.raise_for_status()
    return int(r.headers.get("content-length", 0))


def _sizes(tiles: list[Tile]) -> int | None:
    if not tiles:
        return 0
    try:
        with ThreadPoolExecutor(8) as ex:
            return sum(ex.map(lambda t: file_size(t.url), tiles))
    except httpx.HTTPError:
        return None


def datasets(ring: list, buffer: float = 0, cached: Path | None = None) -> list[dict]:
    """Grupuje arkusze w naloty (układ wysokości + rok) i ustawia najlepszy na początku.

    Układów wysokości nigdy nie mieszamy: KRON86 i EVRF2007 różnią się o kilkanaście cm, więc na
    styku powstałby sztuczny uskok. Roczniki w jednym układzie łączymy tylko wtedy, gdy żaden
    pojedynczy nie pokrywa całego obszaru, i oznaczamy to w wyniku (`mixed`).
    """
    aoi = Polygon(ring)
    area = aoi.buffer(buffer, join_style="mitre") if buffer else aoi
    tiles = _find(tuple(round(v, 1) for v in area.bounds), int(time.time() // 86400))
    groups: dict[tuple, list[Tile]] = {}
    for t in tiles:
        if Polygon(t.ring).intersects(area):
            groups.setdefault((t.system, t.year), []).append(t)

    def covered(ts):
        return unary_union([Polygon(t.ring) for t in ts]).intersection(aoi).area / aoi.area

    def describe(system, years, ts):
        dates = sorted(t.date for t in ts if t.date)
        return {"id": f"{system}-{'+'.join(map(str, years))}", "system": system, "years": years,
                "mixed": len(years) > 1, "dates": [dates[0], dates[-1]] if dates else [],
                "density": min(t.density for t in ts), "coverage": round(covered(ts), 3), "tiles": ts}

    out = []
    for system in SYSTEMS:
        single = [describe(system, [y], ts) for (s, y), ts in groups.items() if s == system]
        single = [g for g in single if g["coverage"] >= 0.005]
        single.sort(key=lambda g: (g["coverage"], g["years"]), reverse=True)
        if len(single) > 1 and single[0]["coverage"] < 0.995:
            chosen, years, cover = [], [], 0.0
            for g in single:
                now = covered(chosen + g["tiles"])
                if now > cover + 0.005:
                    chosen, years, cover = chosen + g["tiles"], years + g["years"], now
            if len(years) > 1:
                out.append(describe(system, sorted(years), chosen))
        out += single
    out.sort(key=lambda g: (round(g["coverage"], 2), not g["mixed"], g["density"], max(g["years"])), reverse=True)
    for g in out:
        g["bytes"] = _sizes(g["tiles"])
        g["missing"] = _sizes([t for t in g["tiles"] if not (cached and (cached / t.filename).exists())])
    return out


def public(group: dict) -> dict:
    return {**group, "tiles": [{k: v for k, v in asdict(t).items() if k in ("sheet", "ring")}
                               for t in group["tiles"]]}


_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def download(tile: Tile, folder: Path, progress, cancelled) -> Path:
    """Pobiera arkusz do pamięci podręcznej; przerwane pobieranie jest wznawiane."""
    target = folder / tile.filename
    with _locks_guard:
        lock = _locks.setdefault(tile.filename, threading.Lock())
    with lock:
        if target.exists():
            progress(target.stat().st_size)
            return target
        folder.mkdir(parents=True, exist_ok=True)
        part = target.with_suffix(".part")
        counted = 0
        for attempt in range(4):
            have = part.stat().st_size if part.exists() else 0
            try:
                with client.stream("GET", tile.url, headers={"Range": f"bytes={have}-"} if have else {}) as r:
                    if r.status_code == 416:
                        part.unlink()
                        raise httpx.ReadError("zły zakres")
                    r.raise_for_status()
                    resumed = r.status_code == 206
                    have = have if resumed else 0
                    total = have + int(r.headers.get("content-length", 0))
                    progress(have - counted)
                    counted = have
                    with part.open("ab" if resumed else "wb") as f:
                        for chunk in r.iter_bytes(1 << 18):
                            if cancelled():
                                raise InterruptedError
                            f.write(chunk)
                            counted += len(chunk)
                            progress(len(chunk))
                if counted < total:
                    raise httpx.ReadError("plik niepełny")
                os.replace(part, target)
                return target
            except httpx.HTTPError as exc:
                if attempt == 3:
                    raise GeoportalError(f"Nie udało się pobrać arkusza {tile.sheet}") from exc
                time.sleep(2 * (attempt + 1))
    raise AssertionError


def geocode(q: str) -> list[dict]:
    r = _get(UUG, {"request": "GetAddress", "address": q}, tries=2)
    try:
        results = (r.json() or {}).get("results") or {}
    except ValueError:
        return []
    out = []
    for item in results.values():
        try:
            x, y = float(item["x"]), float(item["y"])
        except (KeyError, TypeError, ValueError):
            continue
        name = " ".join(str(p) for p in (item.get("city"), item.get("street"), item.get("number")) if p)
        where = ", ".join(p for p in (item.get("commune"), item.get("county"), item.get("voivodeship")) if p)
        out.append({"name": name or q, "where": where, "x": x, "y": y})
    return out[:12]
