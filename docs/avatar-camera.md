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

**Settings → Video → Avatar camera** (both the in-page modal and the desktop
preferences window; `FaceAvatar.renderModeToggle()` draws both). It stores
`localStorage['avatar-mode'] = '1'`, or nothing when off. `?avatar=1` on the URL
turns it on for one page load without writing the key. Switching it restarts a
running camera into the new mode (`onAvatarModeChanged()`, from the switch or
from the preferences window through `storage`).

Turn the camera on and **your own avatar appears at once** in your self tile,
alone in a room or not: "Loading your avatar…" while the runtime and model
arrive, then "Looking for your face…" whenever no face is in view. **Settings →
Video → Preview** shows the avatar too, outside any call.

If tracking cannot start (no runtime, no model, no `captureStream`), **the camera
turns off** with a message — it is never sent as video instead: someone who
chose an avatar may have chosen it precisely not to show their face.
`avatarStats()` in the console reports the sending rate, detection time and
payload bandwidth.

The model (`face_landmarker.task`, 3.6 MB, Apache-2.0) is fetched by
`make face-assets` / `scripts/face-fetch.sh` into `src/assets/seg/`, pinned by
sha256 and gitignored. `make dev`, `make run-web` and the Vercel build stage it;
`make cap-sync` strips it from the mobile bundles, which fetch it from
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
| 4–55 | the 52 ARKit blendshapes, 0–1 as 0–255 (`FaceAvatar.BLENDSHAPES`; MediaPipe reports 51 — `tongueOut` stays 0) |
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
effects pipeline. Every path that could publish the camera as video —
`p2pPublishVideo()`, `reconcileVideoTopology()`, the host calling a newcomer,
`video-call-peer` — stands down while `avatarSending()`. Background changes are
saved but not applied, the self tile's background button is hidden, and the
camera flip is disabled.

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

## Known gaps

- **No lip sync guarantee.** Frames ride a reliable, ordered data channel through
  the host, audio rides RTP peer to peer; there is no shared clock or playout
  delay. In practice the avatar runs a hop behind the voice.
- **One hop through the host** for every frame between two non-hosts, and
  head-of-line blocking on loss. An unreliable, unordered channel per pair would
  suit this traffic better.
- **Switching mode restarts the camera** — peers see the tile drop and return,
  as for Full HD.
- **Untested on real devices**: tracking quality, CPU/battery on phones, Safari
  and WKWebView (`captureStream` on a 2D canvas), and left/right of the
  blendshapes against a real face (the code assumes MediaPipe's "Left" is the
  subject's left, at +x in camera space).
- **The avatar is generic.** Nothing of the sender's appearance is sent. A
  personal avatar (a GNM identity, a photo-textured mesh, a chosen character)
  would be sent once, not per frame.

## Tests

`tests/e2e/unit-face-avatar.spec.js`: the codec (round trip, clamping, malformed
input), `poseFromMatrix`, the renderer (live track, sequence ordering, that the
picture changes with jaw, yaw and blink), and `main.js`'s wiring (tile from
frames, `video-stop`, staleness, the host's relay and rate limit, avatar mode
publishing no video, a failed start turning the camera off, the solo
self-view and its captions), the Settings switch in both documents, the restart
on a change (direct and through `storage`) and the Preview. One test loads the real runtime and
model on a faceless canvas camera; it is skipped when they are not staged.
