# Grodzisko

Wizualizacja rzeźby terenu pod kątem archeologii. Zaznaczasz obszar na mapie, program pobiera
pomiary laserowe (LAZ) z Geoportalu, liczy z nich model terenu i pokazuje go na kilka sposobów.
Wynik można zapisać jako GeoTIFF (EPSG:2180) i otworzyć w QGIS.

## Uruchomienie

**Windows:** dwuklik na `uruchom.bat`. Potrzebny jest Python 3.12.

**Docker:**

```bash
docker compose up -d --build
```

Program działa pod adresem http://localhost:8317. Nie ma logowania, więc jest dostępny tylko
z tego samego komputera.

## Jak to działa

1. **Mapa.** BDOT10k pomnożone przez krajowe cieniowanie, opcjonalnie zdjęcie lotnicze.
2. **Wybór nalotu.** Skorowidze WFS GUGiK ze wszystkich lat. Pierwszy na liście jest ten, który
   pokrywa obszar w całości i jest najgęstszy, a przy remisie najnowszy. Danych w układach KRON86
   i EVRF2007 program nie łączy, bo na styku powstałby sztuczny uskok.
3. **Model terenu** (`app/dtm.py`). Bierze punkty z klasy „grunt”. Gdy klasyfikacji brakuje, używa
   własnego filtra morfologicznego. W każdym oczku dopasowuje płaszczyznę do okolicznych punktów,
   dzięki czemu stoki nie mają ziarnistego szumu. Luki wypełnia gładką powierzchnią i zapamiętuje,
   gdzie były.
4. **Wizualizacje** (`app/relief.py`).

| Widok | Metoda |
|---|---|
| Relief lokalny | usunięcie trendu + otwartość dodatnia + sky-view factor (zestaw z planlauf/TERRAIN) |
| Archeologiczny | cieniowanie + nachylenie + otwartość + SVF, na wzór VAT (Kokalj i Somrak 2019) |
| Dominacja lokalna | local dominance (Hesse 2016) |
| Trzy światła | cieniowanie z trzech azymutów jako RGB |
| Cieniowanie, Nachylenie, Wysokości | klasyczne |
| Widoczność nieba | sky-view factor, 16 kierunków |
| Krawędzie i korony / Dna i zagłębienia | otwartość dodatnia / ujemna |

Trend w reliefie lokalnym jest liczony odpornie: wysokie formy dostają mniejszą wagę, więc wokół
wałów nie powstają tak silne fałszywe „fosy” jak przy zwykłym odjęciu wygładzonego modelu.

**Pomiń drobiazgi** wygładza model przed liczeniem widoku: 1-2 m usuwa szum w lesie, około 8 m chowa
miedze i bruzdy, spod których wychodzą rozorane wały. Zapisany model terenu zostaje bez wygładzenia.
Cieniowanie na płaskim terenie jest wzmacniane samoczynnie, najwyżej sześciokrotnie.

**Zmień zasięg** w widoku obszaru pozwala przeciągnąć boki ramki i przeliczyć ten sam obszar.
Poprzedni wynik zostaje, dopóki nowy nie jest gotowy.

**Widok 3D** pokazuje ten sam obraz na modelu terenu. Przewyższenie dobiera się do obszaru i można je
zmienić suwakiem. Działa w przeglądarce (three.js), serwer wysyła tylko siatkę wysokości.

**Przekrój** rysuje wysokości wzdłuż linii wskazanej na obszarze. Liczy je z zapisanego modelu, bez wygładzania
z „Pomiń drobiazgi”. Przeciągnięcie po wykresie mierzy odcinek: długość, różnicę wysokości i spadek. Wykres
można zapisać jako obraz, tabelę CSV albo dodać do zgłoszenia. Linię widać też na modelu 3D. Linia przerywana to miejsca bez pomiaru gruntu.

**Działka** po kliknięciu mapy podaje numer z ULDK oraz zabytki w pobliżu:

- rejestr zabytków do 3 km od granicy działki, z odległością i kierunkiem. Obrysy i nazwy przeglądarka
  pobiera wprost z usług WMS Narodowego Instytutu Dziedzictwa (`app/static/monuments.js`),
- stanowiska z ewidencji archeologicznej z tego samego arkusza AZP. Publiczny wykaz nie podaje ich
  położenia, więc odległości nie da się policzyć (`app/records.py`).

Brak wpisu nie znaczy, że stanowiska nie ma. Warstwa **Zabytki** pokazuje cały rejestr na mapie.

**Zgłoszenie** przygotowuje wiadomość do wojewódzkiego urzędu ochrony zabytków albo jego delegatury:
właściwy adres według numeru działki, temat, treść i zdjęcia mapy lub modelu 3D z podziałką. Wysyła ją
użytkownik z własnej poczty. Formularz działa w całości w przeglądarce, dane osobowe nie trafiają na serwer.

Adresy są w `app/static/offices.json`, przepisane z [wykazu Ministerstwa Kultury](https://www.gov.pl/web/kultura/konserwatorzy-zabytkow)
(data w pliku). Urząd wyznacza najdłuższy pasujący kod TERYT województwa, powiatu albo gminy.

## Dane na dysku

`data/laz` to pobrane arkusze, `data/areas` to gotowe obszary (kilka MB każdy). Arkusze zajmują razem
najwyżej 30 GB: gdy brakuje miejsca, znikają najdawniej używane. Gotowych obszarów to nie dotyczy,
a przy zmianie zasięgu brakujące arkusze pobiorą się ponownie.

`data/ewidencja.db` (około 70 MB) to ewidencja zabytków archeologicznych NID z dane.gov.pl, na licencji
CC BY 4.0. Serwer pobiera ją w tle po pierwszym uruchomieniu (plik źródłowy ma 160 MB) i co tydzień
sprawdza, czy jest nowsza.

| Zmienna | Domyślnie | Znaczenie |
|---|---|---|
| `GRODZISKO_DATA` | `data` | miejsce na dane |
| `GRODZISKO_LAZ_GB` | 30 | łączny limit na pobrane chmury |
| `GRODZISKO_LOGIN` | wyłączone | 1: oglądać może każdy, zmieniać tylko zalogowani |
| `GRODZISKO_CACHE_GB` | 1,5 | pamięć na obrazy |
| `GRODZISKO_MAX_MPX` | 40 | największy obszar w milionach oczek |
| `GRODZISKO_MAX_MPTS` | 150 | największa liczba punktów obszaru w milionach |

## Serwer

Wdrożenie na OVH opisuje [deploy/README.md](deploy/README.md).

## Rozwój

FastAPI + numba po stronie serwera, OpenLayers bez kroku budowania po stronie przeglądarki.

```bash
.venv/Scripts/python -m pip install pytest
.venv/Scripts/python -m pytest
```

Nowy widok: wpis w `VIEWS` i gałąź w `compose()` w `app/relief.py`. Interfejs pokaże go sam.

## Poligon zabytku z rejestru NID

[`narzedzia/nid_poligon.py`](narzedzia/nid_poligon.py) to osobny skrypt, działa bez reszty programu i bez dodatkowych
bibliotek. Na podstawie identyfikatora INSPIRE zapisuje obrys zabytku z rejestru jako GeoJSON:

```
python nid_poligon.py PL.1.9.ZIPOZ.NID_A_26_AR.21909 -o stradow.geojson
```

Opis metody i pozostałe opcje są na początku pliku. Dane: Narodowy Instytut Dziedzictwa, CC BY 4.0.
