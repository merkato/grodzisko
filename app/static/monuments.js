/* global ol */
/** Zabytki w pobliżu: rejestr (usługi INSPIRE Narodowego Instytutu Dziedzictwa) i arkusze AZP. Pyta przeglądarka. */

const NID = 'https://usluga.zabytek.gov.pl/';
export const RADIUS = 3000;             // jak daleko od granicy działki szukamy, w metrach
export const REGISTERS = [
  { id: 'arch', path: 'INSPIRE_AMD', layer: 'Archaeological_Monuments', title: 'zabytek archeologiczny', limit: 6 },
  { id: 'build', path: 'INSPIRE_IMD', layer: 'Immovable_Monuments', title: 'zabytek nieruchomy', limit: 4 },
];
const DETAIL = 4000;                    // rozmiar rysunku; przy mniejszym usługa mocniej upraszcza obrysy
const address = r => `${NID}${r.path}/Service.svc/get`;
export const page = (id, register) => `https://zabytek.pl/pl/obiekty/zabytek?inspire_id=${encodeURIComponent(id)}&rejestr=${register}`;

export const layers = REGISTERS.map(r => new ol.layer.Image({
  className: `ol-layer monuments ${r.id}`, visible: false, maxResolution: 100,
  source: new ol.source.ImageWMS({
    // w wersji 1.1.1 kolejność współrzędnych jest taka jak u nas: najpierw wschód
    url: address(r), params: { LAYERS: r.layer, STYLES: 'Default', FORMAT: 'image/png', VERSION: '1.1.1' }, ratio: 1, hidpi: false, crossOrigin: 'anonymous',
    attributions: 'Zabytki: Narodowy Instytut Dziedzictwa',
  }),
}));

async function ask(url, params, signal, tries = 2) {
  const query = new URLSearchParams({ SERVICE: 'WMS', VERSION: '1.1.1', SRS: 'EPSG:2180', STYLES: 'Default', ...params });
  try {
    const r = await fetch(`${url}?${query}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]) });
    if (!r.ok) throw new Error(r.status);
    return await r.text();
  } catch (e) {                          // pojedyncze zapytania czasem przepadają
    if (tries < 2 || signal.aborted) throw e;
    return ask(url, params, signal, tries - 1);
  }
}

/** Ścieżka SVG → pierścienie w metrach. Usługa pisze tylko M, L, l i czasem z; kolejne M to części albo dziury. */
function rings(d, solid, toMap) {
  const out = [];
  let x = 0, y = 0;
  for (const [, command, text] of d.matchAll(/([a-zA-Z])([^a-zA-Z]*)/g)) {
    const v = (text.match(/-?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number);
    if (command === 'M' || command === 'm') out.push([]);
    for (let i = 0; i + 1 < v.length; i += 2) {
      [x, y] = command === command.toUpperCase() ? [v[i], v[i + 1]] : [x + v[i], y + v[i + 1]];
      out.at(-1)?.push(toMap(x, y));
    }
  }
  // usługa zaokrągla kroki, więc obszar domyka się z małą luką; linie (np. kolejka wąskotorowa) zostają otwarte
  if (solid) for (const r of out) if (r.length > 2) r.push(r[0]);
  return out.filter(r => r.length);
}

/** Obrysy zabytków z prostokąta, w kolejności rysowania (w tej samej usługa podaje potem nazwy). */
async function outlines(register, [w, s, e, n], signal) {
  const scale = DETAIL / Math.max(e - w, n - s), width = Math.round((e - w) * scale), height = Math.round((n - s) * scale);
  const text = await ask(address(register), { REQUEST: 'GetMap', LAYERS: register.layer, FORMAT: 'image/svg+xml', BBOX: [w, s, e, n], WIDTH: width, HEIGHT: height }, signal);
  const svg = new DOMParser().parseFromString(text, 'image/svg+xml');
  if (svg.documentElement.nodeName !== 'svg') throw new Error('zła odpowiedź');
  const toMap = (x, y) => [w + x * (e - w) / width, n - y * (n - s) / height];
  const paths = new Map([...svg.querySelectorAll('defs path')].map(p => [p.id, p.getAttribute('d')]));
  const hollow = new Set([...text.matchAll(/\.([\w-]+)\s*\{[^}]*fill:\s*none/g)].map(m => m[1]));   // klasy bez wypełnienia
  const uses = [...svg.querySelectorAll('g use')].map(use => ({
    ref: (use.getAttribute('href') ?? use.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ?? '').slice(1),
    shift: use.getAttribute('transform')?.match(/translate\(\s*(-?[\d.]+)[\s,]+(-?[\d.]+)/),
    solid: !hollow.has(use.getAttribute('class')),
  }));
  const solid = new Set(uses.filter(u => u.solid).map(u => u.ref)), found = new Map();
  for (const { ref, shift } of uses) {
    if (shift) {                         // zabytek oznaczony punktem, bez obrysu; symbol ma wypełnienie i ramkę
      const at = toMap(+shift[1], +shift[2]);
      found.set(`p${at}`, [[at]]);
    } else if (paths.has(ref) && !found.has(ref)) found.set(ref, rings(paths.get(ref), solid.has(ref), toMap));
  }
  return [...found.values()].filter(f => f.length);
}

const closed = r => r.length > 2 && r[0][0] === r.at(-1)[0] && r[0][1] === r.at(-1)[1];
const pairs = r => r.slice(1).map((p, i) => [r[i], p]);
const segments = all => all.flatMap(r => (r.length < 2 ? [[r[0], r[0]]] : pairs(r)));
/** Parzystość przecięć po wszystkich pierścieniach, więc dziury liczą się same. Linie i punkty nie mają wnętrza. */
export const contains = (all, [x, y]) => all.filter(closed).flatMap(pairs)
  .reduce((inside, [a, b]) => ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0] ? !inside : inside), false);
const side = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
const cross = ([a, b], [c, d]) => side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
function closest([x, y], [a, b]) {
  const dx = b[0] - a[0], dy = b[1] - a[1], length = dx * dx + dy * dy;
  const t = length ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / length)) : 0;
  const p = [a[0] + t * dx, a[1] + t * dy];
  return [Math.hypot(p[0] - x, p[1] - y), p];
}

/** Najkrótsza odległość między obrysami i kierunek od `from` do `to`; 0, gdy się stykają albo nakładają. */
export function gap(from, to) {
  if (contains(from, to[0][0]) || contains(to, from[0][0])) return { distance: 0 };
  const A = segments(from), B = segments(to);
  if (A.some(a => B.some(b => cross(a, b)))) return { distance: 0 };
  let best = { distance: Infinity };
  // najkrótsza odległość rozłącznych wielokątów zawsze wypada w wierzchołku jednego z nich
  for (const p of from.flat()) for (const b of B) { const [d, q] = closest(p, b); if (d < best.distance) best = { distance: d, start: p, end: q }; }
  for (const p of to.flat()) for (const a of A) { const [d, q] = closest(p, a); if (d < best.distance) best = { distance: d, start: q, end: p }; }
  return best;
}
const WINDS = ['na północ', 'na północny wschód', 'na wschód', 'na południowy wschód', 'na południe', 'na południowy zachód', 'na zachód', 'na północny zachód'];
export const direction = ({ start, end }) => WINDS[(Math.round(Math.atan2(end[0] - start[0], end[1] - start[1]) / (Math.PI / 4)) + 8) % 8];

export function geometry(all) {
  if (all[0].length < 2) return new ol.geom.Point(all[0][0]);
  if (!all.every(closed)) return new ol.geom.MultiLineString(all);
  // dziury leżą wewnątrz pierwszego pierścienia, pozostałe pierścienie to osobne części
  const parts = [];
  for (const r of all) {
    const owner = parts.find(p => contains([p[0]], r[0]));
    if (owner) owner.push(r); else parts.push([r]);
  }
  return new ol.geom.MultiPolygon(parts);
}

/** Nazwa z punktu we wnętrzu obrysu. Gdy zabytki się nakładają, wybiera ten, który leży na tym samym miejscu w kolejności. */
async function describe(register, item, all, signal) {
  const g = geometry(item.rings), longest = item.rings.reduce((a, b) => (b.length > a.length ? b : a));
  const inside = g.getType() === 'MultiPolygon' ? g.getInteriorPoints().getCoordinates().reduce((a, b) => (b[2] > a[2] ? b : a)) : null;
  const solid = inside?.[2] > 1;                               // trzecia liczba to szerokość obrysu w tym miejscu
  const at = solid ? inside : longest[longest.length >> 1];
  const h = solid ? 5 : 50;                                    // w punkty i linie trudniej trafić, a małe okno omija sąsiadów
  const text = await ask(address(register), { REQUEST: 'GetFeatureInfo', LAYERS: register.layer, QUERY_LAYERS: register.layer, INFO_FORMAT: 'text/xml',
    FEATURE_COUNT: 50, BBOX: [at[0] - h, at[1] - h, at[0] + h, at[1] + h], WIDTH: 101, HEIGHT: 101, X: 50, Y: 50 }, signal);
  const xml = new DOMParser().parseFromString(text, 'text/xml');
  const entries = [...xml.getElementsByTagName('*')].filter(l => l.localName === 'Layer').map(l => Object.fromEntries(
    [...l.children].map(a => [(a.getAttribute('Name') ?? '').toLowerCase(), a.textContent.trim()])));
  const here = all.filter(o => o === item.rings || contains(o, at));
  const i = here.indexOf(item.rings), same = here.length === entries.length;
  const entry = entries.length === 1 ? entries[0] : same ? entries[i] : null;
  return {
    name: entry?.sitename || (entries.length > 1 && !entry ? [...new Set(entries.map(e => e.sitename).filter(Boolean))].join(' albo ') : ''),
    id: entry?.inspireid,
    // w polu są kolejne decyzje rozdzielone średnikami, często pustymi
    decisions: (entry?.legalfoundationdocument ?? '').split(';').map(s => s.trim()).filter(s => s && !s.startsWith('brak numeru')),
  };
}

/** Zabytki z rejestru do RADIUS metrów od działki, od najbliższych. `parcel` to pierścienie działki. */
export async function registered(parcel, signal) {
  const box = ol.extent.buffer(ol.extent.boundingExtent(parcel.flat()), RADIUS);
  const found = await Promise.all(REGISTERS.map(async register => {
    const all = await outlines(register, box, signal);
    const near = all.map(r => ({ rings: r, ...gap(parcel, r) })).filter(m => m.distance <= RADIUS)
      .sort((a, b) => a.distance - b.distance);
    const asked = await Promise.all(near.slice(0, register.limit * 2).map(async m => ({
      ...m, register, geometry: geometry(m.rings), ...await describe(register, m, all, signal).catch(() => ({ name: '', decisions: [] })),
    })));
    // jedno stanowisko bywa rozbite na kilka obrysów; zostaje najbliższy. „Park” czy „cmentarz” to za mało, tam liczy się też decyzja
    const key = m => (register.id === 'arch' ? m.name.toLowerCase() : m.name && `${m.name}|${m.decisions.length ? m.decisions : Math.round(m.distance)}`);
    const items = asked.filter((m, i) => !key(m) || asked.findIndex(o => key(o) === key(m)) === i).slice(0, register.limit);
    const last = asked.indexOf(items.at(-1));
    return { register, items, more: near.length - last - 1 };
  }));
  return found;
}

/** Kody arkuszy AZP w punkcie i do pół kilometra obok, bo przy brzegu stanowisko może być na sąsiednim. */
export async function sheets([x, y], signal) {
  const text = await ask('https://usluga2.zabytek.gov.pl/AZP/wms', { REQUEST: 'GetFeatureInfo', LAYERS: 'AZP', QUERY_LAYERS: 'AZP', STYLES: '', INFO_FORMAT: 'application/json',
    FEATURE_COUNT: 4, BUFFER: 25, BBOX: [x - 1010, y - 1010, x + 1010, y + 1010], WIDTH: 101, HEIGHT: 101, X: 50, Y: 50 }, signal);
  return JSON.parse(text).features.map(f => f.properties.GODLO).filter(Boolean);
}
