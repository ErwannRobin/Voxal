// From an avatar's description to a head that can be drawn: which of the two
// kinds draws it, and what stands behind it.
import { whole } from './recipe.js';
import { createToonHead } from './toon-head.js';
import { createHead } from './gnm-head.js';
import { recipeFromTraits } from './likeness.js';
import { decor } from './decor.js';
export { decodeRecipe, encodeRecipe, randomRecipe, whole } from './recipe.js';
export { decodeTraits } from './traits.js';
export { recipeFromTraits } from './likeness.js';
export { READY } from './catalogue.js';
export { openPhoto } from './gnm-head.js';

// behind(w, h): the picture behind the head when no scene is chosen.
const before = (head, r) => Object.assign(head, { recipe: r, behind: (w, h) => decor(r.style, r.back, w, h) });

// recipe: recipe.js; opts: see createHead()
export async function createAny(recipe, opts) {
  const r = whole(recipe);
  return before(r.style === 'natural' || r.style === 'film' ? await createHead(Object.assign({}, opts, { recipe: r })) : createToonHead(r, opts), r);
}

// Somebody measured by traits-capture.js, in one of the STYLES. In the natural
// one the head is shaped from the traits themselves, which say more than a recipe,
// and wears opts.photo when there is one; no other style does.
export async function createLike(traits, style, opts) {
  const r = recipeFromTraits(traits, style || 'natural');
  return r.style === 'natural' ? before(await createHead(Object.assign({}, opts, { traits })), r) : createAny(r, opts);
}

// The heads that are no recipe: a face from a seed, the blue one, the wireframe.
export async function createOld(opts, back) {
  const head = await createHead(opts);
  return opts.material ? head : before(head, { style: 'natural', back });
}
