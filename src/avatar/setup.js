// The guided set-up of "looks like me": a dialog that has the person turn their head,
// says what is wrong while they do (too far, too dark), makes their 3D picture and lets
// them choose their hair (their own as the pictures have it, or a ready-made haircut) and
// the style it is worn in, each shown with their own face. In both
// documents, like the studio. What it makes is kept on this device by
// FaceAvatar.saveMe() and saveCut(); FaceAvatar.openSetup() loads this file.
// docs/avatar-lookalike.md
import { createTraitCapture, encodeTraits } from './traits-capture.js';
import { createPhotoCapture, AIMS, SHUT, yawOf, pitchOf } from './photo-capture.js';
import { createLike, drawPhoto, openPhoto, decodeTraits, PHOTO_STYLES, closestCut, wholeCut, encodeCut, decodeCut } from './make.js';
import { HAIR_STYLES } from './hair.js';
import { el, button, HAIRS, hairWords, createControls, puppet, oneByOne } from './controls.js';

const STEPS = ['front', 'left', 'right', 'up', 'down', 'top'];
const PAUSE_MS = 700;                    // after a picture, to read that it is taken
const PATIENT_MS = 3500, EASIER_MS = 7000;   // then less and less is asked
const SKIP_MS = 6000;                    // then a step may be left out
const DARK = 62;                         // the face's light, of 255
const NEAR = 0.24;                       // the face's height, of the picture's
const TRAITS_MS = 20000;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const asks = {
  front: () => tr('js.setup_front', 'Look straight at the camera'),
  left: () => tr('js.setup_left', 'Turn your head slowly to your left'),
  right: () => tr('js.setup_right', 'Turn your head slowly to your right'),
  up: () => tr('js.setup_up', 'Lift your chin'),
  down: () => tr('js.setup_down', 'Lower your chin'),
  top: () => tr('js.setup_top', 'Now show the top of your head: bow slowly until you hear a sound'),
};
const tips = {
  face: () => tr('js.setup_no_face', 'I cannot see your face'),
  far: () => tr('js.setup_closer', 'Come closer'),
  cut: () => tr('js.setup_back', 'Move back a little: all your hair must be in the picture'),
  dark: () => tr('js.setup_dark', 'Your face needs more light'),
  mouth: () => tr('js.setup_relax', 'Relax: mouth closed, eyes open'),
  still: () => tr('js.setup_still', 'Hold still'),
  more: () => tr('js.setup_more', 'A little more'),
  less: () => tr('js.setup_less', 'A little less'),
};

// What to tell somebody who is asked for `name`, or '' when all is well.
// s: { face, height: of the face, top: where the hair would end, both in shares of the
// picture's height, light, yaw, pitch, moved, open: the mouth, shut: the eyes }
export function tipFor(name, s, at) {
  // It looks at the floor: there is nobody to read more than what was asked before.
  if (name === 'top') return s.face && s.height < NEAR && AIMS.top.of(s.yaw, s.pitch, at) < 0.3 ? 'far' : '';
  if (!s.face) return 'face';
  if (s.height < NEAR) return 'far';
  if (name === 'front' && s.top < 0) return 'cut';
  if (s.light < DARK) return 'dark';
  if (name === 'front') { if (Math.hypot(s.yaw, s.pitch) > 0.2) return ''; }
  else {
    const by = AIMS[name], k = by.of(s.yaw, s.pitch, at);
    if (!by.max(s.yaw, s.pitch) && k > 1) return 'less';
    if (k < 1) return k > 0.35 ? 'more' : '';
  }
  if (s.open > (name === 'front' ? SHUT : 0.12) || s.shut > 0.5) return 'mouth';
  return s.moved > 0.012 ? 'still' : '';
}

const ARC = { up: 'M 45 32 A 96 96 0 0 1 155 32', right: 'M 168 45 A 96 96 0 0 1 168 155', down: 'M 155 168 A 96 96 0 0 1 45 168', top: 'M 160.5 176 A 105.6 105.6 0 0 1 39.5 176', left: 'M 32 155 A 96 96 0 0 1 32 45' };
function ring() {
  const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'), arcs = {};
  svg.setAttribute('viewBox', '0 0 200 200'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('class', 'avatar-setup-ring');
  for (const name of Object.keys(ARC)) for (const kind of ['track', 'fill']) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', ARC[name]); p.setAttribute('pathLength', '1'); p.setAttribute('class', 'avatar-setup-' + kind);
    svg.append(p);
    if (kind === 'fill') arcs[name] = p;
  }
  // From the arc's middle to both sides.
  const fill = (name, k) => { if (arcs[name]) { arcs[name].style.strokeDasharray = `${k} 2`; arcs[name].style.strokeDashoffset = (k - 1) / 2; arcs[name].style.opacity = k > 0.02 ? 1 : 0; } };
  return { svg, fill, reset: () => Object.keys(arcs).forEach((n) => { fill(n, 0); arcs[n].classList.remove('is-done'); }), done: (n) => { fill(n, 1); if (arcs[n]) arcs[n].classList.add('is-done'); } };
}

// A short soft note: somebody who looks up or away cannot read.
function chime() {
  let ctx = null;
  return {
    play(last) {
      try {
        ctx = ctx || new (window.AudioContext || window.webkitAudioContext)();
        const o = ctx.createOscillator(), g = ctx.createGain(), t = ctx.currentTime;
        o.frequency.value = last ? 880 : 660;
        g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.06, t + 0.015); g.gain.exponentialRampToValueAtTime(0.0005, t + 0.22);
        o.connect(g).connect(ctx.destination); o.start(t); o.stop(t + 0.24);
      } catch { /* silent */ }
    },
    close() { if (ctx) ctx.close().catch(() => {}); ctx = null; },
  };
}

// opts: { worn, camera(): see FaceAvatar.openStudio(), hair: only their hair, for the
// pictures there are, onSave(the avatar's id), onClose() }
// → { close(), dialog, phase(), result() }
export function openSetup(FaceAvatar, opts = {}) {
  const back = document.activeElement, dialog = el('dialog', 'avatar-setup'), sound = chime();
  const title = el('h2', 'avatar-setup-title', tr('js.setup_title', 'An avatar made from you')), body = el('div', 'avatar-setup-body');
  title.id = 'avatar-setup-title';
  dialog.setAttribute('aria-labelledby', title.id);
  dialog.append(title, body);
  let closed = false, phase = '', camera = null, starting = 0;
  const show = (name, ...kids) => { phase = name; dialog.dataset.phase = name; body.replaceChildren(...kids); };
  const cancel = () => button('btn btn-ghost btn-sm', tr('js.studio_cancel', 'Cancel'), close);
  const actions = (...kids) => el('div', 'avatar-setup-actions', ...kids);

  // --- Before ---
  function intro(problem) {
    letGo();
    const list = el('ul', 'avatar-setup-tips', ...[
      tr('js.setup_tip_light', 'Light on your face, not behind you.'),
      tr('js.setup_tip_hair', 'Sit far enough for all your hair to be in the picture.'),
      tr('js.setup_tip_glasses', 'Alone in the picture, and better without glasses.'),
    ].map((t) => el('li', '', t)));
    const go = button('btn btn-primary', tr('js.setup_start', 'Start'), start);
    const says = el('p', 'avatar-setup-problem', problem || '');
    says.setAttribute('role', 'status');
    show('intro', el('p', 'avatar-setup-lead', tr('js.setup_intro', 'Turn your head in front of your camera, then choose a style: realistic, manga, comic and more.')), list, says,
      el('p', 'settings-hint', tr('js.setup_privacy', 'Your camera’s pictures stay on this device. The 3D picture made from them is kept here until you delete it. In a call, people receive it in the style you choose.')),
      actions(cancel(), button('btn btn-secondary btn-sm', tr('js.setup_later', 'Skip: learn my face during calls'), () => { close(); if (opts.onSave) opts.onSave('me'); }), go));
    go.focus();
  }

  // --- The pictures ---
  let step = 0, stepAt = 0, at = [0, 0], hold = 0, looks = null, shot = null, traits = null, master = null, seen = null, before = null, gauge = null, gaugeAt = 0, light = 255, waiting = 0, skipped = new Set();
  let ui = null;

  function mirror(stream) {
    const video = el('video', 'avatar-setup-video'), r = ring(), arrow = el('span', 'avatar-setup-arrow'), ask = el('p', 'avatar-setup-ask'), tip = el('p', 'avatar-setup-tip'), dots = el('div', 'avatar-setup-dots', ...STEPS.map(() => el('i')));
    video.muted = true; video.playsInline = true; video.setAttribute('playsinline', ''); video.srcObject = stream;
    video.play().catch(() => {});
    arrow.setAttribute('aria-hidden', 'true'); dots.setAttribute('aria-hidden', 'true');
    ask.setAttribute('role', 'status'); tip.setAttribute('role', 'status');
    const skip = button('btn btn-secondary btn-sm hidden', tr('js.setup_skip', 'Skip this one'), () => { skipped.add(STEPS[step]); next(); });
    ui = { video, r, arrow, ask, tip, dots, skip, frame: el('div', 'avatar-setup-mirror', video, r.svg, arrow) };
    show('capture', ui.frame, ask, tip, dots, actions(cancel(), skip));
  }

  function begin() {
    step = 0; at = [0, 0]; skipped = new Set(); hold = 0; stepAt = performance.now();
    ui.r.reset();
    word();
  }
  function word() {
    const name = STEPS[step], making = step >= STEPS.length;
    ui.frame.dataset.aim = making ? '' : name;
    ui.frame.classList.toggle('is-making', making);
    ui.ask.textContent = making ? tr('js.setup_making', 'Making your avatar… keep looking at the camera') : asks[name]();
    ui.skip.classList.add('hidden');
    Array.from(ui.dots.children).forEach((d, i) => { d.className = i < step ? (skipped.has(STEPS[i]) ? 'is-skipped' : 'is-done') : i === step ? 'is-now' : ''; });
    if (making) ui.tip.textContent = '';
  }
  function next() {
    step++; hold = 0; stepAt = performance.now();
    word();
    if (step < STEPS.length) return;
    shot.finish();
    clearTimeout(waiting);
    waiting = setTimeout(() => { if (phase === 'capture') unfit(); }, TRAITS_MS * 2);
    ready();
  }
  function unfit() {
    if (phase !== 'capture') return;
    clearTimeout(waiting);
    if (shot) shot.restart();
    begin();
    ui.tip.textContent = tr('js.setup_unfit', 'These pictures did not work. Let’s try again.');
    hold = performance.now() + 2500; stepAt = hold;
  }
  // One picture is taken: a moment to see it, then the next.
  function taken(name, where) {
    if (phase !== 'capture' || name !== STEPS[step] || performance.now() < hold) return;
    if (name === 'front') at = where;
    ui.r.done(name);
    ui.tip.textContent = tr('js.setup_good', 'Good!');
    ui.frame.classList.remove('is-taken'); void ui.frame.offsetWidth; ui.frame.classList.add('is-taken');
    sound.play(step === STEPS.length - 1);
    hold = performance.now() + PAUSE_MS;
    setTimeout(() => { if (!closed && phase === 'capture' && STEPS[step] === name) next(); }, PAUSE_MS);
  }
  const late = () => clamp((performance.now() - stepAt - PATIENT_MS) / EASIER_MS, 0, 1);

  // What the tracker asks for, once it runs: see startTracker()'s opts.guide.
  function guide({ segment, names, glr }) {
    looks = createTraitCapture({ segment, onTraits: (t) => { traits = encodeTraits(t); ready(); } });
    shot = createPhotoCapture({
      segment, names, glr, glasses: () => (traits ? decodeTraits(traits).glasses[0] > 0.5 : null),
      aim: () => (phase === 'capture' && step < STEPS.length && performance.now() >= hold ? { name: STEPS[step], at, late: late() } : null),
      onView: (name, where) => taken(name, where),
      onUnfit: unfit,
      onPhoto: (bytes) => { master = { id: FaceAvatar.photoId(bytes), bytes }; ready(true); },
    });
    if (opts.onGuide) opts.onGuide({ looks, shot });
    return {
      feed(picture, lm, w, h, q, shapes, shape) {
        if (closed || !ui) return;
        look(picture, lm, w, h, q, shape);
        if (phase !== 'capture') return;
        looks.feed(picture, lm, w, h, q, shape);
        shot.feed(picture, lm, w, h, q, shapes, shape);
        if (shot.info().state === 'failed') intro(tr('js.setup_failed', 'This device could not make the pictures. You can still skip, and wear a simpler avatar of you.'));
      },
      stop() { if (looks) looks.stop(); if (shot) shot.stop(); looks = shot = null; },
    };
  }

  // Where the head is, for the ring and the words.
  function look(picture, lm, w, h, q, shape) {
    const now = performance.now();
    if (!lm) { seen = { face: false }; before = null; tell(now); return; }
    const y0 = lm[10].y, height = Math.hypot((lm[10].x - lm[152].x) * w / h, lm[10].y - lm[152].y);
    let moved = 0;
    if (before) for (const i of [10, 152, 1]) moved += Math.hypot((lm[i].x - before[i].x) * w / h, lm[i].y - before[i].y) / 3 / Math.max(0.05, height);
    before = lm;
    if (now - gaugeAt > 400) {
      gaugeAt = now;
      gauge = gauge || Object.assign(document.createElement('canvas'), { width: 12, height: 12 });
      const g = gauge.getContext('2d', { willReadFrequently: true }), x0 = lm[234].x * w, x1 = lm[454].x * w;
      g.drawImage(picture, Math.min(x0, x1), y0 * h, Math.max(4, Math.abs(x1 - x0)), Math.max(4, (lm[152].y - y0) * h), 0, 0, 12, 12);
      const px = g.getImageData(0, 0, 12, 12).data;
      light = 0;
      for (let i = 0; i < px.length; i += 4) light += (0.3 * px[i] + 0.59 * px[i + 1] + 0.11 * px[i + 2]) / 144;
    }
    seen = { face: true, height, top: y0 - 0.30 * height, light, yaw: yawOf(q), pitch: pitchOf(q), moved, open: shape('jawOpen'), shut: Math.max(shape('eyeBlinkLeft'), shape('eyeBlinkRight')) };
    tell(now);
  }
  let said = '', saidAt = 0;
  function tell(now) {
    if (phase !== 'capture' || step >= STEPS.length || now < hold) return;
    const name = STEPS[step];
    if (name !== 'front' && (seen.face || name !== 'top')) ui.r.fill(name, seen.face ? clamp(AIMS[name].of(seen.yaw, seen.pitch, at), 0, 1) : 0);
    ui.skip.classList.toggle('hidden', name === 'front' || now - stepAt < SKIP_MS);
    const tip = tipFor(name, seen, at);
    // Words that flicker are not read.
    if (tip !== said && now - saidAt < 600) return;
    if (tip !== said) { said = tip; saidAt = now; }
    ui.tip.textContent = tip ? tips[tip]() : '';
  }

  async function start() {
    if (FaceAvatar.readCamera && FaceAvatar.readCamera() === 'voice') { intro(tr('js.avatar_voice_no_camera', '“No camera, use my voice” is on, so your camera stays off. Switch it off first.')); return; }
    const live = opts.camera ? opts.camera() : null, mine = ++starting;
    if (live === false) { intro(tr('js.setup_busy', 'Your call is using your camera. Take your pictures from the call’s own window.')); return; }
    show('loading', el('p', 'avatar-setup-lead', tr('js.setup_loading', 'Starting your camera…')), actions(cancel()));
    traits = master = null;
    let stream = live;
    try {
      if (!stream) stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      if (closed || mine !== starting) { if (!live) stream.getTracks().forEach((t) => t.stop()); return; }
      camera = { stream, own: !live, tracker: null };
      camera.tracker = FaceAvatar.startTracker(stream, () => {}, { guide });
      await camera.tracker.ready;
      if (closed || mine !== starting) return;
      mirror(stream);
      begin();
    } catch (e) {
      console.warn('[Avatar] set-up:', e && e.message ? e.message : e);
      if (!closed && mine === starting) intro(tr('js.setup_no_camera', 'Your camera could not be used. Check that the browser may use it and that no other app has it.'));
    }
  }
  function letGo() {
    clearTimeout(waiting);
    if (!camera) return;
    const c = camera;
    camera = null;
    if (c.tracker) c.tracker.stop();
    if (c.own) c.stream.getTracks().forEach((t) => t.stop());
  }

  // --- The hair, then the style ---
  let result = null;
  function ready(another) {
    if (closed || !traits || !master || (phase === 'capture' && step < STEPS.length)) return;
    if (phase === 'capture') { clearTimeout(waiting); result = choice(); }
    // Better points came later: the same pictures, painted again.
    else if (another && result) result.redo();
  }

  function choice() {
    const worn = FaceAvatar.avatarById(opts.worn), text = traits, seen = decodeTraits(text), names = FaceAvatar.BLENDSHAPES, near = closestCut(seen);
    // cut: a haircut (haircut.js), null: their own hair, as the pictures have it.
    let chosen = worn.own ? worn.like : 'natural', cut = decodeCut(FaceAvatar.readCut()), round = 0, done = false;
    const cutText = () => (cut ? encodeCut(cut) : '');
    const view = FaceAvatar.createRenderer({ seed: 'setup', style: FaceAvatar.likeId(chosen), width: 640, height: 480 });
    view.canvas.className = 'avatar-setup-head';
    view.canvas.setAttribute('role', 'img');
    view.canvas.setAttribute('aria-label', tr('js.avatar_me', 'Looks like me'));
    const doll = puppet(FaceAvatar, view, dialog, { mirror: true });
    const stage = el('div', 'avatar-setup-stage', view.canvas, el('p', 'settings-hint', opts.hair ? '' : tr('js.setup_move', 'It moves like you. Try it!')));

    // The photo in a style: { id, bytes }, or null for the one that wears none.
    const drawings = new Map();
    function drawn(style) {
      if (!PHOTO_STYLES.includes(style)) return Promise.resolve(null);
      if (!drawings.has(style)) {
        const bytes = style === 'natural' ? Promise.resolve(master.bytes) : drawPhoto(master, style, seen.glasses[0] > 0.5);
        drawings.set(style, bytes.then((b) => ({ id: FaceAvatar.photoId(b), bytes: b }), () => { drawings.delete(style); return null; }));
      }
      return drawings.get(style);
    }
    const maker = oneByOne(async () => {
      const photo = await drawn(chosen);
      if (done) return;
      view.setPhoto(photo);
      view.setStyle(FaceAvatar.likeId(chosen));
      view.setTraits(text, cutText());
      await view.ready3d();
    }), wear = maker.ask;

    // Small pictures of them, one after the other: each is a head to be made.
    // list(): [{ style, cut, pic: canvas, b: its button }]
    const still = { shapes: names.map((n) => (/^mouthSmile/.test(n) ? 0.35 : 0)), q: [0, 0.09, 0, 0.996], t: [0, 0, -50], hands: [], room: 0, tongueSide: 0, time: 1000 };
    still.shape = (n) => still.shapes[names.indexOf(n)] || 0;
    async function fill(list) {
      const mine = ++round, off = () => done || mine !== round;
      for (const { style, cut: hair, pic, b } of list) {
        let head = null;
        try {
          const photo = await drawn(style);
          if (off()) return;
          head = await createLike(seen, style, { shapeNames: names, photo: photo && await openPhoto(photo.bytes), light: true, cut: hair });
          if (off()) return;
          const S = pic.width, W = Math.round(S * 4 / 3), all = Object.assign(document.createElement('canvas'), { width: W, height: S }), g = all.getContext('2d');
          if (head.behind) g.drawImage(head.behind(W, S), 0, 0, W, S);
          head.draw(g, W, S, still);
          pic.getContext('2d').drawImage(all, (W - S) / 2, 0, S, S, 0, 0, S, S);
          b.classList.remove('is-waiting');
        } catch (e) { console.warn('[Avatar] picture', style, e && e.message ? e.message : e); } finally { if (head) head.dispose(); }
        await new Promise((go) => setTimeout(go, 16));
      }
    }
    const card = (name, fn) => {
      const pic = el('canvas', 'avatar-setup-pic'), b = button('avatar-style-card avatar-setup-card is-waiting', '', fn);
      pic.width = pic.height = 176;
      b.append(pic, el('span', '', name));
      return { b, pic };
    };

    // --- Hair ---
    const words = hairWords(), mine = '#' + seen.hair.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
    const shape = (c) => ['hairStyle', 'length', 'volume', 'curl', 'fringe'].map((k) => c[k]).join(), isNear = () => !!cut && shape(cut) === shape(near), usual = { length: 0.5, volume: 0.5, curl: near.curl, fringe: 0 };
    function change(next) { cut = next && wholeCut(next); controls.sync(); wear(); }
    const controls = createControls({
      value: () => cut || near,
      set(fields) {
        const now = cut || near, next = Object.assign({}, now, fields);
        if ('hairStyle' in fields) {
          // How it falls is theirs; how long and full it is goes with the haircut it is on,
          // until they say it themselves.
          if (!cut || isNear() || shape(cut) === shape({ ...usual, hairStyle: cut.hairStyle })) Object.assign(next, fields.hairStyle === near.hairStyle ? near : usual, { hair: now.hair, tips: now.tips, tipsMix: now.tipsMix }, fields);
        }
        if (fields.tips) next.tipsMix = now.tipsMix || 0.5;
        if (fields.tips === null) next.tipsMix = 0;
        change(next);
      },
    });
    const locks = () => !!cut && !['none', 'buzz'].includes(cut.hairStyle);
    const own = card(tr('js.setup_hair_mine', 'My own hair'), () => change(null)), close1 = card(tr('js.setup_hair_near', 'Closest haircut'), () => change(Object.assign({}, near, cut && { hair: cut.hair, tips: cut.tips, tipsMix: cut.tipsMix })));
    const two = el('div', 'avatar-setup-two', own.b, close1.b);
    controls.onSync(() => [[own.b, !cut], [close1.b, isNear()]].forEach(([b, on]) => { b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }));
    const tiles = controls.make({ kind: 'tiles', field: 'hairStyle', text: words.hairStyle, name: words.nth, list: HAIR_STYLES });
    // Their own hair is none of the haircuts.
    controls.onSync(() => { if (!cut) tiles.querySelectorAll('.is-active').forEach((b) => { b.classList.remove('is-active'); b.setAttribute('aria-pressed', 'false'); }); });
    const slide = (field, when = locks) => controls.make({ kind: 'slide', field, text: words[field], when });
    const hairPage = el('div', 'avatar-setup-hair', two, tiles,
      controls.make({ kind: 'colour', field: 'hair', text: words.hair, list: [null, ...HAIRS], own: () => mine, ownText: tr('js.setup_hair_my_colour', 'My own colour'), when: () => !!cut && cut.hairStyle !== 'none' }),
      controls.make({ kind: 'colour', field: 'tips', text: words.tips, list: [null, ...HAIRS], own: () => (cut && cut.hair) || mine, ownText: tr('js.setup_hair_same', 'Like the hair'), when: locks }),
      slide('tipsMix', () => locks() && !!cut.tips), slide('length', () => !!cut && cut.hairStyle !== 'none'), slide('volume'), slide('curl'), slide('fringe'));

    // --- Style ---
    const grid = el('div', 'avatar-setup-styles');
    grid.setAttribute('role', 'radiogroup');
    grid.setAttribute('aria-label', tr('js.setup_choose', 'Choose your style'));
    const cards = FaceAvatar.LIKE_STYLES.map((style) => {
      const c = card(FaceAvatar.styleName(style), () => choose(style));
      c.b.setAttribute('role', 'radio'); c.b.dataset.style = style;
      grid.append(c.b);
      return Object.assign(c, { style });
    });
    grid.addEventListener('keydown', (e) => {
      const go = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key], i = cards.findIndex((c) => c.style === chosen);
      if (!go) return;
      e.preventDefault();
      const to = cards[(i + go + cards.length) % cards.length];
      choose(to.style); to.b.focus();
    });
    function choose(style) {
      chosen = style;
      cards.forEach(({ style: s, b }) => { const on = s === style; b.classList.toggle('is-active', on); b.setAttribute('aria-checked', on ? 'true' : 'false'); b.tabIndex = on ? 0 : -1; });
      wear();
    }

    // --- The pages ---
    async function keep(use) {
      use.disabled = true;
      if (!opts.hair) await FaceAvatar.saveMe({ photo: master.bytes, traits: text });
      FaceAvatar.saveCut(cutText());
      if (closed) return;
      const id = FaceAvatar.likeId(chosen);
      close();
      if (opts.onSave && !opts.hair) opts.onSave(id);
    }
    const page = (name, says, side, ...kids) => {
      show(name, el('div', 'avatar-setup-choice', stage, el('div', 'avatar-setup-side', el('p', 'avatar-setup-ask', says), side)), actions(cancel(), ...kids));
      dialog.scrollTop = 0;
      const on = side.querySelector('.is-active');
      if (on) on.focus({ preventScroll: true });
    };
    // The pictures of the page that is open, those that are not there yet.
    const waiting = ({ b }) => b.classList.contains('is-waiting'), stale = (list) => list.forEach(({ b }) => b.classList.add('is-waiting'));
    const pictures = () => fill((phase === 'hair' ? [{ ...own, style: chosen, cut: null }, { ...close1, style: chosen, cut: near }] : cards.map((c) => ({ ...c, cut }))).filter(waiting));
    let dressed = '', styled = chosen;    // the hair the styles were last pictured with, and the style the hair was
    function hair() {
      const next = opts.hair ? button('btn btn-primary btn-sm', tr('js.setup_hair_save', 'Save'), () => keep(next)) : button('btn btn-primary btn-sm', tr('js.setup_next', 'Next: the style'), style);
      page('hair', tr('js.setup_hair', 'Choose your hair'), hairPage, ...(opts.hair ? [] : [button('btn btn-secondary btn-sm', tr('js.setup_again', 'Take the pictures again'), () => { result.end(); start(); })]), next);
      if (styled !== chosen) stale([own, close1]);
      styled = chosen;
      pictures();
    }
    function style() {
      const use = button('btn btn-primary btn-sm', tr('js.setup_use', 'Use this avatar'), () => keep(use));
      page('styles', tr('js.setup_choose', 'Choose your style'), grid, button('btn btn-secondary btn-sm', tr('js.setup_hair_back', 'Back to the hair'), hair), use);
      if (dressed !== cutText()) stale(cards);
      dressed = cutText();
      pictures();
    }
    ui = null;
    controls.sync(); choose(chosen); hair();
    return {
      view, chosen: () => chosen, cut: () => cut,
      redo() { drawings.clear(); wear(); stale([own, close1, ...cards]); pictures(); },
      end() { done = true; round++; maker.stop(); doll.stop(); view.destroy(); result = null; letGo(); },
    };
  }

  // --- The dialog ---
  function close() {
    if (closed) return;
    closed = true;
    if (result) result.end();
    letGo(); sound.close();
    if (dialog.open && dialog.close) dialog.close();
    dialog.remove();
    if (back && back.isConnected && back.focus) back.focus();
    if (opts.onClose) opts.onClose();
  }
  dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  // As in the studio: the room's own keys and its "click elsewhere" stay out of it.
  for (const type of ['keydown', 'keyup', 'click']) dialog.addEventListener(type, (e) => e.stopPropagation());
  document.body.append(dialog);
  if (dialog.showModal) dialog.showModal(); else dialog.setAttribute('open', '');
  // Only the hair: of the pictures there are.
  if (opts.hair) {
    title.textContent = tr('js.avatar_hair_open', 'Change my hair');
    show('loading', el('p', 'avatar-setup-lead', tr('js.avatar_loading', 'Loading your avatar…')), actions(cancel()));
    FaceAvatar.readMe().then((me) => {
      if (closed) return;
      if (!me) { opts.hair = false; title.textContent = tr('js.setup_title', 'An avatar made from you'); intro(); return; }
      master = me.photo; traits = me.traits; result = choice();
    });
  } else intro();
  return { close, dialog, phase: () => phase, result: () => result, step: () => STEPS[step] || '' };
}
