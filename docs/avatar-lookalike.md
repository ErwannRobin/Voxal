# The avatar that looks like you

Pick **Looks like me** among the avatars (`docs/avatar-camera.md`). The 3D head
then wears **your face**: its shape is fitted to yours, and its skin is painted from a
few pictures your camera takes. Hair, eyes, glasses and clothes are drawn, from what
is measured of them. Under the avatars, pick its **style**: real (that one), animated
film, anime, manga, comic, painted or sketch. Those are drawn characters with your
features: no picture is taken for them, and none is sent.

- **Nothing to prepare.** It measures you by itself at the first good moments,
  usually within a second or two, and the photo follows a few seconds later. Until then
  the room sees the cartoon, then a head with your colours and hair.
- **It adapts.** Someone else sits down: they are measured in turn. Glasses on or
  off, or another hairstyle, are noticed within a minute or so.
- **A picture of your face is sent**, which no other avatar does (*Only replace my head*
  sends your camera's picture). It is one small still, the skin of your face laid flat,
  made on your device, with 32 numbers for the shape of your head. It goes to the people in the call through its host,
  is kept in memory only, and is forgotten when you turn the camera off or leave. The
  app says so where the avatar is picked. No video is sent.

## The photo

`src/avatar/photo-*.js`. The first version drew the face from about 90 measured numbers
alone, and people did not look like themselves. Now:

1. **Which pictures** (`photo-capture.js`). A calm one from the front, then calm ones
   from other sides as they come by, one for each 0.2 rad of turning, seven at most. Each
   is a 448 px square around the face. Left out: a face partly outside the picture, and
   landmarks that sit beside the eyes (the iris would be as light as the cheek).
   After 90 s the worker and its models are closed.
2. **Landmarks** (`photo-worker.js`, from here on in a worker). Google's GLR-small, 729 points
   with a variance each, where its files are served (`make tongue-assets`, the same as
   the tongue's), on a computer only, and not when the browser asks to save data.
   Otherwise MediaPipe's 478, which the tracker has already found.
3. **Shape** (`photo-fit.js`). Least squares over all the pictures at once: 32 of GNM's identity
   components and the lens are shared, pose and expression are each picture's own. What
   is left in the face at rest (`habit`: lids, mouth corners) is this person's, and
   replaces the 3D head's own resting face. A picture that fits badly is dropped (`fitWell()`).
4. **Skin** (`photo-bake.js`). Each picture is projected onto the head in its pose, what
   was seen straight on counting most; the landmarks pull the skin onto the exact place.
   The slope of the room's light is taken off. Hair, clothes and the wall are kept out,
   and what nobody saw is filled from the skin around it.
5. **Out**: a 512 px JPEG and one byte a number (`photo.js`), 11 to 17 KB.

It is painted again as better pictures come, less and less often (3 s, 6 s, 12 s…), when
glasses come on or off, and from nothing when someone else sits down: the first person's
photo is taken off at once.

`src/assets/avatar/gnm-photo.bin` (1.9 MB, 1.3 MB on the wire) holds the head shapes, the
skin's layout and where each landmark is on the head. Loaded only when this avatar is
worn or seen. Baked by `make gnm-photo`.

## What is measured

Everything but the skin's picture and the head's shape: hair, eyes, clothes, glasses, and
the whole face until there is a photo (or where none can be made).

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

`docs/avatar-likeness.md` found that MediaPipe's landmarks give a poor 3D face shape in
picture conditions they were not calibrated on. The traits do not try: they only move the front
view's points, by at most about a centimetre. The photo does fit a shape, with Google's
own landmarks where they are served; with MediaPipe's the skin still makes the likeness.

## On the wire

`src/avatar/traits.js`: 91 bytes (124 characters), version first, one byte a number. It goes as
`p` in an `avatar-frame`, when it changed and then once a second, so a late guest
or a new host has it within a second without asking: about 1 kbps. The host relays it without
reading it. A receiver remakes the head at most every 2 s (`AVATAR_TRAITS_MS`), and
every value it decodes is inside its range whatever the bytes. An older build
draws the cartoon.

The photo is too large for that. Beside `p` goes `i`, its name. Whoever lacks that photo
sends `avatar-photo-need`; the host asks its owner once and passes the answer (`avatar-photo`)
to everybody, and serves it from memory to who comes later. A guest's question to the
host is repeated every 3 s until answered. So an older host never asks, and nothing is
sent through it. The host takes only what it asked for, 64 KB at most, and a receiver
reads the JPEG's own size before decoding it. `p` without `i` takes the photo off.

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

With a photo (`photoSkin()` in `gnm-head.js`) the skin is a mesh of its own with the JPEG
on it, half of it shown whatever the light, since a photo already has a face's small
shadows. Its brows and beard are in the picture. Thick glasses are still drawn; thin ones
are only in the picture. Hair and clothes are those of the other heads, grown and cut on
the fitted shape: under the hair the skin takes its colour, and under the clothes it is
left out. On an Apple M5 a head with a photo took 4.7 ms a frame, one without 6.0 ms, both
with a read-back that a call does not have (measured before the hair of `hair.js`, which
costs more).

## Checked on real people

**The photo**: `node scripts/avatar-lookalike/photo.mjs` runs the same clips through the
app's own picking, worker and drawing: camera, skin, and the head from three sides. Of 21
clips, 19 gave a photo; two have no usable face. Look at them: they are people one would recognise.
In numbers: the shape of one person across clips differs by 0.4 to 1.3 mm, of different people
mostly by 2 to 5 mm (the clips of one person are probably from one shoot). Painting takes 0.1 to 1.5 s in
the worker. Also between three browsers with a clip as the camera: the photo reached
both others, and changed when another person took the place.

**The traits**: `node scripts/avatar-lookalike/clips.mjs` runs the free clips of
`tests/bench/integration` through all of it and writes the camera beside the
avatar. On nine clips: glasses right on all eight people measured, beards and moustaches
right, hair length and curls mostly right. A first avatar after 0.2 to 1.6 s. The ninth
clip is a face in profile: never measured, it stays the cartoon. When one person
replaced another (two pairs), the new one was there within about 1.5 s.

Known limits of the photo:

- What is in front of the face is painted on it: a headset's microphone, a hand, the
  frame of thin glasses. Faint hair stains can stay under the hairline.
- A yellow lamp or a window to one side is only partly taken off.
- The neck, the ears from most sides and the back of the head are plain skin.
- Google's landmarks are not in the desktop and mobile apps, and on the web only with
  `TONGUE_ASSETS=1`: MediaPipe's are used there.

Known limits of the rest:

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
peers, with a late guest, a new face and a new host, traits and photo.
`tests/e2e/unit-avatar-photo.spec.js`: heads of a known shape are drawn flat, then
fitted, painted, sent, worn, and refused when they are not what they should be.
