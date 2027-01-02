# Avatar camera (prototype)

An opt-in camera mode that sends **what your face is doing** instead of a picture
of it. The camera feeds a face tracker on your device; what goes out is one
70-byte frame of facial blendshapes and head pose, about 24 times a second, over
the room's existing data channels. Every receiver draws a cartoon head from those
numbers itself.

It started as a question about [GNM](https://google.github.io/GNM/), Google's
parametric head model: could a call carry face-model parameters rather than
video? GNM's own perception stack (Python/JAX, ViT-Large regressors) cannot run
in a browser in real time, and its head model alone is ~136 MB of basis data, so
the prototype uses the same idea with what the app already ships: MediaPipe's
**Face Landmarker**, on the vision runtime the background effects already load.
Its output is the ARKit blendshape set — the same family GNM's OpenXR mapper
produces — so a better tracker or a better avatar can replace either end without
changing the wire.

## Turning it on

**In a call**: the mask button at the top right of your own picture, beside the
flip and the background, opens the avatar picker (`#avatar-popover`): *no avatar*
(your camera's picture) or one of the avatars below. The same row of chips is in
**Settings → Video → Avatar** (the in-page modal and the desktop preferences
window); `FaceAvatar.renderPicker()` draws all three and `FaceAvatar.choose()` is
the one way to choose. It stores `localStorage['avatar-mode'] = '1'` (absent =
your picture) and the avatar in `avatar-style`, which is remembered while off.
`?avatar=1` on the URL turns the mode on for one page load without writing it;
any pick wins over the URL.

- **To or from your picture** restarts the camera (`onAvatarModeChanged()` →
  `restartCamera()`). Your tile keeps its place meanwhile. Restarts are done one at a
  time, and `startVideoShareNow()` asks for the mode again just before it
  publishes: an avatar picked while the picture is on its way back, or while a
  background is still downloading, never lets the picture out.
- **From one avatar to another** is live: no restart, nothing announced; the next
  frame names the new one.
- In the picker the arrow keys only move. In a normal radio group they would also
  choose, and one press too many would show your picture.

Turn the camera on and **your own avatar appears at once** in your self tile,
alone in a room or not: "Loading your avatar…" while the runtime and model
arrive, then "Looking for your face…" whenever no face is in view. **Settings →
Video → Preview** shows the avatar too, outside any call.

If tracking cannot start (no runtime, no model, no `captureStream`), **the camera
turns off** with a message — it is never sent as video instead: someone who
chose an avatar may have chosen it precisely not to show their face.
`avatarStats()` in the console reports the sending rate, detection time and
payload bandwidth.

The models (`face_landmarker.task`, 3.6 MB, and `hand_landmarker.task`, 7.8 MB,
both Apache-2.0) are fetched by `make face-assets` / `scripts/face-fetch.sh` into
`src/assets/seg/`, pinned by sha256 and gitignored. `make dev`, `make run-web`, the desktop builds of the `Makefile` and the Vercel build stage them;
`make cap-sync` strips them from the mobile bundles, which fetch them from
`web.voxal.app` like the rest of the runtime (`VideoEffects.visionAssetBase()`).

## Footprint

| | Per frame | Per second (24 fps) |
|---|---|---|
| Camera as video (`CAMERA_MAX_BITRATE`, Full HD) | — | up to ~1–2.5 Mbps |
| Avatar payload | 70 B | **13.4 kbps** |
| Avatar on the wire (base64 + `{type, peerId, f}` envelope, approx.) | ~170 B | ~33 kbps |

Every number but the payload is an estimate: SCTP/DTLS overhead is not counted,
and nothing here has been measured with `make bench`. The frame is not delta- or
entropy-coded; most blendshapes sit near zero most of the time, so that is the
obvious next cut.

## How it works

**Wire** (`avatar-frame { peerId, f }`, see the table at the top of `main.js`).
`f` is base64 of:

| Bytes | |
|---|---|
| 0 | version (1) |
| 1–2 | sequence, uint16 LE, wraps |
| 3 | flags (bit 0 = a face was found) |
| 4–55 | the 52 ARKit blendshapes, 0–1 as 0–255 (`FaceAvatar.BLENDSHAPES`; MediaPipe reports 51 — `tongueOut` is ours, see *Tongue*, and 0 without it) |
| 56–63 | head rotation, unit quaternion, int16 / 32767 |
| 64–69 | head translation, camera space, int16 mm |

A sender with no face in view sends one frame in six, as a sign of life.

**Routing.** Like every other message: a joiner sends to the host, which relays
to everyone else under the connection the frame came in on (a peer only ever
speaks for itself), at most `AVATAR_RELAY_MAX_PER_S` (32) per source per second.
No `video-offer`, no `MediaConnection`, no SFU publish, and `conn.videoActive` is
never set — a receiver knows an avatar by its frames alone, so late joiners and
host migrations need nothing. A `video-stop` (which `stopVideoShare()` sends for
any camera) or `AVATAR_STALE_MS` (3 s) without a frame ends it. An older host
drops the message: nobody sees the avatar through it.

**Sender** (`startAvatarSend()`). `FaceAvatar.startTracker()` runs Face Landmarker
in `VIDEO` mode on a hidden `<video>` of the raw camera, GPU delegate on a
throwaway canvas (MediaPipe takes over a canvas's GL context), CPU if that
fails. It aims for 24 Hz and steps down to 10 Hz when detection eats more than
60% of the frame budget; the first detection (seconds, compiling the GPU
programs) is left out of that average. `localVideoStream` becomes the sender's
own avatar (`FaceAvatar.startSelfView()`: the tracker driving a renderer, with
the captions above), from the first instant; the real camera hangs off
it as `_effectsOriginal`, so `stopStreamTracks()` releases it as it does for the
effects pipeline. A front/back flip on a phone gives the tracker the other camera
(`session.setSource()`); the avatar and its track stay. Every path that could publish the camera as video —
`p2pPublishVideo()`, `reconcileVideoTopology()`, the host calling a newcomer,
`video-call-peer` — stands down while `avatarSending()`.

**Receiver** (`handleAvatarFrame()`). The first frame from a peer creates a
`FaceAvatar.createRenderer()`; its canvas's captured stream is what
`displayVideoStreamFor()` gives that peer's camera tile and the viewer. The
renderer eases toward each new frame (45 ms time constant), drops older or
repeated sequence numbers, and dims the head while no face is reported.

**Renderer** — Canvas 2D, not WebGL, on purpose: one context per remote avatar
would run into Chromium's 16-context limit, which force-loses the oldest live
context, i.e. the user's own camera pipeline. The head is an ellipsoid; each
feature (eyes, brows, nose, mouth, cheeks, ears) is a flat drawing laid on its
surface through an affine transform built from its projected centre and tangent
axes, so turn, tilt and perspective come from one rotation. Rotation is drawn at
70% (`ROT_GAIN`): a bare ellipsoid has no cheeks or jaw to carry a turn. The
palette (skin, hair, shirt, background) is a hash of the peer id, so a peer looks
the same on every screen.

## The avatars (`FaceAvatar.AVATARS`)

| Id | |
|---|---|
| `me` | *Looks like me*: a 3D face shaped like the sender's, with their own skin and hair as a still picture (which is sent), made in a guided set-up: `docs/avatar-lookalike.md` |
| `me-film`, `me-comic`, `me-manga`, `me-clear`, `me-yellow`, `me-blue`, `me-paint`, `me-sketch`, `me-pop`, `me-statue` | the same person in another style: the same picture, drawn over on the sender's device before it is sent. Not chips of their own: a row of styles under the chips while a *Looks like me* is worn |
| `me-anime` | the same person as an anime character, drawn from what is measured alone: no picture is sent |
| `custom` | *My own avatar*, made in the avatar studio (below) |
| `film1`-`film4`, `anime1`-`anime4`, `manga1`-`manga2`, `comic1`-`comic3`, `paint1`-`paint2`, `sketch1` | ready-made characters: recipes in `src/avatar/catalogue.js` |
| `3d` | a 3D face picked at random: a new one at every pick, kept until the next (`avatar-seed`, sent as `s`); from a hash of the peer id before the first pick and on older builds |
| `face1` … `face4` | four fixed 3D faces |
| `blue` | the bare 3D head in one smooth blue, after the plain heads of 3D demos |
| `wire` | the same head as a net of lines |
| `pixel` | *Pixelated face*: no avatar, your own picture with a mosaic over your head. Always sent as video (see *Only your head*) |
| `mesh` | *Face mesh*: no avatar, your own picture with a net over your face. **It hides nothing.** Always sent as video (see *Face mesh*) |

`3d` is worn until one is picked. `cartoon`, the 2D head above, is no longer offered:
it stands in while a 3D head loads or cannot be drawn, and is what an unknown id or a
frame without one is drawn as.

It is the **sender's** choice, like a background: `a` in every `avatar-frame` is
the id (absent, from an older build = the cartoon), and everybody draws that one. An id is therefore
**for good**: never rename or reuse one. A host relays an id it does not know (16
characters at most), and a receiver draws the cartoon for it. A receiver changes a
peer's avatar at most twice a second (`AVATAR_CHANGE_MS`), since each 3D head has
to be built. A build older than `a` ignores it and draws its own style.

The chips' pictures are `src/assets/avatar/thumbs/<id>.jpg`, drawn by
`node scripts/avatar-thumbs.mjs` (`--sheet out.png` for a large sheet of all). The face mesh's
needs `make seg-assets` and `sh scripts/face-fetch.sh` first.
Run it after adding an avatar or changing a look.

**The wireframe's net.** GNM has 17,821 vertices: drawn as lines, all of them, the
head is a solid blob. `src/avatar/coarse.js` picks about a thousand, closer
together round the eyes and mouth, and joins those whose areas touch. The net
indexes the head's own vertices, so every expression moves it at no extra cost. A
dark, partly see-through fill of the same net hides the lines behind.

**What it costs a receiver.** The senders choose how many 3D heads there are, and
each is worked out on the page's own thread, so together they get at most 40% of
it (`HEAD3D_SHARE`): beyond that every head is drawn less often, down to 5 times a
second. Not measured on a phone.

![The ready-made characters](avatar-styles.jpg)

## Recipes and styles

A **recipe** (`src/avatar/recipe.js`) says everything about an invented character: style,
colours, haircut, beard, glasses, accessory, clothes, marks, and about twenty
proportions from 0 to 1. `whole()` fills in what is not said. On the wire it is 61 bytes
(84 characters, version first, one byte a number) in `p` of `avatar-frame`, the field
that *Looks like me* uses: when it changed, then once a second. A host relays it
unread; any bytes at all decode to somebody. The lists (`HAIR_STYLES`, `TOPS`…) are
part of the format: **only ever add at their end**.

`make.js` turns a recipe into a head, with a picture behind it in the same style
(`decor.js`) while no scene is chosen. Two kinds draw them:

- **Natural and film**: the GNM head below. *Film* (`film.js`) gives it larger eyes and
  softer, rounder features before anything else is made.
- **Anime, manga, comic, painted, sketch** (`toon-head.js`): a head of its own, a
  distance field (`shape.js`) made into one mesh. Its face is **drawn**, not
  modelled: `toon-face.js` paints eyes, brows, nose and mouth from the blendshapes on a
  canvas that lies on the head, as an animator would. Light comes in two tones with
  an ink outline; manga adds screentone, comic dots, painted brush strokes and paper,
  sketch hatching.

**Hair** (`hair.js`) is the same for all: locks that grow from the scalp, each following a
flow (parting, crown, ties), pushed out of the head and shoulders, 26 cuts. The drawn
heads make thick locks of them, the natural ones a few hundred ribbons with **single hairs** over them (`strands.js`, below).
It hangs and swings with the head, and moves a little in the air, except for who asked
their device for less movement (`prefers-reduced-motion`). **Clothes** (`wear.js`) and
**accessories** (`props.js`) are shared too.

All of it is computed on the receiver: no model or picture is downloaded but the GNM
head's file.

## The avatar studio (`src/avatar/studio.js`)

*Create my avatar*, under the avatars in the call and in Settings (both documents), or
the empty *My own avatar* chip. A dialog with the head beside its controls: style, face,
eyes, hair, extras, outfit. The head is the call's own renderer; it looks at the
pointer and blinks, or follows your face while a camera of this page is tracked
(`FaceAvatar.watch()`).

- **Surprise me**: `randomRecipe()`, in the style chosen.
- **Start from my face** (`FaceAvatar.measure()`): measured like *Looks like me*, then
  turned into a recipe (`likeness.js`) that one can change. It uses the camera that
  is on, or opens one and lets it go. In the preferences window during a call it says to do it
  in the call: a second capture would take the call's camera.
- **Save and wear** stores the recipe as its wire text in `avatar-custom`, a small picture for the
  chip in `avatar-custom-thumb`, and picks `custom`. Other windows follow through `storage`.

The options' pictures (`src/assets/avatar/studio/`) are made by
`node scripts/avatar-thumbs.mjs --studio`: run it after adding an option or changing one's look.

## The GNM head

Google's GNM head, a real 3D head with eyeballs, teeth and a tongue: the natural and film
avatars, the blue head and the wireframe.

**The asset.** `src/assets/avatar/gnm-head.bin` (2.7 MB, committed, loaded the
first time a 3D head is drawn) is baked by `make gnm-head`
(`scripts/gnm-convert.py`) from GNM Head v4.0's *OpenXR variant*: the
17,821-vertex mesh with 68 named expressions. That variant is why no learned
mapping is needed: `ARKIT_TO_GNM` in `src/avatar/gnm-head.js` is a table of
names. Expressions are stored sparse (they touch 7% of the vertices), identity
is cut to 8 components. GNM has no hair, brows, clothes or colour; the script
adds hair (three short styles and a long one), brows and a shirt as patches of
GNM's own surface pushed out along the normal, so they follow the face, plus
baked ambient occlusion. Apache-2.0: the licence and the statement of changes
are in `src/assets/avatar/`. The hair and shirt patches are no longer drawn: `gnm-wear.js`
dresses the head with the hair, clothes and accessories above.

**Drawing.** One WebGL context for all heads (Three.js, the vendored build),
rendered in turn and copied onto each avatar's own 2D canvas; released with the
last head. Expressions, head and eye rotation and normals are computed on the
CPU. A draw happens at most ~30 times a second, 5 when nothing moves. While the
module loads, when it cannot, or once its context is lost, the cartoon is drawn.
A peer's face shape, hair and eye colour come from a hash of the peer id, like
the palette: a different face per peer, **not that person's face**.

**Finer shading** (`src/avatar/gnm-shading.js`, always on; `?shading=plain` or
`localStorage['avatar-shading'] = 'plain'` leaves it out, for comparing) edits Three's
physical shader: skin with slow colour patches, faint relief and lip creases; hair that
shines in bands across its strands. Computed from the head at rest: no
download, nothing on the wire. Each layer of detail fades before it is smaller than a
pixel. If a new Three.js no longer matches, the plain material is used.

- **Light under the skin**: pre-integrated scattering (Penner 2011, with d'Eon and Luebke's
  skin profile). `scatterPicture()` works out once how bright a ball of skin is by the
  light's angle and its own roundness; `roundness()` measures the head's at every vertex.
  So the shade is red where the face is tight (nose, ears), and shadows have a warm edge.
  Without shadows (`light`, a slow computer) a simpler sum does it.
- **The key light is a window, not a point**: `scatterPicture()` has a second half worked out for
  a light 50° wide (`largeLight()`), so the edge of the shade is softer at no cost. Its shine on the
  skin is taken from the point of the window nearest to the mirrored view (Karis 2013): one wide,
  even patch instead of a spot. Shadows on skin have a wider edge (16 samples). Without shadows
  (`light`) it stays a point.
- **Hair light** (`HAIR_LIGHT`): light leaves a hair three ways (Marschner 2003, in the short form
  of Karis 2016): off its surface in the lamp's colour, a band nearer the root; once through and
  back in the hair's own colour, a wider band nearer the tip; straight through, so hair glows
  where a lamp behind comes round its edge. What is lost on the way through keeps black hair
  black and makes red and fair hair shine in their colour. Without shadows (`light`) and on a
  photo's hair the two simple bands (Kajiya-Kay) stay.
- **Folds** (`foldPicture()`, `fold()`): lines on the forehead when the brows rise, between
  them in a frown, beside the eyes in a smile; as deep as the expression is strong.
- **Skin that is pulled or pushed together** (`PULL`): where an expression squeezes the skin
  (under the eyes in a smile, the forehead, between the brows) it gets redder and rougher, with deeper pores;
  where it stretches (lips and cheeks in a smile) paler, smoother and shinier. The measure is free:
  a vertex's normal arrives as long as the area round it, and the shader compares that with the
  face at rest. Seen in a large picture, hardly in a small tile. Not without shadows (`light`), nor on the statue, which has no folds either.
- **Tone curve** (`CURVE`): the stage's takes up to 0.04 off every channel, most of what
  dark skin has in blue: it turned orange, and black in the shade. Skin, hands, brows and hair
  lose less than half of that where they are dark, and nearly all of it where they are bright,
  or fair skin and red hair turn pale.
- **Beards** end in hairs, not in an edge.

*Looks like me* with a photo and the drawn styles have none of these. **Tried and
dropped**: wider red shadow edges (they read as a rash), deeper and redder folds (scratches).

Part of it follows [Nobody](https://github.com/EddizEge/nobody) (MIT), a portrait drawn live
with WebGPU. That project itself needs a dedicated graphics card and gigabytes of memory, so
only what fits a tile in a call was taken, rewritten for WebGL:

- **Colour from melanin and blood** (`src/avatar/skin-tone.js`): a two-layer model of skin gives
  the nose, cheeks, ears, lids and neck their own colour from the one you chose. Worked out once
  per head, on the vertices. The same blood shows less on darker skin.
- **Two layers of shine** (`SKIN_SHINE`): a narrow one from the skin's oil, a wide one from its
  rough surface, both widened as if the lamps were large. Light from behind meets the face's
  down: a soft glow instead of a white stripe.
- **Pores** (`vxSlope`): their slope is worked out, not measured between pixels.
- **Brows and lashes as single hairs** (`src/avatar/brow-lash.js`): 380 a brow and 62 a lid, on
  the skin they grow from. One thinner than a pixel is drawn a pixel wide and fainter.
- **The hair as single hairs** (`src/avatar/strands.js`): up to 9000 a head, some short at the
  hairline, some astray. Each follows one lock on a path of its own; the graphics card
  reads that lock's path from a small texture, so a hair costs the processor nothing.
  Half of the ribbons stay underneath as filling and still cast the shadow. A smaller picture draws
  fewer hairs. Deep hair is darker, fair hair less so, and light comes through from behind.
  *Looks like me* has them in its photo's colours. Not for the drawn styles, the statue, a
  phone (`light`) or a slow computer: ribbons alone.
- **The cornea bends the view of the iris** (`EYE_DETAIL`) and gathers the light on its far side.

The skin's part, brows and lashes are for the natural and film avatars and for *Looks like me*
without its picture; a photo has its own skin and brows. The eyes are for all but the drawn styles and the statue.

![Without above, with below](avatar-shading.jpg)

**Eyes** (`EYE_DETAIL`): iris fibres, a dark rim and a soft pupil from the distance
to the eye's axis; a white that reddens toward the corners; a window-shaped
reflection on the cornea's own dome; shade under the lids. `lidEdges()` finds three
vertices on each lid's edge once per head file (about 40 ms), and a parabola through
them follows every blink. **Shadows**: the main light casts, from a 512 px shadow
map that follows the head, so a chin shades the neck and shirt and long hair
the cheek. Ten steady samples replace Three's dithered five.

`node scripts/avatar-preview.mjs` draws these pictures and times a frame (`--gpu` for the
machine's own graphics chip). Measured in **software rendering only** (SwiftShader, 4 cores),
median milliseconds a frame; "before" is the version without the large light, the three-way hair
light, the folds and the pulled skin, timed in turns with the new one, three rounds:

| | before | now |
|---|---|---|
| one head, 320x240 | 244 | 252 |
| one head, 640x480 | 476 | 507 |
| one head, 1280x960 | 1126 | 1165 |
| one head, 640x480, `light` | 181 | 179 |
| four heads, 320x240 each | 826 | 855 |
| four heads, 640x480 each | 1515 | 1701 |

So 3 to 7 % for one head, up to 12 % for four large ones, nothing for `light`; rounds of the same
code differ by up to 7 %. The expression's work on the processor did not change (1.4 ms a head).
Without any finer shading (`?shading=plain`) a head costs less than half: 203 ms at 640x480,
366 at 1280x960.
Making a head takes some 0.1 to 0.2 s longer.
**Not measured on a real graphics chip or a phone.** Two things keep it in hand: a
computer whose draws take over `SLOW_MS` (`stage.js`) drops to fewer locks and
no shadows, and a phone starts there (`light`).

**Checked** by closing the loop: 3D heads in known poses, shown to the real Face
Landmarker, read back as the same expression on the same side (blinks, one-sided
smile, jaw, pucker, gaze, mouth left) and the same yaw/pitch/roll (within ~3°).
Brow-down reads as "brows not up", and look-up only weakly.

**Not known yet.** Cost on real devices: the deformation measured 3–8 ms a frame
in a cloud container, per head, on the main thread — the first thing to watch
with several avatars on a phone. The GPU cost was only seen in software
rendering. Moving the deformation to the vertex shader is the next step if it is
too much.

## Virtual background

An animated scene chosen in the usual picker (`video-background`) is drawn behind
the head, in both styles, by every receiver for itself. The sender adds `b` to each
`avatar-frame`: a built-in scene's id and, when a scene light is chosen, `@` and that
light (`office`, `office@evening`, `office@18.25` for the clock's hour). Up to 20
characters, about 4 kbps more. "Match my room" is a neutral day: no picture is
measured. Nothing new is stored or restarted; the choice is read at every draw.

**Blur, your own picture and scenes you added are not shown**: the others do not have
them, and sending them would be sending a picture. The avatar keeps its plain backdrop,
on your own screen too, and the app says so when you pick one. An older host drops `b`,
an older receiver ignores it.

`src/avatar/backdrop.js` draws the scenes on **one** WebGL context for all avatars
(a second one beside the 3D heads'), released with the last. Same scene and light = one
shared picture. Redraws are rationed for the page (10 a second, 5 on a phone, fewer when
one is dear on the processor), whatever the number of avatars, and at most 4 scenes
are alive (2 on a phone). Until a scene is ready, or where it cannot be drawn, its still
from the picker stands in (soft: 192 px wide). A 3D head takes part of the chosen scene light.
The cost on a real graphics chip or a phone is **not measured**.

### It turns with the phone

The same turn as behind the camera's picture (*The room turns with the phone* in
`docs/video-effects.md`): the same sensor, limits, switch (**Settings → Video → Move the
background with my phone**) and iOS prompt, and on any device a drag of your own picture.
`backgroundTurnable()` in `main.js` decides for both. Only behind an animated scene.

**Wire.** `v` in each `avatar-frame`: yaw, pitch and roll in one uint32, the bits of a
keyed frame's tilt strip (`VideoEffects.encodeTilt()`), absent when nothing turns the
scene. Up to 15 characters, about 3 kbps more. The host relays it, an older one drops it,
an older receiver ignores it: the scene stands still there. Each receiver eases it like
the head, so both move together; your own tile goes the same way and shows what the
others see.

**Drawing** (`src/avatar/backdrop.js`). An avatar that turns has a picture of its own, no
longer shared. Five redraws a second would be a slide show, so each is drawn 12% larger
than what shows (`overscan`, about 3° on every side) and, until the next one, moved to
where the phone has got to (`moveBetween()`: exact in the middle, 4 px off at the sides
2.3° away, measured). While one is more than 0.6° behind, the page redraws up to 15 times
a second instead of 10 (5 on a phone), the one that is furthest behind sooner. A turn
faster than the margin waits at it: the picture's edge never shows. The still picture
moves too, less far.

**Not tried on a real phone**: the direction and size of the turn were checked with made-up
sensor events and rendered pictures only.

### Walking round an avatar

Drag a peer's tile to walk round their 3D head and the scene behind it: all the way
round, as many times as you like, up to 80° from above and 45° from below (over the top the
picture would be upside down, from further below the body is hollow). The wheel (or two
fingers) comes nearer, to half the distance; a double-click or two taps stand in front again. Each device draws
the avatars it sees, so this camera is **each viewer's own**: nothing is sent, nobody
else sees it, and any sender will do, an older build's too.

- **Where not**: camera video, *Only your head* and the pixelated face (flat pictures), the
  cartoon (a flat drawing), and tiles in a strip, where a drag scrolls.
- **Your own avatar**: dragging your own tile still turns the scene for everybody. The *Look around
  your avatar* button on it gives the drag to a walk round yourself instead (`setSelfWalk()`),
  seen by you alone; pressed again, you are in front again. It needs a 3D avatar on the stage: the
  small self-view badge has no button (its drag moves it), so pin yourself first.
- **By hand**: `VideoEffects.attachOrbit()` with `around: true` (`WALK_LIMIT`), wired by
  `wireAvatarWalk()` in `main.js`, kept per peer in `_avatarWalks`, handed to the renderer
  with `setAround({ yaw, pitch, zoom })`.
- **The head**: `walkRound()` in `src/avatar/stage.js` moves the camera on a circle about
  the head, after the hands are placed (they are placed for the front camera). The light stays
  in the room, also for the drawn styles (`seenKey`).
- **The scene**: `seenFrom()` in `src/avatar/backdrop.js` adds the walk to the sender's phone
  turn, and `view.around` in `src/scenes/engine.js` moves the scene's camera round a point 0.9 m
  ahead, so near things pass before far ones. Redrawn up to 30 times a second while the hand
  moves. A scene drawn by its old shader, or a still picture, only turns.
- **Scenes that end somewhere** never show it: `walk: { side, above, below }` in the catalogue
  is how far they can be looked at. To the sides such a scene swings out to its end and is
  in front again when the viewer is behind the head (a sine: no jump, however many turns); up
  and down it slows down on the way to its end.

| Scene | All the way round | Limit | Missing |
|---|---|---|---|
| Island | yes | none | nothing |
| Office | yes | none | bare walls behind (#320) |
| Cyber café | yes | 15° from below: the camera goes under the table | bare and dark behind (#321) |
| Neon rain | no | 57° to the side | the back of the room is black (#319) |
| Mountain | no | 24° to the side, 25° from above | no land behind (#317) |
| Countryside | no | 27° to the side, 25° from above | no land behind (#318) |

The back of a photo's hair (*Looks like me*) is partly invented, and has not been looked at with
a real photo.

Looked at in pictures from software rendering. **Not tried** on a real graphics chip or phone.

## Only your head (`avatar-head-only`)

*Only replace my head*, in the avatar picker of the call and in **Settings → Video**,
off by default. Your camera's picture **is** sent then, as ordinary video, with the
avatar's head in place of yours: your body, your hands and your room are the real ones.

![The camera above; below, your room, blur and a scene](avatar-head.jpg)

**Where it sits.** `FaceAvatar.startHeadSwap()` takes the camera and returns a stream
that stands for it. It comes **before** the background effect, so every background
works (blur, pictures, scenes, your own), and so do keyed sending, the mesh and the
relay, with nothing new on the wire. None of them ever holds a picture with your face.

**Pixelated face** (the `pixel` chip) goes the same way whatever the switch says, so the
switch is hidden while it is worn. No wipe and no avatar: every block touching the egg
around your head (`pixelate`, 8 blocks across) takes the average colour under it. Your
real hands are still put back in front. **Pixelated area** (a slider under the picker and in
Settings, `avatar-pixel-size`, 50–120 %; under about 80 the chin and cheeks show) scales that outline around the middle of the face;
the blocks keep their size.

**Face mesh** (the `mesh` chip) goes this way too, for its look only: the net of MediaPipe's
468 landmarks is drawn over your face, eyes, brows, lips and outline in a second colour
(`src/avatar/face-mesh.js`). Your face **shows**, and the chip's name and a line under the
picker (`.avatar-mesh-hint`, both documents) say so.

![A rendered head: from the front, turned, mouth open and one eye shut](avatar-mesh.jpg)

- **Which points are joined** comes with the vision runtime (`FaceLandmarker.FACE_LANDMARKS_*`):
  nothing to download, nothing on the wire.
- Triangles seen from behind are left out, those seen edge-on are fainter.
- Small shakes are calmed point by point (`steady()`), for the reason given under *Steadiness*.
- Nobody is hidden, so none of the rules below about a lost face apply: no wipe, no blur, no
  mosaic. The picture goes on without the net until the face is found again.
- Everybody found gets a net each; your real hands pass in front of it.
- Changing from it to *Pixelated face*, or to an avatar with *Only replace my head* on, covers
  you from the next picture on, with no restart.

**One picture at a time.** The tracker copies a frame, looks at that copy, and the head
is drawn on that same copy in the same task: a fast head is never ahead of its avatar.
So the video runs at the tracker's rate (up to 30 a second on a computer, 24 on a
phone, down to 10 when it is slow).

1. **Wipe** (`wipeHead`): an egg around the head, hair included, is placed from the pose
   and filled with the colours around it (Laplace's equation on a 40 x 40 grid).
2. **Draw**: the 3D head through MediaPipe's own camera (63° field of view), 1.16 times
   life size, no shirt, its neck fading into yours; or the cartoon head alone. The 3D
   head takes some of the room's brightness.
3. **Your real hands in front** (`cutHands`): MediaPipe's Hand Landmarker looks at the
   same copy, whatever *Show my hands* says (its 7.8 MB model loads after the face runs;
   without it a hand stays behind the avatar). Before the wipe, the hands on the head are
   cut out along their 21 landmarks, forearm included, and put back over the avatar. A
   hand more than 10 cm further than the head is taken as behind it. With a hand in view
   both models run on every picture, so the video slows down where they are slow.

A hand can hide the face from the tracker. While one is over the head, the avatar keeps
its last place for up to 2 s, a little wider, instead of the blur below.

*Looks like me* works here too: you are measured on the same frames, before the wipe, and
the numbers stay on your device (the others get the finished video). Until you are
measured the cartoon stands in.

**Several people in view.** Whoever sits next to you is covered too, with nothing to switch
on: `MAX_FACES`, 5 people on a computer and 3 on a phone or tablet, you included. Each gets
another avatar, of the same kind as yours while there are any left, then of the kind most
like it (`guestAvatar()`, `GUEST_KINDS`: *film 1* → *film 2*, *3*, *4*, then *face 1*; *Looks
like me* → ready-made faces; pixels stay pixels), driven by their own face. No two people
wear the same one. From the second guest on, the 3D head is the simpler one phones get.

![Above, the camera; below, what is sent](avatar-two.jpg)

- **Who is who** (`assignFaces()`): MediaPipe does not say. The nearest to the camera when
  it starts is you; from then on each face goes to the person who was closest to it at the last
  look. Somebody lost gets their avatar back when they are found near that place, the
  further the longer they were away (20 cm, plus 80 cm a second). After 10 s
  (`GONE_MS`) they have left, and the next newcomer takes the free place: yours first.
  *Looks like me* measures you alone, never the guest.
- **One lost while the other is seen**: their avatar stays 0.4 s where it was, then a
  mosaic a little larger than their head covers that place, up to 10 s. So a guest who
  leaves leaves blocks behind for 10 s. Only when nobody at all is found is the whole
  picture blurred, as below.
- **Drawing** (`look()`): hands and outlines are read from the untouched picture, then
  every real head is wiped (a neighbour's head is not taken for the wall), then the avatars
  are drawn, the nearest last.
- **Steadiness**: MediaPipe smooths its landmarks only when it looks for one face, so small
  moves of a head are taken in part here (`steady()`), large ones at once.
- **Cost of the face model alone**, on this project's build machine without a graphics chip:
  27 ms a picture looking for one person, 31 ms looking for more with one there (the same for
  2, 3 or 5), then about 20 ms for each further person: 48 ms with two there, 67 ms with three,
  91 ms with four. Every head is drawn on top of that. Not measured on a real chip or a phone.
- **Faces further back** (`src/avatar/far-faces.js`, computers only): the model does not find a
  face narrower than about 9 % of the picture's width (its detector works on 128 x 128 pixels,
  and a wide picture fills only part of them). At MediaPipe's 63° that is some 80 cm in a 16:9
  picture. So the left and the right square of the picture, each as high as it, are looked at
  too, where the same face looks 1.8 times as big: some 1.4 m.
  - Each square has a model of its own, loaded 2 s after the start, which also follows whom it
    found. Who was found already is painted over first, and a find in the same place is dropped
    (the model goes on following a face that is painted over).
  - A find is moved to its place in the whole picture (`poseToWhole()`). MediaPipe turns a pose
    with its distance from the picture's middle; `TURN` (0.3 of the angle between the two lines
    of sight) is that turn, measured on rendered heads: 0.2 to 0.35.
  - A square with nobody in it is looked at every 0.6 s, one square a picture, so somebody
    further back shows for about that long when they come in. One with somebody in it is looked
    at in every picture.
  - Measured on six photographs of 22 people in groups of 3 to 5, in a 1280x720 picture: 0
    found in the whole picture, 21 with the squares (the last is in profile), nobody twice, also
    with the photograph moving. Through the whole of `startHeadSwap()`: all five of the group of five
    once the picture moved a little, four of them while it stood perfectly still.
  - Cost, same machine: about 10 ms a glance; with a group in the squares, 75 to 115 ms a picture
    more for 3 to 5 people. Memory of the two models: not measured.
  - Not on a phone or a tablet (two more models there is untried), nor in a picture that is not
    wider than high: there the 9 % still hold. A lower `minFaceDetectionConfidence` hardly helps.

**What never goes out**: the bare camera. Before a face is first found the picture is
blank or blurred; when the face is lost (turned away, hidden) the last picture stays
0.4 s (2 s behind a hand), then the whole picture is blurred until it is found. If tracking cannot start,
the camera turns off.

**Limits.** A sixth person (a fourth on a phone) is shown as they are, and so is **anybody the
tracker does not find** (further away than above, from the side, half out of the picture), or
has not found for 10 s. A face on a poster or a screen behind you can get an avatar. Two people can swap avatars if one of them moves fast while not seen. Hands are
followed for one pair only: a third hand in front of a face stays behind the avatar. Long hair below the chin and big hair stay
visible. The wiped patch is smooth, so it can show beside a small avatar on a busy wall.
The hands are cut along a drawn outline, not their true edge: **a thin line of your own
skin can show beside a hand or wrist**, finger edges can miss a little, and things you
hold (a cup, a phone) stay behind the avatar. A hand can come out up to four pictures
late, and a missed one is behind the avatar for that picture. *Show my hands* does nothing here.
Checked with drawn 3D people, one photograph of four people (still, with the real model) and photographs of real hands: **not tried on a live face**, nor timed on a real
graphics chip or a phone.

## Hands (`avatar-hands`)

**Settings → Video → Show my hands**, off by default, a choice of the **sender**
(everyone sees them, in either style). It applies live, with no camera restart:
the tracker reads the setting at every tick.

![Hands and tongue, 3D and cartoon](avatar-hands.jpg)

**Tracking.** MediaPipe's Hand Landmarker on the runtime already loaded, a second
7.8 MB model fetched when first needed and after the face is running. Up to two
hands, one a side; its `handedness` is anatomical on an unmirrored camera (checked
on photographs). A look every 2nd tick with a hand in view, every 4th without, and
further apart when one look is expensive: hands may lag, the face must not. If the
model cannot load, the avatar simply has no hands.

**Wire.** `h`, a second base64 string in `avatar-frame`, absent with no hand in
view: a version byte, then 70 bytes a hand (side, centre in camera space, 21
landmarks in mm). It is beside the 70-byte face frame and not in it because every
older build refuses a frame of another length. So an older receiver sees the face
without hands, and an older host relays the face and drops the hands. At 24 fps two
hands add 27 kbps of payload to the face's 13.

**Placing.** The shape comes from the world landmarks, the distance from how large
that shape is in the picture, with the 63° field of view MediaPipe's face geometry
assumes. A hand is drawn where the camera saw it *relative to the head*, at the size
it had there. Its depth estimate is rough, so the 3D hand is moved along the line of
sight to stay 15–42 cm in front of the face: same picture, no fingers inside a cheek.
While a hand is up the view opens by a third, and closes 1.5 s after the last one. A
hand that hides the face keeps the last expression.

**Drawing.** 3D: `src/avatar/hands.js` bends one modelled hand
(`src/assets/avatar/hand-left.glb`, 95 KB, the WebXR input profiles' generic hand,
MIT, unmodified; the right hand is its mirror image). Only bone *directions* are
taken from the landmarks, so noise bends a finger and never stretches it. Cartoon:
round strokes and a palm. Both add a sleeve toward an invented elbow.

## Tongue (`avatar-tongue`)

**Settings → Video → Show my tongue**, off by default, also the sender's. MediaPipe
has no `tongueOut`, so a small network of our own reads it: `src/assets/avatar/tongue.bin`,
**150 KB**, committed, the same on the web, the desktop app and phones. It is fetched the
first time the switch is on, and runs in plain JavaScript (`src/avatar/tongue.js`): no
WASM, no graphics card, no worker.

- **What it sees**: 64 px around the mouth, turned upright and scaled with the face. The
  crop hangs on the mouth's corners and the eyes, never on the lower lip: with the tongue
  out, MediaPipe lays the lip's landmarks on it.
- **What it says**: how sure it is that the tongue is out, and where the tip is.
- **What is made of it** (`createTongueState()` in `face-avatar.js`): a certain look acts
  at once, in or out. Doubtful ones are averaged over 70 ms, so that one of them alone shows
  nothing: out above 0.6, in below 0.4, between the two as before. The tip gives how far
  out, and which way: to a side, and `up`, 0 hanging, 0.5 straight at the camera, 1 pointing
  up, less what a turned or tilted head adds. All are followed as they are, small
  trembling aside. The renderer then eases the tongue over 22 ms (the face: 45 ms).
- **How it is drawn**: the 3D heads have a tongue of their own (`src/avatar/gnm-tongue.js`):
  a closed shape with a groove, small bumps, a wet shine and a paler underside, 2 to 4 cm
  long. It rests on the lip it passes, and bends down, to a side, or up over the upper lip.
  GNM's own tongue only pushes straight at the camera, where neither its length nor its
  movement shows; it goes down out of the way meanwhile. The drawn heads
  (`toon-face.js`) and the cartoon draw a flat one, the same ways.
- **Not read**: a rolled tongue.
- If the file cannot load, the avatar has no tongue and all the rest works
  (`avatarStats().tongue`).

**Wire.** How far out is the `tongueOut` byte that was there. The side is `t` in
`avatar-frame`, a whole number from -100 to 100, absent when straight. How far up is `u`,
1 to 100, absent when it hangs. An older build ignores both, and draws it hanging.

### Measured

On photographs, each judged by a network that never saw one by the same author, at the
threshold of the app. "In, hard" are mouths picked because they look like a tongue: wide
open, teeth, lips, food. "Ordinary faces" were not labelled one by one; some may well
have the tongue out.

| | tongue out, found | in, hard: false alarm | ordinary faces: said "out" |
|---|---|---|---|
| Colour rule (before) | 230 of 479 (48 %) | 13.1 % of 2739 | 4.4 % of 12721 |
| First network | 380 of 479 (79 %) | 3.8 % of 2739 | 0.85 % of 12721 |
| This network | 408 of 488 (84 %) | 6.3 % of 3015 | about 1.6 % (3892 looked at) |

The two networks were not judged on quite the same photographs: labels were looked through
again and some added. It finds more tongues and is wrong more often on hard still pictures.
The tip is 0.03 S off in the median across and 0.04 down (S: about half a face), and the
side was right for 139 of 146 tongues clearly to one side. The labels are one reader's.

**Up.** The first network read hardly any tongue as raised: the larger model that helped to
mark the tips had marked those in their middle. They were marked again by eye, and since people
hardly ever photograph one, more are made for the training (*Training it again*). Of the 14
real photographs with the tip clearly above the mouth's corners, 10 were found and 8 of them
drawn pointing up; of 345 tongues that hang, none was. **14 is few**: a webcam may be worse.

On video through the app's own code, 24 pictures a second:

- Stock clips of people talking (126 s): **1 flash**, two pictures long. The first network: 4.
- 4 stock clips with a tongue: **8 of 8** times out were found (first network: 7). None of
  these tongues points up.
- **Delay** from the first look that leans to "out" to a tongue that is drawn: 71 ms on
  average, 18 ms in the median, 234 ms at worst; back in: 75 ms (seven times, on three
  clips). Camera and tracking come on top.

A first version eased twice more: 199 and 217 ms. On a real face that was too slow. The
times and the threshold were chosen on these clips, so they flatter it a little.

**Speed**: 5-8 ms a look in Chromium on a small cloud machine, on one thread.

**Before this**, computers could use Google's GLR-small (45 MB with ONNX Runtime, on the
web only when asked for). It found 55 of 56 on Google's own four clips, where this network
was not tried, but took wide-open mouths for tongues on photographs.

**Not measured**: a real webcam, a phone, Safari, a dark room. `make tongue-test` opens a
page, for this computer only, that shows the crop, the answer and the time.

### Training it again

```sh
make face-assets
pip install torch torchvision mediapipe opencv-python-headless numpy
python3 scripts/tongue-train/data.py  <work folder>   # downloads the photographs of labels.csv
python3 scripts/tongue-train/train.py <work folder>   # writes src/assets/avatar/tongue.bin
```

Some twenty photographs show a tongue that points up or level. So `train.py` makes more
(`moved()`): a tongue that hangs, cut out, turned over and blended into a mouth without one.
Other pieces of faces are blended in the same way and stay "in", so that a seam by itself says
nothing.

`labels.csv` holds ids and labels, never a picture. **Never commit the photographs**: they
show real people. `train.py --test 0` (to 3) holds a quarter of the authors back and
measures on them. A new `tongue.bin` changes the numbers in the test *the network gives the
same numbers here as where it was trained*: the script prints them. The mouth's crop is
built twice, in `data.py` and `tongue.js`: change both or neither.

## Known gaps

- **What the new heads cost on a real graphics chip or a phone was never measured**, nor
  several of them at once (see *Finer shading*). *Start from my face* was tried with
  drawn stand-ins only, not with a real webcam.
- **Hands on real devices**: the cost was only seen in software rendering (about
  300 ms a look, against 76 ms for the face), which says little about a real chip.
  Crossed hands, a hand edge-on and fast gestures were not tried.

- **No lip sync guarantee.** Frames ride a reliable, ordered data channel through
  the host, audio rides RTP peer to peer; there is no shared clock or playout
  delay. In practice the avatar runs a hop behind the voice.
- **One hop through the host** for every frame between two non-hosts, and
  head-of-line blocking on loss. An unreliable, unordered channel per pair would
  suit this traffic better.
- **Switching mode restarts the camera** — peers see the tile drop and return,
  as for Full HD.
- **Untested on real devices**: tracking quality, CPU/battery on phones, Safari
  and WKWebView (`captureStream` on a 2D canvas). Left/right has been checked on
  a rendered face only (above).
- **Only *Looks like me* looks like its sender** (`docs/avatar-lookalike.md`); with the others
  nothing of the sender's appearance is sent. In the *real* style it sends a still picture of
  their skin and hair, in the others a drawing made from it.

## Tests

`virtual background`: what is named and refused, drawing behind both styles, the wire
and the relay, one shared context (`@slow-gl`). `front and back camera`: the flip.

`the scene turns with the phone`: the wire and its refusals, the direction on the still
picture, a moved picture against a fresh redraw (`@slow-gl`), the sensor started, sent,
flipped and stopped, the drag on a computer.

`head over the picture`: nothing of the face left in any style, the rest of the picture
untouched, blur when no face is found, the camera published and released, the effect
fed with the replaced picture, a failed start, a late switch, a flip, the switches. The face
mesh: always video, its warning, the face still there, no blur when lost, covered at once by
another choice, a guest's, a hand in front, small shakes.

`hands`, `tongue`: the codec and its refusals, the position recovered from a
projected hand, each side drawn on its own side in both styles, the relay, drawn 3D
hands read back by the real Hand Landmarker (skipped when not staged), and both
switches. `reading the tongue`: the network against the numbers of its training, a tilted
and a moved mouth, when it comes out and goes in, a quick move, how far, to which side and how far up,
a file that does not load, up and down in four styles. `3D head: the further out the tongue`: the lower it hangs.

`tests/e2e/unit-avatar-studio.spec.js`: recipes on the wire, the custom avatar here and at a
receiver, when its recipe goes out, *Looks like me* in every style, and the studio in both
documents (saving, cancelling, keys, starting from a face, whose camera it uses).

`tests/e2e/unit-avatar-walk.spec.js`: walking round a peer's avatar with a mouse, the wheel
and two fingers, which way head and room go, where it is off, and that nothing is sent.

The `3D head` group covers the name table against the baked file, movement and
side, the single shared context and its release, both fallbacks and the opt-in.

`tests/e2e/unit-face-avatar.spec.js`: the codec (round trip, clamping, malformed
input), `poseFromMatrix`, the renderer (live track, sequence ordering, that the
picture changes with jaw, yaw and blink), and `main.js`'s wiring (tile from
frames, `video-stop`, staleness, the host's relay and rate limit, avatar mode
publishing no video, a failed start turning the camera off, the solo
self-view and its captions), the Settings switch in both documents, the restart
on a change (direct and through `storage`) and the Preview. One test loads the real runtime and
model on a faceless canvas camera; it is skipped when they are not staged.
