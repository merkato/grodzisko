"""Wizualizacje rzeźby terenu pod kątem archeologii.

Widoki złożone łączą kilka miar, bo żadna pojedyncza nie pokazuje wszystkiego:
- relief lokalny: usunięcie trendu + otwartość dodatnia + sky-view factor (zestaw znany z planlauf/TERRAIN),
- archeologiczny: cieniowanie + nachylenie + otwartość + SVF (VAT, Kokalj i Somrak 2019).
"""
from __future__ import annotations

import numpy as np
from numba import njit, prange
from scipy import ndimage as ndi

DIRECTIONS = 16

# controls: które suwaki mają sens w danym widoku
VIEWS = [
    {"id": "lokalny", "name": "Relief lokalny", "controls": ["scale", "contrast"],
     "about": "Usuwa naturalny kształt terenu. Pomarańczowe leży wyżej niż otoczenie, niebieskie niżej."},
    {"id": "archeo", "name": "Archeologiczny", "controls": ["scale", "contrast", "light"],
     "about": "Cieniowanie wzmocnione nachyleniem i osłonięciem. Dobry pierwszy rzut oka na obszar."},
    {"id": "dominacja", "name": "Dominacja lokalna", "controls": ["scale", "contrast"],
     "about": "Jasne jest to, co góruje nad okolicą. Wydobywa rozorane kopce i wały na płaskim terenie."},
    {"id": "swiatla", "name": "Trzy światła", "controls": ["contrast", "light"],
     "about": "Cieniowanie z trzech stron naraz w trzech kolorach. Żadna linia nie ginie przez kierunek światła."},
    {"id": "cien", "name": "Cieniowanie", "controls": ["contrast", "light"],
     "about": "Klasyczne światło z jednej strony. Obracaj je, żeby sprawdzić podejrzaną formę."},
    {"id": "svf", "name": "Widoczność nieba", "controls": ["scale", "contrast"],
     "about": "Ciemne są miejsca osłonięte: fosy, jamy, wąwozy drogowe. Nie zależy od światła."},
    {"id": "otw_plus", "name": "Krawędzie i korony", "controls": ["scale", "contrast"],
     "about": "Otwartość dodatnia. Jasne są korony wałów, grzbiety i krawędzie."},
    {"id": "otw_minus", "name": "Dna i zagłębienia", "controls": ["scale", "contrast"],
     "about": "Otwartość ujemna. Ciemne są dna rowów, fos i zagłębień."},
    {"id": "spadki", "name": "Nachylenie", "controls": ["contrast"],
     "about": "Im stromiej, tym ciemniej. Pokazuje stoki wałów i skarpy niezależnie od światła."},
    {"id": "wysokosci", "name": "Wysokości", "controls": ["contrast", "light"],
     "about": "Barwy wysokości z cieniowaniem. Pokazuje położenie w terenie."},
]
VIEW_IDS = {v["id"] for v in VIEWS}

# „Czego szukasz?” – gotowe nastawy: widok, typowa szerokość formy i wygładzenie w metrach
GOALS = [
    {"id": "waly", "name": "Wały i fosy", "view": "lokalny", "scale": 30, "smooth": 2},
    {"id": "zatarte", "name": "Rozorane wały", "view": "lokalny", "scale": 40, "smooth": 8},
    {"id": "kurhany", "name": "Kurhany", "view": "dominacja", "scale": 15, "smooth": 2},
    {"id": "drogi", "name": "Drogi i miedze", "view": "lokalny", "scale": 8, "smooth": 1},
    {"id": "jamy", "name": "Jamy i doły", "view": "svf", "scale": 10, "smooth": 1.5},
    {"id": "przeglad", "name": "Przegląd", "view": "archeo", "scale": 20, "smooth": 1},
]


# ---------- miary ----------

def gradient(dem, res):
    """Nachylenie wg Horna: (dz/dx na wschód, dz/dy na północ)."""
    gx = ndi.sobel(dem, axis=1, mode="nearest") / (8 * res)
    gy = -ndi.sobel(dem, axis=0, mode="nearest") / (8 * res)
    return gx.astype(np.float32), gy.astype(np.float32)


def hillshade(gx, gy, azimuth, altitude, exaggeration=1.0):
    az, alt = np.radians(azimuth), np.radians(altitude)
    gx, gy = gx * exaggeration, gy * exaggeration
    shade = (np.sin(alt) - np.cos(alt) * (gx * np.sin(az) + gy * np.cos(az))) / np.sqrt(1 + gx * gx + gy * gy)
    return np.clip(shade, 0, 1).astype(np.float32)


def smooth(a, sigma):
    """Filtr Gaussa; duże promienie liczone na rzadszej siatce (wielokrotnie szybciej, różnica pomijalna)."""
    f = int(sigma // 8)
    if f < 2:
        return ndi.gaussian_filter(a, sigma, mode="nearest", truncate=3)
    h, w = a.shape
    padded = np.pad(a, ((0, -h % f), (0, -w % f)), mode="edge")
    small = padded.reshape(padded.shape[0] // f, f, padded.shape[1] // f, f).mean((1, 3))
    small = ndi.gaussian_filter(small, sigma / f, mode="nearest", truncate=3)
    return ndi.zoom(small, f, order=1, mode="nearest", grid_mode=True)[:h, :w]


def denoise(dem, res, width):
    """Usuwa nierówności węższe niż `width` metrów: szum pomiaru w lesie, bruzdy, miedze."""
    sigma = width / 2.355 / res          # szerokość połówkowa filtru = width
    return dem if sigma < .3 else smooth(dem - dem.mean(), sigma) + dem.mean()


def local_relief(dem, res, scale):
    """Różnica między terenem a jego naturalnym kształtem (trendem).

    Zwykłe odjęcie wygładzonego NMT daje fałszywe „fosy” wokół wysokich wałów, bo wał podnosi
    własne tło. Dlatego trend liczymy ponownie z mniejszą wagą dla miejsc odstających.
    """
    sigma = max(scale / res / 2, 1.0)
    def blur(a):
        return smooth(a, sigma)
    base = float(dem.mean())
    z = (dem - base).astype(np.float32)
    diff = z - blur(z)
    for _ in range(2):
        spread = blur(diff * diff) + 0.03 ** 2
        weight = np.exp(-diff * diff / (2 * spread))
        diff = z - blur(z * weight) / np.maximum(blur(weight), 1e-4)
    return diff


def _ray_steps(radius_px):
    steps, k = [], 1
    while k <= radius_px:
        steps.append(k)
        k += 1 + k // 12
    return np.array(steps, np.float64)


@njit(parallel=True, cache=True, fastmath=True)
def _horizon(dem, res, steps, directions):
    h, w = dem.shape
    svf = np.empty((h, w), np.float32)
    pos = np.empty((h, w), np.float32)
    neg = np.empty((h, w), np.float32)
    nk = steps.size
    dr = np.empty((directions, nk), np.int64)
    dc = np.empty((directions, nk), np.int64)
    inv = np.empty((directions, nk))
    for d in range(directions):
        a = 2 * np.pi * d / directions
        for k in range(nk):
            dr[d, k] = int(np.round(-np.cos(a) * steps[k]))
            dc[d, k] = int(np.round(np.sin(a) * steps[k]))
            inv[d, k] = 1 / (res * np.hypot(dr[d, k], dc[d, k]))
    for r in prange(h):
        for c in range(w):
            z = dem[r, c]
            s = p = n = 0.0
            for d in range(directions):
                up, down = -1e9, 1e9
                for k in range(nk):
                    rr, cc = r + dr[d, k], c + dc[d, k]
                    if rr < 0 or cc < 0 or rr >= h or cc >= w:
                        break
                    t = (dem[rr, cc] - z) * inv[d, k]
                    if t > up: up = t
                    if t < down: down = t
                if up < -1e8:
                    up = down = 0.0
                if up > 0:
                    s += up / np.sqrt(1 + up * up)
                p += np.arctan(up)
                n += np.arctan(down)
            svf[r, c] = 1 - s / directions
            pos[r, c] = 90 - np.degrees(p / directions)
            neg[r, c] = 90 + np.degrees(n / directions)
    return svf, pos, neg


def horizon(dem, res, scale):
    """Sky-view factor oraz otwartość dodatnia i ujemna (w stopniach)."""
    return _horizon(dem, res, _ray_steps(max(scale / res, 4)), DIRECTIONS)


@njit(parallel=True, cache=True, fastmath=True)
def _dominance(dem, res, rmin, rmax, directions, eye):
    h, w = dem.shape
    out = np.empty((h, w), np.float32)
    step = max(1, (rmax - rmin) // 12)
    for r in prange(h):
        for c in range(w):
            total = norm = 0.0
            for d in range(directions):
                a = 2 * np.pi * d / directions
                for k in range(rmin, rmax + 1, step):
                    rr = r + int(np.round(-np.cos(a) * k))
                    cc = c + int(np.round(np.sin(a) * k))
                    if rr < 0 or cc < 0 or rr >= h or cc >= w:
                        break
                    total += np.arctan((dem[r, c] + eye - dem[rr, cc]) / (k * res)) * k
                    norm += k
            out[r, c] = np.degrees(total / norm) if norm > 0 else 0
    return out


def local_dominance(dem, res, scale):
    """Średni kąt, pod jakim obserwator (1,7 m) patrzy w dół na otoczenie (Hesse 2016)."""
    rmax = max(int(round(scale / res)), 4)
    return _dominance(dem, res, max(rmax // 2, 2), rmax, DIRECTIONS, 1.7)


# ---------- obraz ----------

def stretch(a, lo, hi):
    return np.clip((a - lo) / max(hi - lo, 1e-6), 0, 1).astype(np.float32)


def limits(a, mask, contrast, tail=2.0):
    """Zakres barw z percentyli wnętrza obszaru; kontrast zwęża go wokół środka."""
    inside = a[mask]
    sample = inside[::max(1, inside.size // 400_000)]
    lo, mid, hi = np.percentile(sample, [tail, 50, 100 - tail])
    return float(mid - (mid - lo) / contrast), float(mid + (hi - mid) / contrast)


def overlay(base, top):
    return np.where(base <= .5, 2 * base * top, 1 - 2 * (1 - base) * (1 - top))


def ramp(t, stops):
    pos = [s[0] for s in stops]
    return np.stack([np.interp(t, pos, [s[1][i] for s in stops]) for i in range(3)], -1).astype(np.float32)


def rgb(*hexes):
    return [tuple(int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)) for h in hexes]


# niebieski–jasny–pomarańczowy: czytelne także przy zaburzeniach widzenia barw
DIVERGING = list(zip((0, .22, .5, .78, 1), rgb("0b3c7d", "5b9bd0", "f4f3ef", "ee9a4d", "8f3200")))
HYPSO = list(zip((0, .25, .5, .75, 1), rgb("4f8a76", "a9c48a", "ece3b0", "cf9f66", "8c6250")))


def hexcolors(stops):
    return ["#" + "".join(f"{round(v * 255):02x}" for v in c) for _, c in stops]


def compose(view, layer, mask, *, scale=20.0, contrast=1.0, azimuth=315.0, altitude=35.0):
    """Buduje obraz RGB (0–1) i legendę. `layer(nazwa, skala)` dostarcza miary (z pamięci podręcznej)."""
    def shade(az=azimuth, alt=altitude, z=1.0):
        # na płaskim terenie stoki wałów mają po kilka stopni, więc wzmacniamy je do czytelnego poziomu
        gx, gy = layer("gradient", 0)
        steep = np.hypot(gx, gy)[mask]
        boost = np.clip(.45 / max(np.percentile(steep[::max(1, steep.size // 400_000)], 90), 1e-3), 1, 6)
        return hillshade(gx, gy, az, alt, z * boost)

    def auto(a, c=contrast, tail=2.0):
        return stretch(a, *limits(a, mask, c, tail))

    gray = legend = None
    if view == "lokalny":
        diff = layer("relief", scale)
        inside = np.abs(diff[mask])
        span = max(float(np.percentile(inside[::max(1, inside.size // 400_000)], 98)), 0.1) / contrast
        svf, pos, _ = layer("horizon", min(scale, 20.0))
        tone = .35 * auto(svf, 1) + .65 * auto(pos, 1)
        # skala lekko logarytmiczna: niskie wały nie giną obok wysokich
        t = np.arcsinh(2 * np.clip(diff / span, -1, 1)) / np.arcsinh(2)
        image = ramp(.5 + t / 2, DIVERGING) * (.42 + .58 * tone)[..., None]
        legend = {"min": f"−{span:.2f} m".replace(".", ","), "max": f"+{span:.2f} m".replace(".", ","),
                  "mid": "poziom otoczenia", "colors": hexcolors(DIVERGING)}
        return image, legend
    if view == "archeo":
        svf, pos, _ = layer("horizon", min(scale, 25.0))
        gx, gy = layer("gradient", 0)
        slope = np.degrees(np.arctan(np.hypot(gx, gy)))
        base = .5 * shade(z=1.2) + .5 * (1 - stretch(slope, 0, 50))
        base = .5 * base + .5 * overlay(base, auto(pos, 1))
        gray = auto(base * (1 - .45 * (1 - auto(svf, 1))), tail=1)
    elif view == "dominacja":
        gray = auto(layer("dominance", scale), tail=1)
    elif view == "cien":
        gray = np.clip(.5 + (shade(z=contrast) - np.sin(np.radians(altitude))) * .9 + .12, 0, 1)
    elif view == "swiatla":
        flat = np.sin(np.radians(altitude))
        return np.clip(np.stack([.6 + (shade(azimuth + a, z=contrast) - flat) * .8
                                 for a in (0, 120, 240)], -1), 0, 1), None
    elif view == "svf":
        gray = auto(layer("horizon", scale)[0], tail=1)
    elif view == "otw_plus":
        gray = auto(layer("horizon", scale)[1], tail=1)
    elif view == "otw_minus":
        neg = layer("horizon", scale)[2]
        lo, hi = limits(neg, mask, contrast, .5)
        mid = float(np.median(neg[mask])) + 1.0     # płaski teren jasny, żeby dna odcinały się ciemno
        hi = max(hi, mid + 5 / contrast)           # kilka stopni to szum; nie rozciągamy go do czerni
        gray = np.where(neg < mid, 1 - .2 * stretch(neg, lo, mid), .8 * (1 - stretch(neg, mid, hi)))
    elif view == "spadki":
        gx, gy = layer("gradient", 0)
        top = 50 / contrast
        gray = 1 - stretch(np.degrees(np.arctan(np.hypot(gx, gy))), 0, top)
        legend = {"min": "0°", "max": f"{top:.0f}° i więcej", "colors": ["#ffffff", "#000000"]}
    elif view == "wysokosci":
        dem = layer("dem", 0)
        lo, hi = limits(dem, mask, 1, .5)
        image = ramp(stretch(dem, lo, hi), HYPSO) * (.35 + .9 * shade(z=contrast * 1.5))[..., None]
        legend = {"min": f"{lo:.0f} m", "max": f"{hi:.0f} m n.p.m.", "colors": hexcolors(HYPSO)}
        return np.clip(image, 0, 1), legend
    else:
        raise KeyError(view)
    return np.repeat(gray[..., None], 3, axis=2), legend


MEASURES = {
    "dem": lambda d, r, s: d,
    "gradient": lambda d, r, s: gradient(d, r),
    "relief": local_relief,
    "horizon": horizon,
    "dominance": local_dominance,
}


def warm_up():
    """Kompiluje funkcje numba zawczasu, żeby pierwszy widok nie kazał na siebie czekać."""
    tiny = np.zeros((16, 16), np.float32)
    horizon(tiny, 1.0, 4)
    local_dominance(tiny, 1.0, 4)
