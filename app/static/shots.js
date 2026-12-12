// Zrzuty mapy i widoku 3D z podziałką, strzałką północy i podpisem.
const FONT = '"Segoe UI", system-ui, sans-serif', STRIP = 52;
const STEPS = [1, 2, 5].flatMap(n => [1, 10, 100, 1000, 10000].map(k => n * k)).sort((a, b) => a - b);
/** Największa okrągła długość, która mieści się w `max` metrach. */
export const round = max => STEPS.findLast(s => s <= max) ?? 1;
const metres = m => (m < 1000 ? `${m} m` : `${m / 1000} km`);

export function sheet(width, height, ratio) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round((height + STRIP) * ratio);
  const c = canvas.getContext('2d');
  c.scale(ratio, ratio);
  c.fillStyle = '#fff';
  c.fillRect(0, 0, width, height + STRIP);
  return c;
}
function label(c, text, x, y) {
  c.font = `600 14px ${FONT}`;
  c.textAlign = 'center';
  c.lineWidth = 4;
  c.lineJoin = 'round';
  c.strokeStyle = '#fff';
  c.strokeText(text, x, y);
  c.fillStyle = '#17211f';
  c.fillText(text, x, y);
}
/** Strzałka północy; `turn` to kierunek, w którym patrzy kamera, w stopniach. */
function north(c, x, y, turn = 0) {
  c.save();
  c.translate(x, y);
  c.fillStyle = 'rgb(255 255 255 / .9)';
  c.beginPath();
  c.arc(0, 0, 22, 0, 7);
  c.fill();
  c.rotate(-turn * Math.PI / 180);
  for (const [color, d] of [['#c2185b', -1], ['#9aa5a3', 1]]) {
    c.fillStyle = color;
    c.beginPath();
    c.moveTo(0, 12 * d + (d < 0 ? 2 : 0));
    c.lineTo(5, 2);
    c.lineTo(-5, 2);
    c.fill();
  }
  c.font = `700 10px ${FONT}`;
  c.textAlign = 'center';
  c.fillStyle = '#17211f';
  c.fillText('N', 0, -12);
  c.restore();
}
export function finish(c, width, height, lines) {
  c.textAlign = 'left';
  c.fillStyle = '#17211f';
  c.font = `600 14px ${FONT}`;
  c.fillText(lines[0], 12, height + 21, width - 24);
  c.font = `12.5px ${FONT}`;
  c.fillStyle = '#5a6764';
  c.fillText(lines[1], 12, height + 40, width - 24);
  return new Promise((done, fail) => c.canvas.toBlob(b => (b ? done(b) : fail(new Error('Nie udało się zapisać obrazu.'))), 'image/jpeg', .9));
}

/** Widoczna część mapy. `hidden` to szerokość po lewej i wysokość na dole, które zasłania panel. */
export async function mapShot(map, hidden, lines) {
  await Promise.race([new Promise(done => { map.once('rendercomplete', done); map.render(); }), new Promise(done => setTimeout(done, 12000))]);
  map.renderSync();
  const [w, h] = map.getSize(), width = w - hidden.left, height = h - hidden.bottom, ratio = Math.max(1, Math.min(devicePixelRatio, 2));
  const c = sheet(width, height, ratio);
  c.save();
  c.beginPath();
  c.rect(0, 0, width, height);
  c.clip();
  c.fillStyle = '#e9eceb';
  c.fillRect(0, 0, width, height);
  // każda warstwa to osobny canvas; mnożenie i filtry z arkusza stylów trzeba tu powtórzyć
  for (const canvas of map.getViewport().querySelectorAll('.ol-layer canvas, canvas.ol-layer')) {
    if (!canvas.width || !canvas.offsetParent) continue;
    const layer = canvas.closest('.ol-layer'), style = getComputedStyle(layer);
    const m = canvas.style.transform.match(/^matrix\(([^)]*)\)$/)?.[1].split(',').map(Number)
      ?? [canvas.offsetWidth / canvas.width, 0, 0, canvas.offsetHeight / canvas.height, 0, 0];
    c.save();
    c.globalAlpha = +(canvas.parentNode.style.opacity || canvas.style.opacity || 1);
    c.globalCompositeOperation = style.mixBlendMode === 'normal' ? 'source-over' : style.mixBlendMode;
    if (style.filter !== 'none' && 'filter' in c) c.filter = style.filter.replace(/url\("[^"#]*(#[^"]+)"\)/g, 'url($1)');
    c.translate(-hidden.left, 0);
    c.transform(...m);
    c.drawImage(canvas, 0, 0);
    c.restore();
  }
  const res = map.getView().getResolution(), length = round(width * .3 * res), bar = length / res;
  const x = 18, y = height - 22;
  c.fillStyle = 'rgb(255 255 255 / .9)';
  c.fillRect(x - 10, y - 28, bar + 20, 42);
  for (const [i, color] of ['#fff', '#17211f'].entries()) {
    c.fillStyle = color;
    c.fillRect(x + i * bar / 2, y, bar / 2, 6);
  }
  c.strokeStyle = '#17211f';
  c.lineWidth = 1;
  c.strokeRect(x, y, bar, 6);
  c.fillStyle = '#17211f';
  c.font = `600 13px ${FONT}`;
  c.textAlign = 'left';
  c.fillText('0', x, y - 7);
  c.textAlign = 'right';
  c.fillText(metres(length), x + bar, y - 7);
  north(c, width - 34, 34);
  c.restore();
  return finish(c, width, height, lines);
}

/** Widok 3D. W perspektywie skala zmienia się z odległością, więc miarą jest odcinek położony na terenie. */
export function spaceShot(view, hidden, lines) {
  const { canvas, w, h, turn } = view.capture(), width = w - hidden.left, height = h - hidden.bottom, ratio = Math.max(1, canvas.width / w);
  const c = sheet(width, height, ratio);
  c.save();
  c.beginPath();
  c.rect(0, 0, width, height);
  c.clip();
  c.drawImage(canvas, -hidden.left, 0, w, h);
  const ruler = view.ruler({ left: hidden.left, width, height }, round);
  if (ruler) {
    const at = ruler.points.map(([x, y]) => [x - hidden.left, y]);
    const [a, b] = [at[0], at.at(-1)];
    const path = () => {
      c.beginPath();
      at.forEach((p, i) => (i ? c.lineTo(...p) : c.moveTo(...p)));
      for (const [x, y] of [a, b]) { c.moveTo(x, y - 8); c.lineTo(x, y + 8); }
      c.stroke();
    };
    c.lineJoin = 'round';
    c.strokeStyle = '#fff';
    c.lineWidth = 6;
    path();
    c.strokeStyle = '#17211f';
    c.lineWidth = 2.5;
    path();
    label(c, `${metres(ruler.length)} na terenie`, (a[0] + b[0]) / 2, Math.max(...at.map(p => p[1])) + 24);
  }
  north(c, width - 34, 34, turn);
  c.restore();
  return finish(c, width, height, lines);
}
