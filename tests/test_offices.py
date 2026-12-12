"""Wykaz urzędów ochrony zabytków, z którego korzysta formularz zgłoszenia."""
import json
from pathlib import Path

import pytest

DATA = json.loads((Path(__file__).parent.parent / "app/static/offices.json").read_text("utf8"))
VOIVODESHIPS = [f"{n:02}" for n in range(2, 33, 2)]


def office(parcel):
    """Ta sama zasada co w report.js: wygrywa najdłuższy pasujący kod."""
    return max((len(c), o["email"]) for o in DATA["offices"] for c in o["codes"] if parcel.startswith(c))[1]


def test_codes_are_unique_and_cover_the_country():
    codes = [c for o in DATA["offices"] for c in o["codes"]]
    assert len(codes) == len(set(codes))
    assert [v for v in VOIVODESHIPS if v not in codes] == []
    assert all(len(c) in (2, 4, 6) and c[:2] in VOIVODESHIPS for c in codes)


@pytest.mark.parametrize("parcel, email", [
    ("260201_2.0013.1230/3", "sekretariat@wuoz.kielce.pl"),       # Stawy
    ("260901_1.0001.1", "sandomierz@wuoz.kielce.pl"),
    ("261208_3.0001.1", "sekretariat@wuoz.kielce.pl"),            # Szydłów, wyjątek w powiecie staszowskim
    ("261202_2.0001.1", "sandomierz@wuoz.kielce.pl"),
    ("260704_3.0001.1", "sandomierz@wuoz.kielce.pl"),             # Ćmielów
    ("260701_1.0001.1", "sekretariat@wuoz.kielce.pl"),
    ("241603_2.0001.1", "delegaturaczwa@wkz.katowice.pl"),        # Irządze
    ("281002_3.0001.1", "wuozelk@wuoz.olsztyn.pl"),               # Mikołajki
    ("241505_2.0001.1", "swkz@wkz.katowice.pl"),                  # Lubomia
    ("142301_3.0001.1", "radom@mwkz.pl"),                         # Przysucha
    ("022401_2.0001.1", "dwkz-wb@dwkz.pl"),                       # Bardo
    ("106105_9.0001.1", "sekretariat@wuoz-lodz.pl"),
])
def test_office_for_parcel(parcel, email):
    assert office(parcel) == email
