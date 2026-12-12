"""Obszary użytkownika: zapis na dysku, kolejka obliczeń, pamięć podręczna obrazów."""
from __future__ import annotations

import io
import json
import logging
import os
import re
import shutil
import threading
import uuid
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import rasterio
import rasterio.enums
from PIL import Image
from rasterio.features import rasterize as burn
from rasterio.transform import from_origin
from scipy import ndimage as ndi
from shapely.geometry import Polygon
from shapely.ops import unary_union

from . import dtm, geoportal, relief, store

log = logging.getLogger("grodzisko")
DATA = Path(os.environ.get("GRODZISKO_DATA", Path(__file__).resolve().parent.parent / "data"))
LAZ, AREAS = DATA / "laz", DATA / "areas"
PAD = 60.0                 # zapas wokół obszaru, żeby filtry nie miały artefaktów na brzegu
MAX_PIXELS = int(float(os.environ.get("GRODZISKO_MAX_MPX", 40)) * 1e6)
GAP = 2.0                  # dalej niż tyle metrów od punktu gruntu teren jest zgadywany

runner = ThreadPoolExecutor(2)       # drugie miejsce, żeby duże pobieranie nie blokowało małych obszarów
compute_lock = threading.RLock()   # numba: jedna równoległa pętla naraz
build_lock = threading.Lock()      # dwa duże modele naraz mogłyby nie zmieścić się w pamięci
jobs: dict[str, dict] = {}
_files = threading.RLock()         # zapis i usuwanie plików obszaru


MAX_SAMPLES = 4000        # punkty przekroju


class AreaError(ValueError):
    pass


class Cache:
    def __init__(self, limit):
        self.limit, self.used, self.items = limit, 0, OrderedDict()

    @staticmethod
    def size(v):
        if isinstance(v, np.ndarray):
            return v.nbytes
        return sum(Cache.size(x) for x in v) if isinstance(v, tuple) else 64

    def get(self, key, make):
        if key in self.items:
            self.items.move_to_end(key)
            return self.items[key]
        value = make()
        self.items[key] = value
        self.used += self.size(value)
        while self.used > self.limit and len(self.items) > 1:
            self.used -= self.size(self.items.popitem(last=False)[1])
        return value

    def drop(self, area_id):
        for k in [k for k in self.items if k[0] == area_id]:
            self.used -= self.size(self.items.pop(k))


cache = Cache(int(float(os.environ.get("GRODZISKO_CACHE_GB", 1.5)) * 1e9))


# ---------- zapis ----------

def folder(area_id: str) -> Path:
    if not re.fullmatch(r"[0-9a-f]{12}", area_id):
        raise KeyError(area_id)
    return AREAS / area_id


def load(area_id: str) -> dict:
    path = folder(area_id) / "area.json"
    if not path.exists():
        raise KeyError(area_id)
    meta = json.loads(path.read_text("utf8"))
    job = jobs.get(area_id)
    if job:
        meta["job"] = {k: v for k, v in job.items() if k not in ("cancel", "future", "owner")}
    elif meta["status"] == "processing" and meta.get("previous"):
        meta = meta["previous"] | {"notice": "Zmianę zasięgu przerwało zamknięcie programu. Widzisz poprzedni zasięg."}
    elif meta["status"] == "processing":
        meta.update(status="error", error="Obliczenia przerwało zamknięcie programu. Uruchom je ponownie.")
    return meta


def save(meta: dict):
    path = folder(meta["id"]) / "area.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps({k: v for k, v in meta.items() if k != "job"}, ensure_ascii=False, indent=1), "utf8")
    os.replace(tmp, path)


def list_all() -> list[dict]:
    out = []
    for p in AREAS.glob("*/area.json"):
        try:
            out.append(load(p.parent.name))
        except (KeyError, ValueError, OSError):
            log.warning("Pomijam uszkodzony obszar %s", p.parent.name)
    return sorted(out, key=lambda m: m["created"], reverse=True)


def delete(area_id: str):
    path = folder(area_id)
    cancel(area_id)
    with compute_lock, _files:
        cache.drop(area_id)
        shutil.rmtree(path, ignore_errors=True)


# ---------- obliczenia ----------

def check_ring(ring) -> list:
    poly = Polygon(ring)
    if not poly.is_valid or poly.area < 100:
        raise AreaError("Zaznaczony kształt jest nieprawidłowy: linie się przecinają albo obszar jest zbyt mały.")
    return [[round(x, 2), round(y, 2)] for x, y in poly.exterior.coords]


def check_size(ring, res):
    _, _, cols, rows = dtm.grid_for(Polygon(ring).bounds, res, PAD)
    if cols * rows > MAX_PIXELS:
        raise AreaError("Obszar jest za duży dla tej dokładności. Zmniejsz go albo wybierz większe oczko.")


def create(ring, dataset_id, res, ground, name, replace: str | None = None, owner: str = "admin",
           hidden: bool = False) -> dict:
    """Nowy obszar albo (`replace`) nowy zasięg istniejącego. Poprzedni wynik zostaje do czasu policzenia nowego."""
    previous = None
    if replace:
        previous = {k: v for k, v in load(replace).items() if k not in ("job", "notice")}
        if previous["status"] == "processing":
            raise AreaError("Ten obszar jest właśnie przeliczany. Poczekaj albo przerwij obliczenia.")
        if previous["status"] != "ready":
            previous = None
    ring = check_ring(ring)
    check_size(ring, res)
    found = next((d for d in geoportal.datasets(ring, PAD) if d["id"] == dataset_id), None)
    if not found:
        raise AreaError("Wybrany nalot nie obejmuje tego obszaru.")
    store.too_big(found["bytes"])
    meta = {
        "id": replace or uuid.uuid4().hex[:12], "name": name.strip()[:80] or "Bez nazwy", "ring": ring,
        "res": res, "ground": ground, "created": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "status": "processing", "dataset": {k: v for k, v in found.items() if k != "tiles"},
        "sheets": [t.sheet for t in found["tiles"]], "owner": owner, "hidden": hidden,
    }
    if previous:
        meta.update(created=previous["created"], previous=previous)
    save(meta)
    jobs[meta["id"]] = {"step": "queued", "fraction": 0.0, "done": 0, "total": found["bytes"], "owner": owner,
                        "cancel": threading.Event()}
    job = jobs[meta["id"]]
    job["future"] = runner.submit(_run, meta, job, found["tiles"])
    return load(meta["id"])


def cancel(area_id: str):
    job = jobs.get(area_id)
    if job:
        job["cancel"].set()
        if job["future"].cancel():      # czekał w kolejce, więc nikt inny po nim nie posprząta
            _give_up(json.loads((folder(area_id) / "area.json").read_text("utf8")))
            jobs.pop(area_id, None)


def _give_up(meta, notice=None):
    """Po przerwaniu: wraca poprzedni zasięg, a jeśli go nie było, obszar znika."""
    with _files:
        if not folder(meta["id"]).exists():
            return
        if meta.get("previous"):
            save(meta["previous"] | ({"notice": notice} if notice else {}))
        else:
            shutil.rmtree(folder(meta["id"]), ignore_errors=True)


def _run(meta, job, tiles):
    stop = job["cancel"].is_set
    guard = threading.Lock()
    try:
        job["step"] = "download"

        def got(n):
            with guard:
                job["done"] += n
                if job["total"]:
                    job["fraction"] = min(job["done"] / job["total"], 1)

        res = meta["res"]
        bounds = Polygon(meta["ring"]).bounds
        west, north, cols, rows = grid = dtm.grid_for(bounds, res, PAD)
        with store.room_for(tiles, LAZ, stop):
            with ThreadPoolExecutor(3) as ex:
                paths = list(ex.map(lambda t: geoportal.download(t, LAZ, got, stop), tiles))
            job.update(step="terrain", fraction=0.0)
            with build_lock:
                dem, distance, stats = dtm.build(
                    [(p, t.crs) for p, t in zip(paths, tiles)], grid, res, meta["ground"],
                    lambda f: job.update(fraction=f), stop)
        if stop():
            raise InterruptedError
        transform = from_origin(west, north, res, res)
        # tam, gdzie nalot nie sięga, obraz zostaje przezroczysty zamiast pokazywać wymyślony teren
        covered = Polygon(meta["ring"]).intersection(unary_union([Polygon(t.ring) for t in tiles]))
        inside = burn([(covered, 1)], (rows, cols), transform=transform, dtype="uint8")
        profile = dict(driver="GTiff", width=cols, height=rows, crs="EPSG:2180", transform=transform,
                       tiled=True, compress="deflate")
        flags = inside | ((distance > GAP).astype("uint8") << 1)
        stats["gaps"] = round(float((distance[inside == 1] > GAP).mean()), 4)
        home = folder(meta["id"])
        for name, data, extra in (("dem", dem, {"predictor": 3}), ("flags", flags, {})):
            with rasterio.open(home / f"{name}.new", "w", count=1, dtype=data.dtype, **extra, **profile) as f:
                f.write(data, 1)
        done = {k: v for k, v in meta.items() if k != "previous"}
        done.update(status="ready", grid=[west, north, cols, rows], stats=stats,
                    updated=datetime.now(timezone.utc).isoformat(timespec="seconds"))
        with compute_lock, _files:
            if stop():
                raise InterruptedError
            for name in ("dem", "flags"):
                os.replace(home / f"{name}.new", home / f"{name}.tif")
            cache.drop(meta["id"])
            save(done)
    except InterruptedError:
        _give_up(meta)
    except Exception as exc:
        log.exception("Obliczenia nie powiodły się")
        known = isinstance(exc, (geoportal.GeoportalError, ValueError))
        message = str(exc) if known else "Nieoczekiwany błąd obliczeń. Szczegóły są w logu programu."
        if meta.get("previous"):
            _give_up(meta, f"Nie udało się zmienić zasięgu: {message} Widzisz poprzedni zasięg.")
        elif folder(meta["id"]).exists():
            meta.update(status="error", error=message)
            save(meta)
    finally:
        if jobs.get(meta["id"]) is job:
            jobs.pop(meta["id"])


# ---------- obraz ----------

def ready(area_id) -> dict:
    meta = load(area_id)
    if meta["status"] != "ready":
        raise AreaError("Ten obszar nie jest jeszcze gotowy.")
    return meta


def _raster(area_id, name):
    def read():
        with rasterio.open(folder(area_id) / f"{name}.tif") as f:
            return f.read(1)
    return cache.get((area_id, name), read)


def _terrain(meta, smooth):
    dem = _raster(meta["id"], "dem")
    if not smooth:
        return dem
    return cache.get((meta["id"], "denoised", smooth), lambda: relief.denoise(dem, meta["res"], smooth))


def _measure(meta, name, scale, smooth):
    dem = _terrain(meta, smooth)
    return cache.get((meta["id"], name, scale, smooth), lambda: relief.MEASURES[name](dem, meta["res"], scale))


def rendered(meta, view, scale, contrast, azimuth, altitude, smooth=0.0):
    """RGB uint8 całego rastra oraz legenda."""
    if view not in relief.VIEW_IDS:
        raise AreaError("Nieznany widok")
    area_id = meta["id"]
    used = next(v["controls"] for v in relief.VIEWS if v["id"] == view)
    key = (area_id, "image", view, scale if "scale" in used else 0, contrast, smooth,
           *((azimuth, altitude) if "light" in used else ()))

    def layer(name, s):
        return _measure(meta, name, s, smooth)

    def make():
        mask = (_raster(area_id, "flags") & 1).astype(bool)
        image, legend = relief.compose(view, layer, mask, scale=scale, contrast=contrast,
                                       azimuth=azimuth, altitude=altitude)
        return (np.clip(image, 0, 1) * 255 + .5).astype(np.uint8), (legend,)

    with compute_lock:
        image, legend = cache.get(key, make)
        return image, legend[0], _raster(area_id, "flags")


def window(meta, bbox, size, show_gaps, **params) -> bytes:
    """Wycinek obrazu dla mapy, w rozdzielczości ekranu."""
    image, _, flags = rendered(meta, **params)
    west, north, cols, rows = meta["grid"]
    res = meta["res"]
    width, height = size
    sx, sy = (bbox[2] - bbox[0]) / width, (bbox[3] - bbox[1]) / height
    x0 = max(0, int(np.floor((west - bbox[0]) / sx)))
    x1 = min(width, int(np.ceil((west + cols * res - bbox[0]) / sx)))
    y0 = max(0, int(np.floor((bbox[3] - north) / sy)))
    y1 = min(height, int(np.ceil((bbox[3] - north + rows * res) / sy)))
    canvas = Image.new("RGBA", (width, height))
    if x1 > x0 and y1 > y0:
        # zasięg w pikselach rastra
        a = (bbox[0] + x0 * sx - west) / res, (bbox[0] + x1 * sx - west) / res
        b = (north - bbox[3] + y0 * sy) / res, (north - bbox[3] + y1 * sy) / res
        c0, c1 = max(0, int(a[0]) - 4), min(cols, int(np.ceil(a[1])) + 4)
        r0, r1 = max(0, int(b[0]) - 4), min(rows, int(np.ceil(b[1])) + 4)
        part = flags[r0:r1, c0:c1]
        rgb = image[r0:r1, c0:c1]
        if show_gaps:
            rgb = rgb.copy()
            holes = (part & 2) > 0
            rgb[holes] = (rgb[holes] * .45 + np.array([214, 0, 140]) * .55).astype(np.uint8)
        piece = Image.fromarray(np.dstack([rgb, (part & 1) * np.uint8(255)]))
        box = (max(a[0] - c0, 0), max(b[0] - r0, 0), min(a[1] - c0, c1 - c0), min(b[1] - r0, r1 - r0))
        method = Image.Resampling.BOX if sx > res * 1.01 else Image.Resampling.BICUBIC
        canvas.paste(piece.resize((x1 - x0, y1 - y0), method, box=box), (x0, y0))
    buf = io.BytesIO()
    canvas.save(buf, "PNG", compress_level=1)
    return buf.getvalue()


def elevation(meta, x, y):
    west, north, cols, rows = meta["grid"]
    c, r = int((x - west) / meta["res"]), int((north - y) / meta["res"])
    if not (0 <= c < cols and 0 <= r < rows):
        return None
    with compute_lock:
        flags = _raster(meta["id"], "flags")[r, c]
        return round(float(_raster(meta["id"], "dem")[r, c]), 2) if flags & 1 else None


def profile(meta, start, end) -> dict:
    """Wysokości wzdłuż odcinka, z modelu bez wygładzania. Końce poza obszarem są obcięte, a `gaps` to oszacowane miejsca."""
    west, north, *_ = meta["grid"]
    res = meta["res"]
    a, b = np.array(start, float), np.array(end, float)
    length = float(np.hypot(*(b - a)))
    if not length:
        raise AreaError("Początek i koniec przekroju są w tym samym miejscu.")
    n = min(int(np.ceil(length / res)), MAX_SAMPLES) + 1
    with compute_lock:
        dem, flags = _raster(meta["id"], "dem"), _raster(meta["id"], "flags")
    rows, cols = dem.shape

    def sample(p, q):
        x, y = (p[:, None] + (q - p)[:, None] * np.linspace(0, 1, n))
        c, r = (x - west) / res, (north - y) / res
        ok = (c >= 0) & (c < cols) & (r >= 0) & (r < rows)
        flag = np.where(ok, flags[np.clip(r, 0, rows - 1).astype(int), np.clip(c, 0, cols - 1).astype(int)], 0)
        return c, r, flag
    inside = np.flatnonzero(sample(a, b)[2] & 1)
    if len(inside) < 2:
        raise AreaError("Przekrój musi przechodzić przez obszar.")
    if inside[0] > 0 or inside[-1] < n - 1:       # po obcięciu liczymy od nowa, żeby próbki były równo rozłożone
        t = inside[[0, -1]] / (n - 1)
        a, b = a + (b - a) * t[0], a + (b - a) * t[1]
        length = float(np.hypot(*(b - a)))
        n = min(int(np.ceil(length / res)), MAX_SAMPLES) + 1
    c, r, flag = sample(a, b)
    z = ndi.map_coordinates(dem, [r - .5, c - .5], order=1, mode="nearest", output=np.float64)
    return {"line": [a.round(2).tolist(), b.round(2).tolist()], "length": round(length, 2),
            "z": [round(v, 2) if f & 1 else None for v, f in zip(z.tolist(), flag.tolist())],
            "gaps": np.flatnonzero(flag & 2).tolist()}


def heights(meta, size, smooth=0.0) -> tuple[bytes, dict]:
    """Siatka wysokości dla widoku 3D: najwyżej `size` oczek na dłuższym boku, uint16 (65535 = poza obszarem)."""
    with compute_lock:
        inside = (_raster(meta["id"], "flags") & 1).astype(bool)
        dem = _terrain(meta, smooth)
    west, north, *_ = meta["grid"]
    res = meta["res"]
    rr, cc = ndi.find_objects(inside.view(np.uint8))[0]
    inside, dem = inside[rr, cc], dem[rr, cc]
    k = max(1, -(-max(dem.shape) // size))
    rows, cols = dem.shape[0] // k, dem.shape[1] // k
    if min(rows, cols) < 2:
        raise AreaError("Obszar jest za mały na widok 3D.")

    def blocks(a):
        return a[:rows * k, :cols * k].reshape(rows, k, cols, k).mean((1, 3), dtype="float64")
    weight = blocks(inside)
    seen = weight >= .5
    z = blocks(np.where(inside, dem, 0)) / np.maximum(weight, 1e-9)
    low, high = float(z[seen].min()), float(z[seen].max())
    packed = np.full(z.shape, 65535, "<u2")
    packed[seen] = np.round((z[seen] - low) / max(high - low, 1e-6) * 65534)
    return packed.tobytes(), {"cols": cols, "rows": rows, "step": k * res, "res": res, "range": round(high - low, 3),
                              "west": west + cc.start * res, "north": north - rr.start * res}


def export(meta, what, **params) -> bytes:
    """GeoTIFF przycięty do obszaru: obraz widoku, NMT albo relief lokalny w metrach."""
    west, north, cols, rows = meta["grid"]
    res = meta["res"]
    if what == "view":
        data, _, flags = rendered(meta, **params)
        data = np.dstack([data, (flags & 1) * np.uint8(255)]).transpose(2, 0, 1)
    elif what in ("dem", "relief"):
        with compute_lock:
            flags = _raster(meta["id"], "flags")
            data = (_raster(meta["id"], "dem") if what == "dem"
                    else _measure(meta, "relief", params["scale"], params.get("smooth", 0.0)))
        data = np.where(flags & 1, data, np.float32(-9999))[None]
    else:
        raise AreaError("Nieznany rodzaj eksportu")
    rr, cc = ndi.find_objects(flags & 1)[0]
    data = data[:, rr, cc]
    profile = dict(driver="GTiff", count=data.shape[0], height=data.shape[1], width=data.shape[2],
                   dtype=data.dtype, crs="EPSG:2180", tiled=True, compress="deflate",
                   transform=from_origin(west + cc.start * res, north - rr.start * res, res, res))
    profile.update(dict(photometric="RGB", predictor=2) if what == "view"
                   else dict(nodata=-9999, predictor=3))
    with rasterio.MemoryFile() as mem:
        with mem.open(**profile) as f:
            if what == "view":   # bez tego QGIS potraktowałby przezroczystość jak zwykły kanał
                f.colorinterp = [rasterio.enums.ColorInterp[c] for c in ("red", "green", "blue", "alpha")]
            f.write(data)
            f.update_tags(SOFTWARE="Grodzisko", SOURCE=f"GUGiK LIDAR, {meta['dataset']['id']}",
                          VERTICAL_DATUM="PL-" + meta["dataset"]["system"] + "-NH",
                          **({k.upper(): str(v) for k, v in params.items()} if what != "dem" else {}))
            levels = [n for n in (2, 4, 8, 16) if min(f.width, f.height) // n >= 64]
            if levels:
                f.build_overviews(levels, rasterio.enums.Resampling.average)
        return mem.read()
