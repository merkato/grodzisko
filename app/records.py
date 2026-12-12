"""Ewidencja zabytków archeologicznych z otwartych danych NID (CC BY 4.0), jako mała baza na dysku.

Dane nie mają współrzędnych, tylko kod arkusza AZP (około 7,5 × 5 km), więc szukamy po arkuszu.
"""
from __future__ import annotations

import csv
import logging
import re
import sqlite3
import threading
import time
from contextlib import closing
from pathlib import Path

import httpx

from . import areas

log = logging.getLogger("grodzisko")
DATASET = "https://api.dane.gov.pl/1.4/datasets/1951/resources"
DB = areas.DATA / "ewidencja.db"
CHECK = 7 * 86400          # co ile sprawdzamy, czy NID opublikował nowszy plik
FORMS = re.compile("grodzisk|gród|kurhan|kopiec|fort|wały|zamek|dwór|obronn|szaniec", re.I)   # widoczne w rzeźbie terenu
COLUMNS = ("INSPIRE_ID", "NAZWA", "FUNKCJA", "CHRONOLOGIA", "MIEJSCOWOSC", "GMINA", "POWIAT", "OBSZAR_AZP")


def sheet_code(text: str) -> str | None:
    """„076-015” i „76-15” to ten sam arkusz."""
    m = re.fullmatch(r"\s*(\d{1,3})\s*-\s*(\d{1,3})\s*", text or "")
    return f"{int(m[1])}-{int(m[2])}" if m else None


def build(source: Path, target: Path, date: str):
    """CSV → baza. Nowa baza zastępuje starą dopiero wtedy, gdy jest kompletna."""
    part = target.with_suffix(".new")
    part.unlink(missing_ok=True)
    with closing(sqlite3.connect(part)) as db, open(source, encoding="cp1250", errors="replace", newline="") as f:
        rows = csv.DictReader(f, delimiter=";")
        if missing := set(COLUMNS) - set(rows.fieldnames or ()):
            raise ValueError(f"W pliku ewidencji brakuje kolumn: {', '.join(sorted(missing))}")
        db.execute("CREATE TABLE site (id, name, function, period, place, commune, county, sheet)")
        db.executemany("INSERT INTO site VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                       ([*(r[c].strip() for c in COLUMNS[:-1]), code]
                        for r in rows if (code := sheet_code(r["OBSZAR_AZP"]))))
        count = db.execute("SELECT count(*) FROM site").fetchone()[0]
        if not count:
            raise ValueError("Plik ewidencji nie zawiera żadnych stanowisk")
        db.execute("CREATE INDEX by_sheet ON site (sheet)")
        db.execute("CREATE TABLE info (date, count)")
        db.execute("INSERT INTO info VALUES (?, ?)", (date, count))
        db.commit()
    part.replace(target)
    log.info("Ewidencja zabytków z %s: %d wpisów", date, count)


def info() -> dict | None:
    if not DB.exists():
        return None
    with closing(sqlite3.connect(DB)) as db:
        date, count = db.execute("SELECT date, count FROM info").fetchone()
    return {"date": date, "count": count}


def refresh():
    if DB.exists() and time.time() - DB.stat().st_mtime < CHECK:
        return
    with httpx.Client(timeout=120, follow_redirects=True, headers={"User-Agent": "grodzisko/0.1"}) as client:
        r = client.get(DATASET, params={"per_page": 100}, headers={"Accept": "application/json"}).raise_for_status()
        files = [a for a in (d["attributes"] for d in r.json()["data"]) if a["format"] == "csv"]
        newest = max(files, key=lambda a: a["data_date"])
        if (known := info()) and known["date"] >= newest["data_date"]:
            DB.touch()
            return
        DB.parent.mkdir(parents=True, exist_ok=True)
        source = DB.with_suffix(".csv")
        try:
            with client.stream("GET", newest["download_url"]) as r, open(source, "wb") as f:
                r.raise_for_status()
                for chunk in r.iter_bytes(1 << 20):
                    f.write(chunk)
            build(source, DB, newest["data_date"])
        finally:
            source.unlink(missing_ok=True)


def keep_fresh():
    while True:
        try:
            refresh()
            pause = 86400
        except Exception:           # brak sieci albo zmiana w serwisie nie może zatrzymać programu
            log.exception("Nie udało się odświeżyć ewidencji zabytków")
            pause = 3600
        time.sleep(pause)


def start():
    threading.Thread(target=keep_fresh, daemon=True).start()


def on_sheets(codes: list[str]) -> dict:
    """Stanowiska z podanych arkuszy. Jedno stanowisko bywa wpisane kilka razy, raz na każdą fazę."""
    state = info()
    if not state:
        return {"ready": False}
    codes = sorted({c for c in map(sheet_code, codes) if c})
    with closing(sqlite3.connect(DB)) as db:
        db.row_factory = sqlite3.Row
        rows = db.execute(f"SELECT * FROM site WHERE sheet IN ({','.join('?' * len(codes))})", codes).fetchall()
    sites: dict[tuple, dict] = {}
    for r in rows:
        site = sites.setdefault((r["name"], r["place"], r["commune"], r["sheet"]),
                                {"id": r["id"], "name": r["name"], "place": r["place"], "commune": r["commune"],
                                 "sheet": r["sheet"], "functions": [], "periods": []})
        for key, value in (("functions", r["function"]), ("periods", r["period"])):
            if value and value not in site[key]:
                site[key].append(value)
    for site in sites.values():
        site["form"] = any(FORMS.search(f) for f in site["functions"])
    return {"ready": True, "date": state["date"], "sheets": codes,
            "sites": sorted(sites.values(), key=lambda s: (s["place"], natural(s["name"])))}


def natural(text: str) -> list:
    return [(0, int(p), "") if p.isdigit() else (1, 0, p.lower()) for p in re.split(r"(\d+)", text)]
