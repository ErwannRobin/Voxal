// What an avatar looks like, as numbers: the description that the avatar studio
// (studio.js) edits, that a saved avatar is stored as, and that travels to the
// others in the `p` field of `avatar-frame` when the avatar worn is `custom`.
// One byte per field, so that anything another device sends decodes to
// something that can be drawn.
//
// NAMES ARE PLACES IN A LIST: a list below only ever grows at its end, and so
// does FIELDS. What an older build does not know, it draws as the first of the
// list.
import { HAIR_STYLES } from './hair.js';

export const STYLES = ['natural', 'film', 'anime', 'manga', 'comic', 'paint', 'sketch'];
export const BEARDS = ['none', 'stubble', 'moustache', 'goatee', 'short', 'full'];
export const GLASSES = ['none', 'round', 'square', 'half', 'big', 'shades'];
export const EXTRAS = ['none', 'headset', 'catears', 'bow', 'flowers', 'horns', 'halo', 'headband'];
export const TOPS = ['tee', 'vneck', 'hoodie', 'shirt', 'suit', 'turtleneck', 'sailor', 'kimono', 'jacket'];
export const MARKS = ['blush', 'freckles', 'mole', 'scar', 'stars', 'makeup'];     // bits
export { HAIR_STYLES };

const LISTS = { style: STYLES, hairStyle: HAIR_STYLES, beard: BEARDS, glasses: GLASSES, extra: EXTRAS, top: TOPS };
const COLOURS = ['skin', 'hair', 'tips', 'brow', 'eyes', 'lips', 'wear', 'wear2', 'frame', 'back'];
// 0 to 1, 0.5 the usual.
const SLIDERS = ['face', 'jaw', 'chin', 'cheeks', 'nose', 'age', 'eyeSize', 'eyeTilt', 'eyeGap', 'lash', 'browSize', 'browTilt', 'mouth', 'lipsFull', 'neck', 'shoulders', 'length', 'volume', 'curl', 'fringe', 'tipsMix'];

export const BASE = {
  style: 'anime', skin: '#f6d3bd', hair: '#5a3a2c', tips: '#5a3a2c', brow: '#4a2f24', eyes: '#5a83b8', lips: '#d8807c', wear: '#4d6fd0', wear2: '#f3f0ea', frame: '#2b2b33', back: '#6d8be0',
  face: 0.5, jaw: 0.3, chin: 0.5, cheeks: 0.4, nose: 0.3, age: 0.3, eyeSize: 0.5, eyeTilt: 0.5, eyeGap: 0.5, lash: 0.5, browSize: 0.45, browTilt: 0.5, mouth: 0.5, lipsFull: 0.3, neck: 0.4, shoulders: 0.4, length: 0.5, volume: 0.5, curl: 0, fringe: 0, tipsMix: 0,
  hairStyle: 'messy', beard: 'none', glasses: 'none', extra: 'none', top: 'tee', marks: [], seed: 1,
};

const rgb = (hex) => { const n = parseInt(String(hex).slice(1), 16) || 0; return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
const hex = (r, g, b) => '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);

// Whatever is given, a whole recipe that can be drawn.
export function whole(r) {
  const o = Object.assign({}, BASE, r);
  for (const k of Object.keys(LISTS)) if (!LISTS[k].includes(o[k])) o[k] = LISTS[k][0];
  for (const k of COLOURS) if (!/^#[0-9a-f]{6}$/i.test(o[k])) o[k] = BASE[k];
  for (const k of SLIDERS) o[k] = Number.isFinite(+o[k]) ? Math.min(1, Math.max(0, +o[k])) : BASE[k];
  o.marks = Array.isArray(o.marks) ? MARKS.filter((m) => o.marks.includes(m)) : [];
  o.seed = (o.seed >>> 0) % 65536 || 1;
  return o;
}

const VERSION = 2;    // 1 is traits.js, which travels in the same field
export const RECIPE_BYTES = 1 + 6 + 10 * 3 + 21 + 1 + 2;

export function encodeRecipe(recipe) {
  const r = whole(recipe), b = [VERSION];
  for (const k of Object.keys(LISTS)) b.push(LISTS[k].indexOf(r[k]));
  for (const k of COLOURS) b.push(...rgb(r[k]));
  for (const k of SLIDERS) b.push(Math.round(r[k] * 255));
  b.push(MARKS.reduce((n, m, i) => n | (r.marks.includes(m) ? 1 << i : 0), 0), r.seed & 255, r.seed >> 8);
  return btoa(String.fromCharCode(...b));
}

// null: not a recipe. Longer is a newer build's: what follows is not read.
export function decodeRecipe(text) {
  if (typeof text !== 'string' || text.length > 256) return null;
  let raw;
  try { raw = atob(text); } catch { return null; }
  if (raw.length < RECIPE_BYTES || raw.charCodeAt(0) !== VERSION) return null;
  const r = {};
  let i = 1;
  const next = () => raw.charCodeAt(i++);
  for (const k of Object.keys(LISTS)) r[k] = LISTS[k][next()] || LISTS[k][0];
  for (const k of COLOURS) r[k] = hex(next(), next(), next());
  for (const k of SLIDERS) r[k] = next() / 255;
  const bits = next();
  r.marks = MARKS.filter((m, j) => bits >> j & 1);
  r.seed = next() | next() << 8;
  return whole(r);
}

// Somebody nobody has seen before, in `style` (none: any of them). Not evenly at
// random: skins, hair and clothes are picked from sets that go together.
const SKINS = ['#fbe0d0', '#f6d3bd', '#f0bd97', '#e8b08a', '#d39a72', '#b8794f', '#8a5638', '#6a4028'];
const HAIRS = ['#17131a', '#2b1d18', '#4a2c1e', '#7a4526', '#a4532c', '#c98a3c', '#e9c56a', '#8f8a88', '#efece6'];
const BRIGHT = ['#f08fae', '#8d6be0', '#3f7fe0', '#3fb6a8', '#e0455a', '#f28a2e', '#9fd0ff'];
const EYES = ['#5a3a22', '#7a4a28', '#8a7a3a', '#3f9f6f', '#4f8fd0', '#6a7a94', '#e8a02f', '#7a5be0'];
const SCENES = [['#4d6fd0', '#ffb35c'], ['#e0a030', '#7fc8e8'], ['#c25a4a', '#a9d8f0'], ['#20242f', '#ff8f6a'], ['#8f7bea', '#ffc2d8'], ['#1fa08a', '#ffd23f'], ['#f3f0ea', '#8fb0f0'], ['#d8436a', '#b8e0c8'], ['#35507a', '#ffc88f']];
export function randomRecipe(style, random = Math.random) {
  const pick = (list) => list[Math.floor(random() * list.length)], some = (p) => random() < p, near = (v, d) => v + (random() * 2 - 1) * d;
  const r = { style: STYLES.includes(style) ? style : pick(STYLES), skin: pick(SKINS), seed: 1 + Math.floor(random() * 60000) };
  const real = r.style === 'natural' || r.style === 'film';
  r.hair = some(real ? 0.08 : 0.35) ? pick(BRIGHT) : pick(HAIRS);
  r.tips = some(0.35) ? (some(0.5) ? pick(BRIGHT) : pick(HAIRS)) : r.hair;
  r.tipsMix = r.tips === r.hair ? 0 : near(0.45, 0.2);
  r.brow = hex(...rgb(r.hair).map((v) => Math.round(v * 0.72)));
  r.eyes = pick(EYES);
  [r.wear, r.back] = pick(SCENES);
  r.wear2 = some(0.6) ? '#f3f0ea' : pick(SCENES)[0];
  r.frame = pick(['#2b2b33', '#8a5a34', '#d8283a', '#e8dcc4']);
  r.hairStyle = pick(HAIR_STYLES.filter((h) => h !== 'none' || some(0.4)));
  r.top = pick(TOPS);
  for (const k of ['face', 'chin', 'eyeSize', 'eyeTilt', 'eyeGap', 'browTilt', 'mouth', 'length', 'volume']) r[k] = near(0.5, 0.32);
  r.jaw = near(0.35, 0.3); r.nose = near(0.4, 0.3); r.cheeks = near(0.45, 0.3); r.age = near(0.45, 0.4); r.lash = random(); r.browSize = near(0.45, 0.3); r.lipsFull = near(0.4, 0.3);
  r.neck = near(0.45, 0.3); r.shoulders = near(0.45, 0.35); r.curl = some(0.4) ? random() : 0; r.fringe = some(0.35) ? near(0.6, 0.3) : 0;
  r.beard = some(0.25) ? pick(BEARDS.slice(1)) : 'none';
  r.glasses = some(0.3) ? pick(GLASSES.slice(1)) : 'none';
  r.extra = some(0.3) ? pick(EXTRAS.slice(1)) : 'none';
  r.marks = MARKS.filter((m) => some(m === 'blush' ? 0.3 : 0.1));
  r.lips = hex(...rgb(r.skin).map((v, i) => Math.round(v * [0.88, 0.58, 0.60][i])));
  return whole(r);
}
