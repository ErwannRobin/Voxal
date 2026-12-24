// From an avatar's description to a head that can be drawn: which of the two
// kinds draws it, and what stands behind it.
import { whole } from './recipe.js';
import { createToonHead } from './toon-head.js';
import { createHead } from './gnm-head.js';
import { recipeFromTraits } from './likeness.js';
import { putOn } from './haircut.js';
import { decor } from './decor.js';
import { PHOTO_STYLES } from './photo.js';
export { decodeRecipe, encodeRecipe, randomRecipe, whole } from './recipe.js';
export { decodeTraits } from './traits.js';
export { recipeFromTraits } from './likeness.js';
export { READY } from './catalogue.js';
export { openPhoto } from './gnm-head.js';
export { drawPhoto } from './photo-styler.js';
export { encodeCut, decodeCut, wholeCut, closestCut } from './haircut.js';

// The styles worn on one's own photo head. The others are drawn from the traits alone.
export { PHOTO_STYLES };

// behind(w, h): the picture behind the head when no scene is chosen.
const before = (head, r) => Object.assign(head, { recipe: r, behind: (w, h) => decor(r.style, r.back, w, h) });

// recipe: recipe.js; opts: see createHead()
export async function createAny(recipe, opts) {
  const r = whole(recipe);
  return before(r.style === 'natural' || r.style === 'film' ? await createHead(Object.assign({}, opts, { recipe: r })) : createToonHead(r, opts), r);
}

// What a style that is only drawn from a photo looks like until there is one.
const UNTIL = { clear: ['comic'], yellow: ['comic', { skin: '#ffd62e', lips: '#d8a03c' }], pop: ['comic'], blue: ['film', { skin: '#3a76ba', eyes: '#e8a81c', lips: '#5c5a9a' }], statue: ['film', { skin: '#e6e1d8', hair: '#d8d2c6', tips: '#d8d2c6', brow: '#c9c2b5', eyes: '#b8b0a2', lips: '#d2cabd', wear: '#d9d4ca' }] };

// Somebody measured by traits-capture.js, in one of the STYLES or the PHOTO_STYLES. With
// opts.photo, that head in that style. Without, in the natural one a head shaped from
// the traits themselves, which say more than a recipe; else a drawn one. With opts.cut
// (haircut.js), that haircut in place of their own.
export async function createLike(traits, style, opts) {
  style = style || 'natural';
  const [as, colours] = UNTIL[style] || [style], r = putOn(Object.assign(recipeFromTraits(traits, as), colours), opts.cut);
  if (opts.photo && opts.photo.style === style) return before(await createHead(Object.assign({}, opts, { traits, style })), { style, back: r.back });
  return r.style === 'natural' ? before(await createHead(Object.assign({}, opts, { traits, photo: null })), r) : createAny(r, opts);
}

// The heads that are no recipe: a face from a seed, the blue one, the wireframe.
export async function createOld(opts, back) {
  const head = await createHead(opts);
  return opts.material ? head : before(head, { style: 'natural', back });
}
