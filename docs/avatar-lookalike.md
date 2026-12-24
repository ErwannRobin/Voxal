# The avatar that looks like you

Pick **Looks like me** among the avatars (`docs/avatar-camera.md`). The first time, a
dialog tells you how to turn your head, makes a 3D head with **your** shape, skin and hair,
and asks for a **style**: real, animated film, comic, manga, anime, clear line, yellow
cartoon, blue alien, painted, sketch, pop art or marble statue. Each card shows your own face.

- **Your camera's pictures stay on your device.** What is made from them (the 3D
  picture: skin and hair laid flat, and 32 numbers for the shape of your head) is kept there
  too, until *Delete my pictures* under the avatars.
- **In a call, people get that 3D picture in the style you chose**, through the call's host.
  It is drawn over on your device first, so in every style but *Real* they receive a drawing
  and not your skin. They keep it in memory only. The app says so where the avatar is
  picked. No video is sent.
- **The set-up can be skipped** (*Skip: learn my face during calls*): then it measures you by
  itself in the call at the first good moments, as below, and what it made is gone when the
  camera is off.

The names are of kinds of drawing, not of works or characters: those belong to somebody.

## The set-up

`src/avatar/setup.js`, a dialog both documents open through `FaceAvatar.openSetup()`; it opens
by itself when *Looks like me* is picked and there are no pictures yet.

1. **Advice**: light on the face, all the hair in the picture, better without glasses.
2. **Six views**: front (mouth closed), left, right, chin up, chin down, and the **top of the
   head**. The camera is shown mirrored in a circle whose edge fills as each is done, with an
   arrow for where to turn. For the last one the head bows until a sound: nobody can read the
   screen then, and the tracker loses a face that looks at the floor. So a picture is taken at
   every step of the way down, and the lowest one counts, also when the face is gone after it.
   `tipFor()` says one thing at a time: no face, too far, hair cut off, too dark, relax, more,
   less, hold still. A view that will not come can be skipped after 6 s.
3. **Making it**: the capture below with `aim()`: only the view asked for is taken, and nothing
   is painted before the last (`finish()`). Pictures that do not fit one head start over.
4. **Hair**: your own, as the pictures have it, or a haircut (*Change my hair*, below).
5. **Style**: a live preview that moves with you, and a card for each style, with that hair.

`FaceAvatar.saveMe()` keeps the real one and the traits (IndexedDB `voxal-avatar`, store `me`;
`localStorage['avatar-me']` says that there is one, which other windows follow). While they are
there the call measures nobody: the tracker sends them, in the style worn.

## Change my hair

Hair is the hardest part to read from a few webcam pictures: loose waves come out nearly straight, a
ponytail is short hair, a hat is taken for hair. So the set-up asks: two pictures of your own face show
**My own hair** (chosen unless you say otherwise) and the **Closest haircut** (`closestCut()`), and
under them are all the haircuts of the made avatars (`HAIR_STYLES`), with colour, coloured
tips, length, volume, curls and fringe. Later, the button **Change my hair** under the avatars opens
that page alone, on the pictures kept, without the camera.

- `src/avatar/haircut.js` is what was chosen: 14 bytes, 20 characters, version first. "My own
  colour" and "tips like the hair" are kept as such, not as the colour of that day. It is in
  `localStorage['avatar-hair']` (`FaceAvatar.saveCut()`, absent: your own hair), which other windows
  follow, and goes with the pictures when they are deleted.
- **Wire**: `c` beside `p` in an `avatar-frame`, at once when it changes, then with every `p`. `p`
  without `c` is their own hair. An older build shows that, and an older host drops `c`.
- **Drawing** (`createHead()` in `gnm-head.js`): the photo stays, its hair is not grown, and `growHair()` grows the
  haircut on the same head. The scalp under it is painted in the hair's colour, or skin shines through at the
  parting. The shaved cuts (`SHAVEN`) paint it darker, since it is all there is to see. The statue's is of stone.
- The controls are the studio's own (`src/avatar/controls.js`).

Which one looks better was judged by eye on ten people: a haircut is neater for long straight
hair, their own resembles them more for curls and short hair. That is why it is a choice. A dark shade
that a fringe left on the forehead can show once a haircut without one is on.

## The photo

`src/avatar/photo-*.js`. The first version drew the face from about 90 measured numbers
alone, and people did not look like themselves. Now:

1. **Which pictures** (`photo-capture.js`). A calm one from the front, then calm ones
   from other sides, those the set-up asks for or, without it, as they come by: one for each
   0.2 rad of turning, seven at most. Each is a square around the face at the camera's own
   size (1024 px at most), and one 2.5 times wider for the hair. Left out: a face partly
   outside the picture, and landmarks that sit beside the eyes (the iris would be as light as
   the cheek). Without the set-up the worker and its models are closed after 90 s.
2. **Landmarks** (`photo-worker.js`, from here on in a worker). Google's GLR-small, 729 points
   with a variance each, where its files are served (`make tongue-assets`), on
   a computer only, and not when the browser asks to save data.
   Otherwise MediaPipe's 478, which the tracker has already found.
3. **Shape** (`photo-fit.js`). Least squares over all the pictures at once: 32 of GNM's identity
   components and the lens are shared, pose and expression are each picture's own. What
   is left in the face at rest (`habit`: lids, mouth corners) is this person's, and
   replaces the 3D head's own resting face. A picture that fits badly is dropped (`fitWell()`).
4. **Skin** (`photo-bake.js`). Each picture is projected onto the head in its pose, what
   was seen straight on counting most and **the sharpest picture giving the fine detail**: a
   mean of several is a blur. The landmarks pull the skin onto the exact place.
   The slope of the room's light is taken off. Hair, clothes and the wall are kept out,
   and what nobody saw is filled from the skin around it.
   **The forehead** (`cleanForehead()`): what is darker than the skin around it *and* reaches in from
   the hair is its shade or its first thin strands. It is dropped and filled like unseen skin: the
   hair is drawn as locks, which move away when the head turns, and it would stay as a stain. A mole
   or a crease does not touch the hair and stays; with glasses on (or not known yet) their place is left alone.
   **The lips** are painted from a closed mouth (`cleanLips()`): teeth, the dark between them and
   the shade at their edge go, and what is missing is filled from the lips themselves.
5. **Hair**, cut out of every picture by the Hair Segmenter, in two parts (`photo-hair.js` has the
   geometry of both):
   - **All around the head** (`photo-cap.js`): how thick it is, measured on the outline of the head
     in each picture, and its colours, from the picture that sees each place straightest. The
     light of the pictures is made equal first. It is laid out on a disc: the crown in the middle,
     the forehead below, the nape at the edge. The picture of the bowed head gives the top. What
     nobody saw (the back) is **invented**: pieces of the seen hair are woven on.
   - **From the front** (`bakeHair()`): that picture strand by strand, for locks that hang and the
     exact hairline.

   These pictures are not worn: a picture laid on a head is a helmet, and tears where the head
   turns. Whoever draws the head **grows real locks from them** (below).
6. **Style** (`photo-style.js`, drawn by the same worker through `photo-styler.js`). The skin and
   the hair are drawn over: flat steps of light and ink (comic, manga, pop art), a few simple
   shapes (clear line, yellow cartoon), strokes (painted), pencil, stripes (blue), stone. A skin
   keeps its own tone where the style has skin colours. How the head is then lit, outlined and
   shaped (large eyes, pointed ears) is `photo-look.js`'s, at the receiver. *Anime* is the
   exception: the drawn head of `toon-head.js`, from the traits alone, with no picture.
7. **Out**: one JPEG of 1024 x 2048 px, the skin above the two pictures of hair and their masks,
   one byte a number, the hair's thickness (40 x 40 bytes) and the style (`photo.js`): 78 to
   97 KB for the heads below, 128 KB at most.

Without the set-up it is painted again as better pictures come, less and less often (3 s, 6 s,
12 s…), when glasses come on or off, and from nothing when someone else sits down: the first
person's photo is taken off at once.

`src/assets/avatar/gnm-photo.bin` (1.9 MB, 1.3 MB on the wire) holds the head shapes, the
skin's layout and where each landmark is on the head. Loaded only when this avatar is
worn or seen. Baked by `make gnm-photo`.

## What is measured

Everything but the skin's picture and the head's shape: hair, eyes, clothes, glasses, and
the whole face until there is a photo (or where none can be made). The set-up measures it too.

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
sent through it. The host takes only what it asked for, 128 KB at most, and a receiver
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
on it, part of it shown whatever the light (`glow` of its style in `photo-look.js`), since a
photo already has a face's small shadows; a drawn style is flat colour with an outline. Its
brows, beard and glasses are in the picture; the two simple drawings (clear line, yellow
cartoon) leave the glasses out of it and wear drawn ones. GNM's mouth does not close by
itself at rest, and its lips can go through each other: `lips.js` closes it whenever the tracker
says that it is shut. Clothes are those of the other heads. On an Apple M5 a head with a photo took 4.7 ms a frame, one without 6.0 ms, both
with a read-back that a call does not have (measured before the hair of `hair.js`, which
costs more, and before the larger picture and its hair, front and all around).

**The hair of a photo** is grown as locks, like that of the made avatars (`growHair()` in `hair.js`),
in every style but *anime*, unless a haircut was chosen. `src/avatar/photo-locks.js` only says where and how:

- `readHair()` reads the two pictures and the thickness (25 to 75 ms, once per head): where there is
  hair (the front one has holes: well above the hairline the other counts too), the hairline,
  where it parts, how far down it hangs on each side, its inner and outer edge beside the face,
  which way the strands lie, and its colour at each place.
- `growLike()` grows locks inside that: brushed up when the forehead is free to its corners,
  else down from the parting; beside the face along the edge that the picture shows, never over it.
  Curls (measured in the traits) become waves, coiled locks, or for a big head of curls and for
  close-cropped tight ones many small coils.
- Under them lies the same hair on the skull, thinner and darker (`underLocks()` in `gnm-wear.js`),
  or skin would show between the locks.

Nothing about it is on the wire: a photo is the same as before, an older build draws it the old way, and
this one draws an older build's photo with locks. Where there is too little to read (`null`: no hair
all around, or almost none), the pictures themselves are worn (`photoLocks()`).

## Checked on real people

**The photo**: `node scripts/avatar-lookalike/photo.mjs` runs the same clips through the
app's own picking, worker and drawing: camera, skin, and the head from three sides. Of 21
clips, 19 gave a photo; two have no usable face. Look at them: they are people one would recognise.
The styles were looked at on the same clips, light and dark skin, glasses, beards, long hair.
The grown hair was set on eight of these clips, then looked at on eleven others, before and
after, straight on and turned: better on most, by far where it is long or curly. Two men with
short straight hair look about as before from the front; a knitted hat now becomes hair; a headscarf is
as it was, pieces of it beside the forehead.

It costs more. In software rendering (640 x 360, four people), drawing went from 90 to 115 ms to
145 to 300 ms, 220,000 to 360,000 triangles for 140,000 to 160,000; the made avatars take 120 to 190 ms.
Making a head takes 0.1 to 0.2 s longer. A computer found slow draws the simpler hair by itself, as for
every head: 70 to 105 ms for two of them. **Not measured on a real graphics chip or a phone**.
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
  frame of thin glasses.
- A yellow lamp or a window to one side is only partly taken off.
- The neck and the ears from most sides are plain skin.
- The back of the hair is invented, and without the set-up its sides and top too. Short hair can be
  too long at the nape.
- Loose waves come out nearly straight: the measured curl is low for them. A ponytail or a bun is
  short hair. Between the first locks at a parting some of the darker hair under them can show.
- Long hair is short of depth behind the shoulders: from behind there is a gap (a call does not
  show that side). Hair cut off by the camera's picture is missing: the set-up asks to move back.
- The set-up was driven end to end by a 3D head before a fake camera, and by its test: not yet
  by a real person in front of a real camera. The same goes for the bowed head: how much less than
  the truth the tracker says of it (`bowedOn()`) was measured on 3D heads only.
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
peers, with a late guest, a new face and a new host, traits, haircut and photo.
`tests/e2e/unit-avatar-haircut.spec.js`: a haircut on the wire, on a head in place of the photo's own hair,
through the host, and chosen in the dialog in both documents.
`tests/e2e/unit-avatar-photo.spec.js`: heads of a known shape are drawn flat, then
fitted, painted, drawn over in each style, sent, worn, and refused when they are not what they
should be; hair all around with and without a picture from above; locks grown from it, straight, long,
curly and cropped; the hair's shade off the forehead, a mole and glasses kept; lips that close; and the set-up: its advice, its steps with the real capture and worker, what is kept
and what is deleted.
