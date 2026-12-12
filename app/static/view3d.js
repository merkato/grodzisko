// Widok 3D: siatka z wysokości + ten sam obraz, który widać na mapie, jako tekstura.
import * as THREE from 'three';
import { OrbitControls } from './vendor/OrbitControls.js';

const EMPTY = 65535;                  // oczko poza obszarem
const small = innerWidth <= 720;      // telefon: rzadsza siatka i mniejsza tekstura
const rad = Math.PI / 180;

export class View3D {
  /** `onTurn(stopnie)` mówi, w którą stronę patrzy kamera (0 = na północ). */
  constructor(host, { offset, onTurn }) {
    this.host = host;
    this.offset = offset;
    this.onTurn = onTurn;
    this.height = 1;
    this.meshRun = this.imageRun = 0;
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.setClearColor(0xdfe6e6);
    const canvas = this.renderer.domElement;
    canvas.tabIndex = 0;
    canvas.setAttribute('aria-label', 'Model terenu 3D. Strzałki przesuwają widok.');
    host.append(canvas);

    this.scene = new THREE.Scene();
    this.ambient = new THREE.AmbientLight(0xffffff);
    this.sun = new THREE.DirectionalLight(0xffffff);
    this.scene.add(this.ambient, this.sun);
    this.camera = new THREE.PerspectiveCamera(40, 1, 1, 1e5);
    this.camera.up.set(0, 0, 1);      // x = wschód, y = północ, z = w górę
    this.controls = new OrbitControls(this.camera, canvas);
    Object.assign(this.controls, { screenSpacePanning: false, zoomToCursor: true, maxPolarAngle: 87 * rad });
    this.controls.listenToKeyEvents(canvas);
    this.controls.addEventListener('change', () => this.draw());
    this.watcher = new ResizeObserver(() => this.resize());
    this.watcher.observe(host);
    this.resize();
  }

  resize() {
    const { clientWidth: w, clientHeight: h } = this.host;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    const [x, y] = this.offset();     // środek modelu wypada obok panelu, nie pod nim
    this.camera.setViewOffset(w, h, -x, -y, w, h);
    this.draw();
  }

  draw() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.render(); });
  }

  render() {
    this.renderer.render(this.scene, this.camera);
    this.onTurn(this.turn());
  }

  /** Kierunek patrzenia w stopniach, 0 = na północ. */
  turn() {
    const d = this.camera.getWorldDirection(new THREE.Vector3());
    // patrząc pionowo w dół kierunek wyznacza góra ekranu
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.camera.quaternion);
    return Math.atan2(d.x + up.x, d.y + up.y) / rad;
  }

  /** Pobiera wysokości. Zwraca proponowane przewyższenie, a gdy w międzyczasie ruszyło nowsze pobieranie: null. */
  async loadMesh(url) {
    const run = ++this.meshRun;
    const r = await fetch(`${url}&size=${small ? 450 : 1000}`);
    if (!r.ok) throw new Error('Nie udało się wczytać modelu 3D. Spróbuj ponownie.');
    const info = JSON.parse(r.headers.get('X-Mesh'));
    const z = new Uint16Array(await r.arrayBuffer());
    if (run !== this.meshRun) return null;
    const first = !this.mesh;
    this.info = info;
    this.build(z, info);
    const height = Math.min(4, Math.max(1, Math.round(this.span * .12 / Math.max(info.range, .1) * 2) / 2));
    if (first) {
      this.exaggerate(height);
      this.reset();
    }
    return height;
  }

  build(z, { cols, rows, step, range }) {
    const width = cols * step, depth = rows * step;
    this.z = z;
    this.span = Math.max(width, depth);
    const count = cols * rows, at = new Float32Array(count * 3), uv = new Float32Array(count * 2);
    for (let i = 0, r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++, i++) {
        at[i * 3] = (c + .5) * step - width / 2;
        at[i * 3 + 1] = depth / 2 - (r + .5) * step;
        at[i * 3 + 2] = z[i] === EMPTY ? 0 : z[i] / 65534 * range;
        uv[i * 2] = (c + .5) / cols;
        uv[i * 2 + 1] = 1 - (r + .5) / rows;
      }
    }
    const full = (r, c) => r >= 0 && c >= 0 && r < rows - 1 && c < cols - 1 && z[r * cols + c] !== EMPTY
      && z[r * cols + c + 1] !== EMPTY && z[(r + 1) * cols + c] !== EMPTY && z[(r + 1) * cols + c + 1] !== EMPTY;
    const top = new Uint32Array((rows - 1) * (cols - 1) * 6), rim = [];
    let n = 0;
    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        if (!full(r, c)) continue;
        const a = r * cols + c, b = a + 1, d = a + cols, e = d + 1;
        top.set([a, d, b, b, d, e], n);
        n += 6;
        if (!full(r - 1, c)) rim.push(b, a);
        if (!full(r + 1, c)) rim.push(d, e);
        if (!full(r, c - 1)) rim.push(a, d);
        if (!full(r, c + 1)) rim.push(e, b);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(at, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geometry.setIndex(new THREE.BufferAttribute(top.slice(0, n), 1));
    geometry.computeVertexNormals();

    // boki bryły: od krawędzi terenu w dół
    const floor = -Math.max(this.span * .012, range * .05), side = new Float32Array(rim.length / 2 * 18);
    for (let i = 0, o = 0; i < rim.length; i += 2, o += 18) {
      const [p, q] = [rim[i] * 3, rim[i + 1] * 3];
      side.set([at[p], at[p + 1], at[p + 2], at[p], at[p + 1], floor, at[q], at[q + 1], at[q + 2],
        at[q], at[q + 1], at[q + 2], at[p], at[p + 1], floor, at[q], at[q + 1], floor], o);
    }
    const wall = new THREE.BufferGeometry();
    wall.setAttribute('position', new THREE.BufferAttribute(side, 3));

    if (this.mesh) {
      this.mesh.geometry.dispose();
      this.wall.geometry.dispose();
      this.mesh.geometry = geometry;
      this.wall.geometry = wall;
    } else {
      this.mesh = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ color: 0xc9cfcd }));
      this.wall = new THREE.Mesh(wall, new THREE.MeshBasicMaterial({ color: 0x8d8375, side: THREE.DoubleSide }));
      this.model = new THREE.Group().add(this.mesh, this.wall);
      this.scene.add(this.model);
    }
    this.exaggerate(this.height);
  }

  /** `url(bbox, szerokość, wysokość)` daje adres obrazu widoku. Zwraca false, gdy ruszył już nowszy. */
  async loadImage(url) {
    const run = ++this.imageRun;
    const { west, north, cols, rows, step, res } = this.info;
    const w = cols * step, h = rows * step;
    const limit = Math.min(small ? 2048 : 4096, this.renderer.capabilities.maxTextureSize);
    const px = Math.max(res / 2, Math.max(w, h) / limit);
    const image = await new THREE.ImageLoader().loadAsync(
      url([west, north - h, west + w, north], Math.round(w / px), Math.round(h / px)))
      .catch(() => { throw new Error('Nie udało się narysować widoku. Spróbuj ponownie.'); });
    if (run !== this.imageRun) return false;
    const texture = new THREE.Texture(image);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    texture.needsUpdate = true;
    const m = this.mesh.material;
    m.map?.dispose();
    m.needsUpdate = !m.map;
    m.map = texture;
    m.color.set(0xffffff);
    this.draw();
    return true;
  }

  exaggerate(v) {
    this.height = v;
    this.model?.scale.set(1, 1, v);
    this.draw();
  }

  /** Widoki z własnym cieniowaniem zostają bez światła, żeby nie cieniować ich dwa razy. */
  light(azimuth, altitude, shaded) {
    const a = azimuth * rad, h = altitude * rad, ambient = shaded ? 1 : .3;
    this.sun.position.set(Math.sin(a) * Math.cos(h), Math.cos(a) * Math.cos(h), Math.sin(h));
    this.ambient.intensity = ambient * Math.PI;
    this.sun.intensity = (1 - ambient) / Math.max(Math.sin(h), .25) * Math.PI;
    this.draw();
  }

  /** Cały model w kadrze: ukośnie od południa albo prosto z góry. */
  reset(above = false) {
    const { clientWidth: w, clientHeight: h } = this.host, [ox, oy] = this.offset();
    const { cols, rows, step, range } = this.info, tilt = (above ? 89.9 : 42) * rad;
    const top = range * this.height, x = cols * step / 2, y = rows * step / 2;
    const corners = [-x, x].flatMap(i => [-y, y].flatMap(j => [0, top].map(k => new THREE.Vector3(i, j, k))));
    this.controls.target.set(0, 0, top / 2);
    this.camera.near = this.span / 500;
    this.camera.far = this.span * 12;
    this.camera.updateProjectionMatrix();
    // odsuwamy kamerę, aż wszystkie narożniki zmieszczą się w wolnej części ekranu
    const fits = () => corners.every(p => {
      const q = p.clone().project(this.camera);
      return Math.abs(q.x - 2 * ox / w) < .94 * (1 - 2 * Math.abs(ox) / w) && Math.abs(q.y + 2 * oy / h) < .9 * (1 - 2 * Math.abs(oy) / h);
    });
    for (let far = this.span * .5; far < this.span * 5; far *= 1.04) {
      this.camera.position.set(0, -Math.cos(tilt) * far, Math.sin(tilt) * far).add(this.controls.target);
      this.camera.lookAt(this.controls.target);
      this.camera.updateMatrixWorld();
      if (fits()) break;
    }
    Object.assign(this.controls, { minDistance: this.span / 60, maxDistance: this.span * 5 });
    this.controls.update();
    this.draw();
  }

  /** Obraz tego, co widać. Bufor jest czytelny tylko zaraz po narysowaniu, więc trzeba go od razu skopiować. */
  capture() {
    this.render();
    return { canvas: this.renderer.domElement, w: this.host.clientWidth, h: this.host.clientHeight, turn: this.turn() };
  }

  /** Wysokość modelu w punkcie (przed przewyższeniem) albo null poza obszarem. */
  ground(x, y) {
    const { cols, rows, step, range } = this.info;
    const c = (x + cols * step / 2) / step - .5, r = (rows * step / 2 - y) / step - .5, i = Math.floor(c), j = Math.floor(r);
    if (i < 0 || j < 0 || i >= cols - 1 || j >= rows - 1) return null;
    const q = [0, 1, cols, cols + 1].map(k => this.z[j * cols + i + k]);
    if (q.includes(EMPTY)) return null;
    const u = c - i, v = r - j;
    return ((q[0] * (1 - u) + q[1] * u) * (1 - v) + (q[2] * (1 - u) + q[3] * u) * v) / 65534 * range;
  }

  /** Odcinek o okrągłej długości, poziomy na ekranie i położony na terenie, możliwie blisko dołu kadru. W pikselach. */
  ruler({ left, width, height }, round) {
    const { clientWidth: w, clientHeight: h } = this.host, ray = new THREE.Raycaster();
    const along = new THREE.Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion).setZ(0).normalize();
    const screen = p => { const q = p.clone().project(this.camera); return [(q.x + 1) / 2 * w, (1 - q.y) / 2 * h]; };
    this.scene.updateMatrixWorld();
    for (const part of [.86, .78, .7, .6, .5, .4]) {
      ray.setFromCamera(new THREE.Vector2((left + width / 2) / w * 2 - 1, 1 - height * part / h * 2), this.camera);
      const hit = ray.intersectObject(this.mesh)[0]?.point;
      if (!hit) continue;
      const unit = this.span / 1000, [a, b] = [screen(hit), screen(hit.clone().addScaledVector(along, unit))];
      const length = round(width * .3 / Math.hypot(b[0] - a[0], b[1] - a[1]) * unit);
      const points = Array.from({ length: 41 }, (_, i) => {
        const p = hit.clone().addScaledVector(along, (i / 40 - .5) * length), z = this.ground(p.x, p.y);
        return z == null ? null : screen(p.setZ(z * this.height));
      });
      if (points.every(p => p && p[0] > left && p[0] < left + width && p[1] > 0 && p[1] < height)) return { length, points };
    }
    return null;
  }

  close() {
    this.meshRun = this.imageRun = -1;
    cancelAnimationFrame(this.frame);
    this.frame = 1;                   // po zamknięciu nic już nie rysuje
    this.watcher.disconnect();
    this.controls.dispose();
    this.mesh?.geometry.dispose();
    this.wall?.geometry.dispose();
    this.mesh?.material.map?.dispose();
    this.mesh?.material.dispose();
    this.wall?.material.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }
}
