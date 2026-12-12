"""Chmura punktów LAZ → numeryczny model terenu (NMT)."""
from __future__ import annotations

import os
from pathlib import Path

import laspy
import numpy as np
from numba import njit
from pyproj import Transformer
from scipy import ndimage as ndi
from scipy.spatial import cKDTree

GROUND = 2
NOISE = (7, 18)


MAX_POINTS = int(float(os.environ.get("GRODZISKO_MAX_MPTS", 150)) * 1e6)   # 1 mln punktów to ok. 50 MB pamięci


def grid_for(bounds, res: float, pad: float):
    """Siatka wyrównana do wielokrotności rozdzielczości: (zachód, północ, kolumny, wiersze)."""
    w = np.floor((bounds[0] - pad) / res) * res
    s = np.floor((bounds[1] - pad) / res) * res
    e = np.ceil((bounds[2] + pad) / res) * res
    n = np.ceil((bounds[3] + pad) / res) * res
    return float(w), float(n), int(round((e - w) / res)), int(round((n - s) / res))


def _epsg(crs_name: str, easting: float) -> int:
    if "2000" in crs_name:  # PL-2000: pierwsza cyfra współrzędnej wschodniej to numer strefy
        return {5: 2176, 6: 2177, 7: 2178, 8: 2179}[int(easting // 1_000_000)]
    return 2180


def read_points(path: Path, crs_name: str, bounds, cancelled=lambda: False):
    """Czyta plik porcjami i zwraca (x, y, z, klasa) w EPSG:2180, tylko z podanego zasięgu."""
    w, s, e, n = bounds
    parts = []
    with laspy.open(path) as f:
        epsg = _epsg(crs_name, f.header.mins[0])
        to_1992 = None if epsg == 2180 else Transformer.from_crs(epsg, 2180, always_xy=True)
        for chunk in f.chunk_iterator(2_000_000):
            if cancelled():
                raise InterruptedError
            x, y = np.asarray(chunk.x), np.asarray(chunk.y)
            if to_1992:
                x, y = to_1992.transform(x, y)
            keep = (x >= w) & (x < e) & (y >= s) & (y < n)
            if keep.any():
                parts.append((x[keep], y[keep], np.asarray(chunk.z)[keep].astype(np.float64),
                              np.asarray(chunk.classification)[keep].astype(np.uint8)))
    if not parts:
        return tuple(np.empty(0, t) for t in (float, float, float, np.uint8))
    return tuple(np.concatenate(c) for c in zip(*parts))


def own_ground_filter(x, y, z, max_window=20.0, slope=0.35, tolerance=0.4):
    """Progresywny filtr morfologiczny (wariant SMRF). Maska punktów gruntu.

    Próg nachylenia jest celowo wyższy niż zwykle (0,15), żeby nie ścinać stromych wałów.
    """
    cell = 1.0
    col = ((x - x.min()) / cell).astype(np.int64)
    row = ((y - y.min()) / cell).astype(np.int64)
    low = np.full((row.max() + 1, col.max() + 1), np.inf)
    np.minimum.at(low, (row, col), z)
    empty = ~np.isfinite(low)
    if empty.any():
        idx = ndi.distance_transform_edt(empty, return_distances=False, return_indices=True)
        low = low[tuple(idx)]
    pits = ndi.grey_closing(low, size=3) - low > 1.0       # pojedyncze odbicia pod terenem
    low[pits] = ndi.median_filter(low, size=5)[pits]
    surface, objects = low, np.zeros(low.shape, bool)
    for radius in range(1, int(max_window / 2 / cell) + 1):
        opened = ndi.grey_opening(surface, size=2 * radius + 1)
        objects |= surface - opened > slope * radius * cell + 0.15
        surface = opened
    ground = low.copy()
    if objects.any() and not objects.all():
        idx = ndi.distance_transform_edt(objects, return_distances=False, return_indices=True)
        ground = ndi.gaussian_filter(low[tuple(idx)], 1.0)
        ground[~objects] = low[~objects]
    gy, gx = np.gradient(ground, cell)
    expected = ndi.map_coordinates(ground, [(y - y.min()) / cell - .5, (x - x.min()) / cell - .5],
                                   order=1, mode="nearest")
    steep = np.hypot(gx, gy)[row, col]
    return np.abs(z - expected) < tolerance + 0.7 * np.minimum(steep, 1.5)


@njit(cache=True)
def _accumulate(x, y, z, west, north, res, h, w, sigma, radius):
    m = np.zeros((h, w, 9))
    lo = np.full((h, w), np.inf, np.float32)
    hi = np.full((h, w), -np.inf, np.float32)
    hits = np.zeros((h, w), np.uint16)
    k = -0.5 / (sigma * sigma)
    for i in range(x.size):
        px, py = (x[i] - west) / res - .5, (north - y[i]) / res - .5
        c0, r0 = int(np.floor(px + .5)), int(np.floor(py + .5))
        if 0 <= r0 < h and 0 <= c0 < w and hits[r0, c0] < 65535:
            hits[r0, c0] += 1
        for r in range(max(0, r0 - radius), min(h, r0 + radius + 1)):
            dy = py - r
            for c in range(max(0, c0 - radius), min(w, c0 + radius + 1)):
                dx = px - c
                g = np.exp(k * (dx * dx + dy * dy))
                a = m[r, c]
                a[0] += g; a[1] += g * dx; a[2] += g * dy
                a[3] += g * dx * dx; a[4] += g * dx * dy; a[5] += g * dy * dy
                a[6] += g * z[i]; a[7] += g * dx * z[i]; a[8] += g * dy * z[i]
                if z[i] < lo[r, c]: lo[r, c] = z[i]
                if z[i] > hi[r, c]: hi[r, c] = z[i]
    return m, lo, hi, hits


@njit(cache=True)
def _solve(m, lo, hi, min_weight):
    h, w = lo.shape
    out = np.full((h, w), np.nan, np.float32)
    for r in range(h):
        for c in range(w):
            s, sx, sy, sxx, sxy, syy, sz, sxz, syz = m[r, c]
            if s < min_weight:
                continue
            mx, my, mz = sx / s, sy / s, sz / s
            vxx, vxy, vyy = sxx / s - mx * mx + .02, sxy / s - mx * my, syy / s - my * my + .02
            cxz, cyz = sxz / s - mx * mz, syz / s - my * mz
            det = vxx * vyy - vxy * vxy
            bx, by = (cxz * vyy - cyz * vxy) / det, (cyz * vxx - cxz * vxy) / det
            v = mz - bx * mx - by * my          # wartość płaszczyzny w środku oczka
            out[r, c] = min(max(v, lo[r, c]), hi[r, c])
    return out


@njit(cache=True)
def _membrane(a, rows, cols, iterations):
    """Wygładza wyłącznie luki (równanie Laplace'a, nadrelaksacja), nie ruszając pomiarów."""
    h, w = a.shape
    for _ in range(iterations):
        for i in range(rows.size):
            r, c = rows[i], cols[i]
            v = (a[max(r - 1, 0), c] + a[min(r + 1, h - 1), c] +
                 a[r, max(c - 1, 0)] + a[r, min(c + 1, w - 1)]) * .25
            a[r, c] += 1.7 * (v - a[r, c])


def rasterize(x, y, z, west, north, cols, rows, res):
    """Punkty gruntu → (NMT, odległość oczka od najbliższego punktu w metrach).

    W każdym oczku dopasowujemy płaszczyznę do okolicznych punktów (ruchome najmniejsze kwadraty).
    Zwykła średnia na stoku zależy od przypadkowego rozkładu punktów i daje ziarnisty szum.
    """
    if x.size < 10:
        raise ValueError("Za mało punktów gruntu w tym obszarze")
    base = float(np.median(z))
    m, lo, hi, hits = _accumulate(x, y, z - base, west, north, res, rows, cols, 0.7, 2)
    dem = _solve(m, lo, hi, 0.25)
    del m
    gap = np.isnan(dem)
    if gap.any():
        ok = ~gap
        edge = ok & ndi.binary_dilation(gap)
        rr, cc = np.nonzero(edge)
        gr, gc = np.nonzero(gap)
        k = min(8, rr.size)
        dist, idx = cKDTree(np.c_[rr, cc]).query(np.c_[gr, gc], k=k, workers=-1)
        dist, idx = dist.reshape(gr.size, k), idx.reshape(gr.size, k)
        weight = 1 / dist ** 2
        dem[gap] = (dem[rr, cc][idx] * weight).sum(1) / weight.sum(1)
        _membrane(dem, gr, gc, 200)
    distance = ndi.distance_transform_edt(hits == 0).astype(np.float32) * res
    return (dem + base).astype(np.float32), distance


def build(files, bounds_grid, res, mode="auto", progress=lambda f: None, cancelled=lambda: False):
    """files: [(ścieżka, układ XY)]. Zwraca (nmt, odległość, statystyki)."""
    west, north, cols, rows = bounds_grid
    bounds = (west - 2, north - rows * res - 2, west + cols * res + 2, north + 2)
    parts, seen, ground = [], 0, 0
    for i, (path, crs) in enumerate(files):
        part = read_points(path, crs, bounds, cancelled)
        seen += part[0].size
        ground += int((part[3] == GROUND).sum())
        parts.append(part)
        if mode == "classes" or (mode == "auto" and seen > 500_000 and ground > 0.05 * seen):
            # nalot jest sklasyfikowany: roślinność i budynki nie będą potrzebne, a w lesie to 90% pamięci
            parts = [tuple(c[p[3] == GROUND] for c in p) for p in parts]
        if sum(p[0].size for p in parts) > MAX_POINTS:
            raise ValueError("Ten obszar ma za dużo punktów pomiarowych. Zmniejsz go.")
        progress(0.7 * (i + 1) / len(files))
    if not seen:
        raise ValueError("Pobrane arkusze nie mają punktów w zaznaczonym obszarze")
    x, y, z, cls = (np.concatenate(c) for c in zip(*parts))
    del parts, part
    method = mode
    if mode == "auto":
        method = "classes" if ground > 0.05 * seen else "own"
    if method == "classes":
        keep = cls == GROUND
    else:
        valid = ~np.isin(cls, NOISE)
        keep = np.zeros(x.size, bool)
        keep[valid] = own_ground_filter(x[valid], y[valid], z[valid])
    if not keep.all():
        x, y, z = x[keep], y[keep], z[keep]
    progress(0.8)
    dem, distance = rasterize(x, y, z, west, north, cols, rows, res)
    progress(1.0)
    return dem, distance, {
        "points": seen, "ground_points": int(x.size), "ground_method": method,
        "ground_density": round(x.size / (cols * rows * res * res), 2),
    }
