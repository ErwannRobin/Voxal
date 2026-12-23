// The avatar studio: a dialog where one makes an avatar of one's own, in both
// documents (index.html and settings.html). Every control writes one field of a
// recipe (recipe.js); the head on the left is drawn from it by the same renderer
// as in a call, and follows the pointer, or your face once your camera is on.
// The options' pictures are made by scripts/avatar-thumbs.mjs --studio.
//
// FaceAvatar.openStudio() loads this file; it owns what is stored and worn.
import { STYLES, HAIR_STYLES, BEARDS, GLASSES, EXTRAS, TOPS } from './recipe.js';
import { encodeRecipe, decodeRecipe, randomRecipe, recipeFromTraits, whole, READY } from './make.js';

const SKINS = ['#fbe0d0', '#f3c8a8', '#e8b08a', '#c98f66', '#a56b47', '#8a5638', '#5f3a26'];
const HAIRS = ['#17131a', '#3a241b', '#7a4526', '#b8652f', '#e2b45c', '#efece6', '#8f8a88', '#f08fae', '#8d6be0', '#3f7fe0'];
const EYES = ['#5a3a22', '#8a7a3a', '#3f9f6f', '#4f8fd0', '#6a7a94', '#e8a02f', '#7a5be0'];
const LIPS = ['#d8807c', '#c0605c', '#a8544c', '#cf2f45', '#8a4a3e', '#e07c9c'];
const CLOTHES = ['#f3f0ea', '#20242f', '#4d6fd0', '#1fa08a', '#6f9a5c', '#e0a030', '#ef6a2c', '#d8436a', '#8f7bea'];
const BACKS = ['#ffffff', '#ffc2d8', '#ffc88f', '#ffd23f', '#a9d8f0', '#5aa8f0', '#c8a8f0', '#9fc4a0', '#5a6478'];
const FACE_WAIT_MS = 25000;

const el = (tag, cls, ...kids) => { const e = document.createElement(tag); if (cls) e.className = cls; e.append(...kids); return e; };
const button = (cls, text, fn) => { const b = el('button', cls, text); b.type = 'button'; b.addEventListener('click', fn); return b; };

// The tabs and what is in each. A function: the words follow the language.
// [kind, field, words, list]
function sheet(FaceAvatar) {
  const colour = (field, text, list) => ({ kind: 'colour', field, text, list }), slide = (field, text, when) => ({ kind: 'slide', field, text, when });
  const tiles = (field, text, name, list) => ({ kind: 'tiles', field, text, name, list });
  const cut = (r) => r.hairStyle !== 'none', drawn = (r) => r.style !== 'natural' && r.style !== 'film';
  return [
    [tr('js.studio_tab_style', 'Style'), [
      { kind: 'styles', field: 'style', text: tr('js.studio_tab_style', 'Style'), name: (s) => FaceAvatar.styleName(s) },
      colour('back', tr('js.studio_background', 'Background'), BACKS)]],
    [tr('js.studio_tab_face', 'Face'), [
      colour('skin', tr('js.studio_skin', 'Skin'), SKINS),
      slide('face', tr('js.studio_face_width', 'Width')), slide('jaw', tr('js.studio_jaw', 'Jaw')), slide('chin', tr('js.studio_chin', 'Chin')), slide('cheeks', tr('js.studio_cheeks', 'Cheeks')),
      slide('nose', tr('js.studio_nose', 'Nose')), slide('age', tr('js.studio_age', 'Age'), drawn), slide('mouth', tr('js.studio_mouth', 'Mouth')), slide('lipsFull', tr('js.studio_lips', 'Lips')),
      colour('lips', tr('js.studio_lips_colour', 'Lip colour'), LIPS),
      { kind: 'marks', field: 'marks', text: tr('js.studio_details', 'Details'), names: [['blush', tr('js.studio_blush', 'Blush')], ['freckles', tr('js.studio_freckles', 'Freckles')], ['mole', tr('js.studio_mole', 'Beauty spot')], ['scar', tr('js.studio_scar', 'Scar')], ['makeup', tr('js.studio_makeup', 'Make-up')], ['stars', tr('js.studio_stars', 'Stars'), drawn]] }]],
    [tr('js.studio_tab_eyes', 'Eyes'), [
      colour('eyes', tr('js.studio_eye_colour', 'Eye colour'), EYES),
      slide('eyeSize', tr('js.studio_eye_size', 'Size'), drawn), slide('eyeTilt', tr('js.studio_eye_tilt', 'Slant')), slide('eyeGap', tr('js.studio_eye_gap', 'Distance')), slide('lash', tr('js.studio_lashes', 'Lashes'), drawn),
      colour('brow', tr('js.studio_brow_colour', 'Eyebrow colour'), HAIRS), slide('browSize', tr('js.studio_brows', 'Eyebrows')), slide('browTilt', tr('js.studio_brow_tilt', 'Eyebrow slant'))]],
    [tr('js.studio_tab_hair', 'Hair'), [
      tiles('hairStyle', tr('js.studio_haircut', 'Haircut'), (n) => tr('js.studio_haircut_n', 'Haircut {n}', { n }), HAIR_STYLES),
      colour('hair', tr('js.studio_hair_colour', 'Hair colour'), HAIRS), colour('tips', tr('js.studio_tips_colour', 'Colour of the tips'), HAIRS),
      slide('tipsMix', tr('js.studio_tips', 'Coloured tips'), cut), slide('length', tr('js.studio_length', 'Length'), cut), slide('volume', tr('js.studio_volume', 'Volume'), cut), slide('curl', tr('js.studio_curl', 'Curls'), cut), slide('fringe', tr('js.studio_fringe', 'Fringe'), cut)]],
    [tr('js.studio_tab_extras', 'Extras'), [
      tiles('beard', tr('js.studio_beard', 'Beard'), (n) => tr('js.studio_beard_n', 'Beard {n}', { n }), BEARDS),
      tiles('glasses', tr('js.studio_glasses', 'Glasses'), (n) => tr('js.studio_glasses_n', 'Glasses {n}', { n }), GLASSES),
      tiles('extra', tr('js.studio_accessory', 'Accessory'), (n) => tr('js.studio_accessory_n', 'Accessory {n}', { n }), EXTRAS),
      colour('frame', tr('js.studio_accessory_colour', 'Colour of glasses and accessory'), CLOTHES)]],
    [tr('js.studio_tab_outfit', 'Outfit'), [
      tiles('top', tr('js.studio_tab_outfit', 'Outfit'), (n) => tr('js.studio_outfit_n', 'Outfit {n}', { n }), TOPS),
      colour('wear', tr('js.studio_main_colour', 'Main colour'), CLOTHES), colour('wear2', tr('js.studio_second_colour', 'Second colour'), CLOTHES),
      slide('neck', tr('js.studio_neck', 'Neck')), slide('shoulders', tr('js.studio_shoulders', 'Shoulders'))]],
  ];
}

const same = (a, b) => (Array.isArray(a) ? a.join() === b.join() : typeof a === 'number' ? Math.abs(a - b) < 0.003 : String(a).toLowerCase() === String(b).toLowerCase());

// opts: { worn: the avatar worn now, camera(): see FaceAvatar.openStudio(), onSave(), onClose() } → { close(), recipe(), set(fields) }
export function openStudio(FaceAvatar, opts = {}) {
  let r = decodeRecipe(FaceAvatar.readRecipe()) || (READY[opts.worn] ? whole(READY[opts.worn]) : randomRecipe('anime'));
  const back = document.activeElement, dialog = el('dialog', 'avatar-studio'), words = sheet(FaceAvatar);
  dialog.setAttribute('aria-label', tr('js.avatar_studio', 'Avatar studio'));

  // --- The head ---
  const view = FaceAvatar.createRenderer({ seed: 'studio', style: 'custom', width: 640, height: 480 });
  view.canvas.className = 'avatar-studio-head';
  view.canvas.setAttribute('role', 'img');
  view.canvas.setAttribute('aria-label', tr('js.avatar_custom', 'My own avatar'));
  let making = false, again = false, closed = false;
  // Making a head is work: one at a time, and only the latest wish after it.
  async function remake() {
    if (making) { again = true; return; }
    making = true;
    do {
      again = false;
      view.setTraits(encodeRecipe(r));
      await view.ready3d();
      await new Promise((done) => setTimeout(done, 30));
    } while (again && !closed);
    making = false;
  }

  // It looks at the pointer, breathes and blinks; with a camera on, it is you.
  const look = { x: 0, y: 0, X: 0, Y: 0 }, names = FaceAvatar.BLENDSHAPES, started = performance.now();
  let seq = 0, facedAt = -1e9, blinkAt = 1200, smileUntil = started + 1800;
  function idle() {
    const now = performance.now(), t = now - started;
    if (now - facedAt < 600) return;
    dialog.classList.remove('is-live');
    look.X += (look.x - look.X) * 0.12; look.Y += (look.y - look.Y) * 0.12;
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
  dialog.addEventListener('pointermove', (e) => {
    const b = view.canvas.getBoundingClientRect();
    look.x = Math.max(-1, Math.min(1, (e.clientX - b.left - b.width / 2) / (innerWidth * 0.5)));
    look.y = Math.max(-1, Math.min(1, (e.clientY - b.top - b.height / 2) / (innerHeight * 0.6)));
  });

  // --- The controls ---
  const syncs = [];
  const sync = () => syncs.forEach((fn) => fn());
  function set(fields) { r = whole(Object.assign({}, r, fields)); sync(); remake(); }
  const line = (c, ...kids) => {
    const box = el('div', 'avatar-studio-field avatar-studio-' + c.kind, ...kids);
    if (c.when) syncs.push(() => box.classList.toggle('hidden', !c.when(r)));
    return box;
  };
  // A row of buttons of which one is on.
  function choices(c, list, make) {
    const group = el('div', 'avatar-studio-row');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', c.text);
    const all = list.map((v, i) => { const b = make(v, i); group.append(b); return b; });
    syncs.push(() => all.forEach((b, i) => { const on = same(r[c.field], list[i]); b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }));
    return group;
  }
  const label = (text) => el('span', 'avatar-studio-label', text);
  const KINDS = {
    colour(c) {
      const row = choices(c, c.list, (v) => { const b = button('avatar-swatch', '', () => set({ [c.field]: v })); b.style.background = v; b.setAttribute('aria-label', c.text + ' ' + v); return b; });
      const own = el('input', 'avatar-swatch avatar-swatch-own');
      own.type = 'color';
      own.title = tr('js.studio_other_colour', 'Another colour');
      own.setAttribute('aria-label', c.text + ': ' + own.title);
      own.addEventListener('input', () => set({ [c.field]: own.value }));
      row.append(own);
      syncs.push(() => { own.value = r[c.field]; own.classList.toggle('is-active', !c.list.some((v) => same(r[c.field], v))); });
      return line(c, label(c.text), row);
    },
    slide(c) {
      const input = el('input');
      input.type = 'range'; input.min = 0; input.max = 100;
      input.addEventListener('input', () => set({ [c.field]: input.value / 100 }));
      syncs.push(() => { input.value = Math.round(r[c.field] * 100); });
      const wrap = el('label', '', label(c.text), input);
      return line(c, wrap);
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
    styles(c) {
      return line(c, choices(c, STYLES, (v) => {
        const b = button('avatar-style-card', '', () => set({ style: v }));
        const pic = el('span', 'avatar-style-pic');
        pic.style.backgroundImage = `url("${new URL('../assets/avatar/thumbs/' + (v === 'natural' ? 'face3' : v === 'film' ? 'film3' : v + '1') + '.jpg', import.meta.url).href}")`;
        b.append(pic, el('span', '', c.name(v)));
        return b;
      }));
    },
    marks(c) {
      const row = el('div', 'avatar-studio-row');
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', c.text);
      c.names.forEach(([v, text, when]) => {
        const b = button('avatar-pill', text, () => set({ marks: r.marks.includes(v) ? r.marks.filter((m) => m !== v) : r.marks.concat(v) }));
        syncs.push(() => { const on = r.marks.includes(v); b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); b.classList.toggle('hidden', !!when && !when(r)); });
        row.append(b);
      });
      return line(c, label(c.text), row);
    },
  };

  const tabs = el('div', 'avatar-studio-tabs'), panels = el('div', 'avatar-studio-panels');
  tabs.setAttribute('role', 'tablist');
  const pairs = words.map(([text, controls], i) => {
    const tab = button('avatar-studio-tab', text, () => show(i)), panel = el('div', 'avatar-studio-panel', ...controls.map((c) => KINDS[c.kind](c)));
    tab.setAttribute('role', 'tab'); tab.id = 'avatar-studio-tab-' + i;
    panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-labelledby', tab.id);
    tabs.append(tab); panels.append(panel);
    return [tab, panel];
  });
  function show(i) {
    pairs.forEach(([tab, panel], k) => { tab.setAttribute('aria-selected', k === i ? 'true' : 'false'); tab.tabIndex = k === i ? 0 : -1; panel.hidden = k !== i; });
    panels.scrollTop = 0;
  }
  tabs.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key], i = pairs.findIndex(([tab]) => tab === document.activeElement);
    if (!step || i < 0) return;
    e.preventDefault();
    const to = (i + step + pairs.length) % pairs.length;
    show(to); pairs[to][0].focus();
  });

  // --- From your own face ---
  const says = el('p', 'avatar-studio-says');
  says.setAttribute('role', 'status');
  let unmeasure = null, camera = null, waiting = 0;
  function letGo() {
    clearTimeout(waiting);
    if (unmeasure) { unmeasure(); unmeasure = null; }
    if (camera) { camera.tracker.stop(); if (camera.own) camera.stream.getTracks().forEach((t) => t.stop()); camera = null; }
  }
  async function fromFace() {
    if (unmeasure) return;
    const live = !FaceAvatar.tracking() && opts.camera ? opts.camera() : null;
    if (live === false) { says.textContent = tr('js.studio_busy', 'Your call is using your camera. Open the studio from the call to start from your face.'); return; }
    says.textContent = tr('js.studio_look', 'Look at the camera…');
    const failed = () => { letGo(); says.textContent = tr('js.studio_no_face', 'Your face could not be measured. Check your camera and the light.'); };
    let done = false;
    unmeasure = FaceAvatar.measure((traits) => {
      done = true;
      const { style, back, top, extra, marks } = r;
      r = whole(Object.assign(recipeFromTraits(traits, style), { back, top, extra, marks }));
      smileUntil = performance.now() + 1500;
      says.textContent = tr('js.studio_measured', 'This is you. Now make it your own.');
      sync(); remake();
      // One look is a guess, the next are better: a few more, then it is yours to change.
      clearTimeout(waiting);
      waiting = setTimeout(() => { if (unmeasure) { unmeasure(); unmeasure = null; } }, 4000);
    });
    if (done) return;
    waiting = setTimeout(failed, FACE_WAIT_MS);
    if (FaceAvatar.tracking()) return;    // your face is followed on this page already
    try {
      const stream = live || await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
      if (closed || !unmeasure) { if (!live) stream.getTracks().forEach((t) => t.stop()); return; }
      camera = { stream, own: !live, tracker: FaceAvatar.startTracker(stream, () => {}) };
      await camera.tracker.ready;
    } catch { if (!closed && !done) failed(); }
  }

  // --- The dialog ---
  const surprise = button('btn btn-secondary btn-sm', '🎲 ' + tr('js.studio_surprise', 'Surprise me'), () => { r = randomRecipe(r.style); smileUntil = performance.now() + 1200; sync(); remake(); });
  const face = button('btn btn-secondary btn-sm', '📷 ' + tr('js.studio_from_face', 'Start from my face'), fromFace);
  const save = button('btn btn-primary btn-sm', tr('js.studio_save', 'Save and wear'), keep);
  const cancel = button('btn btn-ghost btn-sm', tr('js.studio_cancel', 'Cancel'), close);
  const stage = el('div', 'avatar-studio-stage', view.canvas, says, el('div', 'avatar-studio-start', surprise, face), el('p', 'settings-hint', tr('js.studio_privacy', 'Your face is measured on this device. Your picture is not sent or stored.')));
  dialog.append(stage, el('div', 'avatar-studio-side', tabs, panels, el('div', 'avatar-studio-actions', cancel, save)));

  async function keep() {
    while (making) await new Promise((done) => setTimeout(done, 30));
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const g = c.getContext('2d'), side = view.canvas.height * 0.8;
    g.imageSmoothingQuality = 'high';
    g.drawImage(view.canvas, (view.canvas.width - side) / 2, view.canvas.height * 0.055, side, side, 0, 0, 128, 128);
    if (!FaceAvatar.saveRecipe(encodeRecipe(r), c.toDataURL('image/jpeg', 0.86))) return;
    close();
    if (opts.onSave) opts.onSave();
  }
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(ticker);
    unwatch(); letGo();
    view.destroy();
    if (dialog.open && dialog.close) dialog.close();
    dialog.remove();
    if (back && back.isConnected && back.focus) back.focus();
    if (opts.onClose) opts.onClose();
  }
  dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  // The room's own keys (talk, hands-free, camera) and its "click elsewhere"
  // stay out of it.
  for (const type of ['keydown', 'keyup', 'click']) dialog.addEventListener(type, (e) => e.stopPropagation());

  document.body.append(dialog);
  if (dialog.showModal) dialog.showModal(); else dialog.setAttribute('open', '');
  show(0); sync(); remake();
  return { close, set, recipe: () => r, ready: () => view.ready3d(), dialog };
}
