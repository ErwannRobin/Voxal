// The avatar studio: a dialog where one makes an avatar of one's own, in both
// documents (index.html and settings.html). Every control writes one field of a
// recipe (recipe.js); the head on the left is drawn from it by the same renderer
// as in a call, and follows the pointer, or your face once your camera is on.
// The options' pictures are made by scripts/avatar-thumbs.mjs --studio.
//
// FaceAvatar.openStudio() loads this file; it owns what is stored and worn.
import { STYLES, HAIR_STYLES, BEARDS, GLASSES, EXTRAS, TOPS } from './recipe.js';
import { el, button, HAIRS, hairWords, createControls, puppet, oneByOne } from './controls.js';
import { encodeRecipe, decodeRecipe, randomRecipe, recipeFromTraits, whole, READY } from './make.js';

const SKINS = ['#fbe0d0', '#f3c8a8', '#e8b08a', '#c98f66', '#a56b47', '#8a5638', '#5f3a26'];
const EYES = ['#5a3a22', '#8a7a3a', '#3f9f6f', '#4f8fd0', '#6a7a94', '#e8a02f', '#7a5be0'];
const LIPS = ['#d8807c', '#c0605c', '#a8544c', '#cf2f45', '#8a4a3e', '#e07c9c'];
const CLOTHES = ['#f3f0ea', '#20242f', '#4d6fd0', '#1fa08a', '#6f9a5c', '#e0a030', '#ef6a2c', '#d8436a', '#8f7bea'];
const BACKS = ['#ffffff', '#ffc2d8', '#ffc88f', '#ffd23f', '#a9d8f0', '#5aa8f0', '#c8a8f0', '#9fc4a0', '#5a6478'];
const FACE_WAIT_MS = 25000;

// The tabs and what is in each. A function: the words follow the language.
// [kind, field, words, list]
function sheet(FaceAvatar) {
  const colour = (field, text, list) => ({ kind: 'colour', field, text, list }), slide = (field, text, when) => ({ kind: 'slide', field, text, when });
  const tiles = (field, text, name, list) => ({ kind: 'tiles', field, text, name, list });
  const hair = hairWords(), cut = (r) => r.hairStyle !== 'none', drawn = (r) => r.style !== 'natural' && r.style !== 'film';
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
      tiles('hairStyle', hair.hairStyle, hair.nth, HAIR_STYLES), colour('hair', hair.hair, HAIRS), colour('tips', hair.tips, HAIRS),
      ...['tipsMix', 'length', 'volume', 'curl', 'fringe'].map((k) => slide(k, hair[k], cut))]],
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
  let closed = false;
  const maker = oneByOne(() => { view.setTraits(encodeRecipe(r)); return view.ready3d(); }), remake = maker.ask;
  // With a camera on, it is you.
  const doll = puppet(FaceAvatar, view, dialog);

  // --- The controls ---
  const { make, line, choices, label, onSync, sync } = createControls({ value: () => r, set });
  function set(fields) { r = whole(Object.assign({}, r, fields)); sync(); remake(); }
  const KINDS = {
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
        onSync(() => { const on = r.marks.includes(v); b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); b.classList.toggle('hidden', !!when && !when(r)); });
        row.append(b);
      });
      return line(c, label(c.text), row);
    },
  };

  const tabs = el('div', 'avatar-studio-tabs'), panels = el('div', 'avatar-studio-panels');
  tabs.setAttribute('role', 'tablist');
  const pairs = words.map(([text, controls], i) => {
    const tab = button('avatar-studio-tab', text, () => show(i)), panel = el('div', 'avatar-studio-panel', ...controls.map((c) => (KINDS[c.kind] || make)(c)));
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
    if (FaceAvatar.readCamera() === 'voice') { says.textContent = tr('js.avatar_voice_no_camera', '“No camera, use my voice” is on, so your camera stays off. Switch it off first.'); return; }
    const live = !FaceAvatar.tracking() && opts.camera ? opts.camera() : null;
    if (live === false) { says.textContent = tr('js.studio_busy', 'Your call is using your camera. Open the studio from the call to start from your face.'); return; }
    says.textContent = tr('js.studio_look', 'Look at the camera…');
    const failed = () => { letGo(); says.textContent = tr('js.studio_no_face', 'Your face could not be measured. Check your camera and the light.'); };
    let done = false;
    unmeasure = FaceAvatar.measure((traits) => {
      done = true;
      const { style, back, top, extra, marks } = r;
      r = whole(Object.assign(recipeFromTraits(traits, style), { back, top, extra, marks }));
      doll.smile(1500);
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
  const surprise = button('btn btn-secondary btn-sm', '🎲 ' + tr('js.studio_surprise', 'Surprise me'), () => { r = randomRecipe(r.style); doll.smile(1200); sync(); remake(); });
  const face = button('btn btn-secondary btn-sm', '📷 ' + tr('js.studio_from_face', 'Start from my face'), fromFace);
  // "No camera, use my voice" never opens it.
  face.classList.toggle('hidden', FaceAvatar.readCamera() === 'voice');
  const save = button('btn btn-primary btn-sm', tr('js.studio_save', 'Save and wear'), keep);
  const cancel = button('btn btn-ghost btn-sm', tr('js.studio_cancel', 'Cancel'), close);
  const stage = el('div', 'avatar-studio-stage', view.canvas, says, el('div', 'avatar-studio-start', surprise, face), el('p', 'settings-hint', tr('js.studio_privacy', 'Your face is measured on this device. Your picture is not sent or stored.')));
  dialog.append(stage, el('div', 'avatar-studio-side', tabs, panels, el('div', 'avatar-studio-actions', cancel, save)));

  async function keep() {
    while (maker.busy()) await new Promise((done) => setTimeout(done, 30));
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
    maker.stop(); doll.stop(); letGo();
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
