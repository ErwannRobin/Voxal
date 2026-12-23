// The photo of the "looks like me" avatar as it goes between people: whose head it
// is (Google's 32 identity numbers), the face at rest, and the picture of the skin and
// the hair, a JPEG laid out for the 3D head. docs/avatar-lookalike.md. No DOM.
//
// Bytes: version, how many identity numbers, how many of the resting face, the style
// it is drawn in, how uneven the hair's outline is (tenths of a millimetre), those
// numbers (one signed byte each), how thick the hair is (THICKS places of photo-hair.js's
// disc, one byte each), then the JPEG.
import { CELLS, THICK } from './photo-hair.js';

export const VERSION = 2;
// The picture, in px: the skin, SIDE x SIDE, under it the hair seen from the front, HAIR x
// HAIR, and under that the hair all around (photo-hair.js): of both the colours, and beside
// them how much of each place is hair.
export const SIDE = 1024, HAIR = 512, HIGH = SIDE + 2 * HAIR;
const THICKS = CELLS * CELLS;
export const MAX_BYTES = 131072;      // main.js holds the same limit: AVATAR_PHOTO_BYTES
// A place in this list travels: it only grows at its end. photo-look.js draws them.
export const PHOTO_STYLES = ['natural', 'film', 'comic', 'manga', 'clear', 'yellow', 'blue', 'paint', 'sketch', 'pop', 'statue'];
const HEAD = 5, K = 32, IDENTITY = 4, HABIT = 1.5;   // what a byte's 127 stands for

// The expressions of the resting face, in the wire's order: the head file's own.
export const restingShapes = (head) => head.shapes.map((s) => s[0]).filter((n) => !n.startsWith('tongue'));

const pack = (v, range) => Math.max(-127, Math.min(127, Math.round(v / range * 127))) & 255;
const unpack = (b, range) => Math.max(-127, b > 127 ? b - 256 : b) / 127 * range;

// skin: RGBA, SIDE x SIDE; hair, cap: { pixels: RGBA, HAIR x HAIR }, from the front and
// all around, or null → the whole picture's pixels
export function layOut(skin, hair, cap) {
  const out = new Uint8ClampedArray(SIDE * HIGH * 4);
  out.set(skin);
  [hair, cap].forEach((part, i) => {
    for (let y = 0; y < HAIR; y++) for (let x = 0; x < HAIR; x++) {
      const from = 4 * (y * HAIR + x), to = 4 * ((SIDE + i * HAIR + y) * SIDE + x), a = part ? part.pixels[from + 3] : 0;
      for (let c = 0; c < 3; c++) { out[to + c] = part ? part.pixels[from + c] : 0; out[to + 4 * HAIR + c] = a; }
      out[to + 3] = out[to + 4 * HAIR + 3] = 255;
    }
  });
  return out;
}

// The way back: px: RGBA, SIDE x 2 HAIR, what is under the skin → [{ pixels, some: is
// there any }, the same of the cap]
export function takeOut(px) {
  return [0, 1].map((i) => {
    const pixels = new Uint8ClampedArray(HAIR * HAIR * 4);
    let some = false;
    for (let y = 0; y < HAIR; y++) for (let x = 0; x < HAIR; x++) {
      const to = 4 * (y * HAIR + x), from = 4 * ((i * HAIR + y) * SIDE + x), a = px[from + 4 * HAIR];
      for (let k = 0; k < 3; k++) pixels[to + k] = px[from + k];
      pixels[to + 3] = a < 10 ? 0 : a;
      some = some || a >= 10;
    }
    return { pixels, some };
  });
}

// thick: Uint8Array(THICKS), rough: metres, jpeg: Uint8Array. → Uint8Array
export function encodePhoto({ identity, habit, jpeg, style = 'natural', thick = null, rough = 0 }, names) {
  const own = HEAD + K + names.length, at = own + THICKS, out = new Uint8Array(at + jpeg.length);
  out[0] = VERSION; out[1] = K; out[2] = names.length; out[3] = Math.max(0, PHOTO_STYLES.indexOf(style)); out[4] = Math.min(255, Math.round(rough * 1e4));
  if (thick) out.set(thick.subarray(0, THICKS), own);
  for (let k = 0; k < K; k++) out[HEAD + k] = pack(identity[k] || 0, IDENTITY);
  names.forEach((n, i) => { out[HEAD + K + i] = pack(habit[n] || 0, HABIT); });
  out.set(jpeg, at);
  return out;
}

// The size a JPEG says it has, or null: read before it is decoded, since a few
// kilobytes can unpack into gigabytes.
export function jpegSize(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [b[i + 7] << 8 | b[i + 8], b[i + 5] << 8 | b[i + 6]];
    if (m === 0xda || m === 0xd9) return null;
    i += 2 + (b[i + 2] << 8 | b[i + 3]);
  }
  return null;
}

// From another device: anything unexpected is null, and every number is in range.
// → { identity: [32], habit: { name: weight }, style, thick: Uint8Array(THICKS), rough,
// jpeg: Uint8Array }
export function decodePhoto(bytes, names) {
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_BYTES || bytes.length < HEAD || bytes[0] !== VERSION || bytes[1] !== K) return null;
  const n = bytes[2], style = PHOTO_STYLES[bytes[3]], at = HEAD + K + n, jpeg = bytes.subarray(at + THICKS), size = jpegSize(jpeg);
  if (!style || !size || size[0] !== SIDE || size[1] !== HIGH) return null;
  const habit = {};
  // Another build's list of expressions: the face at rest is left out.
  if (n === names.length) names.forEach((name, i) => { habit[name] = unpack(bytes[HEAD + K + i], HABIT); });
  return { identity: Array.from({ length: K }, (_, k) => unpack(bytes[HEAD + k], IDENTITY)), habit, style, thick: bytes.slice(at, at + THICKS), rough: bytes[4] / 1e4, jpeg };
}
export const thicknessOf = (thick) => Float32Array.from(thick, (b) => b / 255 * THICK);
