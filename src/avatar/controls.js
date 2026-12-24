// What the avatar studio (studio.js) and the set-up of "looks like me" (setup.js) are
// both built of: their buttons, the controls that each write one field, and the head
// that lives while nobody's face moves it.

export const HAIRS = ['#17131a', '#3a241b', '#7a4526', '#b8652f', '#e2b45c', '#efece6', '#8f8a88', '#f08fae', '#8d6be0', '#3f7fe0'];

export const el = (tag, cls, ...kids) => { const e = document.createElement(tag); if (cls) e.className = cls; e.append(...kids); return e; };
export const button = (cls, text, fn) => { const b = el('button', cls, text); b.type = 'button'; b.addEventListener('click', fn); return b; };

// The words of a haircut's own controls. A function: they follow the language.
export const hairWords = () => ({
  hairStyle: tr('js.studio_haircut', 'Haircut'), nth: (n) => tr('js.studio_haircut_n', 'Haircut {n}', { n }),
  hair: tr('js.studio_hair_colour', 'Hair colour'), tips: tr('js.studio_tips_colour', 'Colour of the tips'), tipsMix: tr('js.studio_tips', 'Coloured tips'),
  length: tr('js.studio_length', 'Length'), volume: tr('js.studio_volume', 'Volume'), curl: tr('js.studio_curl', 'Curls'), fringe: tr('js.studio_fringe', 'Fringe'),
});

const same = (a, b) => (Array.isArray(a) ? a.join() === b.join() : typeof a === 'number' ? Math.abs(a - b) < 0.003 : String(a).toLowerCase() === String(b).toLowerCase());

// value(): the object whose fields they show, set(fields): some of them changed.
// A control c is { kind, field, text, when(value): is it shown }, and by kind:
//   colour: list: '#rrggbb' or null, a colour that is not named here: own() shows it, ownText says it
//   slide: 0-1
//   tiles: list, name(1, 2, ...): their pictures are assets/avatar/studio/<field>.jpg
// → { make(c), line(c, ...kids), choices(c, list, make(v, i)), label(text), onSync(fn), sync() }
export function createControls({ value, set }) {
  const syncs = [], onSync = (fn) => syncs.push(fn);
  const line = (c, ...kids) => {
    const box = el('div', 'avatar-studio-field avatar-studio-' + c.kind, ...kids);
    if (c.when) onSync(() => box.classList.toggle('hidden', !c.when(value())));
    return box;
  };
  // A row of buttons of which one is on.
  function choices(c, list, make) {
    const group = el('div', 'avatar-studio-row');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', c.text);
    const all = list.map((v, i) => { const b = make(v, i); group.append(b); return b; });
    onSync(() => all.forEach((b, i) => { const on = same(value()[c.field], list[i]); b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }));
    return group;
  }
  const label = (text) => el('span', 'avatar-studio-label', text);
  const KINDS = {
    colour(c) {
      const row = choices(c, c.list, (v) => {
        const b = button('avatar-swatch', '', () => set({ [c.field]: v }));
        if (v) b.style.background = v; else onSync(() => { b.style.background = c.own(); });
        b.setAttribute('aria-label', c.text + ' ' + (v || c.ownText));
        if (!v) { b.title = c.ownText; b.classList.add('avatar-swatch-mine'); }
        return b;
      });
      const other = el('input', 'avatar-swatch avatar-swatch-own');
      other.type = 'color';
      other.title = tr('js.studio_other_colour', 'Another colour');
      other.setAttribute('aria-label', c.text + ': ' + other.title);
      other.addEventListener('input', () => set({ [c.field]: other.value }));
      row.append(other);
      onSync(() => { const v = value()[c.field]; other.value = v || c.own(); other.classList.toggle('is-active', !c.list.some((x) => same(v, x))); });
      return line(c, label(c.text), row);
    },
    slide(c) {
      const input = el('input');
      input.type = 'range'; input.min = 0; input.max = 100;
      input.addEventListener('input', () => set({ [c.field]: input.value / 100 }));
      onSync(() => { input.value = Math.round(value()[c.field] * 100); });
      return line(c, el('label', '', label(c.text), input));
    },
    tiles(c) {
      const picture = new URL('../assets/avatar/studio/' + c.field + '.jpg', import.meta.url).href;
      return line(c, label(c.text), choices(c, c.list, (v, i) => {
        const b = button('avatar-tile', '', () => set({ [c.field]: v }));
        b.style.backgroundImage = `url("${picture}")`;
        b.style.backgroundSize = `${c.list.length * 100}% 100%`;
        b.style.backgroundPosition = `${i / (c.list.length - 1) * 100}% 0`;
        b.title = c.name(i + 1);
        b.setAttribute('aria-label', b.title);
        return b;
      }));
    },
  };
  return { make: (c) => KINDS[c.kind](c), line, choices, label, onSync, sync: () => syncs.forEach((fn) => fn()) };
}

// A head that looks at the pointer, breathes and blinks; while a camera of this page
// follows a face, it is that face, and the dialog has the class is-live. mirror: the head
// is shown as in a mirror. → { smile(for how many ms), stop() }
export function puppet(FaceAvatar, view, dialog, { mirror = false } = {}) {
  const look = { x: 0, y: 0, X: 0, Y: 0 }, names = FaceAvatar.BLENDSHAPES, started = performance.now(), side = mirror ? -1 : 1;
  let seq = 0, facedAt = -1e9, blinkAt = 1200, smileUntil = started + 1800;
  function idle() {
    const now = performance.now(), t = now - started;
    if (now - facedAt < 600) return;
    dialog.classList.remove('is-live');
    look.X += (look.x * side - look.X) * 0.12; look.Y += (look.y - look.Y) * 0.12;
    if (t > blinkAt + 160) blinkAt = t + 1800 + 2600 * Math.random();
    const blink = Math.max(0, 1 - Math.abs(t - blinkAt - 80) / 80), glad = now < smileUntil ? 0.75 : 0.28;
    const yaw = look.X * 0.5 + 0.05 * Math.sin(t / 1900), pitch = look.Y * 0.28 + 0.02 * Math.sin(t / 1300), roll = 0.03 * Math.sin(t / 2300);
    const [a, b, c, d, e, f] = [Math.cos(pitch / 2), Math.sin(pitch / 2), Math.cos(yaw / 2), Math.sin(yaw / 2), Math.cos(roll / 2), Math.sin(roll / 2)];
    const shape = { eyeBlinkLeft: blink, eyeBlinkRight: blink, mouthSmileLeft: glad, mouthSmileRight: glad, browInnerUp: now < smileUntil ? 0.35 : 0.05, eyeLookOutLeft: Math.max(0, look.X * 0.5), eyeLookInRight: Math.max(0, look.X * 0.5), eyeLookInLeft: Math.max(0, -look.X * 0.5), eyeLookOutRight: Math.max(0, -look.X * 0.5),
      eyeLookDownLeft: Math.max(0, look.Y * 0.4), eyeLookDownRight: Math.max(0, look.Y * 0.4), eyeLookUpLeft: Math.max(0, -look.Y * 0.4), eyeLookUpRight: Math.max(0, -look.Y * 0.4) };
    view.push({ seq: seq = (seq + 1) & 0xffff, present: true, t: [0, 0.25 * Math.sin(t / 1700), -50], shapes: names.map((n) => shape[n] || 0), q: [b * c * e + a * d * f, a * d * e - b * c * f, a * c * f - b * d * e, a * c * e + b * d * f] });
  }
  const ticker = setInterval(idle, 45);
  const unwatch = FaceAvatar.watch((frame) => {
    if (!frame.present) return;
    facedAt = performance.now();
    dialog.classList.add('is-live');
    view.push({ seq: seq = (seq + 1) & 0xffff, present: true, shapes: frame.shapes, q: frame.q, t: frame.t, hands: [] });
  });
  const follow = (e) => {
    const b = view.canvas.getBoundingClientRect();
    look.x = Math.max(-1, Math.min(1, (e.clientX - b.left - b.width / 2) / (innerWidth * 0.5)));
    look.y = Math.max(-1, Math.min(1, (e.clientY - b.top - b.height / 2) / (innerHeight * 0.6)));
  };
  dialog.addEventListener('pointermove', follow);
  return {
    smile(ms) { smileUntil = performance.now() + ms; },
    stop() { clearInterval(ticker); unwatch(); dialog.removeEventListener('pointermove', follow); dialog.classList.remove('is-live'); },
  };
}

// Making a head is work: one at a time, and only the latest wish after it. make():
// a promise. → { ask(), busy() }
export function oneByOne(make) {
  let making = false, again = false, over = false;
  return {
    async ask() {
      if (making) { again = true; return; }
      making = true;
      do {
        again = false;
        await make();
        await new Promise((done) => setTimeout(done, 30));
      } while (again && !over);
      making = false;
    },
    busy: () => making,
    stop() { over = true; },
  };
}
