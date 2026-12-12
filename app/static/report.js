// Zgłoszenie do wojewódzkiego urzędu ochrony zabytków. Wszystko powstaje w przeglądarce, nic nie trafia na serwer.
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const MAX_SHOTS = 8;
const FORMS = ['grodzisko', 'kurhan albo grupa kurhanów', 'wały, fosy lub inne umocnienia', 'okopy albo fort', 'ślady osady lub zabudowy', 'inna forma'];

let offices;
const loadOffices = () => (offices ??= fetch('offices.json').then(r => (r.ok ? r.json() : Promise.reject(new Error(r.status)))).catch(() => { offices = null; return null; }));
/** Urząd według identyfikatora działki: wygrywa najdłuższy pasujący kod województwa, powiatu albo gminy. */
export const officeFor = (id, list) => list.flatMap(o => o.codes.map(code => ({ o, code }))).filter(x => id.startsWith(x.code))
  .sort((a, b) => b.code.length - a.code.length)[0]?.o ?? null;

const GEOPHYSICS = 'Proszę także o rozważenie nieinwazyjnych badań geofizycznych tego miejsca, na przykład metodą magnetyczną lub elektrooporową. Model terenu pokazuje tylko to, co zachowało się na powierzchni. Geofizyka mogłaby bez naruszania ziemi ujawnić zasypane fosy, paleniska i ślady zabudowy, a przez to pomóc w ustaleniu zasięgu stanowiska i jego ochronie.';

const day = s => s.split('-').reverse().join('.');
const title = p => `działka ${p.parcel}, obręb ${p.region}, gm. ${p.commune}`;
const where = p => `Działka ${p.parcel}, obręb ${p.region}, gmina ${p.commune}, ${p.county}, województwo ${p.voivodeship}
Identyfikator działki: ${p.id}
Współrzędne: ${p.lat.toFixed(6)} N, ${p.lon.toFixed(6)} E (PL-1992: X ${p.xy[1].toFixed(1)}, Y ${p.xy[0].toFixed(1)})`;

/** Temat i treść wiadomości. `v` to pola formularza. */
export function letter(v, places, shots) {
  const item = v.kind === 'item', line = (name, text) => (text?.trim() ? `${name}: ${text.trim()}` : '');
  const known = [...new Set(places.flatMap(p => p.register ?? []))].slice(0, 5);
  const checked = places.some(p => p.register), sheets = [...new Set(places.flatMap(p => p.sheets ?? []))];
  const parts = [
    'Dzień dobry,',
    item
      ? 'na podstawie art. 33 ust. 1 ustawy z dnia 23 lipca 2003 r. o ochronie zabytków i opiece nad zabytkami zawiadamiam o przypadkowym znalezieniu przedmiotu, który może być zabytkiem archeologicznym.'
      : 'przekazuję informację o miejscu, które może być stanowiskiem archeologicznym. Jego formę widać na modelu terenu z lotniczego skaningu laserowego (dane GUGiK).',
    (item
      ? [line('Znaleziony przedmiot', v.what), line('Data znalezienia', v.date && day(v.date)), line('Okoliczności', v.how), line('Gdzie jest teraz przedmiot', v.now)]
      : [line('Co to może być', v.form), line('Opis', v.about), v.seen ? 'Miejsce zostało sprawdzone w terenie.' : 'Miejsce nie było sprawdzane w terenie.']).filter(Boolean).join('\n'),
    `POŁOŻENIE\n${places.map(where).join('\n\n')}`,
    checked || sheets.length ? ['ZABYTKI W POBLIŻU (dane NID)',
      checked ? (known.length ? `Najbliższe zabytki archeologiczne w rejestrze, odległości od granicy działki:\n${known.map(k => `- ${k}`).join('\n')}` : 'W rejestrze nie ma zabytku archeologicznego do 3 km od granicy działki.') : '',
      sheets.length ? `Arkusz AZP: ${sheets.join(', ')}` : ''].filter(Boolean).join('\n') : '',
    item ? 'Proszę o potwierdzenie otrzymania zawiadomienia i informację o dalszym postępowaniu.'
      : 'Proszę o potwierdzenie otrzymania zgłoszenia i informację, czy to miejsce jest już znane.',
    !item && v.geophysics ? GEOPHYSICS : '',
    shots.length ? `Załączniki:\n${shots.map((s, i) => `${i + 1}. ${s.title}`).join('\n')}` : '',
    ['Z poważaniem', v.name.trim(), v.email.trim(), v.phone.trim() && `tel. ${v.phone.trim()}`].filter(Boolean).join('\n'),
  ];
  return {
    subject: `${item ? 'Zawiadomienie o przypadkowym znalezisku' : 'Możliwe stanowisko archeologiczne'}: ${title(places[0])}`,
    body: parts.filter(Boolean).join('\n\n'),
  };
}

/** `views()` podaje, co można teraz dodać: `[{ label, make }]`, pierwszy jest zrzut mapy albo 3D, `pick()` włącza wskazywanie działki, `changed()` odświeża przyciski poza oknem. */
export function createReport({ toast, views, pick, changed }) {
  const dialog = document.createElement('dialog');
  const places = [], shots = [];
  let text = null;
  dialog.id = 'report';
  dialog.setAttribute('aria-labelledby', 'report-title');
  dialog.innerHTML = `<header><h2 id="report-title">Zgłoszenie do konserwatora zabytków</h2><button class="link" type="button" id="report-close">Zamknij</button></header>
  <form id="report-form">
    <p class="muted">Program przygotuje tekst i zdjęcia, a wiadomość wyślesz z własnej poczty. Dane z formularza zostają w tej przeglądarce.</p>
    <fieldset><legend>Co zgłaszasz?</legend>
      <label class="option"><input type="radio" name="kind" value="site" checked><span>Ślad w terenie<small>Grodzisko, kurhan, okop lub inna forma widoczna na modelu albo na miejscu</small></span></label>
      <label class="option"><input type="radio" name="kind" value="item"><span>Znaleziony przedmiot<small>Przypadkowe znalezisko, np. ceramika albo metal. Prawo nakazuje zgłosić je niezwłocznie.</small></span></label>
    </fieldset>
    <fieldset><legend>Miejsce</legend><div id="report-places"></div></fieldset>
    <fieldset data-kind="site"><legend>Opis</legend>
      <label>Co to może być?<select name="form">${FORMS.map(f => `<option>${f}</option>`).join('')}</select></label>
      <label>Co widać? Kształt, wymiary, stan zachowania<textarea name="about" rows="4" maxlength="3000" required></textarea></label>
      <label class="toggle"><input type="checkbox" name="seen"> Miejsce sprawdzone w terenie, nie tylko na mapie</label>
      <label class="option"><input type="checkbox" name="geophysics" checked><span>Poproś o rozważenie badań geofizycznych<small>Lidar widzi kształt terenu, a geofizyka to, co pod nim: zasypane fosy, paleniska, ślady domów. Bez kopania.</small></span></label>
    </fieldset>
    <fieldset data-kind="item" hidden><legend>Opis</legend>
      <div class="note">Zabezpiecz przedmiot, oznacz miejsce i nie kop dalej. Ten wzór dotyczy znalezisk przypadkowych, a nie poszukiwań, które wymagają pozwolenia.</div>
      <label>Co to jest?<textarea name="what" rows="2" maxlength="1000" required></textarea></label>
      <label>Data znalezienia<input class="text" type="date" name="date" required></label>
      <label>W jakich okolicznościach?<textarea name="how" rows="2" maxlength="2000" required></textarea></label>
      <label>Gdzie jest teraz przedmiot?<input class="text" name="now" maxlength="300" required></label>
    </fieldset>
    <fieldset><legend>Zdjęcia</legend><div id="report-shots"></div></fieldset>
    <fieldset><legend>Twoje dane</legend>
      <label>Imię i nazwisko<input class="text" name="name" autocomplete="name" maxlength="120" required></label>
      <label>E-mail do odpowiedzi<input class="text" type="email" name="email" autocomplete="email" maxlength="160" required></label>
      <label>Telefon (nieobowiązkowo)<input class="text" type="tel" name="phone" autocomplete="tel" maxlength="30"></label>
    </fieldset>
    <div class="note" id="report-error" role="alert" hidden></div>
    <button class="btn primary">Przygotuj zgłoszenie</button>
  </form>
  <div id="report-ready" hidden></div>`;
  document.body.append(dialog);
  const form = $('#report-form', dialog), ready = $('#report-ready', dialog), error = $('#report-error', dialog);
  const copy = async (value, done) => {
    try { await navigator.clipboard.writeText(value); toast(done, dialog); return true; } catch { toast('Nie udało się skopiować. Zaznacz tekst i skopiuj go ręcznie.', dialog); return false; }
  };

  function kind() {
    const now = form.elements.kind.value;
    // wyłączone pola nie są sprawdzane przez przeglądarkę
    $$('[data-kind]', form).forEach(f => { f.hidden = f.disabled = f.dataset.kind !== now; });
  }
  $$('[name=kind]', form).forEach(r => r.addEventListener('change', kind));
  kind();

  async function drawPlaces() {
    const box = $('#report-places', form), data = await loadOffices();
    const office = data && places.length ? officeFor(places[0].id, data.offices) : null;
    const others = data && places.some(p => officeFor(p.id, data.offices) !== office);
    const known = [...new Set(places.flatMap(p => p.here ?? []))];
    box.innerHTML = `${places.length ? `<ul class="list">${places.map((p, i) => `<li><span><strong>Działka ${esc(p.parcel)}</strong><small>obręb ${esc(p.region)}, gmina ${esc(p.commune)}</small></span>
        <button class="link" type="button" data-drop="${i}" aria-label="Usuń działkę ${esc(p.parcel)}">Usuń</button></li>`).join('')}</ul>`
      : '<p class="muted">Wskaż działkę, na której leży znalezisko. Z niej wynika właściwy urząd.</p>'}
      <button class="btn" type="button" id="report-pick">${places.length ? 'Dodaj kolejną działkę' : 'Wskaż działkę na mapie'}</button>
      ${known.length ? `<div class="note">To miejsce jest już w rejestrze: ${known.map(esc).join(', ')}. Zgłoszenie ma sens, jeśli widać coś, czego wpis nie obejmuje.</div>` : ''}
      ${office ? `<p>Adresat: <strong>${esc(office.name)}</strong></p>` : ''}
      ${others ? '<div class="note">Działki podlegają różnym urzędom. Adres dotyczy pierwszej z nich.</div>' : ''}`;
    $('#report-pick', box).addEventListener('click', () => { dialog.close(); pick(); });
    $$('[data-drop]', box).forEach(b => b.addEventListener('click', () => { places.splice(+b.dataset.drop, 1); drawPlaces(); changed(); }));
  }
  function drawShots(busy = false) {
    const box = $('#report-shots', form), now = views();
    box.innerHTML = `${shots.length ? `<ul class="shots">${shots.map((s, i) => `<li><a href="${s.url}" target="_blank" rel="noopener"><img src="${s.url}" alt="${esc(s.title)}"></a>
        <div class="row"><small>${esc(s.title)}</small><button class="link" type="button" data-drop="${i}" aria-label="Usuń zdjęcie: ${esc(s.title)}">Usuń</button></div></li>`).join('')}</ul>` : ''}
      <div class="chooser">${busy ? '<button class="btn" type="button" disabled>Zapisuję…</button>'
        : now.map((v, i) => `<button class="btn" type="button" data-view="${i}" ${shots.length >= MAX_SHOTS ? 'disabled' : ''}>${v.label}</button>`).join('')}</div>
      <p class="muted">Zapisuje to, co masz teraz pod tym oknem, z podziałką. Aby dodać inne ujęcie, model 3D albo przekrój, zamknij okno, ustaw widok i otwórz zgłoszenie ponownie. Wypełnione pola nie znikną. Własne zdjęcia dołącz wprost do wiadomości.</p>`;
    $$('[data-view]', box).forEach(b => b.addEventListener('click', () => addShot(now[b.dataset.view].make)));
    $$('[data-drop]', box).forEach(b => b.addEventListener('click', () => {
      URL.revokeObjectURL(shots.splice(+b.dataset.drop, 1)[0].url);
      drawShots();
      changed();
    }));
  }
  let shooting = false;
  async function addShot(make = views()[0].make) {
    if (shooting || shots.length >= MAX_SHOTS) return;
    shooting = true;
    drawShots(true);
    try {
      const { blob, title: name, space, kind } = await make();
      shots.push({ blob, title: name, kind: kind ?? (space ? '3D' : 'mapa'), url: URL.createObjectURL(blob) });
    } catch (e) { toast(e.message || 'Nie udało się zapisać widoku. Spróbuj ponownie.', dialog); }
    shooting = false;
    drawShots();
    changed();
  }
  const fileName = i => `zgloszenie_${i + 1}_${shots[i].kind}.jpg`;

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const data = await loadOffices(), fail = message => { error.textContent = message; error.hidden = false; error.scrollIntoView({ block: 'nearest' }); };
    error.hidden = true;
    if (!places.length) { fail('Wskaż działkę na mapie. Bez niej nie wiadomo, który urząd jest właściwy.'); return; }
    const office = data && officeFor(places[0].id, data.offices);
    if (!office) { fail('Nie udało się wczytać adresów urzędów. Spróbuj ponownie za chwilę.'); return; }
    text = letter({ now: '', about: '', phone: '', ...Object.fromEntries(new FormData(form)) }, places, shots);
    const total = shots.reduce((n, s) => n + s.blob.size, 0) / 1e6;
    ready.innerHTML = `<button class="link" type="button" id="report-edit">Wróć do formularza</button>
      <h3>Adres</h3><div class="row"><code>${esc(office.email)}</code><button class="link" type="button" data-copy="to">Kopiuj</button></div>
      <p class="muted">${esc(office.name)}. Adres z wykazu Ministerstwa Kultury, stan na ${day(data.date)}. <a href="${esc(office.page)}" target="_blank" rel="noopener">Sprawdź w wykazie</a></p>
      <h3>Temat</h3><div class="row"><span>${esc(text.subject)}</span><button class="link" type="button" data-copy="subject">Kopiuj</button></div>
      <h3><label for="report-body">Treść</label></h3><textarea id="report-body" rows="14"></textarea>
      <h3>Załączniki</h3>${shots.length ? `<p class="muted">${shots.map((_, i) => fileName(i)).join(', ')} (razem ${total.toLocaleString('pl-PL', { maximumFractionDigits: 1 })} MB)</p>
        <button class="btn" type="button" id="report-save">Pobierz zdjęcia</button>` : '<p class="muted">Bez zdjęć. Możesz wrócić do formularza i dodać mapę, model 3D albo przekrój.</p>'}
      <button class="btn primary" type="button" id="report-mail">Skopiuj treść i otwórz pocztę</button>
      <p class="muted">Otworzy się nowa wiadomość z adresem i tematem. Wklej treść${shots.length ? ', dołącz pobrane zdjęcia' : ''} i wyślij.</p>`;
    const body = $('#report-body', ready);
    body.value = text.body;
    const values = { to: () => office.email, subject: () => text.subject };
    $$('[data-copy]', ready).forEach(b => b.addEventListener('click', () => copy(values[b.dataset.copy](), 'Skopiowano.')));
    $('#report-edit', ready).addEventListener('click', () => show(false));
    $('#report-save', ready)?.addEventListener('click', async () => {
      for (const [i, s] of shots.entries()) {
        const a = document.createElement('a');
        a.href = s.url;
        a.download = fileName(i);
        a.click();
        await new Promise(done => setTimeout(done, 400));      // przeglądarki gubią pobrania uruchomione naraz
      }
    });
    // treść idzie przez schowek: długi tekst z polskimi znakami nie mieści się w odnośniku mailto
    $('#report-mail', ready).addEventListener('click', async () => {
      if (await copy(body.value, 'Skopiowano treść. Wklej ją do wiadomości.')) location.href = `mailto:${office.email}?subject=${encodeURIComponent(text.subject)}`;
    });
    show(true);
  });
  function show(done) {
    form.hidden = done;
    ready.hidden = !done;
    dialog.scrollTop = 0;
  }
  $('#report-close', dialog).addEventListener('click', () => dialog.close());

  return {
    get open() { return dialog.open; },
    get started() { return places.length + shots.length > 0; },
    show() {
      form.elements.date.max = new Date().toLocaleDateString('sv');
      show(false);
      drawPlaces();
      drawShots(shooting);
      if (!dialog.open) dialog.showModal();
      dialog.scrollTop = 0;
    },
    has: id => places.some(p => p.id === id),
    /** Pierwszą działkę uzupełnia od razu zrzut mapy z jej obrysem. */
    addPlace(p) {
      if (!places.some(x => x.id === p.id)) places.push(p);
      this.show();
      if (!shots.length) addShot();
      changed();
    },
    addShot,
  };
}
