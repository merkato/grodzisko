// Wykres przekroju terenu. Ten sam rysunek idzie na ekran i do zapisanego obrazu.
import { round, sheet, finish } from './shots.js';

const FONT = '"Segoe UI", system-ui, sans-serif';
const EXAGGERATION = [.1, .2, .5, 1, 1.5, 2, 3, 4, 5, 8, 10, 15, 20, 30, 40, 50];
const PAD = { left: 68, right: 18, top: 22, bottom: 26 };
const num = (v, d = 0) => v.toLocaleString('pl-PL', { minimumFractionDigits: d, maximumFractionDigits: d });

const SHORT = 2;      // metry; przerwa w pomiarze tej szerokości nie zmienia obrazu wału ani fosy

/** Uzupełnia dane z serwera o to, co potrzebne do rysowania i odczytu. */
export function prepare(p) {
  const known = p.z.filter(v => v != null);
  const step = p.length / (p.z.length - 1), runs = [];
  for (const i of p.gaps) (runs.at(-1)?.at(-1) === i - 1 ? runs.at(-1) : runs[runs.push([]) - 1]).push(i);
  return { ...p, step, low: Math.min(...known), high: Math.max(...known), unmeasured: new Set(p.gaps), gaps: new Set(runs.filter(r => r.length * step >= SHORT).flat()) };
}
/** Próbka najbliższa odległości `d` metrów od początku. */
export const sample = (p, d) => Math.max(0, Math.min(p.z.length - 1, Math.round(d / p.step)));
export function place(p, i) {
  const [a, b] = p.line, t = i / (p.z.length - 1);
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}
/** Różnica wysokości i spadek między dwiema próbkami. */
export function between(p, i, j) {
  const [a, b] = [Math.min(i, j), Math.max(i, j)], run = (b - a) * p.step;
  if (a === b || p.z[a] == null || p.z[b] == null) return null;
  const rise = p.z[b] - p.z[a];
  return { run, rise, slope: Math.atan2(Math.abs(rise), run) * 180 / Math.PI };
}

/** Układ wykresu: ta sama skala w poziomie co w pionie, tyle że wysokości są powiększone okrągłą liczbę razy. */
export function layout(p, width, height) {
  const w = width - PAD.left - PAD.right, h = height - PAD.top - PAD.bottom, px = w / p.length;
  const range = Math.max(p.high - p.low, .2);
  const times = EXAGGERATION.findLast(e => range * e * px <= h * .92) ?? h * .92 / (range * px);
  const bottom = p.low - (h / (times * px) - range) * .3;      // zapas wysokości głównie nad terenem
  return { w, h, times, x: d => PAD.left + d * px, y: z => PAD.top + h - (z - bottom) * times * px, at: x => (x - PAD.left) / px, bottom, top: bottom + h / (times * px) };
}

export function draw(c, p, width, height, { cursor = null, range = null } = {}) {
  const { w, h, x, y, bottom, top } = layout(p, width, height), base = PAD.top + h, right = PAD.left + w;
  c.save();
  c.font = `12px ${FONT}`;
  c.lineWidth = 1;
  // siatka wysokości
  const rise = [.1, .2, .5, 1, 2, 5, 10, 20, 50, 100, 200].find(s => (top - bottom) / s <= h / 26) ?? 500;
  c.textAlign = 'right';
  c.textBaseline = 'middle';
  for (let k = Math.ceil(bottom / rise); k * rise <= top; k++) {
    const line = Math.round(y(k * rise)) + .5;
    c.strokeStyle = '#e3e8e7';
    c.beginPath();
    c.moveTo(PAD.left, line);
    c.lineTo(right, line);
    c.stroke();
    c.fillStyle = '#5a6764';
    c.fillText(num(k * rise, rise < 1 ? 1 : 0), PAD.left - 7, line);
  }
  c.textBaseline = 'alphabetic';
  c.textAlign = 'left';
  c.fillText('m n.p.m.', 4, 12);
  // odległości
  const stride = round(p.length / Math.max(2, Math.floor(w / 110)));
  c.strokeStyle = '#9aa5a3';
  c.beginPath();
  c.moveTo(PAD.left, base + .5);
  c.lineTo(right, base + .5);
  c.textAlign = 'center';
  for (let d = 0; d <= p.length; d += stride) {
    const at = Math.round(x(d)) + .5;
    c.moveTo(at, base);
    c.lineTo(at, base + 5);
    if (x(d) < right - 34) c.fillText(d ? num(d) : '0', at, base + 18);
  }
  c.stroke();
  c.textAlign = 'right';
  c.fillText(`${num(p.length, p.length < 100 ? 1 : 0)} m`, right + 12, base + 18);

  if (range) {
    const [a, b] = range.map(i => x(i * p.step)).sort((m, n) => m - n);
    c.fillStyle = 'rgb(91 43 217 / .12)';
    c.fillRect(a, PAD.top, b - a, h);
  }
  // teren: pole i linia, przerywana tam, gdzie laser nie dotarł do gruntu
  c.lineJoin = 'round';
  const pieces = [];
  p.z.forEach((z, i) => {
    if (z == null) return;
    const gap = p.gaps.has(i), last = pieces.at(-1);
    if (last && last.gap === gap && last.to === i - 1) last.to = i;
    else pieces.push({ gap, from: last?.to === i - 1 ? i - 1 : i, to: i });
  });
  for (const { gap, from, to } of pieces) {
    const path = () => { c.beginPath(); for (let i = from; i <= to; i++) c.lineTo(x(i * p.step), y(p.z[i])); };
    path();
    c.lineTo(x(to * p.step), base);
    c.lineTo(x(from * p.step), base);
    c.fillStyle = gap ? 'rgb(90 103 100 / .07)' : 'rgb(21 97 109 / .12)';
    c.fill();
    path();
    c.strokeStyle = gap ? '#7b8784' : '#15616d';
    c.lineWidth = 2;
    c.setLineDash(gap ? [4, 4] : []);
    c.stroke();
  }
  c.setLineDash([]);
  c.font = `700 13px ${FONT}`;
  c.fillStyle = '#17211f';
  c.textAlign = 'center';
  c.fillText('A', x(0), PAD.top - 8);
  c.fillText('B', x(p.length), PAD.top - 8);

  for (const i of new Set([...(range ?? []), ...(cursor == null ? [] : [cursor])])) {
    const at = x(i * p.step);
    c.strokeStyle = '#17211f';
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(at, PAD.top);
    c.lineTo(at, base);
    c.stroke();
    if (p.z[i] == null) continue;
    c.beginPath();
    c.arc(at, y(p.z[i]), 5, 0, 7);
    c.fillStyle = '#5b2bd9';
    c.strokeStyle = '#fff';
    c.lineWidth = 2;
    c.fill();
    c.stroke();
  }
  c.restore();
}

/** Obraz do zapisania albo do zgłoszenia, razem z zaznaczonym odcinkiem. */
export function profileShot(p, lines, range, note) {
  const width = 1000, height = 380, c = sheet(width, height, 2);
  draw(c, p, width, height, { range });
  if (note) {
    c.font = `600 14px ${FONT}`;
    c.textAlign = 'center';
    c.fillStyle = '#17211f';
    c.fillText(note, width / 2, 14);
  }
  return finish(c, width, height, lines);
}

/** Tabela dla arkusza kalkulacyjnego w polskim układzie: średniki i przecinki dziesiętne. */
export function csv(p) {
  const n = v => v.toFixed(2).replace('.', ',');
  const rows = p.z.map((z, i) => {
    const [x, y] = place(p, i);
    return [n(i * p.step), z == null ? '' : n(z), n(x), n(y), p.unmeasured.has(i) ? 'oszacowana' : 'pomiar'].join(';');
  });
  return new Blob(['\ufeff' + ['odległość [m];wysokość [m n.p.m.];wschód PL-1992;północ PL-1992;wysokość z', ...rows].join('\r\n')], { type: 'text/csv' });
}
