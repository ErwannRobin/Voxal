// The "looks like me" avatar (docs/avatar-lookalike.md): what is known of a
// person's looks, as TRAIT_BYTES numbers. The sender measures them from its own
// camera (traits-capture.js), everybody dresses the 3D head with them
// (traits-head.js). No picture is part of it.
//
// Lengths are in E, the distance between the outer corners of the eyes, from
// the middle of the four eye corners: x to the picture's right, y up.

const VERSION = 1;

// Where these face landmarks sit on the plain 3D head, in metres (x, y): read
// back by the same tracker from pictures of it, so what the tracker does to every
// face cancels out. Middle ones first, then the left one of each pair.
export const EYE = 0.0882;                    // E, on the 3D head
export const MIDDLE = [[10, 0, 0.3505], [168, 0, 0.3061], [2, 0, 0.2559], [0, 0, 0.2406], [13, 0, 0.2331], [14, 0, 0.2326], [17, 0, 0.2219], [152, 0, 0.1907]];
export const SIDES = [
  [234, 454, -0.0785, 0.2802], [132, 361, -0.0731, 0.2474], [172, 397, -0.0601, 0.2178], [150, 379, -0.0418, 0.2032],
  [33, 263, -0.0441, 0.3017], [133, 362, -0.0167, 0.2995], [159, 386, -0.0326, 0.3072], [145, 374, -0.0316, 0.2975],
  [70, 300, -0.0587, 0.3187], [105, 334, -0.0425, 0.3297], [107, 336, -0.0149, 0.3274], [129, 358, -0.0201, 0.2630], [61, 291, -0.0259, 0.2315]
];
export const EYE_Y = 0.3006;                  // the middle of the eye corners, on the 3D head

// Hair is described from the front: how far it reaches at these angles around
// that middle point (0 = the picture's right, 90 = up), and where its lower edge
// is above the forehead, at these places across.
export const RAYS = [-20, 0, 20, 40, 60, 75, 90, 105, 120, 140, 160, 180, 200];
export const COLUMNS = [-0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75];
export const NO_HAIR = 1.55;                  // a column without any

export const COLORS = ['skin', 'hair', 'brow', 'iris', 'lips', 'shirt', 'frame'];
export const BEARD = ['moustache', 'chin', 'jaw', 'cheek'];

// name, how many, lowest value, highest value: one byte each, in this order.
const FIELDS = [
  ...COLORS.map((c) => [c, 3, 0, 255]),
  ['face', MIDDLE.length + SIDES.length * 2, -0.5, 0.5],   // the landmarks' offsets from the plain head, in E
  ['reach', RAYS.length, 0, 3.2],                          // 0: no hair there
  ['line', COLUMNS.length, -0.6, NO_HAIR],
  ['long', 2, 0, 3.5],                                     // how far down it hangs, picture's left and right; 0: it does not
  ['wide', 2, 0.6, 2.4],                                   // and how far out at the mouth's height
  ['curl', 1, 0, 1],
  ['beard', BEARD.length, 0, 1],
  ['browSize', 1, 0.4, 2],
  ['glasses', 1, 0, 1],                                    // 0: none, else how sure
  ['lens', 1, 0.15, 0.6],                                  // their lower edge, under the eyes
  ['rim', 1, 0, 1],                                        // thin or thick
  ['lids', 2, 0, 0.7]                                      // eyeBlinkLeft and Right of this person's open eyes
];
export const TRAIT_BYTES = 1 + FIELDS.reduce((n, f) => n + f[1], 0);
export const TRAIT_CHARS = Math.ceil(TRAIT_BYTES / 3) * 4;

// traits: { [field]: array of numbers }.
export function encodeTraits(traits) {
  let out = String.fromCharCode(VERSION);
  for (const [name, n, lo, hi] of FIELDS) {
    for (let i = 0; i < n; i++) out += String.fromCharCode(Math.round(255 * Math.min(1, Math.max(0, ((traits[name][i] || 0) - lo) / (hi - lo)))));
  }
  return btoa(out);
}

// Untrusted input: null for anything that is not exactly one. Every value that
// comes out is inside its field's range, whatever the bytes were.
export function decodeTraits(text) {
  if (typeof text !== 'string' || text.length !== TRAIT_CHARS) return null;
  let b;
  try { b = atob(text); } catch (e) { return null; }
  if (b.length !== TRAIT_BYTES || b.charCodeAt(0) !== VERSION) return null;
  const traits = {};
  let at = 1;
  for (const [name, n, lo, hi] of FIELDS) traits[name] = Array.from({ length: n }, () => lo + b.charCodeAt(at++) / 255 * (hi - lo));
  return traits;
}

// Several measures of one person → the middle one of each number.
export function middleOf(list) {
  const out = {};
  for (const [name, n] of FIELDS) {
    out[name] = Array.from({ length: n }, (_, i) => { const v = list.map((t) => t[name][i]).sort((a, b) => a - b), h = v.length >> 1; return v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2; });
  }
  return out;
}

// How different two are to look at: 1 is worth making a new head for.
const NOTICED = { face: 0.05, reach: 0.12, line: 0.12, long: 0.35, wide: 0.2, curl: 0.3, beard: 0.25, browSize: 0.35, glasses: 0.5, lens: 0.15, rim: 0.6, lids: 0.2 };
export function difference(a, b) {
  let most = 0;
  for (const [name, n] of FIELDS) {
    const unit = NOTICED[name] || (name === 'frame' && Math.max(a.glasses[0], b.glasses[0]) < 0.5 ? 1e9 : 28);
    for (let i = 0; i < n; i++) most = Math.max(most, Math.abs(a[name][i] - b[name][i]) / unit);
  }
  return most;
}
