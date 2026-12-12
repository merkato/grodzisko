/* global ol, proj4 */
import * as heritage from './monuments.js';
import { mapShot, spaceShot } from './shots.js';
import { createReport } from './report.js';
import * as section from './profile.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const num = (v, d = 0) => v.toLocaleString('pl-PL', { maximumFractionDigits: d, minimumFractionDigits: d });
const size = b => b == null ? 'rozmiar nieznany' : b > 1e9 ? `${num(b / 1e9, 1)} GB` : `${num(Math.max(b / 1e6, 1))} MB`;
const area = m2 => m2 < 1e6 ? `${num(m2 / 1e4, 1)} ha` : `${num(m2 / 1e6, 2)} km²`;
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const panel = $('#panel');

async function api(path, { body, ...options } = {}) {
  if (body) Object.assign(options, { method: options.method || 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  let r;
  try { r = await fetch('/api/' + path, options); } catch {
    throw new Error('Program nie odpowiada. Sprawdź, czy serwer działa.');
  }
  if (r.status === 204) return null;
  const data = await r.json().catch(() => null);
  if (r.status === 401 && state.config) state.config.role = null;      // ktoś zmienił hasło albo minął termin
  if (!r.ok) throw new Error(typeof data?.detail === 'string' ? data.detail : 'Coś poszło nie tak. Spróbuj ponownie.');
  return data;
}

let toastTimer;
function toast(text, host = document.body) {
  host.append($('#toast'));            // okno zgłoszenia zasłania wszystko, co leży poza nim
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
}

// ---------- stan ----------
const state = { config: null, area: null, step: 0 };
const mayEdit = a => state.config.role === 'admin' || (!!state.config.role && a.owner === state.config.role);
const look = { view: 'lokalny', scale: 30, smooth: 2, contrast: 1, azimuth: 315, altitude: 35, goal: 'waly', opacity: 1, blend: false, gaps: false };
let drawing = null, cancelDrawing = null;   // czynna interakcja na mapie i to, co robi Escape
// każdy ekran panelu to osobny krok; zwrócona funkcja mówi, czy nadal jest aktualny
const enter = () => { close3d(); const s = ++state.step; return () => s === state.step; };

// ---------- mapa ----------
proj4.defs('EPSG:2180', '+proj=tmerc +lat_0=0 +lon_0=19 +k=0.9993 +x_0=500000 +y_0=-5300000 +ellps=GRS80 +units=m +no_defs');
ol.proj.proj4.register(proj4);
const projection = ol.proj.get('EPSG:2180');
const POLAND = [140000, 100000, 880000, 800000];
projection.setExtent([100000, -5000, 900000, 850000]);

const GUGIK = 'https://mapy.geoportal.gov.pl/wss/service/';
const SCALES = [7559538.928571429, 3779769.4642857146, 1889884.7321428573, 944942.3660714286, 472471.1830357143,
  236235.59151785716, 94494.23660714286, 47247.11830357143, 23623.559151785714, 9449.423660714287,
  4724.711830357143, 1889.8847321428573, 944.9423660714286];
// siatki kafli różnią się tylko numeracją poziomów (ortofotomapa ma dwa dodatkowe na początku)
const tileGrid = firstId => new ol.tilegrid.WMTS({
  origin: [100000, 850000],
  tileSize: 512,
  resolutions: SCALES.map(s => s * .00028),
  matrixIds: SCALES.map((_, i) => `EPSG:2180:${i + firstId}`),
});
const wmts = (path, layer, format, options, firstId = 0) => new ol.layer.Tile({
  ...options,
  source: new ol.source.WMTS({
    url: GUGIK + path, layer, format, style: 'default', matrixSet: 'EPSG:2180', projection, tileGrid: tileGrid(firstId),
    crossOrigin: 'anonymous',            // bez tego nie dałoby się zapisać zrzutu mapy
    attributions: 'Mapa i dane: GUGiK, geoportal.gov.pl',
  }),
});
// osobna className = osobny element canvas, dzięki temu przeglądarka może mnożyć warstwy (mix-blend-mode)
const bdot = wmts('WMTS/guest/wmts/BDOT10k-BDOO', 'BDOT10k', 'image/png', { className: 'ol-layer base' });
const orto = wmts('PZGIK/ORTO/WMTS/StandardResolution', 'ORTOFOTOMAPA', 'image/jpeg', { className: 'ol-layer ortho', visible: false }, 2);
const shade = wmts('PZGIK/NMT/GRID1/WMTS/ShadedRelief', 'Cieniowanie', 'image/jpeg', { className: 'ol-layer hillshade' });
const reliefLayer = new ol.layer.Image({ className: 'ol-layer relief', visible: false });
const selection = new ol.source.Vector();
const outline = [
  new ol.style.Style({ stroke: new ol.style.Stroke({ color: '#fff', width: 5 }) }),
  new ol.style.Style({ stroke: new ol.style.Stroke({ color: '#c2185b', width: 2.5 }) }),
];
const selectionLayer = new ol.layer.Vector({ source: selection, className: 'ol-layer lines', style: outline });

const nearby = new ol.source.Vector();       // zabytki znalezione przy sprawdzaniu działki
const nearbyLayer = new ol.layer.Vector({ source: nearby, className: 'ol-layer lines', style: f => monumentStyle(f) });
const cuts = new ol.source.Vector();         // linia przekroju
const cutLayer = new ol.layer.Vector({ source: cuts, className: 'ol-layer lines' });
const marks = new ol.source.Vector();        // pomiary i obrys działki
const marksLayer = new ol.layer.Vector({ source: marks, className: 'ol-layer lines', style: f => markStyle(f) });

const saved = JSON.parse(localStorage.getItem('position') || 'null');
const map = new ol.Map({
  target: 'map',
  layers: [bdot, orto, shade, reliefLayer, ...heritage.layers, selectionLayer, nearbyLayer, cutLayer, marksLayer],
  controls: ol.control.defaults.defaults({ rotate: false }).extend([new ol.control.ScaleLine({ bar: true, steps: 2, minWidth: 110 })]),
  interactions: ol.interaction.defaults.defaults({ altShiftDragRotate: false, pinchRotate: false }),
  view: new ol.View({
    projection, extent: POLAND, constrainOnlyCenter: true, minResolution: .06, maxResolution: 1600,
    center: saved?.center ?? [460000, 480000], resolution: saved?.resolution ?? 1000,
  }),
});
map.on('moveend', () => {
  const v = map.getView();
  localStorage.setItem('position', JSON.stringify({ center: v.getCenter(), resolution: v.getResolution() }));
});
// [góra, prawo, dół, lewo] – część mapy zasłonięta przez panel
const padding = () => innerWidth > 720 ? [70, 60, 50, 390] : [110, 20, innerHeight * .46 + 20, 20];
const fit = (ring, margin = 0) => {
  const e = ol.extent.boundingExtent(ring);
  map.getView().fit(ol.extent.buffer(e, margin * Math.max(ol.extent.getWidth(e), ol.extent.getHeight(e))), { padding: padding(), duration: 500 });
};

function updateBase() {
  const base = $('[name=base]:checked').value;
  bdot.setVisible(base === 'bdot');
  orto.setVisible(base === 'orto');
  heritage.layers.forEach(l => l.setVisible($('#heritage').checked));
  $('#map').classList.toggle('photo', base === 'orto');
  // gdy rzeźba jest mnożona z mapą, krajowe cieniowanie tylko by przeszkadzało
  shade.setVisible($('#shade').checked && !(state.area && look.blend));
}
$('#layers').addEventListener('change', updateBase);

// ---------- wyszukiwarka ----------
function parseCoords(text) {
  const dms = [...text.matchAll(/(\d{1,2})\s*°\s*(\d{1,2})\s*['′’]\s*(\d{1,2}(?:[.,]\d+)?)?/g)];
  let a, b;
  if (dms.length === 2) {
    [a, b] = dms.map(m => +m[1] + m[2] / 60 + (m[3] || '0').replace(',', '.') / 3600);
  } else {
    const m = text.trim().match(/^(\d+(?:[.,]\d+)?)\s*°?\s*N?(?:\s*[,;]\s*|\s+)(\d+(?:[.,]\d+)?)\s*°?\s*E?$/i);
    if (!m) return null;
    [a, b] = [m[1], m[2]].map(v => +v.replace(',', '.'));
  }
  if (a > 48 && a < 56 && b > 13 && b < 25) return ol.proj.fromLonLat([b, a], projection);
  if (b > 48 && b < 56 && a > 13 && a < 25) return ol.proj.fromLonLat([a, b], projection);
  return ol.extent.containsXY(POLAND, a, b) ? [a, b] : null;
}
function goTo(xy, resolution) {
  if (space) $('[name=dim][value="2"]').click();
  $('#results').hidden = true;
  const [top, right, bottom, left] = padding();
  const center = [xy[0] - (left - right) / 2 * resolution, xy[1] + (top - bottom) / 2 * resolution];
  map.getView().animate({ center, resolution, duration: 600 });
}
$('#search').addEventListener('submit', async e => {
  e.preventDefault();
  const q = $('#q').value.trim(), list = $('#results');
  if (q.length < 2) return;
  const xy = parseCoords(q);
  if (xy) { goTo(xy, 1); return; }
  list.hidden = false;
  list.innerHTML = '<p>Szukam…</p>';
  try {
    const found = await api('search?q=' + encodeURIComponent(q));
    list.innerHTML = found.map((f, i) => `<li><button type="button" data-i="${i}">${esc(f.name)}<small>${esc(f.where)}</small></button></li>`).join('')
      || '<p>Nic nie znaleziono. Sprawdź pisownię albo wpisz współrzędne, np. 50.3800, 20.4800.</p>';
    $$('button', list).forEach(b => b.addEventListener('click', () => {
      const f = found[b.dataset.i];
      goTo([f.x, f.y], 2.5);
    }));
    if (found.length === 1) goTo([found[0].x, found[0].y], 2.5);
  } catch (err) { list.innerHTML = `<p>${esc(err.message)}</p>`; }
});
$('#q').addEventListener('input', () => { $('#results').hidden = true; });
map.on('click', () => { $('#results').hidden = true; });

// ---------- pomiary i działki ----------
let tool = null, measuring = null, parcelRun = 0, parcelQuery = null;
const metres = m => m < 1000 ? `${num(m, m < 100 ? 1 : 0)} m` : `${num(m / 1000, 2)} km`;
const surface = m2 => m2 < 1e4 ? `${num(m2)} m²` : m2 < 1e6 ? `${num(m2 / 1e4, 2)} ha` : area(m2);
const perimeter = g => { const ring = g.getCoordinates()[0]; return new ol.geom.LineString([...ring, ring[0]]).getLength(); };
const measured = g => (g.getType() === 'LineString' ? metres(g.getLength()) : surface(g.getArea()));

function markStyle(feature, lines = true) {
  const g = feature.getGeometry(), type = g.getType(), color = '#5b2bd9';
  const label = feature.get('label') ?? ((type === 'LineString' && lines) || type === 'Polygon' ? measured(g) : '');
  const at = type === 'LineString' ? new ol.geom.Point(g.getLastCoordinate()) : type === 'Polygon' ? g.getInteriorPoint() : g;
  return [
    new ol.style.Style({ stroke: new ol.style.Stroke({ color: '#fff', width: 5 }), fill: new ol.style.Fill({ color: 'rgb(91 43 217 / .1)' }) }),
    new ol.style.Style({ stroke: new ol.style.Stroke({ color, width: 2.5 }),
      image: new ol.style.Circle({ radius: 5, fill: new ol.style.Fill({ color }), stroke: new ol.style.Stroke({ color: '#fff', width: 2 }) }) }),
    new ol.style.Style({ geometry: at, text: new ol.style.Text({ text: label, font: '600 14px "Segoe UI", system-ui, sans-serif', overflow: true,
      offsetY: type === 'LineString' ? -16 : 0, fill: new ol.style.Fill({ color: '#17211f' }), stroke: new ol.style.Stroke({ color: '#fff', width: 4 }) }) }),
  ];
}

function monumentStyle(feature) {
  const color = feature.get('kind') === 'arch' ? '#b34700' : '#1d4f91', point = feature.getGeometry().getType() === 'Point';
  const stroke = (c, width) => new ol.style.Stroke({ color: c, width });
  return [
    new ol.style.Style({ stroke: stroke('#fff', 4.5), fill: new ol.style.Fill({ color: color + '22' }) }),
    new ol.style.Style({ stroke: stroke(color, 2),
      image: new ol.style.RegularShape({ points: 4, radius: 8, angle: Math.PI / 4, fill: new ol.style.Fill({ color }), stroke: stroke('#fff', 2) }),
      text: new ol.style.Text({ text: feature.get('label'), font: '600 13px "Segoe UI", system-ui, sans-serif', overflow: true,
        offsetY: point ? -16 : 0, fill: new ol.style.Fill({ color }), stroke: stroke('#fff', 4) }) }),
  ];
}
/** Kończy sprawdzanie działki: odpowiedzi w drodze są już niepotrzebne. */
function dropParcel() {
  parcelQuery?.abort();
  nearby.clear();
  return ++parcelRun;
}

function setTool(next) {
  if (measuring) map.removeInteraction(measuring);
  measuring = null;
  dropParcel();
  if (next === 'profile') dropProfile();     // nowy przekrój zastępuje poprzedni
  // pomiary zostają przy przejściu między długością a powierzchnią, obrys działki nie
  if (!['length', 'area'].includes(next) || !['length', 'area'].includes(tool)) marks.clear();
  tool = next;
  $$('[data-tool]').forEach(b => b.setAttribute('aria-pressed', b.dataset.tool === tool));
  cutEnds?.setActive(!tool);
  $('#card').hidden = !tool;
  map.getTargetElement().style.cursor = tool ? 'crosshair' : '';
  if (tool === 'parcel') card('<p class="muted" style="margin:0">Kliknij miejsce na mapie, aby sprawdzić numer działki.</p>');
  else if (tool === 'profile') drawProfile();
  else if (tool) measure();
}
function hideTools() {
  setTool(null);
  dropProfile();
  $('#tools').hidden = true;
}
/** Treść okienka narzędzia. */
function card(html) {
  $('#card').innerHTML = `${html}<div class="row"><button class="link" id="tool-off">Zakończ</button><span id="tool-more"></span></div>`;
  $('#tool-off').addEventListener('click', () => setTool(null));
}

function measure() {
  const line = tool === 'length';
  card(`<h2 id="measured" role="status">${line ? 'Zmierz długość' : 'Zmierz powierzchnię'}</h2><p class="muted" id="around" hidden></p>
    <p class="muted">Klikaj kolejne punkty. Dwuklik kończy pomiar.</p>`);
  $('#tool-more').innerHTML = '<button class="link" id="undo" hidden>Cofnij punkt</button><button class="link" id="wipe" hidden>Wyczyść</button>';
  const buttons = active => { $('#undo').hidden = !active; $('#wipe').hidden = active || !marks.getFeatures().length; };
  const show = g => {
    $('#measured').textContent = measured(g);
    $('#around').hidden = line;
    if (!line) $('#around').textContent = `Obwód: ${metres(perimeter(g))}`;
  };
  buttons(false);
  $('#undo').addEventListener('click', () => measuring.removeLastPoint());
  $('#wipe').addEventListener('click', () => { marks.clear(); setTool(tool); });
  measuring = new ol.interaction.Draw({ source: marks, type: line ? 'LineString' : 'Polygon', style: f => markStyle(f, line) });
  measuring.on('drawstart', e => {
    buttons(true);
    e.feature.getGeometry().on('change', g => show(g.target));
  });
  measuring.on('drawend', e => { show(e.feature.getGeometry()); setTimeout(() => { if ($('#undo')) buttons(false); }, 0); });
  measuring.on('drawabort', () => buttons(false));
  map.addInteraction(measuring);
}

/** Działka z usługi ULDK (GUGiK). Pyta przeglądarka, więc nasz serwer nie bierze w tym udziału. */
async function parcelAt([x, y]) {
  const fields = ['id', 'voivodeship', 'county', 'commune', 'region', 'parcel', 'geom_wkt'];
  let text;
  try {
    const r = await fetch(`https://uldk.gugik.gov.pl/?request=GetParcelByXY&xy=${x.toFixed(2)},${y.toFixed(2)},2180&result=${fields}&srid=2180`,
      { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(r.status);
    text = await r.text();
  } catch { throw new Error('Usługa z numerami działek (ULDK) nie odpowiada. Spróbuj za chwilę.'); }
  const [status, row] = text.trim().split(/\r?\n/);
  if (/brak wynik/i.test(status)) return null;
  const values = row?.split('|') ?? [];
  if (values.length < fields.length) throw new Error('Usługa z numerami działek (ULDK) zwróciła błąd. Spróbuj za chwilę.');
  return Object.fromEntries(fields.map((f, i) => [f, values[i].trim()]));
}
async function showParcel(xy) {
  const run = dropParcel();
  marks.clear();
  marks.addFeature(new ol.Feature(new ol.geom.Point(xy)));
  card('<p class="muted" style="margin:0" role="status">Sprawdzam działkę…</p>');
  let p;
  try { p = await parcelAt(xy); } catch (e) {
    if (run === parcelRun) card(`<div class="note" style="margin:0" role="alert">${esc(e.message)}</div>`);
    return;
  }
  if (run !== parcelRun) return;
  if (!p) { card('<p style="margin:0" role="status">W tym miejscu nie ma działki w bazie ULDK.</p>'); return; }
  let size = '', border = [[xy]];
  try {
    const g = new ol.format.WKT().readGeometry(p.geom_wkt.replace(/^SRID=\d+;/i, ''));
    marks.clear();
    marks.addFeature(new ol.Feature({ geometry: g, label: p.parcel }));
    size = `<br>Powierzchnia z obrysu: ${surface(g.getArea())}`;
    border = g.getType() === 'MultiPolygon' ? g.getCoordinates().flat() : g.getCoordinates();
  } catch { /* bez obrysu numer nadal jest przydatny */ }
  card(`<h2 role="status">Działka ${esc(p.parcel)}</h2><p class="muted">Obręb ${esc(p.region)}, gmina ${esc(p.commune)}<br>${esc(p.county)}, ${esc(p.voivodeship)}${size}</p>
    <p class="muted">Identyfikator</p><code>${esc(p.id)}</code><button class="btn" id="tell">${report.has(p.id) ? 'Wróć do zgłoszenia' : report.started ? 'Dodaj do zgłoszenia' : 'Zgłoś znalezisko'}</button><div id="near"></div>`);
  const [lon, lat] = ol.proj.toLonLat(xy, projection), place = { ...p, xy, lon, lat };
  showNearby(border, xy, run, place);
  $('#tell').addEventListener('click', e => { report.addPlace(place); e.target.textContent = 'Wróć do zgłoszenia'; });
  $('#tool-more').innerHTML = '<button class="link" id="copy">Kopiuj identyfikator</button>';
  $('#copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(p.id); toast('Skopiowano identyfikator działki.'); } catch { toast('Nie udało się skopiować. Zaznacz identyfikator i skopiuj go ręcznie.'); }
  });
}
const count = (n, one, few, many) => `${num(n)} ${n === 1 ? one : n % 10 > 1 && n % 10 < 5 && (n % 100 < 12 || n % 100 > 14) ? few : many}`;
/** Zabytki w pobliżu działki: rejestr z odległościami, ewidencja z listą dla arkusza AZP. */
function showNearby(parcel, xy, run, place) {
  parcelQuery = new AbortController();
  const { signal } = parcelQuery, away = heritage.RADIUS / 1000;
  $('#near').innerHTML = `<h3>Rejestr zabytków do ${away} km</h3><div id="registered" role="status"><p class="muted">Sprawdzam…</p></div>
    <h3>Ewidencja archeologiczna</h3><div id="recorded" role="status"><p class="muted">Sprawdzam…</p></div>`;
  const put = (id, html) => { if (run === parcelRun) $(id).innerHTML = html; };
  const link = (id, register, name) => (id ? `<a href="${esc(heritage.page(id, register))}" target="_blank" rel="noopener">${esc(name)}</a>` : `<span>${esc(name)}</span>`);

  heritage.registered(parcel, signal).then(found => {
    if (run !== parcelRun) return;
    const items = found.flatMap(f => f.items).sort((a, b) => a.distance - b.distance);
    const more = found.reduce((n, f) => n + f.more, 0);
    nearby.addFeatures(items.map(m => new ol.Feature({ geometry: m.geometry, label: m.name, kind: m.register.id })));
    const where = m => {
      if (m.distance >= 1) return `${metres(m.distance)} ${heritage.direction(m)}`;
      const spot = heritage.gap([[xy]], m.rings);      // na dużej działce liczy się też odległość od klikniętego miejsca
      return spot.distance < 1 ? 'w tym miejscu' : `na tej działce, ${metres(spot.distance)} ${heritage.direction(spot)} od klikniętego miejsca`;
    };
    const row = m => `<li>${link(m.id, 'rejestr-zabytkow', m.name || 'zabytek bez nazwy')}<b>${where(m)}</b>
      <small>${m.register.title}${m.decisions.length ? `, wpis ${esc(m.decisions.at(-1))}` : ''}</small></li>`;
    // do zgłoszenia idą tylko zabytki archeologiczne
    const sites = items.filter(m => m.register.id === 'arch' && m.name);
    place.register = sites.slice(0, 3).map(m => `${m.name}, ${where(m)}`);
    place.here = sites.filter(m => where(m) === 'w tym miejscu').map(m => m.name);
    put('#registered', items.length
      ? `<ul class="near">${items.map(row).join('')}</ul>${more ? `<p class="muted">Dalej ${count(more, 'obrys', 'obrysy', 'obrysów')}. Wszystkie pokazuje warstwa „Zabytki”.</p>` : ''}
        <p class="muted">Odległości od granicy działki. Położenie w rejestrze bywa przybliżone.</p>`
      : `<p class="muted">Brak wpisów do ${away} km od granicy działki.</p>`);
  }).catch(() => put('#registered', '<p class="muted">Serwis Narodowego Instytutu Dziedzictwa nie odpowiada. Spróbuj za chwilę.</p>'));

  heritage.sheets(xy, signal).then(async codes => {
    place.sheets = codes;
    if (!codes.length) { put('#recorded', '<p class="muted">To miejsce leży poza arkuszami AZP.</p>'); return; }
    const r = await api('records?' + codes.map(c => 'sheet=' + encodeURIComponent(c)).join('&'), { signal });
    if (!r.ready) { put('#recorded', '<p class="muted">Lista ewidencji jeszcze się pobiera. Sprawdź za kilka minut.</p>'); return; }
    const about = s => [s.functions.join(', '), s.periods.join(', ')].filter(Boolean).join('; ');
    const list = sites => `<ul class="near">${sites.map(s => `<li>${link(s.id, 'ewidencja-zabytkow', s.name)}<small>${esc(about(s))}</small></li>`).join('')}</ul>`;
    const forms = r.sites.filter(s => s.form), rest = r.sites.filter(s => !s.form);
    put('#recorded', `<p class="muted">Arkusz AZP ${r.sheets.map(esc).join(', ')}: ${count(r.sites.length, 'stanowisko', 'stanowiska', 'stanowisk')}. Ewidencja nie podaje położenia, mogą leżeć kilka kilometrów stąd.</p>
      ${forms.length ? `<h4>Grodziska, kurhany, fortyfikacje</h4>${list(forms)}` : ''}
      ${rest.length ? `<details><summary>${forms.length ? 'Pozostałe' : 'Pokaż listę'} (${num(rest.length)})</summary>${list(rest)}</details>` : ''}
      <p class="muted">Stan na ${esc(r.date.split('-').reverse().join('.'))}. Brak wpisu nie oznacza, że miejsce jest nieznane.</p>`);
  }).catch(() => put('#recorded', '<p class="muted">Nie udało się sprawdzić ewidencji. Spróbuj za chwilę.</p>'));
}
$$('[data-tool]').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool === tool ? null : b.dataset.tool)));
map.on('singleclick', e => { if (tool === 'parcel') showParcel(e.coordinate); });
// ---------- przekrój ----------
let cut = null;            // { data, feature, cursor, range, spot } otwartego przekroju
let cutRun = 0, cutEnds = null;
function profileStyle(f) {
  const g = f.getGeometry();
  const lines = markStyle(f, false).slice(0, 2);
  if (g.getType() !== 'LineString') return lines;
  const [a, b] = [g.getFirstCoordinate(), g.getLastCoordinate()];
  // litery odsuwają się od linii na zewnątrz
  const d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, ux = (b[0] - a[0]) / d, uy = (b[1] - a[1]) / d;
  return [...lines, ...[['A', a, -1], ['B', b, 1]].flatMap(([text, at, side]) => [
    new ol.style.Style({ geometry: new ol.geom.Point(at), image: lines[1].getImage() }),
    new ol.style.Style({ geometry: new ol.geom.Point(at), text: new ol.style.Text({ text, font: '700 15px "Segoe UI", system-ui, sans-serif',
      offsetX: ux * side * 16, offsetY: -uy * side * 16, fill: new ol.style.Fill({ color: '#17211f' }), stroke: new ol.style.Stroke({ color: '#fff', width: 4 }) }) }),
  ])];
}
function dropProfile() {
  cut = null;
  cutRun++;
  if (cutEnds) map.removeInteraction(cutEnds);
  cutEnds = null;
  cuts.clear();
  $('#profile').hidden = true;
  document.body.classList.remove('profiled');
  space?.cut(null);
  space?.resize();
}
function drawProfile() {
  card('<p class="muted" style="margin:0">Kliknij na obszarze początek, a potem koniec przekroju.</p>');
  measuring = new ol.interaction.Draw({ source: cuts, type: 'LineString', maxPoints: 2, style: profileStyle });
  measuring.on('drawend', e => {
    const draw = measuring;
    // usunięcie narzędzia w trakcie jego zdarzenia zgubiłoby linię
    setTimeout(() => {
      if (measuring !== draw) return;
      setTool(null);
      cutEnds = new ol.interaction.Modify({ features: new ol.Collection([e.feature]), insertVertexCondition: ol.events.condition.never,
        deleteCondition: ol.events.condition.never, pixelTolerance: 14, style: [] });
      cutEnds.on('modifyend', () => loadProfile(e.feature));
      map.addInteraction(cutEnds);
      loadProfile(e.feature);
    }, 0);
  });
  map.addInteraction(measuring);
}
async function loadProfile(feature) {
  const a = state.area, run = ++cutRun, g = feature.getGeometry();
  feature.setStyle(profileStyle);
  let data;
  try {
    data = section.prepare(await api(`areas/${a.id}/profile?line=${g.getCoordinates().flat().map(v => v.toFixed(2))}`));
  } catch (e) {
    if (run !== cutRun) return;
    toast(e.message);
    if (cut) g.setCoordinates(cut.data.line); else setTool('profile');
    return;
  }
  if (run !== cutRun) return;
  g.setCoordinates(data.line);               // serwer obciął to, co wystaje poza obszar
  const spot = cut?.spot ?? new ol.Feature();
  spot.setGeometry(undefined);
  spot.setStyle(f => profileStyle(f));
  if (!cut) cuts.addFeature(spot);
  cut = { data, feature, spot, cursor: null, range: null };
  $('#profile').hidden = false;
  $('#profile-title').textContent = `Przekrój A–B, ${metres(data.length)}`;
  $('#profile-about').textContent = `Najniżej ${num(data.low, 2)}, najwyżej ${num(data.high, 2)} m n.p.m., różnica ${num(data.high - data.low, 2)} m.${data.gaps.size ? ' Linia przerywana: brak pomiaru gruntu, wysokość oszacowana.' : ''}`;
  space?.cut(data.line);
  drawChart();
  document.body.classList.add('profiled');
  document.body.style.setProperty('--profile', `${$('#profile').offsetHeight}px`);
  // oba końce mają być widoczne nad wykresem
  const [top, right, , left] = padding(), bottom = $('#profile').offsetHeight + 40;
  const seen = data.line.every(q => { const [x, y] = map.getPixelFromCoordinate(q); return x > left - 10 && x < innerWidth - 20 && y > 20 && y < innerHeight - bottom + 20; });
  if (!seen) map.getView().fit(g, { padding: [top, right, bottom, left], minResolution: map.getView().getResolution(), duration: 400 });
}
function drawChart() {
  if (!cut || $('#profile').hidden) return;
  const canvas = $('#chart'), { clientWidth: w, clientHeight: h } = canvas, ratio = devicePixelRatio;
  if (!w) return;
  canvas.width = w * ratio;
  canvas.height = h * ratio;
  const c = canvas.getContext('2d'), { data, cursor, range, spot } = cut;
  c.scale(ratio, ratio);
  section.draw(c, data, w, h, { cursor, range });
  const pointed = cursor == null ? null : section.place(data, cursor);
  spot.setGeometry(pointed ? new ol.geom.Point(pointed) : undefined);
  space?.spot(pointed);
  $('#chart').setAttribute('aria-label', `Wykres wysokości. ${$('#profile-about').textContent}`);
  $('#profile-read').textContent = rangeText() ?? (cursor == null ? `Wysokości ${times(data, w, h)}. Przeciągnij po wykresie, aby zmierzyć odcinek.`
    : `${num(cursor * data.step, 1)} m od A: ${data.z[cursor] == null ? 'poza obszarem' : `${num(data.z[cursor], 2)} m n.p.m.${data.gaps.has(cursor) ? ' (oszacowana)' : ''}`}`);
}
const times = (data, w, h) => { const t = section.layout(data, w, h).times; return t === 1 ? 'w naturalnej skali' : `× ${num(t, t % 1 ? 1 : 0)}`; };
function rangeText() {
  const m = cut.range && section.between(cut.data, ...cut.range);
  return m ? `Odcinek ${num(m.run, 1)} m, różnica wysokości ${num(Math.abs(m.rise), 2)} m, średni spadek ${num(m.slope)}°` : null;
}
{
  const canvas = $('#chart');
  const at = e => section.sample(cut.data, section.layout(cut.data, canvas.clientWidth, canvas.clientHeight).at(e.clientX - canvas.getBoundingClientRect().x));
  let from = null;
  canvas.addEventListener('pointerdown', e => {
    if (!cut || e.button) return;
    canvas.setPointerCapture(e.pointerId);
    from = at(e);
    Object.assign(cut, { cursor: from, range: null });
    drawChart();
  });
  canvas.addEventListener('pointermove', e => {
    if (!cut) return;
    cut.cursor = at(e);
    if (from != null) cut.range = cut.cursor === from ? null : [from, cut.cursor];
    drawChart();
  });
  for (const type of ['pointerup', 'pointercancel']) canvas.addEventListener(type, () => { from = null; });
  canvas.addEventListener('pointerleave', () => { if (cut && from == null) { cut.cursor = null; drawChart(); } });
  canvas.addEventListener('blur', () => { if (cut) { cut.cursor = null; drawChart(); } });
  canvas.addEventListener('keydown', e => {
    if (!cut || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const last = cut.data.z.length - 1, now = cut.cursor ?? cut.range?.[1] ?? 0, by = Math.max(1, Math.round(last / 200)) * (e.key === 'ArrowLeft' ? -1 : 1);
    const next = Math.max(0, Math.min(last, now + by));
    cut.range = e.shiftKey ? [cut.range?.[0] ?? now, next] : null;
    cut.cursor = next;
    drawChart();
  });
  new ResizeObserver(drawChart).observe(canvas);
}
function profilePicture() {
  const a = state.area, { data, range } = cut, today = new Date().toLocaleDateString('pl-PL');
  const title = `${a.name}: przekrój A–B, ${metres(data.length)}`;
  const [from, to] = data.line.map(q => { const [lon, lat] = ol.proj.toLonLat(q, projection); return `${lat.toFixed(5)} N, ${lon.toFixed(5)} E`; });
  return section.profileShot(data, [`${title}, wysokości ${times(data, 1000, 380)}`,
    `A: ${from}. B: ${to}. ${data.gaps.size ? 'Linia przerywana: wysokość oszacowana. ' : ''}Nalot ${a.dataset.years.join(' i ')}, dane GUGiK. Wykonano ${today}.`], range, rangeText())
    .then(blob => ({ blob, title, kind: 'przekroj' }));
}
function save(blob, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}
$('#profile-close').addEventListener('click', dropProfile);
// na telefonie wykres zasłania panel z przełącznikiem widoku
$('#profile-3d').addEventListener('click', () => $(`[name=dim][value="${space ? 2 : 3}"]`).click());
$('#profile-save').addEventListener('click', async () => {
  try { save((await profilePicture()).blob, `${state.area.name} przekrój.jpg`); } catch (e) { toast(e.message); }
});
$('#profile-csv').addEventListener('click', () => save(section.csv(cut.data), `${state.area.name} przekrój.csv`));
$('#profile-tell').addEventListener('click', () => { report.show(); report.addShot(profilePicture); });

addEventListener('keydown', e => {
  if (e.key !== 'Escape' || space || report.open) return;
  if (!tool) { if (cut) dropProfile(); return; }
  if (measuring && $('#undo')?.hidden === false) measuring.abortDrawing(); else setTool(null);
});

// ---------- zgłoszenie do konserwatora ----------
const BASES = { bdot: 'Mapa topograficzna', orto: 'Zdjęcie lotnicze' };
/** Zrzut tego, co widać obok panelu: mapy albo modelu 3D. */
async function shoot() {
  const a = state.area, wide = innerWidth > 720, hidden = { left: wide ? 372 : 0, bottom: wide ? 0 : Math.round(innerHeight * .46) };
  const chart = $('#profile').getBoundingClientRect();
  if (chart.height) hidden.bottom = Math.max(hidden.bottom, Math.round(innerHeight - chart.top));   // wykres też zasłania widok
  const view = a && state.config.views.find(v => v.id === look.view).name, today = new Date().toLocaleDateString('pl-PL');
  const at = ([x, y]) => { const [lon, lat] = ol.proj.toLonLat([x, y], projection); return `${lat.toFixed(5)} N, ${lon.toFixed(5)} E`; };
  if (space) {
    const title = `${a.name}: ${view}, model 3D${cut ? ' z linią przekroju A–B' : ''}`;
    return { space: true, title, blob: await spaceShot(space, hidden, [`${title}${look.height === 1 ? '' : `, wysokości × ${num(look.height, look.height % 1 ? 1 : 0)}`}`,
      `Środek obszaru: ${at(ol.extent.getCenter(ol.extent.boundingExtent(a.ring)))}. Nalot ${a.dataset.years.join(' i ')}, dane GUGiK. Wykonano ${today}.`]) };
  }
  const base = $('[name=base]:checked').value;
  const title = a ? `${a.name}: ${view}, mapa${cut ? ' z linią przekroju A–B' : ''}` : `${BASES[base]}${$('#shade').checked ? ' z rzeźbą terenu' : ''}`;
  const centre = map.getCoordinateFromPixel([(innerWidth + hidden.left) / 2, (innerHeight - hidden.bottom) / 2]);
  return { space: false, title, blob: await mapShot(map, hidden, [title,
    `Środek: ${at(centre)}. ${a ? `Nalot ${a.dataset.years.join(' i ')}, dane` : 'Dane'} GUGiK${$('#heritage').checked || nearby.getFeatures().length ? ', zabytki NID' : ''}. Wykonano ${today}.`]) };
}
const report = createReport({
  toast,
  views: () => [{ label: space ? 'Dodaj model 3D' : 'Dodaj mapę', make: shoot },
    ...(cut ? [{ label: 'Dodaj wykres przekroju', make: profilePicture }] : [])],
  pick() {
    if (space) $('[name=dim][value="2"]').click();
    if (tool !== 'parcel') setTool('parcel');
  },
  changed() { $('#tell-open').classList.toggle('started', report.started); },
});
$('#tell-open').addEventListener('click', () => report.show());

// ---------- 1. start ----------
const polygonArea = ring => Math.abs(new ol.geom.Polygon([ring]).getArea());

function leaveArea() {
  if (tool === 'profile') setTool(null);
  dropProfile();
  $('[data-tool=profile]').hidden = true;
  state.area = null;
  reliefLayer.setVisible(false);
  reliefLayer.setSource(null);
  $('#readout').hidden = true;
  idle();
  stopDrawing();
  selection.clear();
  updateBase();
  history.replaceState(null, '', location.pathname);
}

async function showHome() {
  const current = enter();
  leaveArea();
  const { role, login } = state.config;
  panel.innerHTML = `<h1>Zobacz ukształtowanie terenu</h1>
    ${role ? `<p class="muted">Przybliż mapę do interesującego miejsca i zaznacz obszar. Program pobierze pomiary laserowe z Geoportalu i pokaże formy ukryte w terenie.</p>
    <button class="btn primary" id="start">Zaznacz obszar</button>`
    : '<p class="muted">Grodziska, wały i kurhany widoczne w pomiarach laserowych Geoportalu. Wybierz obszar, aby go obejrzeć na mapie albo w 3D.</p>'}
    <div id="mine"></div>
    ${!login ? '' : `<div class="row account">${role ? `<span class="muted">${role === 'admin' ? 'Administrator' : 'Gość'}</span>
      <span>${role === 'admin' ? '<button class="link" id="guest">Hasło gościa</button> ' : ''}<button class="link" id="logout">Wyloguj</button></span>`
    : '<button class="link" id="login">Zaloguj się, aby dodawać obszary</button>'}</div>`}`;
  $('#start')?.addEventListener('click', () => showDraw());
  $('#login')?.addEventListener('click', showLogin);
  $('#guest')?.addEventListener('click', showGuest);
  $('#logout')?.addEventListener('click', async () => {
    try { await api('logout', { method: 'POST' }); state.config = await api('config'); } catch (e) { toast(e.message); }
    showHome();
  });
  try {
    const items = await api('areas');
    if (!current()) return;
    if (!items.length) {
      if (!role) $('#mine').innerHTML = '<p class="muted">Nie ma jeszcze żadnych obszarów.</p>';
      return;
    }
    const describe = a => a.status === 'ready' ? `${area(polygonArea(a.ring))}, nalot ${a.dataset.years.join(' i ')}${a.hidden && login ? ', ukryty' : ''}`
      : a.status === 'error' ? 'Nie udało się przeliczyć' : 'W trakcie obliczeń';
    $('#mine').innerHTML = `<h3>${login ? 'Obszary' : 'Moje obszary'}</h3><ul class="list">${items.map((a, i) => `<li>
      <button data-i="${i}"><strong>${esc(a.name)}</strong><small>${describe(a)}</small></button>
      ${mayEdit(a) ? `<button class="link" data-del="${i}" aria-label="Usuń ${esc(a.name)}">Usuń</button>` : ''}</li>`).join('')}</ul>`;
    $$('[data-i]', panel).forEach(b => b.addEventListener('click', () => openArea(items[b.dataset.i])));
    $$('[data-del]', panel).forEach(b => b.addEventListener('click', async () => {
      const a = items[b.dataset.del];
      if (!confirm(`Usunąć obszar „${a.name}”? Pobrane pliki LAZ zostaną na dysku.`)) return;
      try { await api('areas/' + a.id, { method: 'DELETE' }); } catch (e) { toast(e.message); }
      showHome();
    }));
  } catch (e) { if (current()) toast(e.message); }
}

// ---------- konta ----------
function form(html, submit) {
  const current = enter();
  leaveArea();
  panel.innerHTML = `<form>${html}<button class="link" type="button" id="back">Anuluj</button></form>`;
  $('#back').addEventListener('click', showHome);
  $('input', panel).focus();
  $('form', panel).addEventListener('submit', async e => {
    e.preventDefault();
    const button = $('.btn', panel), error = $('#error');
    button.disabled = true;
    error.hidden = true;
    try {
      const text = await submit(Object.fromEntries(new FormData(e.target)));
      state.config = await api('config');
      if (current()) showHome();
      if (text) toast(text);
    } catch (err) {
      if (!current()) return;
      button.disabled = false;
      error.textContent = err.message;
      error.hidden = false;
    }
  });
}
const showLogin = () => form(`<h2>Zaloguj się</h2>
  <h3><label for="user">Nazwa użytkownika</label></h3><input class="text" id="user" name="name" autocomplete="username" autocapitalize="none" spellcheck="false" required>
  <h3><label for="pass">Hasło</label></h3><input class="text" id="pass" name="password" type="password" autocomplete="current-password" required>
  <div class="note" id="error" role="alert" hidden></div><button class="btn primary">Zaloguj</button>`,
async body => { await api('login', { body }); });

const showGuest = () => form(`<h2>Hasło gościa</h2>
  <p class="muted">${state.config.guest ? 'Konto gościa działa. Nowe hasło zastąpi obecne i wyloguje wszystkich gości.' : 'Konto gościa jest wyłączone. Włączysz je, ustawiając hasło.'}
    Gość loguje się nazwą <strong>gosc</strong>, dodaje obszary, a usuwa i zmienia tylko te dodane przez gości.</p>
  <h3><label for="pass">Nowe hasło (co najmniej 4 znaki)</label></h3><input class="text" id="pass" name="password" autocomplete="off" autocapitalize="none" spellcheck="false" minlength="4" ${state.config.guest ? '' : 'required'}>
  ${state.config.guest ? '<p class="muted">Puste pole wyłącza konto gościa.</p>' : ''}
  <div class="note" id="error" role="alert" hidden></div><button class="btn primary">Zapisz</button>`,
async body => {
  if (!body.password.trim() && !confirm('Wyłączyć konto gościa?')) throw new Error('Nic nie zmieniono.');
  await api('guest', { method: 'PUT', body });
  return body.password.trim() ? 'Hasło gościa zmienione.' : 'Konto gościa wyłączone.';
});

// ---------- 2. zaznaczanie ----------
function stopDrawing() {
  if (drawing) map.removeInteraction(drawing);
  drawing = cancelDrawing = null;
  map.getTargetElement().style.cursor = tool ? 'crosshair' : '';
  $('#tools').hidden = !!space;
}

// `target` to istniejący obszar, któremu zmieniamy zasięg
function showDraw(shape = 'box', target = null) {
  enter();
  leaveArea();
  const back = () => (target ? openArea(target) : showHome());
  const box = shape === 'box';
  panel.innerHTML = `<h2>Zaznacz obszar na mapie</h2>
    <div class="seg"><label><input type="radio" name="shape" value="box" ${box ? 'checked' : ''}><span>Prostokąt</span></label>
    <label><input type="radio" name="shape" value="poly" ${box ? '' : 'checked'}><span>Wielokąt</span></label></div>
    <p class="muted">${box ? 'Kliknij jeden róg, a potem przeciwległy.' : 'Klikaj kolejne wierzchołki. Dwuklik kończy.'}</p>
    <p id="live">&nbsp;</p><button class="link" id="back">Anuluj</button>`;
  $$('[name=shape]', panel).forEach(r => r.addEventListener('change', () => showDraw(r.value, target)));
  $('#back').addEventListener('click', back);
  cancelDrawing = back;
  drawing = new ol.interaction.Draw({
    source: selection,
    type: box ? 'Circle' : 'Polygon',
    geometryFunction: box ? ol.interaction.Draw.createBox() : undefined,
    style: [new ol.style.Style({ fill: new ol.style.Fill({ color: 'rgb(194 24 91 / .08)' }) }), ...outline],
  });
  map.addInteraction(drawing);
  map.getTargetElement().style.cursor = 'crosshair';
  hideTools();
  drawing.on('drawstart', e => e.feature.getGeometry().on('change', g => {
    const live = $('#live');
    if (live) live.textContent = `Powierzchnia: ${area(Math.abs(g.target.getArea()))}`;
  }));
  drawing.on('drawend', e => {
    const ring = e.feature.getGeometry().getCoordinates()[0];
    setTimeout(() => { stopDrawing(); showDatasets(ring, target); }, 0);
  });
}
addEventListener('keydown', e => { if (e.key === 'Escape' && cancelDrawing) cancelDrawing(); });

// ---------- zmiana zasięgu ----------
const boxRing = ([w, s, e, n]) => [[w, s], [e, s], [e, n], [w, n], [w, s]];
const isBox = ring => {
  const [w, s, e, n] = ol.extent.boundingExtent(ring);
  return ring.length === 5 && ring.every(([x, y]) => (x === w || x === e) && (y === s || y === n));
};

/** Przeciąganie boków i rogów prostokąta (ol.interaction.Modify rozjechałoby go w dowolny czworokąt). */
function boxResizer(feature) {
  let grip = null;
  const extent = () => feature.getGeometry().getExtent();
  const find = ({ pixel, originalEvent }) => {
    const [w, s, e, n] = extent(), reach = originalEvent.pointerType === 'touch' ? 22 : 11;
    const [x0, y1] = map.getPixelFromCoordinate([w, s]), [x1, y0] = map.getPixelFromCoordinate([e, n]);
    const [x, y] = pixel;
    if (x < x0 - reach || x > x1 + reach || y < y0 - reach || y > y1 + reach) return null;
    const near = (v, a, b) => (Math.abs(v - a) > reach && Math.abs(v - b) > reach ? null : Math.abs(v - a) < Math.abs(v - b) ? 0 : 1);
    const h = near(x, x0, x1), v = near(y, y1, y0);
    return h === null && v === null ? null : { h, v };
  };
  const cursor = g => (!g ? '' : g.h === null ? 'ns-resize' : g.v === null ? 'ew-resize' : g.h === g.v ? 'nesw-resize' : 'nwse-resize');
  return new ol.interaction.Pointer({
    handleDownEvent: e => { grip = find(e); return !!grip; },
    handleDragEvent: e => {
      const box = extent().slice(), min = 20;      // metry
      if (grip.h === 0) box[0] = Math.min(e.coordinate[0], box[2] - min);
      if (grip.h === 1) box[2] = Math.max(e.coordinate[0], box[0] + min);
      if (grip.v === 0) box[1] = Math.min(e.coordinate[1], box[3] - min);
      if (grip.v === 1) box[3] = Math.max(e.coordinate[1], box[1] + min);
      feature.getGeometry().setCoordinates([boxRing(box)]);
    },
    handleUpEvent: () => false,
    handleMoveEvent: e => { map.getTargetElement().style.cursor = cursor(find(e)); },
  });
}

function showResize(a) {
  enter();
  const box = isBox(a.ring);
  const feature = selection.getFeatures()[0], shape = feature.getGeometry();
  feature.setStyle([...outline, new ol.style.Style({
    image: new ol.style.Circle({ radius: 6, fill: new ol.style.Fill({ color: '#fff' }), stroke: new ol.style.Stroke({ color: '#c2185b', width: 2.5 }) }),
    geometry: f => {
      const ring = f.getGeometry().getCoordinates()[0].slice(0, -1);
      const middles = ring.map((p, i) => { const q = ring[(i + 1) % ring.length]; return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]; });
      return new ol.geom.MultiPoint(box ? [...ring, ...middles] : ring);
    },
  })]);
  panel.innerHTML = `<h2>Zmień zasięg: ${esc(a.name)}</h2>
    <p class="muted">${box ? 'Przeciągnij bok albo róg ramki.' : 'Przeciągnij wierzchołek albo bok. Alt i kliknięcie usuwa wierzchołek.'} Mapę możesz w tym czasie przesuwać i oddalać.</p>
    <p id="live" role="status"></p>
    <button class="btn primary" id="next" disabled>Dalej</button>
    <div class="row"><button class="link" id="back">Anuluj</button><button class="link" id="redraw">Narysuj od nowa</button></div>`;
  const before = polygonArea(a.ring);
  const live = () => {
    const now = shape.getArea();
    $('#live').textContent = `Powierzchnia: ${area(now)} (było ${area(before)})`;
    $('#next').disabled = JSON.stringify(shape.getCoordinates()[0]) === JSON.stringify(a.ring);
  };
  live();
  shape.on('change', live);
  $('#next').addEventListener('click', () => showDatasets(shape.getCoordinates()[0], a));
  $('#back').addEventListener('click', () => openArea(a));
  $('#redraw').addEventListener('click', () => showDraw(box ? 'box' : 'poly', a));
  drawing = box ? boxResizer(feature) : new ol.interaction.Modify({ features: new ol.Collection([feature]), pixelTolerance: 12 });
  cancelDrawing = () => openArea(a);
  map.addInteraction(drawing);
  hideTools();
  fit(a.ring, .35);          // luz wokół ramki, żeby było dokąd ciągnąć
}

// ---------- 3. wybór danych ----------
const MONTHS = ['styczeń', 'luty', 'marzec', 'kwiecień', 'maj', 'czerwiec', 'lipiec', 'sierpień', 'wrzesień', 'październik', 'listopad', 'grudzień'];
function flown(d) {
  if (!d.dates.length) return d.years.join(' i ');
  const [a, b] = d.dates.map(s => `${MONTHS[+s.slice(5, 7) - 1]} ${s.slice(0, 4)}`);
  return a === b ? a : `${a} – ${b}`;
}
const leafless = d => d.dates.length > 0 && d.dates.every(s => [11, 12, 1, 2, 3].includes(+s.slice(5, 7)));
function pixels(ring, res) {
  const [w, s, e, n] = ol.extent.boundingExtent(ring), p = 2 * state.config.pad;
  return (e - w + p) * (n - s + p) / res ** 2;
}

async function showDatasets(ring, target = null) {
  const current = enter();
  leaveArea();
  selection.addFeature(new ol.Feature(new ol.geom.Polygon([ring])));
  fit(ring);
  const head = `<h2>Zaznaczono ${area(polygonArea(ring))}</h2><button class="link" id="again">${target ? 'Anuluj zmianę zasięgu' : 'Zaznacz ponownie'}</button>`;
  const show = html => {
    panel.innerHTML = head + html;
    $('#again').addEventListener('click', () => (target ? openArea(target) : showDraw()));
  };
  const fits = r => pixels(ring, r) <= state.config.maxPixels;
  if (!fits(1)) { show('<div class="note">Ten obszar jest za duży. Zaznacz najwyżej kilkadziesiąt kilometrów kwadratowych.</div>'); return; }
  show('<p class="muted">Sprawdzam, jakie pomiary są dostępne…</p><progress></progress>');
  let sets;
  try { sets = await api('datasets', { body: { ring } }); } catch (e) {
    if (!current()) return;
    show(`<div class="note">${esc(e.message)}</div><button class="btn primary" id="retry">Sprawdź ponownie</button>`);
    $('#retry').addEventListener('click', () => showDatasets(ring, target));
    return;
  }
  if (!current()) return;
  if (!sets.length) { show('<div class="note">Geoportal nie ma pomiarów laserowych dla tego miejsca.</div>'); return; }

  // przy zmianie zasięgu proponujemy ten sam nalot, żeby wynik był porównywalny
  if (target) sets.sort((a, b) => (b.id === target.dataset.id) - (a.id === target.dataset.id));
  const defaultRes = target && fits(target.res) ? target.res : fits(.5) ? .5 : 1;
  const option = (d, i) => `<label class="option"><input type="radio" name="set" value="${i}" ${i ? '' : 'checked'}><span><strong>${flown(d)}</strong>
    <small>${num(d.density)} pkt/m², ${d.missing === 0 ? 'już na dysku' : size(d.bytes)}${d.coverage < .995 ? `, pokrywa ${num(d.coverage * 100)}% obszaru` : ''}</small>
    ${leafless(d) ? '<small>Drzewa bez liści: lepiej widać teren w lesie liściastym</small>' : ''}
    ${d.mixed ? '<small>Połączone naloty: na ich styku może być mały uskok</small>' : ''}</span></label>`;
  show(`<h3>Pomiar laserowy</h3>${option(sets[0], 0)}
    ${sets.length > 1 ? `<details><summary>Inne naloty (${sets.length - 1})</summary>${sets.slice(1).map((d, i) => option(d, i + 1)).join('')}</details>` : ''}
    <h3><label for="name">Nazwa obszaru</label></h3><input class="text" id="name" maxlength="80" placeholder="np. Stradów, grodzisko">
    ${state.config.login && !target ? '<label class="toggle"><input type="checkbox" id="hide"> Ukryj: zobaczą go tylko zalogowani</label>' : ''}
    <details><summary>Ustawienia dokładności</summary>
      <h3>Wielkość oczka</h3><div class="seg">${[.25, .5, 1].map(r => `<label><input type="radio" name="res" value="${r}" ${r === defaultRes ? 'checked' : ''} ${fits(r) ? '' : 'disabled'}><span>${num(r * 100)} cm</span></label>`).join('')}</div>
      <p class="muted">50 cm pasuje do większości danych. 25 cm ma sens przy ponad 10 punktach na m².</p>
      <h3><label for="ground">Skąd brać punkty gruntu</label></h3>
      <select id="ground"><option value="auto">Wybierz automatycznie</option><option value="classes">Z klasyfikacji GUGiK</option><option value="own">Z własnego filtra programu</option></select>
      <p class="muted">Własny filtr przydaje się, gdy klasyfikacja ścięła stromy wał. Zostawia jednak więcej krzaków.</p>
    </details><button class="btn primary" id="go"></button>`);
  const go = $('#go');
  if (target) { $('#name').value = target.name; $('#ground').value = target.ground; }
  const chosen = () => sets[$('[name=set]:checked', panel).value];
  const label = () => { const m = chosen().missing; go.textContent = m === 0 ? (target ? 'Przelicz teren' : 'Pokaż teren') : `Pobierz dane (${size(m)})`; };
  label();
  $$('[name=set]', panel).forEach(r => r.addEventListener('change', label));
  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      const a = await api(target ? 'areas/' + target.id : 'areas', { method: target ? 'PUT' : 'POST', body: {
        ring, dataset: chosen().id, res: +$('[name=res]:checked', panel).value, ground: $('#ground').value, hidden: !!$('#hide')?.checked,
        name: $('#name').value.trim() || `Obszar ${new Date().toLocaleDateString('pl-PL')}`,
      } });
      if (current()) openArea(a);
    } catch (e) { go.disabled = false; toast(e.message); }
  });
}

// ---------- 4. obliczenia ----------
function openArea(a) {
  leaveArea();
  selection.addFeature(new ol.Feature(new ol.geom.Polygon([a.ring])));
  fit(a.ring);
  history.replaceState(null, '', '#' + a.id);
  if (a.status === 'ready') showRelief(a);
  else if (a.status === 'error') showError(a);
  else showProgress(a);
}

function showError(a) {
  enter();
  panel.innerHTML = `<h2>${esc(a.name)}</h2><div class="note">${esc(a.error)}</div>
    ${mayEdit(a) ? '<button class="btn primary" id="retry">Spróbuj ponownie</button>' : ''}<button class="link" id="back">Wszystkie obszary</button>`;
  $('#back').addEventListener('click', showHome);
  $('#retry')?.addEventListener('click', async () => {
    try {
      const b = await api('areas', { body: { ring: a.ring, dataset: a.dataset.id, res: a.res, ground: a.ground, name: a.name, hidden: !!a.hidden } });
      await api('areas/' + a.id, { method: 'DELETE' });
      openArea(b);
    } catch (e) { toast(e.message); }
  });
}

async function showProgress(a) {
  const current = enter();
  panel.innerHTML = `<h2>${esc(a.name)}</h2><p id="what" role="status">Przygotowuję…</p><progress id="bar" max="1"></progress><p class="muted" id="detail">&nbsp;</p>
    <div class="row"><button class="link" id="back">Wszystkie obszary</button>${mayEdit(a) ? `<button class="link" id="cancel">${a.previous ? 'Przerwij, zostaw poprzedni zasięg' : 'Przerwij i usuń'}</button>` : ''}</div>`;
  $('#back').addEventListener('click', showHome);
  $('#cancel')?.addEventListener('click', async () => {
    try { await api(`areas/${a.id}${a.previous ? '/cancel' : ''}`, { method: a.previous ? 'POST' : 'DELETE' }); } catch { /* już usunięty */ }
    if (!a.previous) showHome();       // w przeciwnym razie pętla niżej sama otworzy poprzedni zasięg
  });
  const steps = { queued: 'Czekam na zakończenie poprzednich obliczeń', download: 'Pobieram pomiary z Geoportalu', terrain: 'Tworzę model terenu' };
  while (current()) {
    try { a = await api('areas/' + a.id); } catch (e) {
      if (current()) { toast(e.message); showHome(); }
      return;
    }
    if (!current()) return;
    if (a.status !== 'processing') { openArea(a); return; }
    const j = a.job;
    if (j) {
      const what = $('#what');
      if (what.textContent !== steps[j.step]) what.textContent = steps[j.step];
      if (j.fraction) $('#bar').value = j.fraction; else $('#bar').removeAttribute('value');
      $('#detail').textContent = j.step === 'download' && j.total ? `${size(j.done)} z ${size(j.total)}`
        : j.step === 'terrain' ? 'Zwykle trwa to poniżej minuty.' : ' ';
    }
    await new Promise(r => setTimeout(r, 700));
  }
}

// ---------- 5. oglądanie ----------
let space = null;          // otwarty widok 3D
let opening3d = 0;
function close3d() {
  opening3d++;
  space?.close();
  space = null;
  for (const id of ['#space', '#compass']) $(id).hidden = true;
  for (const id of ['#map', '#layers', '#tools']) $(id).hidden = false;
  $('#profile-3d').textContent = 'Pokaż w 3D';
  idle();
}

const SIDES = ['północy', 'północnego wschodu', 'wschodu', 'południowego wschodu', 'południa', 'południowego zachodu', 'zachodu', 'północnego zachodu'];
const query = () => ({
  view: look.view, scale: look.scale, smooth: look.smooth, contrast: +look.contrast.toFixed(2),
  azimuth: Math.round(look.azimuth), altitude: Math.round(look.altitude),
});

async function refreshNow() {
  const a = state.area;
  if (!a || !$('#relief-scale')) return;      // panel mógł się w międzyczasie zmienić
  const q = query();
  if (space) draw3d(a); else reliefLayer.getSource().updateParams({ ...q, gaps: look.gaps });
  $$('[data-export]').forEach(x => { x.href = `/api/areas/${a.id}/export?` + new URLSearchParams({ what: x.dataset.export, ...q }); });
  $('#relief-scale').textContent = `${look.scale} m`;
  try {
    const l = await api(`areas/${a.id}/legend?` + new URLSearchParams(q));
    const el = $('#legend');
    if (!el || state.area !== a || q.view !== look.view) return;
    el.hidden = !l;
    if (l) el.innerHTML = `<i style="background:linear-gradient(90deg,${l.colors.join()})"></i><div><span>${esc(l.min)}</span>${l.mid ? `<span>${esc(l.mid)}</span>` : ''}<span>${esc(l.max)}</span></div>`;
  } catch (e) { toast(e.message); }
}
const refresh = debounce(refreshNow, 140);
let busyTimer;
function idle() {
  clearTimeout(busyTimer);
  $('#busy').hidden = true;
}
function busy() {
  clearTimeout(busyTimer);
  busyTimer = setTimeout(() => { $('#busy').hidden = false; }, 350);
}

const hasLight = () => state.config.views.find(v => v.id === look.view).controls.includes('light');
const version = a => encodeURIComponent(a.updated || a.created);
let drawn = {}, drawRun = 0;   // co widok 3D już pokazuje, żeby nie pobierać tego drugi raz
async function draw3d(a) {
  const run = ++drawRun, s = space, mesh = `/api/areas/${a.id}/mesh?v=${version(a)}&smooth=${look.smooth}`;
  const { azimuth, altitude, ...rest } = query();
  const image = new URLSearchParams({ v: a.updated || a.created, ...rest, ...(hasLight() ? { azimuth, altitude } : {}), gaps: look.gaps }).toString();
  busy();
  try {
    if (drawn.mesh !== mesh) {
      drawn.mesh = mesh;
      drawn.height = s.loadMesh(mesh);
    }
    const height = await drawn.height;
    if (s !== space || run !== drawRun) return;        // nowsze wywołanie dokończy
    if (look.height == null) setHeight(height);
    s.cut(cut?.data.line ?? null);                     // siatka mogła się zmienić, a linia leży na niej
    if (drawn.image !== image) {
      drawn.image = image;
      if (!await s.loadImage((box, w, h) => `/api/areas/${a.id}/image?${image}&BBOX=${box}&WIDTH=${w}&HEIGHT=${h}`)) return;
    }
    if (s === space) idle();
  } catch (e) {
    if (s !== space || run !== drawRun) return;
    drawn = {};
    idle();
    if (!s.mesh) $('[name=dim][value="2"]').click();   // bez modelu nie ma czego oglądać
    toast(e.message);
  }
}
function setHeight(v) {
  look.height = v;
  $('#height').value = v;
  $('#height-out').textContent = v === 1 ? 'naturalna' : `× ${num(v, v % 1 ? 1 : 0)}`;
  space?.exaggerate(v);
}
async function open3d() {
  const run = ++opening3d;
  busy();
  try {
    const { View3D } = await import('./view3d.js');
    if (run !== opening3d) return false;
    $('#space').hidden = false;
    space = new View3D($('#space'), {
      offset: () => {
        const [top, right, under, left] = padding(), bottom = Math.max(under, cut ? $('#profile').offsetHeight + 30 : 0);
        return [(left - right) / 2, (top - bottom) / 2];
      },
      onTurn: deg => { $('#compass svg').style.transform = `rotate(${-deg}deg)`; },
    });
  } catch {
    if (run !== opening3d) return false;
    close3d();
    throw new Error('Ta przeglądarka nie może pokazać widoku 3D. Sprawdź, czy ma włączoną akcelerację sprzętową.');
  }
  drawn = {};
  for (const id of ['#map', '#layers', '#readout']) $(id).hidden = true;
  $('#compass').hidden = false;
  $('#profile-3d').textContent = 'Pokaż na mapie';
  await refreshNow();
  return true;
}
$('#compass').addEventListener('click', () => space?.reset());


function showRelief(a) {
  enter();
  state.area = a;
  $('[data-tool=profile]').hidden = false;
  look.height = null;      // przewyższenie dobiera się do każdego obszaru osobno
  const { views, goals } = state.config, gaps = a.stats.gaps;
  const source = new ol.source.ImageWMS({
    url: `/api/areas/${a.id}/image`, projection, ratio: 1.1,
    params: { LAYERS: 'x', VERSION: '1.1.1', v: a.updated || a.created, ...query(), gaps: look.gaps },
  });
  source.on('imageloadstart', busy);
  source.on(['imageloadend', 'imageloaderror'], idle);
  source.on('imageloaderror', () => toast('Nie udało się narysować widoku. Przesuń mapę, aby spróbować ponownie.'));
  reliefLayer.setSource(source);
  reliefLayer.setVisible(true);
  panel.innerHTML = `<button class="link" id="back">Wszystkie obszary</button><h2 id="title">${esc(a.name)}</h2>
    ${mayEdit(a) ? `<form id="rename" hidden><input class="text" maxlength="80" required aria-label="Nazwa obszaru">
      <button class="btn">Zapisz nazwę</button><button class="link" type="button">Anuluj</button></form>` : ''}
    <div class="row"><span class="muted">${area(polygonArea(a.ring))}</span>${mayEdit(a) ? '<span><button class="link" id="renamer">Zmień nazwę</button><button class="link" id="resize">Zmień zasięg</button></span>' : ''}</div>
    ${!state.config.login ? '' : mayEdit(a) ? `<label class="toggle"><input type="checkbox" id="hide" ${a.hidden ? 'checked' : ''}> Ukryty: widzą go tylko zalogowani</label>`
    : a.hidden ? '<p class="muted">Ukryty: widzą go tylko zalogowani</p>' : ''}
    ${a.notice ? `<div class="note">${esc(a.notice)}</div>` : ''}
    <div class="seg" role="radiogroup" aria-label="Rodzaj widoku"><label><input type="radio" name="dim" value="2" checked><span>Mapa</span></label><label><input type="radio" name="dim" value="3"><span>Widok 3D</span></label></div>
    <div data-only="3"><div class="slider"><div class="row"><label for="height">Wysokość terenu</label><output id="height-out"></output></div><input id="height" type="range" min="1" max="8" step="0.5"></div>
      <div class="row"><span><button class="link" id="tilt">Ukośnie</button> <button class="link" id="above">Z góry</button></span><button class="link" id="photo">Zapisz obraz</button></div>
      <p class="muted">${matchMedia('(pointer: coarse)').matches ? 'Jeden palec obraca, dwa przesuwają i przybliżają.' : 'Przeciągnij, aby obrócić. Prawy przycisk przesuwa, kółko przybliża.'}</p></div>
    <button class="link" id="tell-view">Dodaj ten widok do zgłoszenia</button>
    <h3>Czego szukasz?</h3><div class="chips">${goals.map(g => `<button data-goal="${g.id}">${g.name}</button>`).join('')}</div>
    <h3><label for="view">Sposób pokazania</label></h3><select id="view">${views.map(v => `<option value="${v.id}">${v.name}</option>`).join('')}</select>
    <p class="muted" id="about"></p><div class="legend" id="legend" hidden></div>
    <div class="slider" data-control="scale"><div class="row"><label for="scale">Szerokość szukanych form</label><output id="scale-out"></output></div><input id="scale" type="range" min="4" max="80" step="1"></div>
    <div class="slider"><div class="row"><label for="smooth">Pomiń drobiazgi węższe niż</label><output id="smooth-out"></output></div><input id="smooth" type="range" min="0" max="12" step="0.5" aria-describedby="smooth-help"><p class="muted" id="smooth-help">Usuwa szum w lesie, bruzdy i miedze.</p></div>
    <div class="slider" data-control="contrast"><div class="row"><label for="contrast">Siła efektu</label><output id="contrast-out"></output></div><input id="contrast" type="range" min="-1.5" max="1.5" step="0.1"></div>
    <div class="light" data-control="light">
      <svg viewBox="-50 -50 100 100" id="sun" tabindex="0" role="slider" aria-label="Kierunek i wysokość światła" aria-valuemin="0" aria-valuemax="360">
        <circle r="48" fill="#e6ebea"/><circle r="32" fill="none" stroke="#c3cccb"/><circle r="16" fill="none" stroke="#c3cccb"/>
        <text y="-37" text-anchor="middle" font-size="10" fill="#5a6764">N</text>
        <path id="ray" stroke="#15616d" stroke-width="2"/><circle id="knob" r="7" fill="#f2b21b" stroke="#fff" stroke-width="2"/></svg>
      <div><strong>Światło</strong><p class="muted" id="sun-out"></p></div></div>
    <div class="slider" data-only="2"><div class="row"><label for="fade">Prześwitywanie mapy</label><output id="fade-out"></output></div><input id="fade" type="range" min="0" max="1" step="0.05"></div>
    <label class="toggle" data-only="2"><input type="checkbox" id="blend"> Nałóż treść mapy na rzeźbę</label>
    <label class="toggle"><input type="checkbox" id="gaps"> Zaznacz miejsca bez pomiaru gruntu (${num(gaps * 100, gaps < .1 ? 1 : 0)}%)</label>
    ${gaps > .15 ? '<div class="note">Na sporej części obszaru laser nie dotarł do ziemi. Wysokości są tam oszacowane z otoczenia, więc nie interpretuj drobnych kształtów.</div>' : ''}
    <details class="exports"><summary>Pobierz GeoTIFF</summary>
      <a data-export="view" download><strong>Ten widok</strong><small>Obraz z georeferencją, np. do QGIS</small></a>
      <a data-export="dem" download><strong>Model terenu (NMT)</strong><small>Wysokości w metrach, oczko ${num(a.res * 100)} cm</small></a>
      <a data-export="relief" download><strong>Relief lokalny</strong><small>Różnice wysokości w metrach, formy do <span id="relief-scale"></span></small></a></details>
    <details><summary>Informacje o danych</summary><p class="muted">Nalot: ${flown(a.dataset)}, wysokości PL-${a.dataset.system}-NH.<br>
      Punkty gruntu: ${num(a.stats.ground_points)} (${num(a.stats.ground_density, 1)} na m²), ${a.stats.ground_method === 'own' ? 'własny filtr' : 'klasyfikacja GUGiK'}.<br>Arkusze: ${a.sheets.map(esc).join(', ')}.</p></details>`;
  $('#back').addEventListener('click', showHome);
  $('#resize')?.addEventListener('click', () => showResize(a));
  const rename = $('#rename'), field = rename?.querySelector('input');
  const renaming = on => {
    rename.hidden = !on;
    $('#title').hidden = on;
    $('#renamer').hidden = on;
    if (on) { field.value = a.name; field.select(); } else $('#renamer').focus();
  };
  $('#renamer')?.addEventListener('click', () => renaming(true));
  rename?.querySelector('.link').addEventListener('click', () => renaming(false));
  rename?.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); renaming(false); } });
  rename?.addEventListener('submit', async e => {
    e.preventDefault();
    const name = field.value.trim(), button = rename.querySelector('.btn');
    if (!name || name === a.name) { renaming(false); return; }
    button.disabled = true;
    try {
      a.name = (await api('areas/' + a.id, { method: 'PATCH', body: { name } })).name;
      $('#title').textContent = a.name;
      renaming(false);
      toast('Zmieniono nazwę.');
    } catch (err) { toast(err.message); }
    button.disabled = false;
  });
  $('#hide')?.addEventListener('change', async e => {
    const box = e.target, hidden = box.checked;
    box.disabled = true;
    try {
      await api('areas/' + a.id, { method: 'PATCH', body: { hidden } });
      a.hidden = hidden;
      toast(hidden ? 'Ukryto. Bez logowania nikt nie zobaczy tego obszaru.' : 'Obszar jest teraz publiczny.');
    } catch (err) { box.checked = !hidden; toast(err.message); }
    box.disabled = false;
  });

  const sync = () => {
    const v = views.find(x => x.id === look.view);
    $$('[data-goal]', panel).forEach(b => b.setAttribute('aria-pressed', b.dataset.goal === look.goal));
    $('#view').value = look.view;
    $('#about').textContent = v.about;
    $$('[data-control]', panel).forEach(el => { el.hidden = !v.controls.includes(el.dataset.control) && !(space && el.dataset.control === 'light'); });
    $$('[data-only]', panel).forEach(el => { el.hidden = (el.dataset.only === '3') !== !!space; });
    space?.light(look.azimuth, look.altitude, hasLight());
    $('#scale').value = look.scale;
    $('#scale-out').textContent = `${look.scale} m`;
    $('#smooth').value = look.smooth;
    $('#smooth-out').textContent = look.smooth ? `${num(look.smooth, look.smooth % 1 ? 1 : 0)} m` : 'pokaż wszystko';
    $('#contrast').value = Math.log2(look.contrast);
    $('#contrast-out').textContent = `${num(look.contrast * 100)}%`;
    $('#fade').value = 1 - look.opacity;
    $('#fade-out').textContent = `${num((1 - look.opacity) * 100)}%`;
    $('#blend').checked = look.blend;
    $('#gaps').checked = look.gaps;
    const r = (90 - look.altitude) / 85 * 42, t = look.azimuth * Math.PI / 180;
    const x = r * Math.sin(t), y = -r * Math.cos(t);
    $('#knob').setAttribute('transform', `translate(${x} ${y})`);
    $('#ray').setAttribute('d', `M${x} ${y}L0 0`);
    $('#sun-out').textContent = `Z ${SIDES[Math.round(look.azimuth / 45) % 8]}, ${num(look.altitude)}° nad horyzontem. Przeciągnij słońce.`;
    $('#sun').setAttribute('aria-valuenow', Math.round(look.azimuth));
    $('#sun').setAttribute('aria-valuetext', `Azymut ${Math.round(look.azimuth)}°, wysokość ${Math.round(look.altitude)}°`);
    map.getTargetElement().classList.toggle('blend', look.blend);
    reliefLayer.setOpacity(look.opacity);
    updateBase();
  };
  const change = (patch, redraw = true) => {
    Object.assign(look, patch);
    sync();
    if (redraw) refresh();
  };
  $$('[data-goal]', panel).forEach(b => b.addEventListener('click', () => {
    const g = goals.find(x => x.id === b.dataset.goal);
    change({ goal: g.id, view: g.view, scale: g.scale, smooth: g.smooth, contrast: 1 });
  }));
  $('#view').addEventListener('change', e => change({ view: e.target.value, goal: null }));
  $('#scale').addEventListener('input', e => change({ scale: +e.target.value, goal: null }));
  $('#smooth').addEventListener('input', e => change({ smooth: +e.target.value, goal: null }));
  $('#contrast').addEventListener('input', e => change({ contrast: 2 ** +e.target.value }));
  $('#fade').addEventListener('input', e => change({ opacity: 1 - e.target.value }, false));
  $('#blend').addEventListener('change', e => change({ blend: e.target.checked }, false));
  $('#gaps').addEventListener('change', e => change({ gaps: e.target.checked }));

  $$('[name=dim]', panel).forEach(x => x.addEventListener('change', async () => {
    if (x.value === '2') {
      close3d();
      sync();
      refreshNow();
      return;
    }
    try {
      await open3d();
    } catch (e) {
      $('[name=dim][value="2"]', panel).checked = true;
      toast(e.message);
    }
    if (state.area === a) sync();
  }));
  $('#height').addEventListener('input', e => setHeight(+e.target.value));
  $('#tilt').addEventListener('click', () => space?.reset());
  $('#above').addEventListener('click', () => space?.reset(true));
  $('#tell-view').addEventListener('click', () => { report.show(); report.addShot(); });
  $('#photo').addEventListener('click', async () => {
    if (!space) return;
    save((await shoot()).blob, `${a.name} 3D.jpg`);
  });

  const sun = $('#sun');
  const aim = e => {
    const b = sun.getBoundingClientRect();
    const x = (e.clientX - b.x) / b.width * 100 - 50, y = (e.clientY - b.y) / b.height * 100 - 50;
    change({
      azimuth: (Math.atan2(x, -y) * 180 / Math.PI + 360) % 360,
      altitude: Math.max(5, Math.min(85, 90 - Math.hypot(x, y) / 42 * 85)),
    });
  };
  sun.addEventListener('pointerdown', e => { sun.setPointerCapture(e.pointerId); aim(e); });
  sun.addEventListener('pointermove', e => { if (sun.hasPointerCapture(e.pointerId)) aim(e); });
  sun.addEventListener('keydown', e => {
    const d = { ArrowLeft: [-5, 0], ArrowRight: [5, 0], ArrowUp: [0, 5], ArrowDown: [0, -5] }[e.key];
    if (!d) return;
    e.preventDefault();
    change({ azimuth: (look.azimuth + d[0] + 360) % 360, altitude: Math.max(5, Math.min(85, look.altitude + d[1])) });
  });
  sync();
  refreshNow();
}

// wysokość pod kursorem
const readout = debounce(async xy => {
  const a = state.area;
  if (!a) return;
  try {
    const { z } = await api(`areas/${a.id}/elevation?x=${xy[0]}&y=${xy[1]}`);
    if (state.area !== a || space) return;
    $('#readout').hidden = z == null;
    if (z != null) $('#readout').textContent = `${num(z, 2)} m n.p.m.`;
  } catch { /* tylko podpowiedź, błąd można pominąć */ }
}, 60);
map.on('pointermove', e => { if (!e.dragging && state.area) readout(e.coordinate); });

// ---------- uruchomienie ----------
try {
  state.config = await api('config');
  const id = location.hash.slice(1);
  const a = /^[0-9a-f]{12}$/.test(id) ? await api('areas/' + id).catch(() => null) : null;
  if (a) openArea(a); else showHome();
} catch (e) {
  panel.innerHTML = `<div class="note">${esc(e.message)}</div>`;
}
