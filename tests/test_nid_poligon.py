import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest
from rasterio.warp import transform

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "narzedzia"))
import nid_poligon as nid  # noqa: E402

ID = "PL.1.9.ZIPOZ.NID_A_26_AR.21909"


def test_outline_with_hole_is_read_from_drawing(monkeypatch):
    boxes = []

    def drawing(identifier, register, kind, box):
        """Kwadrat 100 × 100 m z dziurą 20 × 20 m, narysowany dwa razy, tak jak robi to usługa."""
        boxes.append(box)
        step = (box[2] - box[0]) / nid.PIXELS
        x, y, a, b = (600000 - box[0]) / step, (box[3] - 300000) / step, 100 / step, 20 / step
        d = f"M{x} {y}l{a} 0 0 {a} {-a} 0 0 {-a}M{x + b} {y + b}L{x + 2 * b} {y + b} {x + 2 * b} {y + 2 * b} {x + b} {y + 2 * b}z"
        return ET.fromstring('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs>'
                             f'<path id="a" d="{d}"/><path id="b" d="{d}"/></defs><use xlink:href="#a"/><use xlink:href="#b"/></svg>')

    monkeypatch.setattr(nid, "drawing", drawing)
    f = nid.monument(f"https://zabytek.pl/pl/obiekty/zabytek?inspire_id={ID}&rejestr=x", {ID: {"inspireId": ID, "dokladnoscPolozenia": "dokładny"}})
    assert f["id"] == ID and f["properties"]["dokladnosc_polozenia"] == "dokładny"
    assert f["properties"]["powierzchnia_m2"] == 9600 and f["properties"]["piksel_m"] < .05 and len(boxes) > 1
    outer, hole = f["geometry"]["coordinates"]
    assert f["geometry"]["type"] == "Polygon" and nid.area(outer) == pytest.approx(10000) and nid.area(hole) == pytest.approx(-400)
    assert nid.extent([[outer]]) == (600000, 299900, 600100, 300000)


def test_bad_numbers_are_explained():
    with pytest.raises(nid.NidError, match="identyfikator"):
        nid.monument("21909")
    with pytest.raises(nid.NidError, match="ewidencji"):
        nid.monument("PL.1.9.ZIPOZ.NID_E_02_AR.2980066")


def test_degrees_match_proj():
    for x, y in ((604944.04, 279499.69), (200000.0, 700000.0), (850000.0, 200000.0)):
        lon, lat = transform("EPSG:2180", "EPSG:4326", [x], [y])
        assert nid.wgs84(x, y) == pytest.approx((lon[0], lat[0]), abs=2e-8)
