"""Serwer HTTP: API i pliki interfejsu."""
from __future__ import annotations

import json
import math
import re
import threading
import unicodedata
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import accounts, areas, geoportal, relief, store


def warm_up():
    with areas.compute_lock:
        relief.warm_up()


@asynccontextmanager
async def lifespan(_):
    store.trim(areas.LAZ)
    threading.Thread(target=warm_up, daemon=True).start()
    yield


app = FastAPI(title="Grodzisko", lifespan=lifespan)
Coord = tuple[float, float]
heavy = threading.Semaphore(3)     # duże obrazy naraz; przy otwartej stronie chroni pamięć serwera
GUEST_JOBS = 3


@app.middleware("http")
async def guard(request: Request, call_next):
    """Bez logowania wolno tylko czytać. Nowe adresy API są więc chronione bez dopisywania czegokolwiek."""
    request.state.role = accounts.role(request.cookies.get(accounts.COOKIE))
    if request.method not in ("GET", "HEAD") and request.url.path != "/api/login" and not request.state.role:
        return JSONResponse({"detail": "Zaloguj się, aby to zrobić."}, 401)
    response = await call_next(request)
    if "cache-control" not in response.headers:      # pliki strony: przeglądarka pyta, czy są nowsze
        response.headers["Cache-Control"] = "no-store" if request.url.path.startswith("/api/") else "no-cache"
    return response


def who(request: Request) -> str | None:
    return request.state.role


Role = Annotated[str | None, Depends(who)]


def seen(area_id: str, role: Role) -> dict:
    """Obszar do oglądania. Niegotowe widzą tylko zalogowani."""
    meta = areas.load(area_id)
    if not role and meta["status"] != "ready":
        raise KeyError(area_id)
    return meta


def owned(area_id: str, role: Role) -> dict:
    """Obszar do zmiany: administrator zmienia wszystkie, gość tylko dodane przez gości."""
    meta = areas.load(area_id)
    if role != "admin" and meta.get("owner") != role:
        raise HTTPException(403, "Ten obszar może zmienić tylko administrator.")
    return meta


Seen, Owned = Annotated[dict, Depends(seen)], Annotated[dict, Depends(owned)]


@app.exception_handler(accounts.LoginError)
def _login_error(_: Request, exc):
    return JSONResponse({"detail": str(exc)}, 403)


@app.exception_handler(store.StoreError)
@app.exception_handler(areas.AreaError)
def _area_error(_: Request, exc):
    return JSONResponse({"detail": str(exc)}, 422)


@app.exception_handler(geoportal.GeoportalError)
def _geoportal_error(_: Request, exc):
    return JSONResponse({"detail": f"{exc}. Spróbuj ponownie za chwilę."}, 502)


@app.exception_handler(KeyError)
def _missing(_: Request, exc):
    return JSONResponse({"detail": "Nie ma takiego obszaru."}, 404)


class Selection(BaseModel):
    ring: list[Coord] = Field(min_length=3, max_length=2000)


class NewArea(Selection):
    dataset: str
    res: Literal[0.25, 0.5, 1.0] = 0.5
    ground: Literal["auto", "classes", "own"] = "auto"
    name: str = ""


class Rename(BaseModel):
    name: str = Field(min_length=1, max_length=80)


def look(view: str = "lokalny", scale: float = Query(20, ge=3, le=100), contrast: float = Query(1, ge=.2, le=5),
         azimuth: float = Query(315, ge=0, le=360), altitude: float = Query(35, ge=5, le=85),
         smooth: float = Query(0, ge=0, le=15)) -> dict:
    return dict(view=view, scale=scale, contrast=contrast, azimuth=azimuth, altitude=altitude, smooth=smooth)


@app.get("/api/config")
def config(role: Role):
    return {"role": role, "login": accounts.REQUIRED,
            "guest": accounts.has_guest() if accounts.REQUIRED and role == "admin" else None,
            "views": relief.VIEWS, "goals": relief.GOALS, "maxPixels": areas.MAX_PIXELS, "pad": areas.PAD}


class Login(BaseModel):
    name: str = Field(max_length=80)
    password: str = Field(max_length=200)


class Password(BaseModel):
    password: str = Field(max_length=200)


@app.post("/api/login", status_code=204)
def login(body: Login, request: Request, response: Response):
    # ostatni adres dopisał nasz serwer pośredniczący, wcześniejsze mógł wymyślić klient
    address = request.headers.get("x-forwarded-for", request.client.host if request.client else "").split(",")[-1].strip()
    response.set_cookie(accounts.COOKIE, accounts.login(body.name, body.password, address),
                        max_age=accounts.DAYS * 86400, httponly=True, samesite="lax",
                        secure=request.headers.get("x-forwarded-proto") == "https")


@app.post("/api/logout", status_code=204)
def logout(response: Response):
    response.delete_cookie(accounts.COOKIE)


@app.put("/api/guest", status_code=204)
def guest_password(body: Password, role: Role):
    if role != "admin" or not accounts.REQUIRED:
        raise HTTPException(403, "Hasło gościa może zmienić tylko administrator.")
    accounts.set_guest(body.password.strip())


@app.get("/api/search")
def search(q: str = Query(min_length=2, max_length=200)):
    return geoportal.geocode(q)


@app.post("/api/datasets")
def datasets(sel: Selection):
    return [geoportal.public(d) for d in geoportal.datasets(areas.check_ring(sel.ring), areas.PAD, areas.LAZ)]


@app.get("/api/areas")
def list_areas(role: Role):
    return [a for a in areas.list_all() if role or a["status"] == "ready"]


@app.post("/api/areas", status_code=201)
def create_area(a: NewArea, role: Role):
    queue_limit(role)
    return areas.create(a.ring, a.dataset, a.res, a.ground, a.name, owner=role)


def queue_limit(role):
    if role == "guest" and sum(j["owner"] == "guest" for j in list(areas.jobs.values())) >= GUEST_JOBS:
        raise HTTPException(429, "Liczą się już trzy obszary gości. Poczekaj, aż któryś się skończy.")


@app.get("/api/areas/{area_id}")
def get_area(meta: Seen):
    return meta


@app.patch("/api/areas/{area_id}")
def rename_area(area_id: str, body: Rename, _: Owned):
    meta = areas.ready(area_id)
    meta["name"] = body.name.strip() or meta["name"]
    areas.save(meta)
    return meta


@app.put("/api/areas/{area_id}")
def change_area(area_id: str, a: NewArea, meta: Owned, role: Role):
    queue_limit(role)
    return areas.create(a.ring, a.dataset, a.res, a.ground, a.name, replace=area_id, owner=meta.get("owner", "admin"))


@app.post("/api/areas/{area_id}/cancel", status_code=204)
def cancel_area(area_id: str, _: Owned):
    areas.cancel(area_id)


@app.delete("/api/areas/{area_id}", status_code=204)
def delete_area(area_id: str, _: Owned):
    areas.delete(area_id)


@app.get("/api/areas/{area_id}/legend")
def legend(area_id: str, p: dict = Depends(look)):
    meta = areas.ready(area_id)
    with heavy:
        return areas.rendered(meta, **p)[1]


@app.get("/api/areas/{area_id}/elevation")
def elevation(area_id: str, x: float, y: float):
    return {"z": areas.elevation(areas.ready(area_id), x, y)}


@app.get("/api/areas/{area_id}/image")
def image(area_id: str, bbox: str = Query(alias="BBOX"),
          width: int = Query(alias="WIDTH", ge=1, le=6000), height: int = Query(alias="HEIGHT", ge=1, le=6000),
          gaps: bool = False, p: dict = Depends(look)):
    try:
        box = [float(v) for v in bbox.split(",")]
    except ValueError:
        box = []
    if len(box) != 4 or not all(map(math.isfinite, box)) or box[0] >= box[2] or box[1] >= box[3]:
        raise HTTPException(422, "Nieprawidłowy zasięg")
    meta = areas.ready(area_id)
    with heavy:
        png = areas.window(meta, box, (width, height), gaps, **p)
    return Response(png, media_type="image/png", headers={"Cache-Control": "private, max-age=3600"})


@app.get("/api/areas/{area_id}/mesh")
def mesh(area_id: str, size: int = Query(1000, ge=50, le=1500), smooth: float = Query(0, ge=0, le=15)):
    meta = areas.ready(area_id)
    with heavy:
        data, info = areas.heights(meta, size, smooth)
    return Response(data, media_type="application/octet-stream",
                    headers={"X-Mesh": json.dumps(info), "Cache-Control": "private, max-age=3600"})


@app.get("/api/areas/{area_id}/export")
def export(area_id: str, what: Literal["view", "dem", "relief"] = "view", p: dict = Depends(look)):
    meta = areas.ready(area_id)
    with heavy:
        data = areas.export(meta, what, **p)
    plain = unicodedata.normalize("NFKD", meta["name"].replace("ł", "l").replace("Ł", "L"))
    stem = re.sub(r"[^A-Za-z0-9]+", "_", plain.encode("ascii", "ignore").decode()).strip("_") or "obszar"
    suffix = {"view": p["view"], "dem": "NMT", "relief": f"relief_{p['scale']:g}m"}[what]
    return Response(data, media_type="image/tiff",
                    headers={"Content-Disposition": f'attachment; filename="{stem}_{suffix}.tif"'})


app.mount("/", StaticFiles(directory=Path(__file__).parent / "static", html=True))
