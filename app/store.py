"""Limit miejsca na pobrane chmury punktów. Najdawniej używane arkusze znikają pierwsze."""
from __future__ import annotations

import logging
import os
import shutil
import threading
from collections import Counter
from contextlib import contextmanager
from pathlib import Path

import httpx

from . import geoportal

log = logging.getLogger("grodzisko")
LIMIT = int(float(os.environ.get("GRODZISKO_LAZ_GB", 30)) * 1e9)
RESERVE = 2_000_000_000        # tyle zostaje wolne na dysku, nawet jeśli limit pozwala na więcej


class StoreError(ValueError):
    pass


_change = threading.Condition()
_users: Counter = Counter()    # arkusze potrzebne trwającym obliczeniom: ich nie wolno usunąć
_expected: dict[str, int] = {}


def too_big(size: int | None):
    if size and size > LIMIT:
        raise StoreError(f"Dane dla tego obszaru zajmują {size / 1e9:.0f} GB, a limit to {LIMIT / 1e9:.0f} GB. "
                         "Zmniejsz obszar.")


def _files(folder: Path) -> dict[str, tuple[int, float]]:
    """Arkusz → (rozmiar, kiedy ostatnio użyty); niedokończone pobrania (.part) też zajmują miejsce."""
    out: dict[str, tuple[int, float]] = {}
    for p in folder.glob("*"):
        if p.suffix in (".laz", ".las", ".part"):
            try:
                s = p.stat()
            except FileNotFoundError:
                continue
            size, used = out.get(p.stem, (0, 0.0))
            out[p.stem] = size + s.st_size, max(used, s.st_mtime)
    return out


def _make_room(folder: Path) -> bool:
    """Usuwa najdawniej używane arkusze, aż wszystko (z zapowiedzianymi pobraniami) mieści się w limicie."""
    files = _files(folder)
    on_disk = sum(size for size, _ in files.values())
    total = sum(size for name, (size, _) in files.items() if not _users[name])
    total += sum(max(_expected.get(name, 0), files.get(name, (0, 0))[0]) for name in +_users)
    limit = min(LIMIT, on_disk + shutil.disk_usage(folder).free - RESERVE)
    for name, (size, _) in sorted(files.items(), key=lambda f: f[1][1]):
        if total <= limit:
            break
        if _users[name]:
            continue
        try:
            for p in folder.glob(f"{name}.*"):
                p.unlink(missing_ok=True)
        except OSError:        # Windows nie usuwa pliku otwartego w innym programie
            log.warning("Nie udało się usunąć %s", name)
            continue
        log.info("Usunięto najdawniej używany arkusz %s", name)
        total -= size
    return total <= limit


@contextmanager
def room_for(tiles, folder: Path, cancelled):
    """Rezerwuje miejsce na arkusze i chroni je przed usunięciem, dopóki trwa blok `with`."""
    folder.mkdir(parents=True, exist_ok=True)
    sizes = {}
    for t in tiles:
        path = folder / t.filename
        try:
            sizes[path.stem] = path.stat().st_size if path.exists() else geoportal.file_size(t.url)
        except httpx.HTTPError as exc:
            raise geoportal.GeoportalError(f"Nie udało się sprawdzić rozmiaru arkusza {t.sheet}") from exc
    too_big(sum(sizes.values()))
    with _change:
        while True:
            if cancelled():
                raise InterruptedError
            _users.update(sizes.keys())
            _expected.update(sizes)
            if _make_room(folder):
                break
            _users.subtract(sizes.keys())
            if not +_users:
                raise StoreError("Na dysku brakuje miejsca na dane dla tego obszaru.")
            _change.wait(2)    # miejsce zajmują arkusze innego obszaru, który się właśnie liczy
        for name in sizes:
            for p in folder.glob(f"{name}.la?"):
                os.utime(p)
    try:
        yield
    finally:
        with _change:
            _users.subtract(sizes.keys())
            _make_room(folder)
            _change.notify_all()


def trim(folder: Path):
    """Przy starcie programu: porządek po zmianie limitu albo przerwanej pracy."""
    if folder.exists():
        with _change:
            _make_room(folder)
