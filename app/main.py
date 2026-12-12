"""Serwer HTTP: API i pliki interfejsu."""
from __future__ import annotations

import json
import math
import re
import threading
import unicodedata
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import areas, geoportal, relief, store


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
def config():
    return {"views": relief.VIEWS, "goals": relief.GOALS, "maxPixels": areas.MAX_PIXELS, "pad": areas.PAD}


@app.get("/api/search")
def search(q: str = Query(min_length=2, max_length=200)):
    return geoportal.geocode(q)


@app.post("/api/datasets")
def datasets(sel: Selection):
    return [geoportal.public(d) for d in geoportal.datasets(areas.check_ring(sel.ring), areas.PAD, areas.LAZ)]


@app.get("/api/areas")
def list_areas():
    return areas.list_all()


@app.post("/api/areas", status_code=201)
def create_area(a: NewArea):
    return areas.create(a.ring, a.dataset, a.res, a.ground, a.name)


@app.get("/api/areas/{area_id}")
def get_area(area_id: str):
    return areas.load(area_id)


@app.patch("/api/areas/{area_id}")
def rename_area(area_id: str, body: Rename):
    meta = areas.ready(area_id)
    meta["name"] = body.name.strip() or meta["name"]
    areas.save(meta)
    return meta


@app.put("/api/areas/{area_id}")
def change_area(area_id: str, a: NewArea):
    return areas.create(a.ring, a.dataset, a.res, a.ground, a.name, replace=area_id)


@app.post("/api/areas/{area_id}/cancel", status_code=204)
def cancel_area(area_id: str):
    areas.load(area_id)
    areas.cancel(area_id)


@app.delete("/api/areas/{area_id}", status_code=204)
def delete_area(area_id: str):
    areas.load(area_id)
    areas.delete(area_id)


@app.get("/api/areas/{area_id}/legend")
def legend(area_id: str, p: dict = Depends(look)):
    return areas.rendered(areas.ready(area_id), **p)[1]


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
    png = areas.window(areas.ready(area_id), box, (width, height), gaps, **p)
    return Response(png, media_type="image/png", headers={"Cache-Control": "private, max-age=3600"})


@app.get("/api/areas/{area_id}/mesh")
def mesh(area_id: str, size: int = Query(1000, ge=50, le=1500), smooth: float = Query(0, ge=0, le=15)):
    data, info = areas.heights(areas.ready(area_id), size, smooth)
    return Response(data, media_type="application/octet-stream",
                    headers={"X-Mesh": json.dumps(info), "Cache-Control": "private, max-age=3600"})


@app.get("/api/areas/{area_id}/export")
def export(area_id: str, what: Literal["view", "dem", "relief"] = "view", p: dict = Depends(look)):
    meta = areas.ready(area_id)
    data = areas.export(meta, what, **p)
    plain = unicodedata.normalize("NFKD", meta["name"].replace("ł", "l").replace("Ł", "L"))
    stem = re.sub(r"[^A-Za-z0-9]+", "_", plain.encode("ascii", "ignore").decode()).strip("_") or "obszar"
    suffix = {"view": p["view"], "dem": "NMT", "relief": f"relief_{p['scale']:g}m"}[what]
    return Response(data, media_type="image/tiff",
                    headers={"Content-Disposition": f'attachment; filename="{stem}_{suffix}.tif"'})


app.mount("/", StaticFiles(directory=Path(__file__).parent / "static", html=True))
