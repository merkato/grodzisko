"""Testy na syntetycznym terenie – bez sieci."""
import numpy as np
import pytest
import rasterio
from shapely.geometry import Polygon

from app import areas, dtm, geoportal, records, relief, store

RES = 0.5


def terrain(x, y):
    """Stok 10% z wałem pierścieniowym (promień 30 m, wysokość 1 m) wokół punktu (100, 100)."""
    r = np.hypot(x - 100, y - 100)
    return 200 + 0.1 * x + np.exp(-((r - 30) / 4) ** 2)


@pytest.fixture(scope="module")
def cloud():
    rng = np.random.default_rng(1)
    x, y = rng.uniform(0, 200, (2, 200_000))
    return x, y, terrain(x, y) + rng.normal(0, .03, x.size)


@pytest.fixture(scope="module")
def dem(cloud):
    return dtm.rasterize(*cloud, 0, 200, 400, 400, RES)[0]


def centres():
    c = np.arange(400) * RES + RES / 2
    return np.meshgrid(c, 200 - c)


def test_dtm_is_accurate_and_north_up(dem):
    err = (dem - terrain(*centres()))[4:-4, 4:-4]
    assert abs(err.mean()) < .005 and err.std() < .03


def test_gap_is_filled_and_flagged(cloud):
    x, y, z = cloud
    keep = np.hypot(x - 160, y - 40) > 8
    dem, dist = dtm.rasterize(x[keep], y[keep], z[keep], 0, 200, 400, 400, RES)
    row, col = int((200 - 40) / RES), int(160 / RES)
    assert dist[row, col] == pytest.approx(8, abs=1)
    assert dem[row, col] == pytest.approx(216, abs=.1)


def test_own_filter_drops_trees_keeps_bank(cloud):
    x, y, z = (a.copy() for a in cloud)
    tree = np.zeros(x.size, bool)
    tree[::4] = True
    tree &= np.hypot(x - 100, y - 100) > 50
    z[tree] += 6
    keep = dtm.own_ground_filter(x, y, z)
    bank = np.abs(np.hypot(x - 100, y - 100) - 30) < 3
    assert keep[tree].mean() < .02 and keep[bank].mean() > .97


def test_hillshade_light_comes_from_azimuth():
    x, _ = centres()
    gx, gy = relief.gradient((-x).astype(np.float32), 0.5)    # stok opadający na wschód
    assert relief.hillshade(gx, gy, 90, 35).mean() > relief.hillshade(gx, gy, 270, 35).mean()


def test_local_relief_shows_bank_not_slope(dem):
    diff = relief.local_relief(dem, RES, 30)
    r = np.hypot(*(c - 100 for c in centres()))
    assert diff[np.abs(r - 30) < 1].mean() > .6
    assert abs(diff[(r > 60) & (r < 80)].mean()) < .03


def test_openness_of_crest_and_pit():
    x, y = centres()
    r = np.hypot(x - 100, y - 100)
    pit = (200 - 2 * np.exp(-(r / 4) ** 2)).astype(np.float32)
    svf, pos, neg = relief.horizon(pit, RES, 10)
    assert svf[200, 200] < .95 and pos[200, 200] < 88 and neg[200, 200] > 90
    assert svf[20, 20] == pytest.approx(1, abs=1e-3)


def test_denoise_removes_furrows_keeps_bank(dem):
    x, y = centres()
    r = np.hypot(x - 100, y - 100)
    furrows = (dem + .1 * np.sin(2 * np.pi * x / 2)).astype(np.float32)
    clean = relief.denoise(furrows, RES, 4)
    inside = (r < 15) | ((r > 45) & (r < 90))
    assert (furrows - dem)[inside].std() > .06 and (clean - dem)[inside].std() < .015
    assert relief.local_relief(clean, RES, 30)[np.abs(r - 30) < 1].mean() > .5
    assert relief.denoise(dem, RES, 0) is dem


def test_every_view_renders(dem):
    layer = lambda name, scale: relief.MEASURES[name](dem, RES, scale)
    for view in relief.VIEWS:
        image, _ = relief.compose(view["id"], layer, np.ones(dem.shape, bool))
        assert image.shape == (400, 400, 3) and np.isfinite(image).all() and image.std() > .01, view["id"]
    assert all(g["view"] in relief.VIEW_IDS for g in relief.GOALS)


GML = """<wfs:FeatureCollection xmlns:wfs="http://www.opengis.net/wfs/2.0" xmlns:gml="http://www.opengis.net/gml/3.2" xmlns:gugik="http://www.gugik.gov.pl">
<wfs:member><gugik:S><gugik:g><gml:posList>279000 605000 279000 606000 280000 606000 280000 605000 279000 605000</gml:posList></gugik:g>
<gugik:godlo>M-34</gugik:godlo><gugik:akt_rok>2023</gugik:akt_rok><gugik:char_przestrz>4 p/m2</gugik:char_przestrz><gugik:uklad_xy>PL-1992</gugik:uklad_xy>
<gugik:akt_data>2023-05-10</gugik:akt_data><gugik:url_do_pobrania>{url}</gugik:url_do_pobrania></gugik:S></wfs:member></wfs:FeatureCollection>"""


def test_index_parsing_swaps_axes_and_rejects_foreign_hosts():
    good = geoportal.parse_features(GML.format(url="https://opendata.geoportal.gov.pl/a/b.laz").encode(), "EVRF2007")
    assert good[0].ring[0] == (605000, 279000) and good[0].density == 4
    assert not geoportal.parse_features(GML.format(url="https://example.com/b.laz").encode(), "EVRF2007")


def square(w, e):
    return ((w, 0), (e, 0), (e, 100), (w, 100), (w, 0))


def test_datasets_never_mix_height_systems(monkeypatch):
    def tile(system, year, w, e):
        return geoportal.Tile(f"u{system}{year}", "s", system, year, f"{year}-03-01", 4, "PL-1992", square(w, e))
    tiles = (tile("KRON86", 2012, 0, 60), tile("KRON86", 2015, 60, 100), tile("EVRF2007", 2023, 0, 90))
    monkeypatch.setattr(geoportal, "_find", lambda *a: tiles)
    monkeypatch.setattr(geoportal, "_sizes", lambda t: 1)
    sets = geoportal.datasets(list(square(0, 100)))
    assert sets[0]["id"] == "KRON86-2012+2015" and sets[0]["mixed"] and sets[0]["coverage"] == 1
    assert [s["id"] for s in sets[1:]] == ["EVRF2007-2023", "KRON86-2012", "KRON86-2015"]


def test_window_and_export(tmp_path, monkeypatch, dem):
    monkeypatch.setattr(areas, "AREAS", tmp_path)
    meta = {"id": "0123456789ab", "name": "t", "status": "ready", "created": "", "res": RES, "grid": [0, 200, 400, 400],
            "ring": [list(p) for p in square(50, 150)], "dataset": {"id": "EVRF2007-2023", "system": "EVRF2007"}}
    areas.save(meta)
    flags = np.zeros((400, 400), np.uint8)
    flags[200:, 100:300] = 1
    for name, data in (("dem", dem), ("flags", flags)):
        with rasterio.open(tmp_path / meta["id"] / f"{name}.tif", "w", driver="GTiff", width=400, height=400, count=1, dtype=data.dtype) as f:
            f.write(data, 1)
    params = dict(view="cien", scale=20, contrast=1, azimuth=315, altitude=35)
    with rasterio.MemoryFile(areas.export(meta, "view", **params)) as m, m.open() as f:
        assert f.crs.to_epsg() == 2180 and tuple(f.bounds) == (50, 0, 150, 100)
        assert [c.name for c in f.colorinterp] == ["red", "green", "blue", "alpha"]
    with rasterio.MemoryFile(areas.export(meta, "dem", **params)) as m, m.open() as f:
        assert next(f.sample([(100, 50)]))[0] == pytest.approx(terrain(100, 50), abs=.1)
    import io
    from PIL import Image
    img = np.asarray(Image.open(io.BytesIO(areas.window(meta, (0, 0, 200, 200), (100, 100), False, **params))))
    assert img[75, 50, 3] == 255 and img[25, 50, 3] == 0 and img[75, 10, 3] == 0
    assert areas.window(meta, (900, 900, 1000, 1000), (50, 50), False, **params)
    data, info = areas.heights(meta, 100)
    z = np.frombuffer(data, "<u2").reshape(info["rows"], info["cols"])
    assert (info["west"], info["north"], info["step"], z.shape) == (50, 100, 1.0, (100, 100))
    low = min(dem[200:, 100:300].reshape(100, 2, 100, 2).mean((1, 3)).ravel())
    assert low + z[50, 50] / 65534 * info["range"] == pytest.approx(terrain(100.5, 49.5), abs=.1)
    areas.cache.drop(meta["id"])


def test_profile_follows_terrain_and_stays_inside(monkeypatch, dem):
    flags = np.zeros(dem.shape, "uint8")
    flags[:, 40:360] = 1                                # obszar: x od 20 do 180
    flags[:, 200:210] |= 2                              # bez pomiaru: x od 100 do 105
    monkeypatch.setattr(areas, "_raster", lambda _, name: dem if name == "dem" else flags)
    meta = {"id": "x", "grid": [0, 200, 400, 400], "res": RES}
    p = areas.profile(meta, (0, 100), (200, 100))
    (x0, y0), (x1, y1) = p["line"]
    assert abs(x0 - 20) <= RES and abs(x1 - 180) <= RES and y0 == y1 == 100
    x = np.linspace(x0, x1, len(p["z"]))
    assert None not in p["z"] and abs(p["length"] - (x1 - x0)) < .01
    assert np.abs(np.array(p["z"]) - terrain(x, 100)).max() < .12
    assert np.allclose([x[p["gaps"][0]], x[p["gaps"][-1]]], [100, 105], atol=RES)
    back = areas.profile(meta, (200, 100), (0, 100))    # ta sama linia od drugiej strony
    assert back["length"] == pytest.approx(p["length"], abs=RES) and back["z"][0] > back["z"][-1]
    for bad in (((0, 0), (0, 200)), ((50, 50), (50, 50))):
        with pytest.raises(areas.AreaError):
            areas.profile(meta, *bad)


def test_bad_input_is_rejected():
    with pytest.raises(areas.AreaError):
        areas.check_ring([(0, 0), (100, 100), (100, 0), (0, 100)])
    with pytest.raises(areas.AreaError):
        areas.check_size(list(Polygon.from_bounds(0, 0, 9000, 9000).exterior.coords), .5)
    with pytest.raises(KeyError):
        areas.folder("../../etc")


def test_changing_extent_keeps_old_result_until_new_is_ready(tmp_path, monkeypatch):
    import threading
    box = lambda e: [list(p) for p in square(0, e)]
    tile = geoportal.Tile("u", "s", "EVRF2007", 2023, "2023-03-01", 4, "PL-1992", square(-100, 900))
    monkeypatch.setattr(areas, "AREAS", tmp_path / "areas")
    monkeypatch.setattr(areas, "LAZ", tmp_path / "laz")
    monkeypatch.setattr(geoportal, "file_size", lambda url: 1)
    monkeypatch.setattr(geoportal, "datasets", lambda *a: [{"id": "d", "system": "EVRF2007", "bytes": 1, "tiles": [tile]}])
    monkeypatch.setattr(geoportal, "download", lambda *a: None)
    gate, fail = threading.Event(), []

    def build(files, grid, res, mode, progress, stop):
        gate.wait(5)
        if fail:
            raise ValueError("Awaria.")
        return np.zeros((grid[3], grid[2]), np.float32), np.zeros((grid[3], grid[2]), np.float32), {}
    monkeypatch.setattr(dtm, "build", build)

    def finish(meta):
        job = areas.jobs.get(meta["id"])
        gate.set()
        if job:
            job["future"].result(10)
        gate.clear()
        return areas.load(meta["id"])

    first = finish(areas.create(box(100), "d", 1.0, "auto", "Gród"))
    assert first["status"] == "ready" and first["grid"][2] == 220

    moving = areas.create(box(300), "d", 1.0, "auto", "Gród", replace=first["id"])
    assert moving["id"] == first["id"] and moving["status"] == "processing"
    with pytest.raises(areas.AreaError):
        areas.create(box(400), "d", 1.0, "auto", "Gród", replace=first["id"])
    areas.cancel(first["id"])
    assert finish(moving)["ring"] == first["ring"]                      # przerwane: wraca poprzedni zasięg

    fail.append(1)
    broken = finish(areas.create(box(300), "d", 1.0, "auto", "Gród", replace=first["id"]))
    assert broken["status"] == "ready" and broken["ring"] == first["ring"] and "Awaria" in broken["notice"]

    fail.clear()
    bigger = finish(areas.create(box(300), "d", 1.0, "auto", "Gród", replace=first["id"]))
    assert bigger["grid"][2] == 420 and bigger["created"] == first["created"]
    assert "previous" not in bigger and "notice" not in bigger
    assert areas._raster(first["id"], "dem").shape == (220, 420)
    areas.cancel(areas.create(box(100), "d", 1.0, "auto", "x")["id"])

    doomed = areas.create(box(500), "d", 1.0, "auto", "Gród", replace=first["id"])
    areas.delete(first["id"])
    job = areas.jobs.get(doomed["id"])
    gate.set()
    if job:
        job["future"].exception(10) if not job["future"].cancelled() else None
    assert not (tmp_path / first["id"]).exists()                        # usunięty obszar nie wraca


class Sheet:
    def __init__(self, name):
        self.filename, self.url = name + ".laz", name


def test_clouds_stay_within_limit(tmp_path, monkeypatch):
    """Znikają najdawniej używane arkusze, nigdy te, z których ktoś właśnie korzysta."""
    import os
    import threading
    monkeypatch.setattr(store, "LIMIT", 100)
    monkeypatch.setattr(store, "RESERVE", 0)
    monkeypatch.setattr(geoportal, "file_size", lambda url: 40)
    for age, name in enumerate(("nowy.laz", "stary.laz", "urwany.part")):
        (tmp_path / name).write_bytes(bytes(30))
        os.utime(tmp_path / name, (1e9 - age, 1e9 - age))

    def names():
        return sorted(p.name for p in tmp_path.iterdir())
    with store.room_for([Sheet("a")], tmp_path, lambda: False):
        assert names() == ["nowy.laz", "stary.laz"]            # 30 + 30 + zapowiedziane 40
        (tmp_path / "a.laz").write_bytes(bytes(40))
        with store.room_for([Sheet("b")], tmp_path, lambda: False):
            assert names() == ["a.laz"]                        # 40 w użyciu + 40 zapowiedziane
            entered = threading.Event()

            def third():
                with store.room_for([Sheet("c")], tmp_path, lambda: False):
                    entered.set()
            t = threading.Thread(target=third)
            t.start()
            assert not entered.wait(.3) and names() == ["a.laz"]   # czeka, aż zwolni się miejsce
    assert entered.wait(5)
    t.join()
    with pytest.raises(store.StoreError), store.room_for([Sheet(x) for x in "xyz"], tmp_path, lambda: False):
        pass
    assert not +store._users


def test_public_looks_guest_adds_admin_rules(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from app import accounts, main
    monkeypatch.setattr(areas, "AREAS", tmp_path / "areas")
    monkeypatch.setattr(accounts, "FILE", tmp_path / "accounts.json")
    monkeypatch.setattr(accounts, "REQUIRED", True)
    monkeypatch.setattr(geoportal, "datasets", lambda *a: [])
    accounts._failed.clear()
    for area_id, owner, status in (("a" * 12, "admin", "ready"), ("b" * 12, "guest", "ready"), ("c" * 12, "guest", "error")):
        areas.save({"id": area_id, "name": "x", "owner": owner, "status": status, "created": "", "ring": square(0, 9)})
    new = {"ring": square(0, 100), "dataset": "d"}

    def client():
        return TestClient(main.app)
    anyone = client()
    assert len(anyone.get("/api/areas").json()) == 2 and anyone.get("/api/areas/" + "c" * 12).status_code == 404
    assert anyone.get("/").status_code == 200 and anyone.get("/api/config").json()["role"] is None
    # każdy zapis wymaga logowania, także pod adresami dodanymi w przyszłości
    for route in main.app.routes:
        for method in (getattr(route, "methods", None) or set()) - {"GET", "HEAD", "OPTIONS"}:
            if route.path != "/api/login":
                assert anyone.request(method, route.path.replace("{area_id}", "a" * 12), json=new).status_code == 401, route.path
    assert anyone.post("/api/login", json={"name": "gosc", "password": ""}).status_code == 403   # konto nie istnieje

    accounts.set_password("karol", "admin", "dlugie-haslo")
    admin, guest = client(), client()
    assert admin.post("/api/login", json={"name": "karol", "password": "dlugie-haslo"}).status_code == 204
    assert admin.put("/api/guest", json={"password": "abc"}).status_code == 403
    assert admin.put("/api/guest", json={"password": "lato"}).status_code == 204
    assert guest.post("/api/login", json={"name": "Gość", "password": "lato"}).status_code == 204
    assert guest.get("/api/config").json()["role"] == "guest" and len(guest.get("/api/areas").json()) == 3
    assert guest.post("/api/areas", json=new).status_code == 422                     # wpuszczony, tylko brak nalotu
    for method, path in (("DELETE", ""), ("PUT", ""), ("PATCH", ""), ("POST", "/cancel")):
        assert guest.request(method, "/api/areas/" + "a" * 12 + path, json=new | {"name": "y"}).status_code == 403
    assert guest.put("/api/guest", json={"password": "inne"}).status_code == 403
    assert guest.delete("/api/areas/" + "b" * 12).status_code == 204

    forged = guest.cookies["grodzisko"].strip('"').replace("gosc", "karol")
    assert accounts.role(forged) is None and accounts.role("x") is None and accounts.role("karol|²|x") is None
    assert admin.put("/api/guest", json={"password": "zima"}).status_code == 204
    assert guest.get("/api/config").json()["role"] is None and admin.get("/api/config").json()["role"] == "admin"
    assert admin.delete("/api/areas/" + "a" * 12).status_code == 204

    codes = [anyone.post("/api/login", json={"name": "gosc", "password": str(i)}).json()["detail"] for i in range(12)]
    assert "Zła nazwa" in codes[6] and "kwadrans" in codes[-1]
    assert anyone.post("/api/login", json={"name": "gosc", "password": "zima"}).status_code == 403
    assert anyone.post("/api/login", json={"name": "gosc", "password": "zima"}, headers={"X-Forwarded-For": "1.1.1.1, 9.9.9.9"}).status_code == 204
    assert "lato" not in (tmp_path / "accounts.json").read_text()


def test_hidden_area_needs_login_everywhere(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from app import accounts, main
    monkeypatch.setattr(areas, "AREAS", tmp_path / "areas")
    monkeypatch.setattr(accounts, "FILE", tmp_path / "accounts.json")
    monkeypatch.setattr(accounts, "REQUIRED", True)
    accounts._failed.clear()
    area_id, ring = "d" * 12, square(0, 50)
    areas.save({"id": area_id, "name": "Skarb", "owner": "admin", "status": "ready", "created": "", "ring": ring,
                "res": 1, "grid": [0, 50, 50, 50], "hidden": False, "dataset": {"id": "x", "system": "EVRF2007", "years": [2023], "dates": []}, "sheets": []})
    for name, data in (("dem", np.random.rand(50, 50).astype("float32")), ("flags", np.ones((50, 50), "uint8"))):
        with areas.rasterio.open(areas.folder(area_id) / f"{name}.tif", "w", driver="GTiff", width=50, height=50,
                                 count=1, dtype=data.dtype) as f:
            f.write(data, 1)
    accounts.set_password("karol", "admin", "dlugie-haslo")
    accounts.set_guest("lato")
    anyone, admin, guest = (TestClient(main.app) for _ in range(3))
    admin.post("/api/login", json={"name": "karol", "password": "dlugie-haslo"})
    guest.post("/api/login", json={"name": "gosc", "password": "lato"})

    # wszystkie adresy czytające obszar, także dodane w przyszłości
    query = "?BBOX=0,0,50,50&WIDTH=20&HEIGHT=20&x=5&y=5&line=5,5,40,40"
    paths = [r.path.replace("{area_id}", area_id) + query for r in main.app.routes
             if "{area_id}" in r.path and "GET" in r.methods]
    assert len(paths) >= 6
    assert [(p, r.text[:200]) for p in paths if (r := anyone.get(p)).status_code != 200] == []
    assert guest.patch("/api/areas/" + area_id, json={"hidden": True}).status_code == 403
    assert admin.patch("/api/areas/" + area_id, json={"hidden": True}).json()["name"] == "Skarb"
    # zmiana nazwy nie odkrywa obszaru, a pusta nazwa nie przechodzi
    renamed = admin.patch("/api/areas/" + area_id, json={"name": " Szadurczyce "}).json()
    assert renamed["name"] == "Szadurczyce" and renamed["hidden"] is True
    assert admin.patch("/api/areas/" + area_id, json={"name": ""}).status_code == 422
    for p in paths:
        hidden, missing = anyone.get(p), anyone.get(p.replace(area_id, "e" * 12))
        assert hidden.status_code == 404 and hidden.json() == missing.json(), p
        assert anyone.get(p.replace("/d", "/%64", 1)).status_code == 404
        for c in (admin, guest):
            assert c.get(p).status_code == 200 and c.get(p).headers["cache-control"] == "no-store", p
    assert anyone.get("/api/areas").json() == [] and len(guest.get("/api/areas").json()) == 1

    # zmiana zasięgu nie odkrywa obszaru, także gdy przeglądarka o tym nie wspomni
    seen = {}
    monkeypatch.setattr(areas, "create", lambda *a, **k: seen.update(k) or {})
    body = {"ring": ring, "dataset": "x"}
    assert admin.put("/api/areas/" + area_id, json=body).status_code == 200 and seen["hidden"] is True
    admin.post("/api/areas", json=body | {"hidden": True})
    assert seen["hidden"] is True
    assert admin.patch("/api/areas/" + area_id, json={"hidden": False}).status_code == 200
    assert len(anyone.get("/api/areas").json()) == 1


def test_records_are_found_by_sheet(tmp_path, monkeypatch):
    head = "INSPIRE_ID;NAZWA;OBSZAR_AZP;CHRONOLOGIA;FUNKCJA;MIEJSCOWOSC;GMINA;POWIAT"
    rows = ["A;Łęg, st. 10;076-015;średniowiecze;osada;Łęg;Łęg;p", "B;Łęg, st. 2;76-15;średniowiecze;grodzisko;Łęg;Łęg;p",
            "C;Łęg, st. 2;76-15;neolit;osada;Łęg;Łęg;p", "D;Inne, st. 1;76-16;;osada;Inne;Łęg;p", "E;Bez arkusza;;;osada;;;p"]
    source, db = tmp_path / "e.csv", tmp_path / "e.db"
    source.write_text("\n".join([head, *rows]), encoding="cp1250")
    monkeypatch.setattr(records, "DB", db)
    assert records.on_sheets(["76-15"]) == {"ready": False}
    records.build(source, db, "2026-09-30")
    assert records.info() == {"date": "2026-09-30", "count": 4}
    found = records.on_sheets(["076-015", "bzdura"])
    assert found["sheets"] == ["76-15"]
    assert [s["name"] for s in found["sites"]] == ["Łęg, st. 2", "Łęg, st. 10"]
    assert found["sites"][0]["functions"] == ["grodzisko", "osada"] and found["sites"][0]["form"]
    assert not found["sites"][1]["form"]


def test_broken_records_file_keeps_old_database(tmp_path):
    source, db = tmp_path / "e.csv", tmp_path / "e.db"
    db.write_bytes(b"stara")
    source.write_text("A;B\n1;2", encoding="cp1250")
    with pytest.raises(ValueError):
        records.build(source, db, "2026-09-30")
    assert db.read_bytes() == b"stara"
