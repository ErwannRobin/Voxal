# The avatar that looks like you

Pick **Looks like me** among the avatars (`docs/avatar-camera.md`). The 3D head
then takes your skin, hair, brows, eyes, beard, glasses and clothes from your
camera. It is a drawn character with your features, not a photo of you. Under the
avatars, pick its **style**: real, animated film, anime, manga, comic, painted or sketch.

- **Nothing to prepare.** It measures you by itself at the first good moments,
  usually within a second or two. Until then the room sees the cartoon.
- **It adapts.** Someone else sits down: they are measured in turn. Glasses on or
  off, or another hairstyle, are noticed within a minute or so.
- **No picture leaves the device.** What goes out is about 90 numbers. They do say
  roughly what you look like, which the other avatars never do.

## What is measured

`src/avatar/traits-capture.js`, on the sender's device, while that avatar is worn:

1. **When.** Every tracked frame gets a score (`awkwardness()`): facing the camera,
   still, eyes open, mouth shut, near enough. The bar starts high and comes down, so
   that there is an avatar soon. Five samples close together, then one every 20 s;
   the **middle value** of the last five counts, so one bad picture does not show.
2. **From what.** The picture is turned and scaled so that the head is upright and
   the outer eye corners are `U` (64) pixels apart. Everything is read there.
3. **How.** Hair: MediaPipe's Hair Segmenter (0.8 MB, `make face-assets`), read from the
   outline seen from the front (`RAYS`), the hairline (`COLUMNS`), and how far it
   hangs beside the face. Colours: the typical pixel of a place. Beard: how much
   darker than the cheeks four places are. Glasses: a *thin* line across the bridge
   of the nose and beside the eyes. Proportions: the front view's landmarks against
   those the same tracker finds on the plain 3D head.
4. **Is it still the same person?** Face colours without the room's light, and the
   distances between bones (`sameness()`). Doubt adds up over a second or two, then the
   measuring starts again. A mistake only costs a new measure.

`docs/avatar-likeness.md` found that a full 3D face shape cannot be had from these
landmarks. This does not try: it only moves the front view's points, by at most
about a centimetre.

## On the wire

`src/avatar/traits.js`: 91 bytes (124 characters), version first, one byte a number. It goes as
`p` in an `avatar-frame`, when it changed and then once a second, so a late guest
or a new host has it within a second without asking: about 1 kbps. The host relays it without
reading it. A receiver remakes the head at most every 2 s (`AVATAR_TRAITS_MS`), and
every value it decodes is inside its range whatever the bytes. An older build
draws the cartoon.

## How it is drawn

`src/avatar/traits-head.js` changes the GNM head once, when it is made: moves the
face and grows a beard as a second skin that follows the first. Hair, glasses and
clothes are those of every avatar (`gnm-wear.js`): `src/avatar/likeness.js` picks the
haircut nearest to the measured length, height, width and curl, and moves its
hairline. For the other styles the same file turns everything measured into a
recipe (see *Recipes and styles* in `docs/avatar-camera.md`). The receiver does it: the
wire carries the same traits whatever the style, which is in the avatar's id. After that it is a head
like the others, and costs about the same per frame. Making one takes about 0.2 s
(others: 0.05 s) on the test machine.

## Checked on real people

`node scripts/avatar-lookalike/clips.mjs` runs the free clips of
`tests/bench/integration` through all of it and writes the camera beside the
avatar. On nine clips: glasses right on all eight people measured, beards and moustaches
right, hair length and curls mostly right. A first avatar after 0.2 to 1.6 s. The ninth
clip is a face in profile: never measured, it stays the cartoon. When one person
replaced another (two pairs), the new one was there within about 1.5 s.

Known limits:

- **A hat is taken for hair**, and so may headphones be, in part. A headscarf is not
  hair and is not drawn.
- The haircut comes from length, height, width and curl: a ponytail, bun or braids are
  not recognised. *Start from my face* in the avatar studio lets one pick them.
- A short beard comes out as a tint and a thin moustache.
- Colours are the camera's: a yellow lamp makes a yellower face. A dim room is
  brightened a little (at most 1.3 times).
- The clips are few, and were also used to set the thresholds. Not tried on a phone,
  nor with a real webcam in a real call.

## Tests

`tests/e2e/unit-avatar-lookalike.spec.js`: somebody drawn on a canvas goes through the
real measuring, format and drawing. `tests/e2e/mesh-lookalike.spec.js`: between real
peers, with a late guest, a new face and a new host.
