// The haircut somebody chose for the avatar that looks like them, in place of the
// hair of their pictures: one of the made avatars' (hair.js), its colours and its
// sliders. Chosen in the set-up (setup.js), kept in FaceAvatar.CUT_KEY and sent as `c`
// beside the traits; whoever draws them puts it on (putOn()). docs/avatar-lookalike.md
//
// HAIR_STYLES only grows at its end: a style an older build does not know is none
// there, and the hair of the pictures stays.
import { HAIR_STYLES } from './hair.js';
import { recipeFromTraits } from './likeness.js';

const VERSION = 1, SLIDERS = ['length', 'volume', 'curl', 'fringe', 'tipsMix'], USUAL = { length: 0.5, volume: 0.5, curl: 0, fringe: 0, tipsMix: 0 };
const BYTES = 3 + 6 + SLIDERS.length;
export const CUT_CHARS = Math.ceil(BYTES / 3) * 4;

const isColour = (v) => /^#[0-9a-f]{6}$/i.test(v);
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const hex = (...c) => '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');

// Whatever is given, a whole one: { hairStyle, hair: '#rrggbb' or null: the colour of
// their own, tips: the same or null: like the hair, and the sliders, 0-1 }
export function wholeCut(c) {
  const o = { hairStyle: HAIR_STYLES.includes(c && c.hairStyle) ? c.hairStyle : HAIR_STYLES[0] };
  for (const k of ['hair', 'tips']) o[k] = c && isColour(c[k]) ? String(c[k]).toLowerCase() : null;
  for (const k of SLIDERS) o[k] = c && Number.isFinite(+c[k]) && c[k] !== null ? Math.min(1, Math.max(0, +c[k])) : USUAL[k];
  return o;
}

export function encodeCut(cut) {
  const c = wholeCut(cut);
  return btoa(String.fromCharCode(VERSION, HAIR_STYLES.indexOf(c.hairStyle), (c.hair ? 1 : 0) | (c.tips ? 2 : 0), ...rgb(c.hair || '#000000'), ...rgb(c.tips || '#000000'), ...SLIDERS.map((k) => Math.round(c[k] * 255))));
}

// Untrusted input: null for anything that is not exactly one.
export function decodeCut(text) {
  if (typeof text !== 'string' || text.length !== CUT_CHARS) return null;
  let b;
  try { b = Array.from(atob(text), (c) => c.charCodeAt(0)); } catch { return null; }
  if (b.length !== BYTES || b[0] !== VERSION || !HAIR_STYLES[b[1]]) return null;
  const c = { hairStyle: HAIR_STYLES[b[1]], hair: b[2] & 1 ? hex(b[3], b[4], b[5]) : null, tips: b[2] & 2 ? hex(b[6], b[7], b[8]) : null };
  SLIDERS.forEach((k, i) => { c[k] = b[9 + i] / 255; });
  return c;
}

// A recipe (recipe.js) with that haircut on.
export function putOn(r, cut) {
  if (!cut) return r;
  const { hair, tips, ...rest } = cut, colour = hair || r.hair;
  return Object.assign({}, r, rest, { hair: colour, tips: tips || colour });
}

// The one that comes closest to somebody's own hair (traits.js), in its colour.
export function closestCut(traits) {
  const r = recipeFromTraits(traits, 'natural');
  // Short and tight curls stand off the head a little: a shaved head has none.
  if (r.hairStyle === 'buzz' && r.curl > 0.5) Object.assign(r, { hairStyle: 'afro', length: 0.1, volume: 0.1 });
  return wholeCut(Object.assign({}, r, { hair: null, tips: null, tipsMix: 0 }));
}
