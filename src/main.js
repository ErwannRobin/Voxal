/* voxal – main.js
 *
 * Topology:
 *   Signaling      : star (host ↔ each peer via DataConnection)
 *   Audio          : full mesh (every peer ↔ every peer via MediaConnection / Opus) — ALWAYS, never SFU-routed
 *   Video / screen : full mesh by default; optionally routed through Cloudflare's
 *                    Realtime SFU per selectVideoTopology()'s decision — see
 *                    docs/video-routing.md. Cloudflare identifiers never appear
 *                    in this protocol; only the opaque `topology`/`providerRef`
 *                    fields below cross the wire, and only for video/screen.
 *
 * Data protocol:
 *   hello        { pseudo, protocolVersion,        joiner -> host on connect
 *                  appVersion, caps, keyedOffer }  (and to every new host)
 *   peer-list    { peers:[{id,pseudo,              host -> joiner (reply to hello)
 *                  protocolVersion,appVersion,
 *                  videoActive?,screenActive?,
 *                  videoTopology?,screenTopology?,
 *                  videoProviderRef?,screenProviderRef?,
 *                  caps?,keyedOffer?}],            caps/keyedOffer only when known
 *                  hostId, hostPseudo, deputyId, successorIds,
 *                  hostVideoActive, hostScreenActive,
 *                  hostVideoTopology, hostScreenTopology,
 *                  hostVideoProviderRef, hostScreenProviderRef,
 *                  hostCaps, hostKeyedOffer,
 *                  protocolVersion, appVersion }
 *                  caps: what this device can do for others, e.g. ['keyed-video-1']
 *                  = it can draw a sender's scene behind a keyed camera picture.
 *                  'keyed-tilt-1' = it also reads the tilt strip a keyed frame may
 *                  carry (the sender's phone's turn, drawn into the top edge).
 *                  'keyed-sfu-1' = it keys through the relay too: as a receiver it
 *                  pulls a sender's keyed relay track itself, as a host it relays
 *                  the offer's `ref` (an older host sanitises it away).
 *                  keyedOffer: { epoch, scene, look, edgeE, size, tilt, ref? } | null — what a
 *                  sender would key, if a receiver says it is ready for it. scene
 *                  is null while the sender holds keying back (blur, an image, a
 *                  green shirt): its keyed track then carries the plain composite.
 *                  hello is authoritative (saying nothing = none); a peer-list is
 *                  not (tilt: true means the keyed frames carry that strip, and the
 *                  epoch changes whenever it flips): a missing caps keeps what was known, and a missing
 *                  keyedOffer means none only from a host that has the capability,
 *                  outside the post-migration settle. `ref` only when the camera goes
 *                  through the SFU: {sessionId, trackName} of the sender's keyed relay
 *                  track, once it is published (it is, while a receiver wants it).
 *   peer-joined  { peerId, pseudo }               host -> all existing peers
 *   peer-left    { peerId }                       host -> all
 *   talking      { peerId, active }               non-host -> host (relayed to all)
 *   pseudo       { pseudo }                        non-host -> host (relayed as peer-renamed)
 *   peer-renamed { peerId, pseudo }               host -> all
 *   heartbeat    { at, deputyId, successorIds }   host <-> peers
 *   redirect     { hostId, hostPseudo }          non-host -> misdirected joiner
 *   room-published { roomId }                   host -> all (lobby ID changed)
 *   video-mode   { enabled }                    host -> peer (toggle video mode, dev only)
 *   video-offer  { peerId, topology, providerRef? } peer -> host (relayed) — peer started camera.
 *                  topology: 'p2p' (default, expect a MediaConnection) | 'sfu' (subscribe via
 *                  the Cloudflare SFU router instead — see sfuSubscribeVideo()). providerRef is
 *                  {sessionId, trackName}: opaque SFU-internal routing identifiers, read only
 *                  inside the SFU router functions. A subscriber MUST have it — without naming
 *                  the remote track there is nothing for the SFU to forward.
 *   video-stop   { peerId }                     peer -> host (relayed) — peer stopped camera
 *   video-keyed  { peerId, offer }              peer -> host; host relays to all others
 *                  with peerId = the SOURCE connection (never the claimed one), and
 *                  sends its own to everyone. A sender's keyedOffer changed (null =
 *                  it keys nobody). The host stores it for the next peer-list and
 *                  passes at most 2 non-null offers per second per source; a sender
 *                  sends at most one a second, since a dropped one could be its last.
 *   video-keyed-ready { peerId, to, ok,         receiver -> host -> `to` only
 *                  call, epoch, scene }         "I can draw your scene on THIS call
 *                  (the mesh MediaConnection's connectionId), for THIS offer epoch,
 *                  with THIS scene compiled" — or ok:false, "stop keying me".
 *                  Re-sent every 10 s and to every new host; a sender forgets one
 *                  after 25 s. Through the SFU, call is 'sfu': "publish your keyed
 *                  track, I will pull it" — the receiver switches its own pull.
 *   audio-check-request  { peerId, from,        viewer -> host (relayed to target); dev only
 *                          durationMs }
 *   audio-check-response { peerId, report,       target -> host (relayed to requester); dev only
 *                          declined, from }
 *   device-info-request  { peerId, from }       viewer -> host (relayed to target); dev only
 *   device-info-response { peerId, info,        target -> host (relayed to requester); dev only
 *                          declined, from }
 *   log-session-request  { peerId, from,        viewer -> host (relayed to target); dev only
 *                          fromPseudo }
 *   log-session-stop     { peerId, from }       viewer -> host (relayed to target); dev only
 *   log-session-response { peerId, granted,     target -> host (relayed to requester); dev only
 *                          reason, from }
 *   log-entries          { peerId, entries,     target -> host (relayed to requester); dev only
 *                          from }
 *   log-session-end      { peerId, reason, from } target -> host (relayed to requester); dev only
 *   chat         { id, text, replyTo }          peer -> host; host stamps the sender and fans out
 *   chat         { id, peerId, text, at,        host -> ALL, the sender included (the echo is its ack)
 *                  replyTo }                    `replyTo` is the id of the message being answered
 *   chat-history { messages:[...] }             host -> joiner (reply to hello) — the transcript so far
 *   chat-react   { msgId, emoji }               peer -> host; relayed to all as { msgId, emoji, peerId }
 *   chat-typing  { active }                     peer -> host; relayed to all others as { peerId, active }
 *   avatar-frame { peerId, f, h?}                peer -> host; host relays to all others with peerId =
 *                  the SOURCE connection (≤ AVATAR_RELAY_MAX_PER_S a second per source). PROTOTYPE,
 *                  opt-in (avatar-mode): the sender's camera publishes no video; `f` is one
 *                  FaceAvatar frame (base64, 70 bytes: blendshapes + head pose), and each receiver
 *                  draws the head itself. `h`, only while a hand is in view, is the sender's hands
 *                  (FaceAvatar.encodeHands); an older host relays the frame without it. A `video-stop` or AVATAR_STALE_MS of silence ends it. An
 *                  older host drops the message, so nobody sees the avatar through it.
 *
 * Dev-mode debugging: the host advertises `debugMode` in every peer-list and
 * heartbeat. When on, a device-info "i" button appears next to each roster name.
 * Snapshots (device / audio / network) are collected on demand only and each
 * peer can opt out of sharing via Settings → Advanced (default on). The same
 * panel can ask a peer for its live debug log; that stream is authorized
 * separately, per session, by an explicit prompt on the peer's own device.
 *
 * Host migration:
 *   When the host's DataConnection closes (or heartbeat times out), every peer runs
 *   `initiateHostMigration` which is idempotent and state-aware (`roomState`).
 *   The host publishes a sticky successor chain (`deputyId`, `successorIds`) in
 *   `peer-list` and heartbeat messages. On host loss, peers follow that authoritative
 *   chain instead of electing from local room state. The chosen successor calls
 *   `becomeHost()`; others call `connectToNewHost(newHostId)`.
 *   Migration succeeds only after the new host's authoritative `peer-list` arrives.
 *   Failed candidates are added to `_migrationExcluded` so later successors can take
 *   over. Audio MediaConnections to non-host peers are never touched, so audio
 *   survives the handoff.
 */

// --- TURN / ICE servers (metered.ca) ----------------------------------------

// Wire-protocol version exchanged in the `hello` / `peer-list` handshake. Bump
// ONLY when the data protocol between peers changes in a way that matters for
// interop. It is independent of VOXAL_VERSION (the app's display version): many
// app releases can share the same protocol version. Used for skew detection, not
// (yet) to gate behavior — keep protocol changes additive/tolerant so mixed
// rooms keep working.
// v3 added `chat-edit`. Additive and tolerant, as the rule above requires: a v2
// host drops the message it does not know and the correction simply does not
// land, rather than anything breaking — but the sender is then editing into a
// room that will not change, which is exactly the skew the hint exists for.
// v4 added `caps`/`keyedOffer` (hello, peer-list) and `video-keyed` /
// `video-keyed-ready`: a receiver drawing the sender's scene. Additive the same
// way — an older peer never advertises the capability, so nobody keys to it, and
// an older host drops the two messages, so nothing is keyed through it.
// v5 added `keyed-sfu-1`, the offer's `ref` and the ack's call 'sfu': keying
// through the relay. Additive too — without the capability on both ends and on
// the host, a relayed camera is never offered keyed, exactly as in v4.
const PROTOCOL_VERSION = 5;

const METERED_APP_STORE_KEY    = 'metered-app-name';
const METERED_API_STORE_KEY    = 'metered-api-key';
const METERED_STATUS_STORE_KEY  = 'metered-status';  // 'ok' | 'error' | null
const METERED_COUNT_STORE_KEY   = 'metered-count';   // number of servers when ok
const METERED_SERVERS_STORE_KEY = 'metered-servers'; // JSON array of ICE server objects
const TURN_FALLBACK_KEY         = 'turn-fallback';   // JSON RTCIceServer[] override for the free relay fallback ('[]' disables)
const ANON_TURN_URL_KEY         = 'anon-turn-url';   // override for the anonymous TURN credential endpoint

// How many separate times the browser has made the user answer a microphone
// prompt, and whether they have told us they know how to stop it.
const MIC_PROMPT_COUNT_KEY   = 'mic-prompt-count';
const MIC_HINT_DISMISSED_KEY = 'mic-hint-dismissed';

const JITTER_BUFFER_KEY     = 'jitter-buffer';     // 'auto' | milliseconds as a string ('0' = browser default)
const NOISE_SUPPRESSION_KEY = 'noise-suppression'; // 'rnnoise' | 'browser' | 'off'
// 'prefer-p2p' | 'allow-sfu' | 'p2p-only'. Governs CAMERA/SCREEN-SHARE routing
// ONLY — see selectVideoTopology() below. Voice/PTT audio never reads this key
// and is never routed through an SFU, under any value of this setting.
const VIDEO_ROUTING_KEY      = 'video-routing-mode';
const VIDEO_ROUTING_DEFAULT  = 'allow-sfu';
// Local-test-double override for the SFU allocation endpoints, mirroring how
// `localStorage['peerjs-server']` (see peerServerOptions()) points the mesh E2E
// harness at a local broker instead of the PeerJS cloud broker. Unset in
// production. JSON: { sessionUrl, trackUrl }.
const SFU_SERVER_OVERRIDE_KEY = 'sfu-server';
const MIC_DEVICE_KEY        = 'mic-device-id';
const CAMERA_DEVICE_KEY     = 'camera-device-id';
const SPEAKER_DEVICE_KEY    = 'speaker-device-id';
const DEVICE_LABELS_KEY     = 'media-device-labels';
// Transient. Main window → desktop preferences window: "a call is live, do not
// touch the capture devices". settings.html runs in a SEPARATE WebView, and on
// macOS a getUserMedia there reconfigures the shared capture session and kills
// the main window's live tracks — which is what made opening Preferences during
// a call drop both audio and video. Cleared on leave and on load (see below).
const ROOM_ACTIVE_KEY       = 'room-active';

// Tell the desktop preferences window whether a call is live. Only ever written
// here — the main window is the sole authority — so a value still present at
// load is by definition left over from a previous run (a crash, or a reload
// mid-call) and is cleared rather than trusted. Getting that wrong in the
// permissive direction drops a call; in the restrictive direction it costs
// nothing but generic device names in Preferences.
function publishRoomActive(active) {
  try {
    if (active) localStorage.setItem(ROOM_ACTIVE_KEY, String(Date.now()));
    else localStorage.removeItem(ROOM_ACTIVE_KEY);
  } catch (_) { /* private mode / quota — the probe just stays conservative */ }
}
try { localStorage.removeItem(ROOM_ACTIVE_KEY); } catch (_) {}

// --- Audio focus (Android) ---------------------------------------------------

async function requestAudioFocus() {
  if (!window.Capacitor?.isNativePlatform?.()) return;
  try {
    var plugin = window.Capacitor?.Plugins?.AudioForeground;
    if (!plugin || typeof plugin.start !== 'function') {
      console.warn('[AudioFocus] AudioForeground.start() unavailable');
      return;
    }
    await plugin.start();
  } catch (e) {
    console.warn('[AudioFocus] Failed to request:', e.message);
  }
}

async function releaseAudioFocus() {
  if (!window.Capacitor?.isNativePlatform?.()) return;
  try {
    var plugin = window.Capacitor?.Plugins?.AudioForeground;
    if (!plugin || typeof plugin.stop !== 'function') return;
    await plugin.stop();
  } catch (e) {
    console.warn('[AudioFocus] Failed to release:', e.message);
  }
}

// --- Presence API -----------------------------------------------------------

const DEFAULT_PRESENCE_BASE     = 'https://vybzjzwsqrggatcrnqxe.supabase.co/functions/v1/session';
const ANONYMOUS_ROOMS_BASE      = 'https://vybzjzwsqrggatcrnqxe.supabase.co/functions/v1/anonymous-rooms';
const DEFAULT_VOXAL_CONNECT_URL = 'https://voxal.app';
// Canonical web URL — used for invite links on native (Tauri/iOS) and for Universal Links
const VOXAL_WEB_URL             = 'https://web.voxal.app';
const PRESENCE_TOKEN_KEY        = 'presence-api-token';
const PRESENCE_ORG_KEY          = 'presence-org-id';
const SERVICE_URL_KEY           = 'service-url';
const PSEUDO_KEY                = 'pseudo';
const PSEUDO_SESSION_KEY        = 'pseudo-session';
const DEV_MODE_KEY              = 'dev-mode';
const VIEWPORT_READOUT_KEY      = 'viewport-readout';
const DEBUG_INFO_SHARE_KEY      = 'debug-share-device-info'; // opt-out for sharing device diagnostics in dev mode (default ON)
const VIDEO_MODE_KEY            = 'video-mode-enabled';
const SELF_VIDEO_CORNER_KEY     = 'self-video-corner'; // corner the minimized self-view badge was dragged to
const REJOIN_SNAPSHOT_KEY       = 'rejoin-snapshot';
const REJOIN_TTL_MS             = 30 * 60 * 1000; // 30 minutes

// --- Chat --------------------------------------------------------------------
const CHAT_LOG_KEY   = 'chat-log';  // { roomCode, savedAt, messages:[...] } — same lifetime as the rejoin snapshot
const CHAT_LOG_MAX   = 200;         // messages kept in memory and on disk
const CHAT_TEXT_MAX  = 2000;        // characters accepted, on send AND on relay
const CHAT_ID_MAX    = 128;         // a message id is <peerId>:<n>; anything longer is not ours
const CHAT_TYPING_TTL_MS      = 4000; // a typing flag expires on its own
const CHAT_TYPING_THROTTLE_MS = 2000; // at most one 'still typing' per this
const CHAT_TYPING_IDLE_MS     = 3000; // stop claiming to type after this much silence
// Consecutive messages from one person inside this window are one block: the
// name is printed once. A gap longer than the second gets a time separator, so
// the reader can see the conversation paused without a stamp on every line.
const CHAT_GROUP_MS  = 5 * 60 * 1000;
const CHAT_BREAK_MS  = 15 * 60 * 1000;
// How long your own message stays yours to correct. Long enough for the typo
// you notice a moment after sending, short enough that nobody re-reads a
// conversation and finds it says something else. The HOST enforces it — it
// stamped `at`, so it is the only clock every peer already agrees with.
const CHAT_EDIT_WINDOW_MS = 5 * 60 * 1000;
// The reaction row a fresh install starts with. Not a whitelist — any emoji in
// the vendored catalog can be sent (see isChatEmoji); these are only what the
// picker offers before you have picked anything.
const CHAT_REACTIONS = ['\u{1F44D}', '\u2764\uFE0F', '\u{1F602}', '\u{1F389}', '\u{1F914}', '\u{1F440}'];
const EMOJI_RECENT_KEY = 'emoji-recent';
const EMOJI_RECENT_MAX = 24;
// How long a message lingers over the call before it fades, and how many can
// stack there. A peek is a glance, not a second transcript.
const CHAT_PEEK_MS  = 7000;
const CHAT_PEEK_MAX = 3;
// The anchored peek: a comic-strip bubble in the clear space beside the
// participants panel, with a tail running back to the name that sent it. Below
// MIN_WIDTH either side of the panel there is no clear space to be in — a
// phone's roster is the whole screen wide — so the stack over the stage is used
// instead.
const CHAT_PEEK_ANCHOR_MIN_WIDTH = 200;
const CHAT_PEEK_ANCHOR_MAX_WIDTH = 320;
const CHAT_PEEK_ANCHOR_GAP  = 12;  // name → tail
const CHAT_PEEK_ANCHOR_EDGE = 10;  // never flush against the room's own edge
const CHAT_PEEK_ANCHOR_HGAP = 8;   // between two bubbles from the same person
const CHAT_PEEK_ANCHOR_VGAP = 8;   // between two runs that would overlap
const CHAT_PEEK_TAIL_INSET  = 14;  // how close to a corner the tail may sit
// Nothing either side of the roster — a phone, where the participants panel is
// the whole width of the screen. The bubble then opens UNDER the name instead
// of beside it, with the tail pointing back up into it, which is the same idea
// in the only direction that is left. See chatPeekAnchorSide().
const CHAT_PEEK_ANCHOR_BELOW_GAP = 8;
// The narrowest a bubble may be squeezed to in order to keep a run on ONE line.
// Below this it is a column of one word per row, which reads worse than the
// wrap it was avoiding — so that is where "side by side" gives up. See
// fitChatPeekRunWidths().
const CHAT_PEEK_RUN_MIN_WIDTH = 108;
// A reaction peeks too, and for less time: it is one glyph, and it is chasing a
// message that is already on screen.
const CHAT_REACT_PEEK_MS = 2600;
// How long the glyph takes to travel from the name that sent it to the message
// it lands on. One transform animation, so the whole flight is composited.
const CHAT_REACT_FLY_MS  = 820;
// A message that is nothing but emoji is printed large — up to this many. Past
// it, it is a sentence written in emoji and reads better at the normal size.
const CHAT_JUMBO_MAX = 3;
// `@` in the composer. Names are matched against the roster rather than parsed
// out of the text, because a display name may contain spaces (see
// chatMentionNames()); the cap keeps that scan bounded in a big room.
const CHAT_MENTION_MAX_NAMES = 60;
const CHAT_MENTION_SUGGEST_MAX = 8;
// `:` in the composer. Two characters before anything is suggested, so a colon
// typed in a sentence does not open a menu on its own.
const EMOJI_SHORTCODE_MIN = 2;
const EMOJI_SHORTCODE_SUGGEST_MAX = 8;
// Below this the chat cannot be a column beside the stage without squeezing the
// tiles into nothing, so it stays the drawer it is everywhere else.
const CHAT_DOCK_MIN_WIDTH = 1100;
const CHAT_INPUT_MAX_HEIGHT = 120;  // px the composer grows to before it scrolls
const EMOJI_SEARCH_MAX = 240;   // matches rendered per query; a grid nobody scrolls to the end of
// The chat drawer's width, dragged on its own separator. Clamped so it can
// neither vanish nor swallow the room behind it.
const CHAT_WIDTH_KEY     = 'chat-width';
const CHAT_WIDTH_DEFAULT = 360;
const CHAT_WIDTH_MIN     = 280;
const CHAT_WIDTH_MAX     = 720;
// Whether the chat drawer was left open. Stored as a presence (`1`), so
// "never chosen" is an absence and the default is shut — see chatOpensOnEntry().
const CHAT_OPEN_KEY      = 'chat-open';
// How the chat is shown on a desktop-sized screen: `pinned` (absent — a column
// of its own, the window growing for it on the Mac), `overlay` (a drawer over
// the room) or `window` (its own window). See chatMode().
const CHAT_MODE_KEY      = 'chat-panel-mode';
// The participants rail on the desktop video stage: `pinned` (absent) or
// `overlay` (floating on the picture), and whether it is put away (`1`).
const ROSTER_MODE_KEY    = 'roster-panel-mode';
const ROSTER_HIDDEN_KEY  = 'roster-panel-hidden';
var   _rejoinDismissed         = false;
const RECENT_ROOMS_KEY          = 'recent-rooms';
const RECENT_ROOMS_MAX          = 5;

function presenceBase()       { return (localStorage.getItem(SERVICE_URL_KEY) || DEFAULT_PRESENCE_BASE).replace(/\/$/, ''); }
function voxalConnectUrl()    { return localStorage.getItem('voxal-connect-url') || DEFAULT_VOXAL_CONNECT_URL; }
function presenceToken()      { return localStorage.getItem(PRESENCE_TOKEN_KEY) || ''; }
function presenceOrgId()      { return localStorage.getItem(PRESENCE_ORG_KEY)   || ''; }
function presenceConfigured() { return !!(presenceToken() && presenceOrgId()); }

// Optional PeerJS broker override (host/port/path/key/secure). Defaults to {} so
// production uses the PeerJS cloud broker unchanged. Used by the E2E mesh harness
// to point peers at a local PeerServer (localStorage['peerjs-server']).
function peerServerOptions() {
  try {
    var raw = localStorage.getItem('peerjs-server');
    return raw ? JSON.parse(raw) : {};
  } catch (_) { return {}; }
}

// Camera/screen-share routing preference. Never applies to voice — see
// VIDEO_ROUTING_KEY above.
function videoRoutingPreference() {
  var v = localStorage.getItem(VIDEO_ROUTING_KEY);
  // Every valid value must be listed explicitly. Leaving one out means an
  // explicit user choice silently falls through to the default — which, now
  // that the default is 'allow-sfu', would quietly downgrade someone who
  // deliberately picked 'prefer-p2p'.
  return (v === 'prefer-p2p' || v === 'allow-sfu' || v === 'p2p-only') ? v : VIDEO_ROUTING_DEFAULT;
}

function shouldPersistPseudoGlobally() {
  return !!window.__TAURI__ || !!window.Capacitor?.isNativePlatform?.();
}

function loadInitialPseudo() {
  var sessionPseudo = sessionStorage.getItem(PSEUDO_SESSION_KEY);
  if (sessionPseudo !== null) return sessionPseudo;

  var savedPseudo = localStorage.getItem(PSEUDO_KEY) || '';
  sessionStorage.setItem(PSEUDO_SESSION_KEY, savedPseudo);

  if (!shouldPersistPseudoGlobally()) {
    localStorage.removeItem(PSEUDO_KEY);
  }

  return savedPseudo;
}

// --- iframe postMessage bridge -----------------------------------------------
// When Voxal runs embedded inside a parent page's <iframe>, this bridge lets the
// parent control the room (join/create/leave) and observe state changes (talking,
// joined, left, peers, host-changed).  All messages are scoped to
// { source: 'voxal' }.
//
// Parent → Voxal  (commands):
//   { type: 'join',   roomCode: '<peerId>' }
//   { type: 'create' }
//   { type: 'leave' }
//
// Voxal → Parent  (events):
//   { source: 'voxal', type: 'joined',  roomCode: '<peerId>', peerId: '<self>' }
//   { source: 'voxal', type: 'left' }
//   { source: 'voxal', type: 'talking', active: true|false }
//   { source: 'voxal', type: 'peers',   peers: [{ id, pseudo, talking }] }
//   { source: 'voxal', type: 'host-changed', roomCode: '<peerId>', isSelf: true|false }
//   { source: 'voxal', type: 'popout', url: '<standalone url>' }        (user popped out; embed left the room)
//   { source: 'voxal', type: 'popout-blocked', url: '<standalone url>' } (browser blocked window.open)

var _isIframe = (function() { try { return window.self !== window.top; } catch(e) { return true; } })();
var IS_TINY_EMBED = (function() {
  try {
    var params = new URLSearchParams(window.location.search || '');
    var tinyParam = (params.get('tiny') || '').toLowerCase();
    var compactParam = (params.get('compact') || '').toLowerCase();
    return (
      params.get('ui') === 'tiny' ||
      params.get('embed') === 'tiny' ||
      tinyParam === '1' ||
      tinyParam === 'true' ||
      compactParam === '1' ||
      compactParam === 'true'
    );
  } catch (_) {
    return false;
  }
})();
var HIDE_EMBED_HEADER = (function() {
  try {
    var params = new URLSearchParams(window.location.search || '');
    var raw = (
      params.get('hideHeader') ||
      params.get('noHeader') ||
      ''
    ).toLowerCase();
    return raw === '1' || raw === 'true' || raw === 'yes';
  } catch (_) {
    return false;
  }
})();
var FORCE_WEB_JOIN = (function() {
  try {
    var params = new URLSearchParams(window.location.search || '');
    var raw = (
      params.get('forceWeb') ||
      params.get('webOnly') ||
      params.get('web') ||
      ''
    ).toLowerCase();
    return raw === '1' || raw === 'true' || raw === 'yes';
  } catch (_) {
    return false;
  }
})();
// Opt-in: ?video=1 (aliases: camera / cam / autoVideo) makes the room open the
// way a video-conference link does — camera live and hands-free audio on — instead
// of the push-to-talk default. Honoured once, on the first join of this page load.
function parseAutoVideoFlag(params) {
  try {
    var raw = (
      params.get('video') ||
      params.get('camera') ||
      params.get('cam') ||
      params.get('autoVideo') ||
      ''
    ).toLowerCase();
    return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
  } catch (_) {
    return false;
  }
}
var AUTO_VIDEO_JOIN = (function() {
  try {
    return parseAutoVideoFlag(new URLSearchParams(window.location.search || ''));
  } catch (_) {
    return false;
  }
})();
// Opt-in: embedders enable the "pop out to a standalone window" affordance by
// adding ?popout=1 (aliases: allowPopout / canPopout) to the iframe src.
var ALLOW_POPOUT = (function() {
  try {
    var params = new URLSearchParams(window.location.search || '');
    var raw = (
      params.get('popout') ||
      params.get('allowPopout') ||
      params.get('canPopout') ||
      ''
    ).toLowerCase();
    return raw === '1' || raw === 'true' || raw === 'yes';
  } catch (_) {
    return false;
  }
})();

function getAllowedParentOrigin() {
  try {
    var params = new URLSearchParams(window.location.search || '');
    var raw = params.get('parentOrigin');
    if (!raw) return window.location.origin;
    var parsed = new URL(raw, window.location.href);
    if (!/^https?:$/.test(parsed.protocol)) return null;
    return parsed.origin;
  } catch (_) {
    try {
      if (document.referrer) {
        var ref = new URL(document.referrer, window.location.href);
        if (/^https?:$/.test(ref.protocol)) return ref.origin;
      }
    } catch (_) {}
    return window.location.origin;
  }
}

function iframeEmit(msg) {
  if (!_isIframe) return;
  var targetOrigin = getAllowedParentOrigin();
  if (!targetOrigin) return;
  window.parent.postMessage(Object.assign({ source: 'voxal' }, msg), targetOrigin);
}

// Should we trust an inbound postMessage from the embedding page? Backward
// compatible: if the embed did NOT declare ?parentOrigin we allow any origin
// (legacy behavior). If it DID, every command must come from that origin — so an
// embed can lock itself down by passing ?parentOrigin=https://its.site.
function isTrustedParentMessage(e) {
  try {
    if (!new URLSearchParams(window.location.search || '').get('parentOrigin')) return true;
  } catch (_) {
    return true;
  }
  var allowed = getAllowedParentOrigin();
  return !!allowed && e.origin === allowed;
}

// --- OAuth-style deep link auth ---------------------------------------------

function generateState() {
  if (typeof crypto !== 'undefined') {
    if (crypto.randomUUID) return crypto.randomUUID();
    if (crypto.getRandomValues) {
      var bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, function(b) { return b.toString(16).padStart(2, '0'); }).join('');
    }
  }
  // Last-resort fallback for very old runtimes.
  return String(Date.now()) + '-' + String(performance.now());
}

function handleDeepLink(urlStr) {
  try {
    const url = new URL(urlStr);

    // ── Universal Links: https://web.voxal.app/*?room=<id> (and voxal.app aliases) ──
    //
    // `ptt.voxal.app` stays on this list although the name no longer resolves:
    // an installed build cannot un-share the invites it already handed out, and
    // a host we refuse here is a link that dead-ends instead of joining. It is
    // an ACCEPTED alias only — nothing we hand out points at it any more.
    if ((url.protocol === 'https:' || url.protocol === 'http:') &&
        (url.hostname === 'ptt.voxal.app' ||
         url.hostname === 'voxal.app' ||
         url.hostname === 'www.voxal.app' ||
         url.hostname === 'web.voxal.app' ||
         url.hostname === 'localhost' ||
         url.hostname === '127.0.0.1')) {
      const token = url.searchParams.get('token');
      const state = url.searchParams.get('state');
      if (token) {
        handleAuthCallbackToken(token, state);
        return;
      }
      const roomId = url.searchParams.get('room');
      if (roomId) {
        // The app was already running, so ?video=1 never reached AUTO_VIDEO_JOIN
        // (that reads index.html's own query string). Arm it for this join.
        if (parseAutoVideoFlag(url.searchParams)) _autoVideoJoinPending = true;
        if (_audioCtx.state === 'suspended') _audioCtx.resume();
        var doJoinUL = function() {
          var joinFn = !UUID_RE.test(roomId) ? joinOrCreateByChannelName : joinRoom;
          joinFn(roomId).catch(function(err) { showError(err.message); });
        };
        if (inRoom) { leaveRoom(); setTimeout(doJoinUL, 150); }
        else { doJoinUL(); }
      }
      return;
    }

    if (url.protocol !== 'voxal:') return;

    if (url.hostname === 'join') {
      // voxal://join?room=<peerId or lobbyId>
      const roomId = url.searchParams.get('room');
      if (!roomId) return;
      if (parseAutoVideoFlag(url.searchParams)) _autoVideoJoinPending = true;
      if (_audioCtx.state === 'suspended') _audioCtx.resume();
      var doJoin = function() {
        var joinFn = !UUID_RE.test(roomId) ? joinOrCreateByChannelName : joinRoom;
        joinFn(roomId).catch(function(err) { showError(err.message); });
      };
      if (inRoom) {
        leaveRoom();
        setTimeout(doJoin, 150); // give PeerJS a tick to close connections
      } else {
        doJoin();
      }
      return;
    }

    if (url.hostname === 'auth') {
      const token    = url.searchParams.get('token');
      const state    = url.searchParams.get('state');
      const expected = sessionStorage.getItem('voxal-auth-state');
      if (!token) return;
      if (expected && state !== expected) { console.warn('[Auth] State mismatch — ignoring'); return; }
      sessionStorage.removeItem('voxal-auth-state');
      localStorage.setItem(PRESENCE_TOKEN_KEY, token);
      const inp = document.getElementById('input-presence-token');
      if (inp) inp.value = token;
      if (typeof updateDisconnectVisibility === 'function') updateDisconnectVisibility();
      if (typeof updateConnectVisibility === 'function') updateConnectVisibility();
      selectOrgAndStartPolling();
    }
  } catch (e) {
    console.error('[Auth] Deep link parse error', e);
  }
}

function handleAuthCallbackToken(token, state) {
  if (!token) return;
  const expected = sessionStorage.getItem('voxal-auth-state');
  if (window.opener && !window.opener.closed) {
    try {
      window.opener.postMessage({ token: token, state: state || expected || '' }, window.location.origin);
      window.close();
      return;
    } catch (e) {
      console.warn('[Auth] Popup relay failed, applying locally:', e.message);
    }
  }
  if (expected && state !== expected) { console.warn('[Auth] State mismatch — ignoring'); return; }
  sessionStorage.removeItem('voxal-auth-state');

  localStorage.setItem(PRESENCE_TOKEN_KEY, token);
  const inp = document.getElementById('input-presence-token');
  if (inp) inp.value = token;
  if (typeof updateDisconnectVisibility === 'function') updateDisconnectVisibility();
  if (typeof updateConnectVisibility === 'function') updateConnectVisibility();
  selectOrgAndStartPolling();
}

// Where the auth server sends a web browser back to. A fixed, allowlistable
// path on our own origin — the same shape Google and Facebook use. Custom
// schemes (voxal://) are for native apps only: handing one to a browser
// dead-ends at the OS ("no application is configured to open this URL") and the
// user is never signed in.
const AUTH_CALLBACK_PATH = '/auth/callback';

function authRedirectUri() {
  return window.location.origin + AUTH_CALLBACK_PATH;
}

// Native (Tauri desktop, Capacitor mobile) round-trips through the OS via the
// custom scheme; everything else comes back over https.
function authUsesDeepLink() {
  return IS_TAURI_DESKTOP || IS_NATIVE_MOBILE;
}

// Builds the /connect URL and records the state we will validate on return.
// Split out from the navigation so it can be asserted directly — location.assign
// is not reliably stubbable in a real browser.
function buildConnectUrl() {
  const state = generateState();
  sessionStorage.setItem('voxal-auth-state', state);
  const connectUrl = new URL(voxalConnectUrl() + '/connect');
  connectUrl.searchParams.set('state', state);
  connectUrl.searchParams.set('caller', IS_TAURI_DESKTOP ? 'desktop' : IS_NATIVE_MOBILE ? 'mobile' : 'web');
  connectUrl.searchParams.set('responseMode', authUsesDeepLink() ? 'deep-link' : 'redirect');
  if (!authUsesDeepLink()) {
    connectUrl.searchParams.set('redirect_uri', authRedirectUri());
  }
  return connectUrl.toString();
}

async function connectWithVoxalAccount() {
  // A same-tab redirect leaves the page, which would tear down an active call.
  if (!authUsesDeepLink() && inRoom) {
    showError(tr('js.leave_the_room_before_connecting_your_accoun', 'Leave the room before connecting your account — signing in reloads the page.'));
    return false;
  }

  const connectUrl = buildConnectUrl();

  if (window.__TAURI__) {
    // Desktop: open in system browser; deep link fires 'deep-link://new-url'
    try { await window.__TAURI__.shell.open(connectUrl); } catch(e) {
      // fallback: shell plugin may not be available yet
      window.open(connectUrl, '_blank');
    }
    window.__TAURI__.event.once('deep-link://new-url', function(e) {
      var urls = Array.isArray(e.payload) ? e.payload : [e.payload];
      if (urls[0]) handleDeepLink(urls[0]);
    });
  } else if (IS_NATIVE_MOBILE) {
    // iOS/Android: open in system browser; appUrlOpen fires when the OS routes
    // voxal:// back into the app.
    window.open(connectUrl, '_system');
  } else {
    // Web: navigate this tab. No popup — popups get blocked, and the
    // Cross-Origin-Opener-Policy: same-origin header this app needs for RNNoise
    // severs window.opener, so a popup could never post the token back anyway.
    sessionStorage.setItem(AUTH_PENDING_KEY, String(Date.now()));
    window.location.assign(connectUrl);
  }
  return true;
}

// Marks that we navigated away to sign in, so a return with no token can be
// reported instead of silently doing nothing.
const AUTH_PENDING_KEY = 'voxal-auth-pending';

// Handle https://<origin>/auth/callback?token=…&state=… on load.
//
// Returns true when a token was consumed. The token is stripped from the URL
// immediately: left in the address bar it leaks through history, screenshots
// and the Referer header on the next navigation.
function consumeAuthCallbackFromUrl() {
  var params;
  try { params = new URLSearchParams(window.location.search || ''); } catch (_) { return false; }
  var token = params.get('token');
  var state = params.get('state');
  if (!token) return false;

  sessionStorage.removeItem(AUTH_PENDING_KEY);
  handleAuthCallbackToken(token, state);

  params.delete('token');
  params.delete('state');
  var query = params.toString();
  try {
    window.history.replaceState({}, '',
      window.location.pathname.replace(/^\/auth\/callback$/, '/') + (query ? '?' + query : ''));
  } catch (_) {}
  return true;
}

// If we come back from the auth server with nothing, say so. Without this the
// user just lands on the home screen still signed out, with no explanation —
// which is exactly how the voxal:// dead end presented.
function reportAbandonedAuth() {
  if (!sessionStorage.getItem(AUTH_PENDING_KEY)) return;
  sessionStorage.removeItem(AUTH_PENDING_KEY);
  if (presenceToken()) return; // it worked after all
  showError('Sign-in did not complete. If your browser offered to open a "voxal://" link, ' +
            'the auth server still needs to be updated to redirect back to the web app.');
}

// Route presence API calls through Rust to bypass CORS.
// (Tauri's WebView origin tauri://localhost is not whitelisted by external APIs.)
// Falls back to native fetch on web / Capacitor.
function tauriFetch(url, options) {
  if (window.__TAURI__) {
    var method = (options && options.method) || 'GET';
    var token  = options && options.headers && options.headers['x-api-token'];
    var secret = options && options.headers && options.headers['x-room-secret'];
    var body   = options && options.body || null;
    return window.__TAURI__.core.invoke('presence_fetch', {
      url: url, method: method,
      token: token || null,
      secret: secret || null,
      body: body || null,
    }).then(function(data) {
      return { ok: true, status: 200, json: function() { return Promise.resolve(data); } };
    }).catch(function(e) {
      var msg = String(e);
      var m = msg.match(/HTTP (\d+)/);
      var status = m ? parseInt(m[1]) : 500;
      console.error('[tauriFetch]', msg);
      return { ok: false, status: status, json: function() { return Promise.resolve(null); } };
    });
  }
  return fetch(url, options);
}

async function fetchPresence() {
  const res = await tauriFetch(
    presenceBase() + '/org/' + presenceOrgId() + '/presence',
    { headers: { 'x-api-token': presenceToken() } }
  );
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return (await res.json()).presence; // [{channel:{id,name}, peer_count, connected:[{user_id,peer_id,display_name,room_id,peer_count,deputy_peer_id,updated_at}]}]
}

async function fetchOrgs() {
  const res = await tauriFetch(presenceBase() + '/orgs', {
    headers: { 'x-api-token': presenceToken() },
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return (await res.json()).organisations; // [{id,name,avatar_url,role}]
}

async function postSession(channelName, peerId, extraFields) {
  var payload = Object.assign({
    org_id: presenceOrgId(),
    channel_name: channelName,
    peer_id: peerId
  }, extraFields || {});

  var res = await tauriFetch(presenceBase(), {
    method: 'POST',
    headers: { 'x-api-token': presenceToken(), 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  // Presence API compatibility fallback: if optional metadata is rejected, retry
  // with the minimal legacy payload so channel registration still succeeds.
  if (!res.ok && extraFields && Object.keys(extraFields).length) {
    res = await tauriFetch(presenceBase(), {
      method: 'POST',
      headers: { 'x-api-token': presenceToken(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        org_id: presenceOrgId(),
        channel_name: channelName,
        peer_id: peerId
      }),
    });
  }

  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

function deleteSession() {
  if (!presenceConfigured()) return;
  tauriFetch(presenceBase(), {
    method: 'DELETE',
    headers: { 'x-api-token': presenceToken() },
  }).catch(function(e) { console.warn('[Presence] deleteSession:', e.message); });
}

const FALLBACK_STUN = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

// Best-effort free TURN relay for peers behind symmetric NAT / strict firewalls
// when no org or metered.ca TURN is configured. STUN can't traverse those — only
// a TURN relay can — and TCP/443 + TLS (turns:) are the transports that slip past
// corporate firewalls (UDP/3478 is commonly blocked). A TURN relay only forwards
// encrypted DTLS-SRTP, so it never has access to the audio.
//
// These are the public Open Relay credentials: shared, rate-limited and NOT
// guaranteed (Open Relay has been moving toward per-account API keys, so verify
// before relying on them). Point this at your own coturn / a metered.ca free tier
// without a rebuild by setting localStorage['turn-fallback'] to a JSON array of
// RTCIceServer objects — or to '[]' to disable the relay fallback entirely.
const DEFAULT_FALLBACK_TURN = [
  { urls: 'turn:openrelay.metered.ca:80',                 username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443',                username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443?transport=tcp',  username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turns:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' },
];

function fallbackTurnServers() {
  var raw = localStorage.getItem(TURN_FALLBACK_KEY);
  if (raw === null) return DEFAULT_FALLBACK_TURN;
  try {
    var parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : DEFAULT_FALLBACK_TURN;
  } catch (_) {
    return DEFAULT_FALLBACK_TURN;
  }
}

// Map the stored turn-fallback value to the friendly relay-mode UI:
//   absent            → 'auto'   (default public relay)
//   '[]' / empty array → 'off'    (direct / STUN only)
//   array of servers   → 'custom' (first server populates the URL/user/pass fields)
function relayStateFromStorage() {
  var raw = localStorage.getItem(TURN_FALLBACK_KEY);
  var empty = { mode: 'auto', url: '', username: '', credential: '' };
  if (raw === null) return empty;
  var parsed;
  try { parsed = JSON.parse(raw); } catch (_) { return empty; }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { mode: 'off', url: '', username: '', credential: '' };
  }
  var first = parsed[0] || {};
  return { mode: 'custom', url: first.urls || '', username: first.username || '', credential: first.credential || '' };
}

// Persist the relay choice from the advanced settings controls.
function relayStateToStorage(mode, url, username, credential) {
  if (mode === 'auto') { localStorage.removeItem(TURN_FALLBACK_KEY); return; }
  if (mode === 'off')  { localStorage.setItem(TURN_FALLBACK_KEY, '[]'); return; }
  var trimmedUrl = (url || '').trim();
  if (!trimmedUrl) { localStorage.setItem(TURN_FALLBACK_KEY, '[]'); return; } // custom but nothing entered yet
  var server = { urls: trimmedUrl };
  var u = (username || '').trim(); if (u) server.username = u;
  var p = (credential || '').trim(); if (p) server.credential = p;
  localStorage.setItem(TURN_FALLBACK_KEY, JSON.stringify([server]));
}

// Populate the advanced "Jitter buffer" controls from storage.
function loadJitterControls() {
  var st = jitterBufferSetting();
  document.querySelectorAll('input[name="jitter-mode"]').forEach(function(r) { r.checked = (r.value === st.mode); });
  var slider = $('input-jitter-ms');
  // Seed the slider from the adaptive baseline so switching to Manual starts
  // from what auto would have used, rather than snapping to 0.
  if (slider) slider.value = String(st.mode === 'manual' ? st.ms : Math.round(AUDIO_PLAYOUT_DELAY_BASE * 1000));
  var out = $('jitter-ms-value');
  if (out && slider) out.textContent = slider.value + ' ms';
  var manual = $('jitter-manual');
  if (manual) manual.classList.toggle('hidden', st.mode !== 'manual');
}

// Persist the jitter choice from the advanced controls and apply it live.
function syncJitterFromControls() {
  var checked = document.querySelector('input[name="jitter-mode"]:checked');
  var mode = checked ? checked.value : 'auto';
  var manual = $('jitter-manual');
  if (manual) manual.classList.toggle('hidden', mode !== 'manual');
  var slider = $('input-jitter-ms');
  var out = $('jitter-ms-value');
  if (out && slider) out.textContent = slider.value + ' ms';
  setJitterBufferSetting(mode, slider ? slider.value : 0);
  // A host changing the room-wide value must republish it immediately rather
  // than waiting for the next heartbeat.
  if (inRoom && isHost) broadcastHostPeerLists();
}

// Populate the advanced "Fallback relay" controls from storage.
function loadRelayControls() {
  var st = relayStateFromStorage();
  document.querySelectorAll('input[name="relay-mode"]').forEach(function(r) { r.checked = (r.value === st.mode); });
  if ($('input-relay-url'))  $('input-relay-url').value  = st.url;
  if ($('input-relay-user')) $('input-relay-user').value = st.username;
  if ($('input-relay-pass')) $('input-relay-pass').value = st.credential;
  var custom = $('relay-custom'); if (custom) custom.classList.toggle('hidden', st.mode !== 'custom');
}

// Persist the advanced "Fallback relay" controls to storage (on any change).
function syncRelayFromControls() {
  var checked = document.querySelector('input[name="relay-mode"]:checked');
  var mode = checked ? checked.value : 'auto';
  var custom = $('relay-custom'); if (custom) custom.classList.toggle('hidden', mode !== 'custom');
  relayStateToStorage(
    mode,
    $('input-relay-url')  ? $('input-relay-url').value  : '',
    $('input-relay-user') ? $('input-relay-user').value : '',
    $('input-relay-pass') ? $('input-relay-pass').value : ''
  );
}

// Populate/persist the "Video routing" radios (camera/screen-share only, never
// audio — see VIDEO_ROUTING_KEY). Loading never triggers a topology change;
// only an actual `change` event does (see the listener near the other
// settings-modal wiring), and the storage-event branch calls
// reconcileVideoTopology() separately after this resync.
function syncVideoRoutingControls() {
  var mode = videoRoutingPreference();
  document.querySelectorAll('input[name="video-routing-mode"]').forEach(function(r) { r.checked = (r.value === mode); });
}

// Public STUN plus the best-effort free TURN relay — used when no org/metered
// TURN is configured so that peers behind firewalls can still connect.
function fallbackIceServers() {
  return FALLBACK_STUN.concat(fallbackTurnServers());
}

// ICE servers pushed in by the embedding page via postMessage {type:'config'}.
// When set, they take precedence over every other source — the embedder is
// telling us exactly which STUN/TURN servers to use. Kept in memory only (not
// persisted): the parent re-sends on each load, and the creds never touch
// localStorage. Validated + applied by applyIframeConfig().
var _iframeIceServers = null;

function applyIframeConfig(msg) {
  if (!msg || !Array.isArray(msg.iceServers)) return;
  var servers = msg.iceServers.filter(function(s) {
    return s && typeof s === 'object' && (typeof s.urls === 'string' || Array.isArray(s.urls));
  });
  _iframeIceServers = servers.length ? servers : null; // empty array clears the override
  var n = _iframeIceServers ? _iframeIceServers.length : 0;
  devLog('[ICE] Applied ' + n + ' ICE server(s) from the embedding page');
  iframeEmit({ type: 'config-applied', iceServers: n });
}

// --- Anonymous TURN credentials ----------------------------------------------
//
// A relay API key can never ship in the client: src/ is static files, so anyone
// could read it and drain the quota. Instead a small server endpoint holds the
// secret and hands out SHORT-LIVED credentials (see api/ice-servers.js). This is
// what gives users with no account a working relay.

const DEFAULT_ANON_TURN_URL = 'https://web.voxal.app/api/ice-servers';

// Where to ask for anonymous credentials.
//   - explicit override wins (self-hosters, tests);
//   - on plain web over http(s) use a SAME-ORIGIN path, so a self-hosted deploy
//     automatically uses its own endpoint rather than web.voxal.app's quota;
//   - native (Capacitor/Tauri) has no same-origin server — the page is loaded
//     from capacitor:// or the Tauri asset protocol — so it needs the absolute URL.
function anonymousTurnUrl() {
  var override = localStorage.getItem(ANON_TURN_URL_KEY);
  if (override) return override.trim();
  if (IS_PLAIN_WEB && /^https?:$/.test(location.protocol)) return '/api/ice-servers';
  return DEFAULT_ANON_TURN_URL;
}

// --- Cloudflare SFU endpoints (video/screen-share only) ----------------------
//
// Same same-origin-on-web / absolute-on-native resolution as anonymousTurnUrl()
// above, plus a JSON override for the mesh E2E harness. This never applies to
// audio — see VIDEO_ROUTING_KEY.
const DEFAULT_SFU_SESSION_URL     = 'https://web.voxal.app/api/sfu-session';
const DEFAULT_SFU_TRACK_URL       = 'https://web.voxal.app/api/sfu-track';
const DEFAULT_SFU_RENEGOTIATE_URL = 'https://web.voxal.app/api/sfu-renegotiate';

function _sfuServerOverride() {
  try {
    var raw = localStorage.getItem(SFU_SERVER_OVERRIDE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (_) { return null; }
}

function sfuSessionUrl() {
  var override = _sfuServerOverride();
  if (override && override.sessionUrl) return override.sessionUrl;
  if (IS_PLAIN_WEB && /^https?:$/.test(location.protocol)) return '/api/sfu-session';
  return DEFAULT_SFU_SESSION_URL;
}

function sfuTrackUrl() {
  var override = _sfuServerOverride();
  if (override && override.trackUrl) return override.trackUrl;
  if (IS_PLAIN_WEB && /^https?:$/.test(location.protocol)) return '/api/sfu-track';
  return DEFAULT_SFU_TRACK_URL;
}

function sfuRenegotiateEndpoint() {
  var override = _sfuServerOverride();
  if (override && override.renegotiateUrl) return override.renegotiateUrl;
  if (IS_PLAIN_WEB && /^https?:$/.test(location.protocol)) return '/api/sfu-renegotiate';
  return DEFAULT_SFU_RENEGOTIATE_URL;
}

// Credentials are time-boxed, so keep them only until they expire.
// A cold serverless start plus the provider round trip can exceed 5s; aborting
// there would silently drop us onto the retired public relay. The prefetch is
// off the critical path, so a longer ceiling costs nothing.
const ANON_TURN_TIMEOUT_MS = 8000;

var _anonIceCache = null; // { servers, expiresAt }
// Why the last anonymous-credential attempt failed, so the echo test can say
// so instead of blaming the retired built-in relay.
var _anonTurnError = null;

function _anonIceCacheValid(now) {
  return !!(_anonIceCache && _anonIceCache.expiresAt > (now || Date.now()));
}

async function fetchAnonymousIceServers() {
  var now = Date.now();
  if (_anonIceCacheValid(now)) return _anonIceCache.servers.slice();

  var url = anonymousTurnUrl();
  if (!url) return null;

  // `no-store` is not optional: KNOWLEDGE/learning.md records the browser HTTP
  // cache replaying stale anonymous-rooms GETs for days, and a cached credential
  // is one that outlives its own expiry. tauriFetch goes through Rust, which is
  // immune, and falls back to plain fetch elsewhere.
  var res = window.__TAURI__
    ? await tauriFetch(url)
    : await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(ANON_TURN_TIMEOUT_MS) });
  if (!res.ok) throw new Error('HTTP ' + res.status);

  var data = await res.json();
  var servers = data && Array.isArray(data.ice_servers) ? data.ice_servers : null;
  if (!servers || !servers.length) return null;

  var expiresAt = data.expires_at ? Date.parse(data.expires_at) : NaN;
  // Expire slightly early rather than handing out a credential about to die.
  _anonIceCache = {
    servers: servers,
    expiresAt: isFinite(expiresAt) ? expiresAt - 60000 : now + 10 * 60 * 1000,
  };
  return servers.slice();
}

// What fetchIceServers() actually resolved, last time it ran.
//
// The connection-status badge used to read localStorage['metered-status'], which
// only the ORG path ever writes — so an anonymous user with a perfectly working
// relay was told "TURN not configured". It was also persisted, so it could go on
// claiming "ok" long after a credential died. Deriving the status from the live
// resolution fixes both directions.
var _lastIceResolution = null; // { source, relayCount, at }

// Set when a Test-over-network run genuinely completed over a relay. That round
// trip is the only actual PROOF a relay works, as opposed to being configured.
var _relayVerifiedAt = null;

function noteIceResolution(source, servers) {
  _lastIceResolution = {
    source: source,
    relayCount: countRelayServers(servers),
    at: Date.now(),
  };
  // The badge lives in the bootstrap scope and is published on window, so it may
  // not exist yet when ICE is prefetched at startup.
  if (typeof updateTurnBadge === 'function') updateTurnBadge();
  return servers;
}

// 0. Iframe-provided ICE servers (postMessage 'config') — highest precedence
// 1. Try org TURN (backend-managed, short-lived credentials — preferred)
// 2. Try locally configured metered.ca credentials (manual fallback)
// 3. Fall back to public STUN + best-effort free TURN relay
async function fetchIceServers() {
  // --- 0. ICE servers supplied by the embedding page ---
  if (_iframeIceServers && _iframeIceServers.length) {
    devLog('[ICE] Using ' + _iframeIceServers.length + ' embed-provided server(s)');
    return noteIceResolution('embed', _iframeIceServers.slice());
  }

  // --- 1. Org ICE servers from Voxal backend ---
  if (presenceConfigured()) {
    devLog('[ICE] Trying org servers…');
    try {
      const res = await tauriFetch(
        presenceBase() + '/org/' + presenceOrgId() + '/ice-servers',
        { headers: { 'x-api-token': presenceToken() } }
      );
      if (res.ok) {
        const data = await res.json();
        const ice_servers = data && data.ice_servers;
        if (Array.isArray(ice_servers) && ice_servers.length > 0) {
          console.log('[TURN] Using', ice_servers.length, 'org ICE servers');
          devLog('[ICE] Org: ' + ice_servers.length + ' server(s) ✓');
          localStorage.setItem(METERED_STATUS_STORE_KEY, 'ok');
          localStorage.setItem(METERED_COUNT_STORE_KEY, String(ice_servers.length));
          localStorage.setItem(METERED_SERVERS_STORE_KEY, JSON.stringify(ice_servers));
          if (typeof updateTurnBadge === 'function') updateTurnBadge();
          return noteIceResolution('org', ice_servers);
        }
        console.log('[TURN] No org ICE servers, falling through');
        devLog('[ICE] Org: no servers configured, trying next…', 'warn');
        // ice_servers === null means TURN not configured for this org → fall through
      } else {
        console.warn('[TURN] Org ICE fetch returned', res.status);
        devLog('[ICE] Org fetch HTTP ' + res.status, 'warn');
      }
    } catch (e) {
      console.warn('[TURN] Org ICE fetch failed, trying local config:', e.message);
      devLog('[ICE] Org fetch failed: ' + e.message, 'warn');
    }
  } else {
    console.log('[TURN] presenceConfigured=false, skipping org ICE fetch');
  }

  // --- 2. Locally configured metered.ca credentials ---
  const appName = localStorage.getItem(METERED_APP_STORE_KEY);
  const apiKey  = localStorage.getItem(METERED_API_STORE_KEY);
  if (appName && apiKey) {
    devLog('[ICE] Trying metered.ca (' + appName + ')…');
    try {
      const url = 'https://' + appName + '.metered.live/api/v1/turn/credentials?apiKey=' + apiKey;
      const res = window.__TAURI__
        ? await tauriFetch(url)
        : await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const servers = await res.json();
      if (Array.isArray(servers) && servers.length > 0) {
        console.log('[TURN] Using', servers.length, 'ICE servers from local metered.ca config');
        devLog('[ICE] metered.ca: ' + servers.length + ' server(s) ✓');
        return noteIceResolution('metered', servers);
      }
    } catch (e) {
      console.warn('[TURN] Local metered.ca fetch failed, falling back to STUN:', e.message);
      devLog('[ICE] metered.ca failed: ' + e.message, 'warn');
    }
  }

  // --- 2.5. Anonymous TURN credentials from our own endpoint ---
  // This is the path that gives account-less users a working relay. It comes
  // after any explicitly configured source, so an org or custom relay still wins.
  _anonTurnError = null;
  try {
    devLog('[ICE] Requesting anonymous TURN credentials…');
    var anon = await fetchAnonymousIceServers();
    if (anon && anon.length) {
      console.log('[TURN] Using', anon.length, 'anonymous ICE server(s)');
      devLog('[ICE] Anonymous TURN: ' + anon.length + ' server(s) ✓');
      return noteIceResolution('anonymous', FALLBACK_STUN.concat(anon));
    }
    _anonTurnError = 'no servers returned';
    devLog('[ICE] Anonymous TURN: none available, trying next…', 'warn');
  } catch (e) {
    _anonTurnError = e.message;
    console.warn('[TURN] Anonymous TURN fetch failed:', e.message);
    devLog('[ICE] Anonymous TURN failed: ' + e.message, 'warn');
  }

  // --- 3. Public STUN + best-effort free TURN relay ---
  var fb = fallbackIceServers();
  var relays = fb.filter(function(s) { return /^turns?:/.test(s.urls); }).length;
  devLog('[ICE] Using public fallback: ' + fb.length + ' server(s), ' + relays + ' relay(s)', 'warn');
  return noteIceResolution('fallback', fb);
}

// Re-resolve ICE because the identity changed (Voxal Connect sign-in, sign-out,
// or an org switch).
//
// Which source wins depends on who you are: an org relay outranks the anonymous
// one. Without this, signing in kept using the anonymous credential until the
// next room, and signing out left the status menu naming an org relay we can no
// longer mint credentials for — stale in the direction that matters, because it
// claims a relay is available when it is not.
//
// The anonymous cache is deliberately NOT dropped: those credentials are not
// tied to the account, they stay valid across a sign-in/out, and discarding them
// would buy nothing but an extra round trip.
function refreshIceServers() {
  // These three are written only by the org leg of fetchIceServers() (and by the
  // manual metered.ca test). Clearing them on the way out of an org stops the
  // settings panel reporting servers that belonged to the previous session.
  if (_lastIceResolution && _lastIceResolution.source === 'org') {
    localStorage.removeItem(METERED_STATUS_STORE_KEY);
    localStorage.removeItem(METERED_COUNT_STORE_KEY);
    localStorage.removeItem(METERED_SERVERS_STORE_KEY);
  }
  // Back to "Checking relay…" rather than the previous identity's answer, which
  // would otherwise sit there looking authoritative for the whole round trip.
  _lastIceResolution = null;
  // A verified round trip proved the OLD relay worked; it says nothing about the
  // new one.
  _relayVerifiedAt = null;
  if (typeof updateTurnBadge === 'function') updateTurnBadge();
  return fetchIceServers().catch(function(e) {
    console.warn('[ICE] refresh after identity change failed:', e.message);
  });
}

// --- State -------------------------------------------------------------------

const IS_TAURI_DESKTOP = !!window.__TAURI__;
const IS_NATIVE_MOBILE = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
const IS_PLAIN_WEB     = !IS_TAURI_DESKTOP && !IS_NATIVE_MOBILE;
// Any phone/tablet — native app or mobile browser. RNNoise's real-time worklet
// underruns on these regardless of wrapper (the WebView and the mobile browser
// share the same audio stack). The Mac+touch test catches iPadOS Safari, whose
// default UA masquerades as desktop macOS.
const IS_MOBILE_DEVICE = IS_NATIVE_MOBILE ||
  /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '') ||
  ((navigator.maxTouchPoints || 0) > 1 && /Mac/.test(navigator.platform || ''));
const DEFAULT_SHORTCUT = IS_PLAIN_WEB ? 'Space' : 'Shift+Space';

// --- Audio feedback ----------------------------------------------------------

const _audioCtx = new (window.AudioContext || window.webkitAudioContext)();

// Keep-alive: a near-silent looping audio source that prevents iOS from
// suspending the WKWebView's JS engine when the app goes to background.
// iOS only keeps a WebView alive if it has active audio output.
let _keepAliveSource = null;

function startKeepAlive() {
  if (_keepAliveSource) return;
  const ctx = _audioCtx;
  if (ctx.state === 'suspended') ctx.resume();
  // OscillatorNode produces real non-zero sine samples — iOS won't treat it as
  // silence and will keep the WKWebView JS engine running in background.
  const osc  = ctx.createOscillator();
  osc.type            = 'sine';
  osc.frequency.value = 20; // 20 Hz: subsonic, inaudible
  const gain = ctx.createGain();
  gain.gain.value = 0.001; // −60 dB, effectively silent
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start();
  _keepAliveSource = osc;
}

function stopKeepAlive() {
  if (_keepAliveSource) {
    try { _keepAliveSource.stop(); } catch (_) {}
    _keepAliveSource = null;
  }
}

function playBlip(up) {
  const ctx = _audioCtx;
  if (ctx.state === 'suspended') ctx.resume();

  const osc  = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.connect(gain);
  gain.connect(ctx.destination);

  const now = ctx.currentTime;
  const dur = 0.08;

  if (up) {
    osc.frequency.setValueAtTime(880, now);
    osc.frequency.linearRampToValueAtTime(1200, now + dur);
  } else {
    osc.frequency.setValueAtTime(800, now);
    osc.frequency.linearRampToValueAtTime(500, now + dur);
  }

  gain.gain.setValueAtTime(0.18, now);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);

  osc.start(now);
  osc.stop(now + dur);
}

// Carillon: ascending triad (C5 – E5 – G5)
function playCarillon() {
  const ctx   = _audioCtx;
  if (ctx.state === 'suspended') ctx.resume();
  const notes = [523.25, 659.25, 783.99];
  notes.forEach(function(freq, i) {
    const osc  = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.connect(gain);
    gain.connect(ctx.destination);
    const t   = ctx.currentTime + i * 0.12;
    const dur = 0.6;
    osc.frequency.setValueAtTime(freq, t);
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(0.22, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.start(t);
    osc.stop(t + dur);
  });
}

// Chat ping: two quick high notes, quieter and shorter than the join carillon —
// a message arriving is not somebody arriving.
function playChatPing() {
  const ctx = _audioCtx;
  if (ctx.state === 'suspended') ctx.resume();
  [1046.50, 1318.51].forEach(function(freq, i) {
    const osc  = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.connect(gain);
    gain.connect(ctx.destination);
    const t   = ctx.currentTime + i * 0.09;
    const dur = 0.18;
    osc.frequency.setValueAtTime(freq, t);
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(0.10, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.start(t);
    osc.stop(t + dur);
  });
}

// Goodbye: descending fifth (G5 – C5)
function playGoodbye() {
  const ctx   = _audioCtx;
  if (ctx.state === 'suspended') ctx.resume();
  const notes = [783.99, 523.25];
  notes.forEach(function(freq, i) {
    const osc  = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.connect(gain);
    gain.connect(ctx.destination);
    const t   = ctx.currentTime + i * 0.15;
    const dur = 0.45;
    osc.frequency.setValueAtTime(freq, t);
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(0.18, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.start(t);
    osc.stop(t + dur);
  });
}

let peer              = null;
let stream            = null;
let audioTrack        = null;
let isHost            = false;
let roomCode          = '';
let inRoom            = false;
let connectingToHostId = null;
let isTalking         = false;
let freeHandMode      = false;
let recordingShortcut = false;
let myPseudo          = loadInitialPseudo();
let _preRenameMyPseudo       = null; // original myPseudo before a room-forced rename
let _preRenameAnonPseudo     = null; // original anon.pseudo before a room-forced rename
let editingSelfPseudo = false;
let _cancelJoin       = null; // set during joinRoom()/createRoom(), called by Cancel button
let _prevScreen       = null; // screen shown before invite-loading (null = page entry point)
let _invitePendingRoomId = '';
let _invitePendingPeerCount = null;
let _micAcquirePromise = null;
let _pendingTalkingStart = false;

// --- Video / screen sharing ---------------------------------------------------
// Video is a normal room capability, on by default. "Enabled" only means the
// controls are offered — every camera stays off until its owner opts in.
var videoModeEnabled  = readVideoModeEnabled();
var localVideoActive  = false;   // this peer is sharing their camera
var localVideoStream  = null;    // MediaStream (video only)
var localScreenActive = false;   // this peer is sharing their screen
var localScreenStream = null;    // MediaStream (screen share)
var _videoViewerPeerId = null;   // whose camera is displayed in the fallback viewer
var _screenViewerPeerId = null;  // whose screen is displayed in the fallback viewer
var _videoPopoutWindow = null;   // reference to video popup window
var _screenPopoutWindow = null;  // reference to screen popup window

// --- Video/screen topology state (P2P mesh vs Cloudflare SFU) ----------------
// Never touches audio. See selectVideoTopology() and docs/video-routing.md.
//
// Learned lazily: null = unknown (assume potentially available so a first
// publish attempt can try), true/false = the last mint attempt's outcome,
// cached briefly so a misconfigured/unreachable backend is a fast, quiet
// fallback to P2P rather than a hang or a repeated failing request per peer.
var _sfuAvailability = null;
var _sfuAvailabilityCheckedAt = 0;
var SFU_AVAILABILITY_TTL_MS = 60000;

// Voxal-level track registry: 'participantId:kind' -> track record. Cloudflare
// identifiers (sessionId) live only inside the _sfu* functions below and the
// `_providerRef` field here, which is never logged and never read elsewhere.
var _videoTrackRegistry = new Map();

// Our own outgoing SFU publish sessions — one independent RTCPeerConnection per
// kind (video/screen never share a session; see the "SFU router" comment near
// sfuPublishTrack() for why).
var _sfuPublishSessions = { video: null, screen: null }; // kind -> { pc, cfSessionId }
// The topology decision made when we last (re)published each kind, so
// unpublish/reconcile know whether to tear down an SFU session.
var _localVideoTopology = { video: null, screen: null };
var _stagePinnedKey = null;      // tile key the user pinned as the stage focus
var _hiddenStageKeys = new Set(); // tile keys the user chose not to watch (local only — nothing is signalled)
var SELF_CAMERA_TILE_KEY = 'camera:self';
// Which tiles the grid currently holds and which are minimized into the overflow
// ribbon, in display order. Grid membership is sticky (see partitionStageTiles)
// so faces don't jump slots on every press, and the ribbon list is what tells
// noteStageSpeaker() whether a talker is currently minimized and worth promoting.
var _stageGridKeys = [];
var _stageRibbonKeys = [];
// peerId -> monotonic sequence number of the last time they started talking.
// This is the "most recent speaker" order the grid and the ribbon are built from.
var _speakerRecency = new Map();
var _speakerSeq = 0;
var _devLogBuffer  = [];         // ring buffer of all log entries (max 200)
var _devLogChannel = null;       // BroadcastChannel to the detached devlog window
var _hostDebugMode = false;      // non-host mirror of the host's dev-mode flag (from peer-list/heartbeat)

// --- WebRTC stats polling ---
var _statsIntervalId  = null;
var _statsTimerIntervalId = null;

// --- FPS overlay (dev mode) ---
var _videoFpsIntervalId  = null;  // polling timer for video viewer FPS
var _screenFpsIntervalId = null;  // polling timer for screen viewer FPS

/**
 * Start measuring and displaying FPS for a <video> element.
 * Returns an interval ID that the caller must store and clear later.
 *
 * Strategy: prefer requestVideoFrameCallback (frame-accurate); fall back
 * to getVideoPlaybackQuality (totalVideoFrames delta); last resort is a
 * simple "frames decoded" diff from the HTMLVideoElement.
 */
function _startFpsOverlay(videoElId, overlayElId) {
  if (!isDevModeEnabled()) return null;
  var overlayEl = document.getElementById(overlayElId);
  if (overlayEl) overlayEl.classList.remove('hidden');

  var vid = document.getElementById(videoElId);
  if (!vid) return null;

  // Helper: resolve resolution from multiple sources
  function resolveRes(v) {
    var w = v.videoWidth, h = v.videoHeight;
    if (w && h) return w + '\u00d7' + h;
    // Fallback: read from the MediaStreamTrack settings
    var stream = v.srcObject;
    if (stream) {
      var tracks = stream.getVideoTracks();
      if (tracks.length) {
        var s = tracks[0].getSettings();
        if (s.width && s.height) return s.width + '\u00d7' + s.height;
      }
    }
    return '';
  }

  // -- requestVideoFrameCallback path (Chrome 83+, Edge, Safari 15.4+) --
  if (typeof vid.requestVideoFrameCallback === 'function') {
    var rvfcFrames = 0;
    var rvfcLast   = performance.now();
    var rvfcHandle = null;
    var rvfcRes    = '';  // last resolution captured from metadata

    function onFrame(now, metadata) {
      rvfcFrames++;
      if (metadata && metadata.width && metadata.height) {
        rvfcRes = metadata.width + '\u00d7' + metadata.height;
      }
      rvfcHandle = vid.requestVideoFrameCallback(onFrame);
    }
    rvfcHandle = vid.requestVideoFrameCallback(onFrame);

    var id = setInterval(function() {
      var overlay = document.getElementById(overlayElId);
      var v = document.getElementById(videoElId);
      if (!overlay) return;
      var now = performance.now();
      var dt  = (now - rvfcLast) / 1000;
      var fps = dt > 0 ? Math.round(rvfcFrames / dt) : 0;
      var res = rvfcRes || (v ? resolveRes(v) : '');
      overlay.textContent = fps + ' fps' + (res ? '  ' + res : '');
      rvfcFrames = 0;
      rvfcLast   = now;
    }, 1000);

    // Stash cancel handle so we can clean up the rVFC callback
    id._rvfcCancel = function() {
      if (rvfcHandle != null) vid.cancelVideoFrameCallback(rvfcHandle);
    };
    return id;
  }

  // -- getVideoPlaybackQuality fallback (older browsers) --
  var prevFrames = 0;
  if (vid.getVideoPlaybackQuality) {
    prevFrames = vid.getVideoPlaybackQuality().totalVideoFrames || 0;
  }

  return setInterval(function() {
    var overlay = document.getElementById(overlayElId);
    var v = document.getElementById(videoElId);
    if (!overlay || !v) return;
    var frames = 0;
    if (v.getVideoPlaybackQuality) {
      frames = v.getVideoPlaybackQuality().totalVideoFrames || 0;
    }
    var fps = frames - prevFrames;
    prevFrames = frames;
    var res = resolveRes(v);
    overlay.textContent = fps + ' fps' + (res ? '  ' + res : '');
  }, 1000);
}

function _stopFpsOverlay(intervalId, overlayElId) {
  if (intervalId) {
    if (intervalId._rvfcCancel) intervalId._rvfcCancel();
    clearInterval(intervalId);
  }
  var overlay = document.getElementById(overlayElId);
  if (overlay) { overlay.classList.add('hidden'); overlay.textContent = ''; }
  return null;
}

// --- Anonymous room publish ---
var _publishSecret         = null;
var _publishedRoomId       = null;
var _publishedShareUrl     = null;
var _publishHeartbeatId    = null;
var _publishDebounceId     = null;
var _presenceDebounceId    = null;
var _lastPublishAt         = 0;
var PUBLISH_HEARTBEAT_MS   = 50 * 60 * 1000; // 50 min (TTL is 1h)
var PUBLISH_DEBOUNCE_MS    = 10000;
var PUBLISH_MIN_INTERVAL   = 30000; // never POST more often than every 30s

async function publishRoom(opts) {
  if (!isHost || !peer || !roomCode) return;
  var now = Date.now();
  var elapsed = now - _lastPublishAt;
  if (_lastPublishAt && elapsed < PUBLISH_MIN_INTERVAL) {
    // Too soon — schedule a retry after the cooldown
    schedulePublishRefresh();
    return;
  }
  _lastPublishAt = now;
  var peerCount = currentRoomPeerCount() || (connections.size + 1);
  var headers = { 'Content-Type': 'application/json' };
  if (_publishSecret) headers['x-room-secret'] = _publishSecret;
  var postBody = { room_id: roomCode, peer_count: peerCount };
  if (opts && opts.room_code) postBody.room_code = opts.room_code;
  var res = await tauriFetch(ANONYMOUS_ROOMS_BASE, {
    method: 'POST',
    headers: headers,
    body: JSON.stringify(postBody),
  });
  if (!res.ok) {
    var body = null;
    try { body = await res.json(); } catch (_) {}
    throw new Error(body && body.error ? body.error : 'HTTP ' + res.status);
  }
  var data = await res.json();
  _publishSecret    = data.secret;
  _publishedRoomId  = data.room_code || data.room_id || null;
  _publishedShareUrl = data.share_url || null;
  updateRoomHeader();
  broadcastRoomPublished();
  if (!_publishHeartbeatId) {
    _publishHeartbeatId = setInterval(function() {
      if (isHost && _publishSecret) publishRoom().catch(function() {});
    }, PUBLISH_HEARTBEAT_MS);
  }
}

function unpublishRoom() {
  clearInterval(_publishHeartbeatId);
  clearTimeout(_publishDebounceId);
  _publishHeartbeatId = null;
  _publishDebounceId = null;
  _lastPublishAt = 0;
  var secret = _publishSecret;
  var id = roomCode;
  _publishSecret = null;
  _publishedRoomId = null;
  _publishedShareUrl = null;
  updateRoomHeader();
  broadcastRoomPublished();
  if (!secret || !id) return;
  tauriFetch(ANONYMOUS_ROOMS_BASE + '/' + encodeURIComponent(id), {
    method: 'DELETE',
    headers: { 'x-room-secret': secret },
  }).catch(function(e) { console.warn('[publish] unpublish failed:', e.message); });
}

// Clear local publish state without deleting from API.
// Used when leaving a published room so the new host can take over.
function clearPublishState() {
  clearInterval(_publishHeartbeatId);
  clearTimeout(_publishDebounceId);
  clearTimeout(_presenceDebounceId);
  _publishHeartbeatId = null;
  _publishDebounceId = null;
  _presenceDebounceId = null;
  _lastPublishAt = 0;
  _publishSecret = null;
  _publishedRoomId = null;
  _publishedShareUrl = null;
  updateRoomHeader();
}

function broadcastRoomPublished() {
  if (!isHost || !peer) return;
  var deputyId = currentDeputyId();
  connections.forEach(function(c, peerId) {
    if (!c.data) return;
    c.data.send({
      type: 'room-published',
      roomId: _publishedRoomId,
      secret: (peerId === deputyId) ? (_publishSecret || null) : null,
    });
  });
}

// Debounced re-publish to update peer_count on the API when membership changes.
function schedulePublishRefresh() {
  if (!isHost || !_publishSecret) return;
  clearTimeout(_publishDebounceId);
  _publishDebounceId = setTimeout(function() {
    if (isHost && _publishSecret) publishRoom().catch(function() {});
  }, PUBLISH_DEBOUNCE_MS);
}

function hostPresencePeerCount() {
  return 1 + hostConnectedPeerIds().length;
}

function currentRoomPeerCount() {
  return inRoom ? (1 + connections.size) : 0;
}

// The *public* identifier of the room we are in: a published lobby slug or the
// channel's own associated code. Deliberately not the PeerJS peer id — that is
// already carried by `peer_id`, and a session that advertises it as `room_id`
// gets it echoed straight back into activeChannelRoomId, replacing the channel
// name in the header with a random UUID (see publicAssociatedRoomId).
function currentPresenceRoomId() {
  return activeChannelRoomId || _publishedRoomId || '';
}

function buildPresenceSessionPayload(peerId) {
  var payload = {
    peer_count: currentRoomPeerCount() || hostPresencePeerCount(),
    deputy_peer_id: currentDeputyId() || null
  };
  var publicRoomId = currentPresenceRoomId();
  if (publicRoomId) payload.room_id = publicRoomId;
  return payload;
}

function syncPresenceChannelSession() {
  if (!isHost || !inRoom || !peer || !activeChannel || !presenceConfigured()) return;
  postSession(activeChannel, peer.id, buildPresenceSessionPayload(peer.id)).then(function(data) {
    var associated = publicAssociatedRoomId(associatedRoomIdFromSessionResponse(data));
    if (!associated || associated === activeChannelRoomId) return;
    activeChannelRoomId = associated;
    updateRoomHeader();
  }).catch(function(e) {
    console.warn('[Presence] session refresh failed:', e.message);
  });
}

function schedulePresenceRefresh() {
  if (!isHost || !activeChannel || !presenceConfigured()) return;
  clearTimeout(_presenceDebounceId);
  _presenceDebounceId = setTimeout(function() {
    _presenceDebounceId = null;
    syncPresenceChannelSession();
  }, 1200);
}

var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseRoomFromUrlCandidate(raw) {
  if (!raw) return '';
  try {
    var url = new URL(raw);
    var room = (url.searchParams.get('room') || '').trim();
    return room ? decodeURIComponent(room) : '';
  } catch (_) {
    return '';
  }
}

function normalizeRoomCode(raw) {
  var code = (raw || '').trim();
  if (!code) return '';

  var fromDirectUrl = parseRoomFromUrlCandidate(code);
  if (fromDirectUrl) code = fromDirectUrl;

  if (!fromDirectUrl) {
    var roomMatch = code.match(/[?&]room=([^&#\s]+)/i);
    if (roomMatch && roomMatch[1]) {
      try { code = decodeURIComponent(roomMatch[1]); } catch (_) { code = roomMatch[1]; }
    }
  }

  if (UUID_RE.test(code)) return code;
  var uuidMatch = code.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (uuidMatch) return uuidMatch[0];

  return code;
}

// Resolve a public lobby identifier to the actual PeerJS peer ID.
// Skips the lookup if the code is already a UUID (PeerJS peer ID).
// Returns the peer ID if found, or null if the code is not a published room.
async function lookupRoom(code) {
  if (UUID_RE.test(code)) return null;
  try {
    devLog('→ Resolving lobby "' + code + '"…');
    // cache: 'no-store' — the service omits Cache-Control, so without it the
    // browser can replay a stale (even days-old) 404/410 and fork the room.
    var res = await tauriFetch(ANONYMOUS_ROOMS_BASE + '/' + encodeURIComponent(code), { cache: 'no-store' });
    if (!res.ok) {
      devLog('✗ Lobby "' + code + '" not found');
      return null;
    }
    var data = await res.json();
    return (data && data.room_id) || null;
  } catch (e) {
    devLog('✗ Lobby lookup failed: ' + e.message, 'error');
    return null;
  }
}

async function lookupRoomInfo(code) {
  if (!code || UUID_RE.test(code)) return null;
  try {
    var res = await tauriFetch(ANONYMOUS_ROOMS_BASE + '/' + encodeURIComponent(code), { cache: 'no-store' });
    if (!res.ok) return null;
    var data = await res.json();
    var rawCount = data && (data.peer_count || data.peerCount || (data.room && data.room.peer_count));
    var peerCount = parseInt(rawCount, 10);
    return {
      roomId: (data && data.room_id) || null,
      peerCount: Number.isFinite(peerCount) ? peerCount : null
    };
  } catch (_) {
    return null;
  }
}

function firstConnectedPeerId(item) {
  var connected = (item && Array.isArray(item.connected)) ? item.connected : [];
  var peerIds = connected
    .map(function(c) { return c && c.peer_id ? String(c.peer_id).trim() : ''; })
    .filter(Boolean)
    .sort();
  return peerIds[0] || null;
}

async function resolvePresenceChannelHost(code) {
  if (!presenceConfigured() || !code) return null;
  var target = String(code).trim().toLowerCase();
  if (!target) return null;

  function findFrom(list) {
    if (!Array.isArray(list)) return null;
    for (var i = 0; i < list.length; i++) {
      var item = list[i] || {};
      var channel = item.channel || {};
      var channelName = String(channel.name || '').trim();
      if (!channelName || channelName.toLowerCase() !== target) continue;
      var hostId = firstConnectedPeerId(item);
      if (!hostId) return { channelName: channelName, hostId: null };
      return { channelName: channelName, hostId: hostId };
    }
    return null;
  }

  var match = findFrom(presenceData);
  if (match) return match;

  try {
    presenceData = await fetchPresence();
  } catch (e) {
    console.warn('[Presence] channel host resolution failed:', e.message);
    return null;
  }
  return findFrom(presenceData);
}

let shortcutStr = localStorage.getItem('ptt-shortcut') || DEFAULT_SHORTCUT;

var ANON_COLOR_CHOICES = [
  { name: 'Crimson',  hex: '#ef4444' },
  { name: 'Amber',    hex: '#f59e0b' },
  { name: 'Emerald',  hex: '#22c55e' },
  { name: 'Teal',     hex: '#14b8a6' },
  { name: 'Azure',    hex: '#3b82f6' },
  { name: 'Indigo',   hex: '#6366f1' },
  { name: 'Violet',   hex: '#a855f7' },
  { name: 'Rose',     hex: '#f43f5e' },
];
var ANON_ANIMAL_CHOICES = [
  'Fox', 'Otter', 'Wolf', 'Falcon', 'Koala', 'Panda', 'Lynx', 'Tiger',
  'Dolphin', 'Raven', 'Eagle', 'Orca', 'Badger', 'Hawk', 'Stag', 'Leopard'
];
var _anonymousProfile = null;

function randomIndex(max) {
  if (max <= 0) return 0;
  try {
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      var arr = new Uint32Array(1);
      crypto.getRandomValues(arr);
      return arr[0] % max;
    }
  } catch (_) {}
  return Math.floor(Math.random() * max);
}

function ensureAnonymousProfile() {
  if (_anonymousProfile) return _anonymousProfile;
  var color = ANON_COLOR_CHOICES[randomIndex(ANON_COLOR_CHOICES.length)];
  var animal = ANON_ANIMAL_CHOICES[randomIndex(ANON_ANIMAL_CHOICES.length)];
  _anonymousProfile = {
    pseudo: color.name + ' ' + animal,
    pseudoColor: color.hex
  };
  return _anonymousProfile;
}

function selfPseudoProfile() {
  var presenceName = presenceDisplayNameForSelf();
  if (presenceName) return { pseudo: presenceName, pseudoColor: null, anonymous: false, presence: true };
  var manualPseudo = (myPseudo || '').trim();
  if (manualPseudo) return { pseudo: manualPseudo, pseudoColor: null, anonymous: false };
  var anon = ensureAnonymousProfile();
  return { pseudo: anon.pseudo, pseudoColor: anon.pseudoColor, anonymous: true };
}

function pseudoForHost() { return selfPseudoProfile().pseudo; }
function pseudoForPeer() { return selfPseudoProfile().pseudo; }

function pseudoColorForSelf() {
  return selfPseudoProfile().pseudoColor || null;
}

function displayPseudoForSelf() {
  return selfPseudoProfile().pseudo || 'You';
}

function normalizePseudoKey(name) {
  return String(name || '').trim().toLowerCase();
}

function collectTakenPseudoKeys(excludedPeerId) {
  var keys = new Set();
  var selfId = peer && peer.id ? peer.id : null;
  var selfPseudo = selfPseudoProfile().pseudo;
  if (selfPseudo && selfId !== excludedPeerId) keys.add(normalizePseudoKey(selfPseudo));
  connections.forEach(function(conn, peerId) {
    if (peerId === excludedPeerId) return;
    if (!conn || !conn.pseudo) return;
    keys.add(normalizePseudoKey(conn.pseudo));
  });
  keys.delete('');
  return keys;
}

function ensureUniquePseudoForRoom(basePseudo, excludedPeerId) {
  var base = String(basePseudo || '').trim() || 'Anonymous';
  var taken = collectTakenPseudoKeys(excludedPeerId);
  var candidate = base;
  var idx = 2;
  while (taken.has(normalizePseudoKey(candidate))) {
    candidate = base + ' ' + idx;
    idx++;
  }
  return candidate;
}

function applyAssignedSelfProfile(pseudo, pseudoColor) {
  var assignedPseudo = String(pseudo || '').trim();
  if (!assignedPseudo) return;
  var requestedManualPseudo = (myPseudo || '').trim();
  if (requestedManualPseudo) {
    if (assignedPseudo !== requestedManualPseudo) {
      showCopyToast(tr('js.name_already_used', 'Name already used in this room. You were renamed to "{name}".', { name: assignedPseudo }));
      // Save original so we can restore it when leaving this room.
      if (_preRenameMyPseudo === null) _preRenameMyPseudo = requestedManualPseudo;
      setMyPseudo(assignedPseudo, { silentAnnounce: true });
    }
    return;
  }
  var anon = ensureAnonymousProfile();
  if (assignedPseudo !== anon.pseudo) {
    if (_preRenameAnonPseudo === null) _preRenameAnonPseudo = anon.pseudo;
    anon.pseudo = assignedPseudo;
  }
  if (pseudoColor) anon.pseudoColor = pseudoColor;
  updatePeerList();
}

// An anonymous profile is the "<Color> <Animal>" pattern produced by
// ensureAnonymousProfile: a known color hex plus a two-word pseudo whose words
// are a known color name and a known animal. Manual names carry no color.
function isAnonymousProfile(pseudo, color) {
  if (!color) return false;
  var hex = String(color).trim().toLowerCase();
  var colorMatch = ANON_COLOR_CHOICES.some(function(c) { return c.hex.toLowerCase() === hex; });
  if (!colorMatch) return false;
  var parts = String(pseudo || '').trim().split(/\s+/);
  if (parts.length !== 2) return false;
  var nameOk = ANON_COLOR_CHOICES.some(function(c) { return c.name.toLowerCase() === parts[0].toLowerCase(); });
  var animalOk = ANON_ANIMAL_CHOICES.some(function(a) { return a.toLowerCase() === parts[1].toLowerCase(); });
  return nameOk && animalOk;
}

// Collect the color names and animals already in use by anonymous peers in the
// room (self included), so a new joiner can be given a distinct pair.
function collectTakenAnonTraits(excludedPeerId) {
  var colors = new Set();
  var animals = new Set();
  function add(pseudo, color) {
    if (!isAnonymousProfile(pseudo, color)) return;
    var parts = String(pseudo).trim().split(/\s+/);
    colors.add(parts[0].toLowerCase());
    animals.add(parts[1].toLowerCase());
  }
  var selfId = peer && peer.id ? peer.id : null;
  var selfProfile = selfPseudoProfile();
  if (selfId !== excludedPeerId && selfProfile.anonymous) add(selfProfile.pseudo, selfProfile.pseudoColor);
  connections.forEach(function(conn, pid) {
    if (pid === excludedPeerId || !conn) return;
    add(conn.pseudo, conn.pseudoColor);
  });
  return { colors: colors, animals: animals };
}

// Assign a "<Color> <Animal>" profile that avoids reusing a color or animal
// already present in the room. Keeps the requested trait when it is still free;
// otherwise picks a random unused one. When a category is exhausted (more peers
// than choices) it falls back to reuse — full-pseudo dedup catches collisions.
function assignUniqueAnonProfile(requestedPseudo, excludedPeerId) {
  var taken = collectTakenAnonTraits(excludedPeerId);
  var parts = String(requestedPseudo).trim().split(/\s+/);
  var reqColorName = parts[0].toLowerCase();
  var reqAnimal = parts[1];

  var color = ANON_COLOR_CHOICES.filter(function(c) { return c.name.toLowerCase() === reqColorName; })[0];
  if (!color || taken.colors.has(reqColorName)) {
    var freeColors = ANON_COLOR_CHOICES.filter(function(c) { return !taken.colors.has(c.name.toLowerCase()); });
    if (freeColors.length) color = freeColors[randomIndex(freeColors.length)];
    else if (!color) color = ANON_COLOR_CHOICES[randomIndex(ANON_COLOR_CHOICES.length)];
  }

  var animal = reqAnimal;
  var animalKnown = ANON_ANIMAL_CHOICES.some(function(a) { return a.toLowerCase() === reqAnimal.toLowerCase(); });
  if (!animalKnown || taken.animals.has(reqAnimal.toLowerCase())) {
    var freeAnimals = ANON_ANIMAL_CHOICES.filter(function(a) { return !taken.animals.has(a.toLowerCase()); });
    if (freeAnimals.length) animal = freeAnimals[randomIndex(freeAnimals.length)];
    else if (!animalKnown) animal = ANON_ANIMAL_CHOICES[randomIndex(ANON_ANIMAL_CHOICES.length)];
  }

  return { pseudo: color.name + ' ' + animal, pseudoColor: color.hex };
}

function canonicalizePeerProfile(peerId, requestedPseudo, requestedColor) {
  if (isAnonymousProfile(requestedPseudo, requestedColor)) {
    var anon = assignUniqueAnonProfile(requestedPseudo, peerId);
    // Defensive: if every color+animal combination is taken, dedup the full name.
    anon.pseudo = ensureUniquePseudoForRoom(anon.pseudo, peerId);
    return anon;
  }
  var basePseudo = String(requestedPseudo || '').trim() || 'Anonymous';
  var uniquePseudo = ensureUniquePseudoForRoom(basePseudo, peerId);
  var color = String(requestedColor || '').trim() || null;
  return { pseudo: uniquePseudo, pseudoColor: color };
}

function announcePseudoChange() {
  if (!inRoom || !peer) return;
  if (isHost) {
    var hostProfile = selfPseudoProfile();
    var uniqueHostPseudo = ensureUniquePseudoForRoom(hostProfile.pseudo, peer.id);
    if (uniqueHostPseudo !== hostProfile.pseudo) {
      if ((myPseudo || '').trim()) {
        showCopyToast(tr('js.name_already_used', 'Name already used in this room. You were renamed to "{name}".', { name: uniqueHostPseudo }));
        if (_preRenameMyPseudo === null) _preRenameMyPseudo = (myPseudo || '').trim();
        setMyPseudo(uniqueHostPseudo, { silentAnnounce: true });
      } else {
        var anon = ensureAnonymousProfile();
        if (_preRenameAnonPseudo === null) _preRenameAnonPseudo = anon.pseudo;
        anon.pseudo = uniqueHostPseudo;
      }
      hostProfile = selfPseudoProfile();
    }
    connections.forEach(function(c) {
      if (c.data) c.data.send({
        type: 'peer-renamed',
        peerId: peer.id,
        pseudo: hostProfile.pseudo,
        pseudoColor: hostProfile.pseudoColor || null
      });
    });
    updatePeerList();
    return;
  }
  const hostConn = connections.get(roomCode);
  var profile = selfPseudoProfile();
  if (hostConn && hostConn.data) hostConn.data.send({
    type: 'pseudo',
    pseudo: profile.pseudo,
    pseudoColor: profile.pseudoColor || null
  });
}

function setMyPseudo(nextPseudo, options) {
  options = options || {};
  myPseudo = (nextPseudo || '').trim();
  sessionStorage.setItem(PSEUDO_SESSION_KEY, myPseudo);
  if (shouldPersistPseudoGlobally()) localStorage.setItem(PSEUDO_KEY, myPseudo);
  // A voluntary name change supersedes any room-forced rename.
  if (!options.silentAnnounce) _preRenameMyPseudo = null;
  const homeInput = $('input-pseudo');
  const settingsInput = $('input-pseudo-settings');
  const inviteInput = $('input-pseudo-invite');
  if (homeInput && homeInput.value !== myPseudo) homeInput.value = myPseudo;
  if (settingsInput && settingsInput.value !== myPseudo) settingsInput.value = myPseudo;
  if (inviteInput && inviteInput.value !== myPseudo) inviteInput.value = myPseudo;
  if (inRoom) {
    updatePeerList();
    if (!options.silentAnnounce) announcePseudoChange();
  }
  updateHomeLoggedOutLayout();
}

function updateHomeLoggedOutLayout() {
  var connected = !!presenceToken();
  var afterConnect = $('divider-after-connect');
  if (afterConnect) afterConnect.style.display = connected ? 'none' : '';
}

// Presence state
let presenceData     = []; // last fetched [{channel,connected}]
let activeChannel    = null; // channel name for the current presence session
let activeChannelRoomId = null; // associated room code/id for current presence session (if provided)
let presenceInterval = null;

function updateRoomHeader() {
  $('room-code-display').textContent = roomDisplayCode();
  var publishBtn   = $('btn-publish-room');
  var unpublishBtn = $('btn-unpublish-room');
  var shareBtn     = $('btn-share-room');
  if (!publishBtn || !unpublishBtn) return;
  var hasChannelNameCode = !!(activeChannel && !activeChannelRoomId);
  var hasExternallyManagedPublicId = !!(
    activeChannelRoomId &&
    roomCode &&
    activeChannelRoomId !== roomCode &&
    !_publishSecret
  );
  if (!isHost) {
    publishBtn.classList.add('hidden');
    unpublishBtn.classList.add('hidden');
  } else if (hasChannelNameCode) {
    publishBtn.classList.add('hidden');
    unpublishBtn.classList.add('hidden');
  } else if (hasExternallyManagedPublicId) {
    publishBtn.classList.add('hidden');
    unpublishBtn.classList.add('hidden');
  } else if (_publishSecret) {
    publishBtn.classList.add('hidden');
    unpublishBtn.classList.remove('hidden');
  } else {
    publishBtn.classList.remove('hidden');
    unpublishBtn.classList.add('hidden');
  }
  if (shareBtn) shareBtn.classList.toggle('hidden', !roomDisplayCode());
}

// peerId -> { data, media, pseudo, talking, ...,
//   videoTopology?: {mode:'p2p'|'sfu', reason}, screenTopology?: {mode, reason} }
// videoTopology/screenTopology are set only for video/screen tracks — audio has
// no topology field and no SFU path, ever. See selectVideoTopology().
const connections = new Map();
const knownPeerIds = new Set();
var _hostConnGeneration = 0; // incremented each connection attempt to invalidate stale events
var _hostHeartbeatInterval = null;
var _hostHeartbeatMonitorInterval = null;
var _peerHeartbeatInterval = null;
var _peerHeartbeatSweepInterval = null;
var _lastHostHeartbeatAt = 0;

var HOST_HEARTBEAT_INTERVAL_MS = 2000;
var HOST_HEARTBEAT_TIMEOUT_MS  = 7000;
var MAX_JOIN_REDIRECTS         = 5;

// Room state machine
var ROOM_STATE_IDLE       = 'idle';
var ROOM_STATE_CONNECTING = 'connecting';
var ROOM_STATE_CONNECTED  = 'connected';
var ROOM_STATE_MIGRATING  = 'migrating';
var roomState = ROOM_STATE_IDLE;
var _migrationCandidateId = null;
var _migrationExcluded = new Set();
var _lastAuthoritativePeerIds = null;
var _authoritativeSuccessorIds = [];


function rememberPeer(peerId) {
  if (!peerId) return;
  if (peer && peer.id === peerId) return;
  knownPeerIds.add(peerId);
  if (isHost) reconcileHostSuccessorIds();
}

function forgetPeer(peerId) {
  if (!peerId) return;
  knownPeerIds.delete(peerId);
  if (isHost) reconcileHostSuccessorIds();
}

function resetKnownPeers(peerIds) {
  knownPeerIds.clear();
  (peerIds || []).forEach(rememberPeer);
  if (isHost) reconcileHostSuccessorIds();
}

function resetAuthoritativePeerIds(peerIds) {
  _lastAuthoritativePeerIds = new Set();
  (peerIds || []).forEach(function(peerId) {
    if (!peerId) return;
    if (peer && peer.id === peerId) return;
    _lastAuthoritativePeerIds.add(peerId);
  });
}

function setAuthoritativeSuccessorIds(successorIds) {
  var next = [];
  (successorIds || []).forEach(function(peerId) {
    if (!peerId) return;
    if (next.indexOf(peerId) !== -1) return;
    next.push(peerId);
  });
  _authoritativeSuccessorIds = next;
}

function hasOpenDataConnection(peerId) {
  var conn = connections.get(peerId);
  return !!(conn && conn.data && conn.data.open && !conn.data.closed);
}

function sendDataIfOpen(dataConn, msg) {
  if (!dataConn || !dataConn.open || dataConn.closed) return false;
  dataConn.send(msg);
  return true;
}

function hostConnectedPeerIds() {
  return Array.from(connections.keys()).filter(function(peerId) {
    return hasOpenDataConnection(peerId);
  }).sort();
}

function reconcileHostSuccessorIds() {
  if (!isHost) return _authoritativeSuccessorIds.slice();
  var connectedPeerIds = hostConnectedPeerIds();
  var next = _authoritativeSuccessorIds.filter(function(peerId) {
    return connectedPeerIds.indexOf(peerId) !== -1;
  });
  connectedPeerIds.forEach(function(peerId) {
    if (next.indexOf(peerId) === -1) next.push(peerId);
  });
  _authoritativeSuccessorIds = next;
  return next.slice();
}

function preferredSuccessorCandidates(excludedPeerId) {
  var base = _authoritativeSuccessorIds.length
    ? _authoritativeSuccessorIds.slice()
    : authoritativeElectionCandidates(excludedPeerId);
  var next = [];
  function addCandidate(peerId) {
    if (!peerId) return;
    if (peerId === excludedPeerId) return;
    if (next.indexOf(peerId) !== -1) return;
    next.push(peerId);
  }
  base.forEach(addCandidate);
  if (peer && peer.id) addCandidate(peer.id);
  return next;
}

function currentDeputyId() {
  if (isHost) return reconcileHostSuccessorIds()[0] || null;
  if (_authoritativeSuccessorIds.length) return _authoritativeSuccessorIds[0] || null;
  return electHostId(roomCode);
}

function pruneHostGhostPeers(reason) {
  if (!isHost) return;
  Array.from(connections.keys()).forEach(function(peerId) {
    if (hasOpenDataConnection(peerId)) return;
    forgetPeer(peerId);
    removePeer(peerId);
  });
}

function hostElectionCandidates(excludedPeerId) {
  const candidates = Array.from(knownPeerIds).filter(function(id) { return id !== excludedPeerId; });
  if (peer && peer.id && peer.id !== excludedPeerId) candidates.push(peer.id);
  candidates.sort();
  return candidates;
}

function authoritativeElectionCandidates(excludedPeerId) {
  var basePeerIds = _lastAuthoritativePeerIds && _lastAuthoritativePeerIds.size
    ? Array.from(_lastAuthoritativePeerIds)
    : Array.from(knownPeerIds);
  var candidates = basePeerIds.filter(function(id) { return id !== excludedPeerId; });
  if (peer && peer.id && peer.id !== excludedPeerId) candidates.push(peer.id);
  candidates.sort();
  return candidates;
}

function authoritativeElectHostId(excludedPeerId) {
  var candidates = authoritativeElectionCandidates(excludedPeerId);
  return candidates[0] || null;
}

function electHostId(excludedPeerId) {
  const candidates = hostElectionCandidates(excludedPeerId);
  return candidates[0] || null;
}

function noteHostHeartbeat(at) {
  _lastHostHeartbeatAt = at || Date.now();
}

function notePeerHeartbeat(peerId, at) {
  var conn = connections.get(peerId);
  if (!conn) return;
  connections.set(peerId, Object.assign({}, conn, { lastHeartbeatAt: at || Date.now() }));
}

function stopHostHeartbeat() {
  if (_hostHeartbeatInterval) {
    clearInterval(_hostHeartbeatInterval);
    _hostHeartbeatInterval = null;
  }
}

function broadcastHostHeartbeat() {
  if (!inRoom || !isHost || !peer) return;
  var successorIds = reconcileHostSuccessorIds();
  var msg = {
    type: 'heartbeat',
    at: Date.now(),
    debugMode: isDevModeEnabled(),
    deputyId: successorIds[0] || null,
    successorIds: successorIds
  };
  connections.forEach(function(conn) {
    if (conn && conn.data) sendDataIfOpen(conn.data, msg);
  });
}

function startHostHeartbeat() {
  stopHostHeartbeat();
  broadcastHostHeartbeat();
  _hostHeartbeatInterval = setInterval(broadcastHostHeartbeat, HOST_HEARTBEAT_INTERVAL_MS);
}

function stopPeerHeartbeat() {
  if (_peerHeartbeatInterval) {
    clearInterval(_peerHeartbeatInterval);
    _peerHeartbeatInterval = null;
  }
}

function sendPeerHeartbeat() {
  if (!inRoom || isHost || !roomCode) return;
  var hostConn = connections.get(roomCode);
  if (!hostConn || !hostConn.data) return;
  sendDataIfOpen(hostConn.data, { type: 'heartbeat', at: Date.now() });
}

function startPeerHeartbeat() {
  stopPeerHeartbeat();
  sendPeerHeartbeat();
  _peerHeartbeatInterval = setInterval(sendPeerHeartbeat, HOST_HEARTBEAT_INTERVAL_MS);
}

function stopHostHeartbeatMonitor() {
  if (_hostHeartbeatMonitorInterval) {
    clearInterval(_hostHeartbeatMonitorInterval);
    _hostHeartbeatMonitorInterval = null;
  }
}

function stopPeerHeartbeatSweep() {
  if (_peerHeartbeatSweepInterval) {
    clearInterval(_peerHeartbeatSweepInterval);
    _peerHeartbeatSweepInterval = null;
  }
}

function checkHostHeartbeat() {
  if (!inRoom || isHost || !roomCode || connectingToHostId) return;
  if (!_lastHostHeartbeatAt) return;
  if (Date.now() - _lastHostHeartbeatAt <= HOST_HEARTBEAT_TIMEOUT_MS) return;
  if (roomState !== ROOM_STATE_CONNECTED) return;
  console.warn(
    '[heartbeat] Host ' + migrationPeerLabel(roomCode) +
    ' missed heartbeat timeout (' + HOST_HEARTBEAT_TIMEOUT_MS + ' ms). Starting migration.'
  );
  initiateHostMigration(roomCode);
}

function startHostHeartbeatMonitor() {
  stopHostHeartbeatMonitor();
  _hostHeartbeatMonitorInterval = setInterval(checkHostHeartbeat, 1000);
}

function removeStalePeer(peerId, reason) {
  var conn = connections.get(peerId);
  if (!conn) return;
  console.warn('[heartbeat] Removing stale peer ' + migrationPeerLabel(peerId) + ': ' + reason + '.');
  forgetPeer(peerId);
  connections.delete(peerId);
  detachAudio(peerId);
  if (conn.data) conn.data.close();
  if (conn.media) conn.media.close();
  connections.forEach(function(other) {
    if (other && other.data) sendDataIfOpen(other.data, { type: 'peer-left', peerId: peerId });
  });
  broadcastHostPeerLists();
  playGoodbye();
  updatePeerList();
}

function checkPeerHeartbeats() {
  if (!inRoom || !isHost) return;
  var now = Date.now();
  connections.forEach(function(conn, peerId) {
    if (!conn || !conn.data) return;
    if (!conn.lastHeartbeatAt) return;
    if (now - conn.lastHeartbeatAt <= HOST_HEARTBEAT_TIMEOUT_MS) return;
    removeStalePeer(peerId, 'missed heartbeat timeout (' + HOST_HEARTBEAT_TIMEOUT_MS + ' ms)');
  });
}

function startPeerHeartbeatSweep() {
  stopPeerHeartbeatSweep();
  _peerHeartbeatSweepInterval = setInterval(checkPeerHeartbeats, 1000);
}

// Silently disable / re-enable all home-screen CTAs during a join/create action
let homeActionInFlight = false;

function beginHomeAction() {
  if (homeActionInFlight) return false;
  homeActionInFlight = true;
  return true;
}

function endHomeAction() {
  homeActionInFlight = false;
}

function lockHomeCTAs() {
  ['btn-create','input-code','btn-rejoin'].forEach(function(id) {
    var el = document.getElementById(id);
    if (!el) return;
    el.style.pointerEvents = 'none';
    if ('disabled' in el) el.disabled = true;
  });
  var list = document.getElementById('channels-list');
  if (list) {
    list.style.pointerEvents = 'none';
    list.setAttribute('aria-disabled', 'true');
  }
  var bar = document.getElementById('rejoin-bar');
  if (bar) bar.classList.add('hidden');
}
function unlockHomeCTAs() {
  ['btn-create','input-code','btn-rejoin'].forEach(function(id) {
    var el = document.getElementById(id);
    if (!el) return;
    el.style.pointerEvents = '';
    if ('disabled' in el) el.disabled = false;
  });
  var list = document.getElementById('channels-list');
  if (list) {
    list.style.pointerEvents = '';
    list.removeAttribute('aria-disabled');
  }
  if (window._updateRejoinBar) window._updateRejoinBar();
}

// Haptic feedback (Capacitor native, no-op in browser/Tauri)
function hapticLight() {
  try {
    const Haptics = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Haptics;
    if (Haptics) Haptics.impact({ style: 'LIGHT' });
  } catch (_) {}
}

// Loading state helper — disables el and shows a spinner label
function setLoading(el, on, originalLabel) {
  if (on) {
    el.disabled = true;
    el._origLabel = el.textContent;
    var label = originalLabel || el._origLabel || '';
    el.textContent = '';
    var spinner = document.createElement('span');
    spinner.className = 'btn-spinner';
    el.appendChild(spinner);
    el.appendChild(document.createTextNode(label));
  } else {
    el.disabled = false;
    el.textContent = el._origLabel || el.textContent;
  }
}

// Clipboard fallback for iOS WKWebView where navigator.clipboard may be unavailable
function fallbackCopy(text) {
  var ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none;';
  document.body.appendChild(ta);
  ta.focus(); ta.select();
  try { document.execCommand('copy'); } catch (_) {}
  document.body.removeChild(ta);
}

// iOS PushToTalk framework bridge (iOS 16+, no-op elsewhere)
const PTT = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.PTTPlugin;

function nativePTTJoin() {
  if (!PTT) return;
  // Name shown in the iOS system Push-to-Talk UI (Lock Screen / Dynamic Island).
  // Use the friendly channel name when joining a named channel, else "Voxal".
  var roomName = activeChannel ? String(activeChannel) : 'Voxal';
  PTT.join({ roomName: roomName }).catch(function(e) { console.warn('[PTT join]', e); });
}
function nativePTTLeave() {
  if (PTT) PTT.leave().catch(function(e) { console.warn('[PTT leave]', e); });
}
function nativePTTStart() {
  if (PTT) PTT.startTransmitting().catch(function(e) { console.warn('[PTT start]', e); });
}
function nativePTTStop() {
  if (PTT) PTT.stopTransmitting().catch(function(e) { console.warn('[PTT stop]', e); });
}

// --- DOM helpers -------------------------------------------------------------

const $ = id => document.getElementById(id);

function showScreen(name) {
  var prev = document.querySelector('.screen.active');
  if (prev && prev.id) _prevScreen = prev.id.replace(/^screen-/, '');
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  document.getElementById('screen-' + name).classList.add('active');
  if (name === 'home') {
    startPresencePolling();
    if (window._updateRejoinBar) window._updateRejoinBar();
    if (window._updateRecentRooms) window._updateRecentRooms();
  }
  else                 stopPresencePolling();
  // A desktop room shows the conversation from the start unless it was
  // deliberately collapsed.
  if (name === 'room') applyChatAutoOpen();
  // Leaving a room hands the desktop window its voice column back — the shape
  // follows the configuration, and off a call there is nothing to make room for.
  applyChatDock();
  applyDesktopWindowShape();
  if (window._updateTinyPeersToggle) window._updateTinyPeersToggle();
}

function showError(msg) {
  $('error-message').textContent = msg;
  // Hide recovery hints by default
  var hint = $('error-recovery-hint');
  var retryBtn = $('btn-retry-mic');
  if (hint)     { hint.textContent = ''; hint.classList.add('hidden'); }
  if (retryBtn) retryBtn.classList.add('hidden');
  showScreen('error');
}

var _pendingMicAction = null; // function to re-run after mic permission is granted

function showMicDeniedError(retryFn) {
  _pendingMicAction = retryFn || null;

  var hint;
  var ua = navigator.userAgent || '';
  if (window.Capacitor && window.Capacitor.isNativePlatform()) {
    if (/iPhone|iPad|iPod/i.test(ua)) {
      hint = tr('js.to_allow_access_open_settings_voxal_micropho', 'To allow access: open Settings → Voxal → Microphone.');
    } else {
      hint = tr('js.to_allow_access_open_settings_apps_voxal_per', 'To allow access: open Settings → Apps → Voxal → Permissions → Microphone.');
    }
  } else if (/iPhone|iPad|iPod/i.test(ua) || /CriOS|FxiOS|Safari/i.test(ua)) {
    hint = tr('js.to_allow_access_tap_the_u24b6_u2712_icon_in', 'To allow access: tap the \u24b6 / \u2712 icon in the address bar → Website Settings → Microphone → Allow.');
  } else if (/Android/i.test(ua)) {
    hint = tr('js.to_allow_access_tap_the_lock_icon_in_the_add', 'To allow access: tap the lock icon in the address bar → Site settings → Microphone → Allow.');
  } else {
    hint = tr('js.to_allow_access_click_the_microphone_icon_in', 'To allow access: click the microphone icon in the browser address bar and choose \u201cAllow\u201d.');
  }

  $('error-message').textContent = tr('js.microphone_access_was_denied', 'Microphone access was denied.');
  var hintEl   = $('error-recovery-hint');
  var retryBtn = $('btn-retry-mic');
  if (hintEl)   { hintEl.textContent = hint; hintEl.classList.remove('hidden'); }
  if (retryBtn) retryBtn.classList.toggle('hidden', !retryFn);
  showScreen('error');
}

function isMicDeniedError(err) {
  var name = err && err.name;
  return name === 'NotAllowedError' || name === 'PermissionDeniedError';
}

var _copyToastTimer = null;

function showCopyToast(message) {
  var toast = $('copy-toast');
  if (!toast) return;
  toast.textContent = message || tr('ui.copied', 'Copied!');
  toast.classList.add('visible');
  clearTimeout(_copyToastTimer);
  _copyToastTimer = setTimeout(function() { toast.classList.remove('visible'); }, 1500);
}

function copyTextToClipboard(text, toastMessage) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(function() {
      showCopyToast(toastMessage);
    }).catch(function() {
      fallbackCopy(text);
      showCopyToast(toastMessage);
    });
  } else {
    fallbackCopy(text);
    showCopyToast(toastMessage);
  }
}

function shareInviteLink(url) {
  if (!url) return;
  if (!navigator.share) {
    copyTextToClipboard(url, tr('js.invite_link_copied', 'Invite link copied!'));
    return;
  }
  navigator.share({ title: tr('js.join_my_voxal_room', 'Join my Voxal room'), url: url }).catch(function(err) {
    // AbortError is a user-cancelled share sheet; keep silent and avoid clipboard side effects.
    if (err && err.name === 'AbortError') return;
    // Common iframe/embed permission failures should gracefully fall back to copy.
    if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
      copyTextToClipboard(url, tr('js.invite_link_copied', 'Invite link copied!'));
      return;
    }
    console.warn('[Share]', err);
    copyTextToClipboard(url, tr('js.invite_link_copied', 'Invite link copied!'));
  });
}

function roomInviteBaseUrl() {
  try {
    var current = new URL(window.location.href);
    if (current.protocol === 'http:' || current.protocol === 'https:') {
      current.search = '';
      current.hash = '';
      return current.toString();
    }
  } catch (_) {}
  // Tauri (tauri://) or Capacitor (capacitor://) — use the canonical web URL
  // so shared links open in Safari/Chrome and iOS Universal Links can intercept them.
  return VOXAL_WEB_URL + '/';
}

// Should a link we hand out ask the far side to join with its camera on?
// It mirrors how this room is actually being used rather than how this window
// was opened: your camera is live, so the invite opens the same way. An
// audio-only room hands out an audio-only link — an invite must never switch on
// someone else's camera just because the sender once passed ?video=1.
function inviteWantsVideo() {
  return !!localVideoActive;
}

function roomInviteUrl(roomId) {
  if (!roomId) return '';
  var url = new URL(roomInviteBaseUrl());
  url.searchParams.set('room', roomId);
  if (inviteWantsVideo()) url.searchParams.set('video', '1');
  return url.toString();
}

function roomDisplayCode() {
  return activeChannelRoomId || activeChannel || _publishedRoomId || roomCode || '';
}

// ── WebMCP (navigator.modelContext) ─────────────────────────────────────────
// Lets a browser agent start, join and leave a room for the person it works
// for. Every tool presses the SAME buttons a person would, so the mic prompt,
// the home-screen locks and the join/cancel state machine all still apply —
// an agent gets no path into a room that a click does not have. Described for
// agents in src/.well-known/agent-skills/join-voice-room/SKILL.md; keep the
// tool names in step with it and with src/llms.txt.
var WEBMCP_JOIN_TIMEOUT_MS = 45000;

function webMcpText(text) {
  return { content: [{ type: 'text', text: text }] };
}

function webMcpRoomStatus() {
  if (!inRoom) return { in_room: false };
  var code = roomDisplayCode();
  return { in_room: true, room: code, invite_url: roomInviteUrl(code) };
}

// Resolves once the page is in a room (or the attempt visibly ended: the home
// CTAs unlocked again with no room), polling the same flag the UI renders from.
function webMcpWaitForRoom() {
  return new Promise(function(resolve) {
    var started = Date.now();
    (function tick() {
      if (inRoom && roomDisplayCode()) { resolve(webMcpRoomStatus()); return; }
      if (Date.now() - started > WEBMCP_JOIN_TIMEOUT_MS || (!homeActionInFlight && Date.now() - started > 1000)) {
        resolve({ in_room: false, error: 'Not in a room yet. The person may need to allow microphone access, or the room could not be reached.' });
        return;
      }
      setTimeout(tick, 250);
    })();
  });
}

function registerWebMcpTools() {
  var mc = navigator.modelContext;
  if (!mc || (typeof mc.registerTool !== 'function' && typeof mc.provideContext !== 'function')) return;
  var tools = [
    {
      name: 'create_voice_room',
      description: 'Create a new Voxal push-to-talk voice room in this tab and return its invite link. The person must allow microphone access when the browser asks.',
      inputSchema: { type: 'object', properties: {} },
      execute: function() {
        if (inRoom) return Promise.resolve(webMcpText(JSON.stringify(Object.assign({ note: 'Already in a room.' }, webMcpRoomStatus()))));
        $('btn-create').click();
        return webMcpWaitForRoom().then(function(s) { return webMcpText(JSON.stringify(s)); });
      },
    },
    {
      name: 'join_voice_room',
      description: 'Join a Voxal voice room by code or invite link (https://web.voxal.app/?room=<code>). A plain name creates the room if nobody is in it yet.',
      inputSchema: {
        type: 'object',
        properties: { room: { type: 'string', description: 'Room code, room name, or invite link' } },
        required: ['room'],
      },
      execute: function(input) {
        var room = normalizeRoomCode((input && input.room) || '');
        if (!room) return Promise.resolve(webMcpText(JSON.stringify({ in_room: inRoom, error: 'No room code given.' })));
        if (inRoom) {
          if (roomDisplayCode() === room) return Promise.resolve(webMcpText(JSON.stringify(webMcpRoomStatus())));
          return Promise.resolve(webMcpText(JSON.stringify(Object.assign({ error: 'Already in another room; call leave_voice_room first.' }, webMcpRoomStatus()))));
        }
        $('input-code').value = room;
        $('btn-join').click();
        return webMcpWaitForRoom().then(function(s) { return webMcpText(JSON.stringify(s)); });
      },
    },
    {
      name: 'get_room_status',
      description: 'Whether this tab is in a Voxal room, and if so the room code and its invite link.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      execute: function() { return Promise.resolve(webMcpText(JSON.stringify(webMcpRoomStatus()))); },
    },
    {
      name: 'leave_voice_room',
      description: 'Leave the current Voxal room.',
      inputSchema: { type: 'object', properties: {} },
      execute: function() {
        if (inRoom) leaveRoom();
        return Promise.resolve(webMcpText(JSON.stringify({ in_room: false })));
      },
    },
  ];
  try {
    if (typeof mc.registerTool === 'function') tools.forEach(function(t) { mc.registerTool(t); });
    else mc.provideContext({ tools: tools });
  } catch (err) {
    devLog('WebMCP registration failed: ' + (err && err.message));
  }
}

// Full-window URL for the "pop out" action in a tiny embed: same room, same
// display name, but without the embed params so it opens as a standalone app.
function tinyPopoutUrl() {
  var code = roomDisplayCode() || roomCode;
  if (!code) return '';
  var url = new URL(roomInviteBaseUrl());
  url.searchParams.set('room', code);
  // Join straight away in this browser window instead of prompting to open the
  // native app (the whole point of popping out is to stay on the web).
  url.searchParams.set('forceWeb', '1');
  // A pop-out is the same session continued, so a live camera has to survive it.
  if (inviteWantsVideo()) url.searchParams.set('video', '1');
  var profile = selfPseudoProfile();
  var name = profile.pseudo;
  if (name && name !== 'You') {
    url.searchParams.set('name', name);
    // Carry the color of an auto-assigned name so the popped-out window keeps
    // the colored dot and stays detectable as an anonymous identity (see
    // applyPopoutIdentityFromUrl).
    if (profile.anonymous && profile.pseudoColor) url.searchParams.set('color', profile.pseudoColor);
  }
  return url.toString();
}

// Pop-out target reads ?name= (and optional ?color=) to continue under the same
// identity. On web the pseudo lives in sessionStorage, which a freshly opened
// window does not inherit, so it must ride the URL. Runs from bootstrap (after
// top-level init) so ANON_COLOR_CHOICES / isAnonymousProfile are available.
function applyPopoutIdentityFromUrl() {
  var name, color;
  try {
    var params = new URLSearchParams(window.location.search || '');
    name = (params.get('name') || '').trim();
    color = (params.get('color') || '').trim();
  } catch (_) { return; }
  if (!name) return;

  if (color && isAnonymousProfile(name, color)) {
    // Restore the auto-assigned identity: colored dot + "anonymous" detection.
    _anonymousProfile = { pseudo: name, pseudoColor: color };
    myPseudo = '';
    sessionStorage.removeItem(PSEUDO_SESSION_KEY);
    return;
  }
  myPseudo = name;
  sessionStorage.setItem(PSEUDO_SESSION_KEY, name);
  if (shouldPersistPseudoGlobally()) localStorage.setItem(PSEUDO_KEY, name);
}

// Detach the tiny embed into a standalone window: open the full app on the same
// room, then leave here (WebRTC sessions can't be transferred between windows).
function popOutTinyEmbed() {
  var url = tinyPopoutUrl();
  if (!url) return;
  var win = window.open(url, 'voxal-popout', 'width=440,height=680');
  if (!win) {
    // Blocked — e.g. an iframe sandbox without allow-popups. Keep the session.
    iframeEmit({ type: 'popout-blocked', url: url });
    showCopyToast(tr('js.pop_out_blocked_by_the_browser', 'Pop-out blocked by the browser'));
    return;
  }
  iframeEmit({ type: 'popout', url: url });
  if (inRoom) leaveRoom();
}

function roomIdFromPayload(obj) {
  if (!obj || typeof obj !== 'object') return '';
  var candidate = obj.room_id || obj.roomId || obj.room_code || obj.roomCode || '';
  if (candidate === null || candidate === undefined) return '';
  var text = String(candidate).trim();
  return text || '';
}

function associatedRoomIdFromPresenceItem(item) {
  if (!item) return '';
  var fromChannel = roomIdFromPayload(item.channel || {});
  if (fromChannel) return fromChannel;
  var connected = Array.isArray(item.connected) ? item.connected : [];
  for (var i = 0; i < connected.length; i++) {
    var candidate = roomIdFromPayload(connected[i] || {});
    if (candidate) return candidate;
  }
  return '';
}

// Filter for room ids we are willing to *adopt* as the room's display code.
// A presence session's room_id is meant to be a named, shareable code (a lobby
// slug or a channel's own room code). A bare peer id is not: presence backends
// echo the posted session row back, and clients used to post their PeerJS id as
// room_id, so adopting it turned a named channel into a UUID in the room header
// the moment the session registered — the room looked like a fresh anonymous
// one. The rest of the app already treats UUID-valued codes as unshareable
// (saveRejoinSnapshot, recordRecentRoom).
function publicAssociatedRoomId(candidate) {
  var id = String(candidate || '').trim();
  if (!id) return '';
  if (UUID_RE.test(id)) return '';
  if (peer && peer.id && id === peer.id) return '';
  if (roomCode && id === roomCode) return '';
  return id;
}

function associatedRoomIdFromSessionResponse(payload) {
  if (!payload || typeof payload !== 'object') return '';
  return (
    roomIdFromPayload(payload) ||
    roomIdFromPayload(payload.session) ||
    roomIdFromPayload(payload.channel) ||
    roomIdFromPayload(payload.channel && payload.channel.channel) ||
    roomIdFromPayload(payload.presence) ||
    roomIdFromPayload(payload.data) ||
    ''
  );
}

function activePresenceItem() {
  if (!presenceConfigured() || !activeChannel) return null;
  var channelName = String(activeChannel).trim().toLowerCase();
  if (!channelName) return null;
  var roomId = normalizeRoomCode(activeChannelRoomId || '').toLowerCase();
  var fallback = null;
  var list = Array.isArray(presenceData) ? presenceData : [];

  for (var i = 0; i < list.length; i++) {
    var item = list[i] || {};
    var channel = item.channel || {};
    var name = String(channel.name || '').trim().toLowerCase();
    if (!name || name !== channelName) continue;

    if (roomId) {
      var associatedRoomId = normalizeRoomCode(associatedRoomIdFromPresenceItem(item) || roomIdFromPayload(channel)).toLowerCase();
      if (associatedRoomId && associatedRoomId === roomId) return item;
    }

    if (!fallback) fallback = item;
  }

  return fallback;
}

function presenceDisplayNameForSelf() {
  var item = activePresenceItem();
  if (!item || !peer || !peer.id) return '';
  var selfPeerId = String(peer.id).trim();
  var connected = Array.isArray(item.connected) ? item.connected : [];
  for (var i = 0; i < connected.length; i++) {
    var entry = connected[i] || {};
    if (String(entry.peer_id || '').trim() !== selfPeerId) continue;
    return String(entry.display_name || '').trim();
  }
  return '';
}

function syncMyPseudoFromPresence() {
  var presenceName = presenceDisplayNameForSelf();
  if (!presenceName) return;
  if ((myPseudo || '').trim() !== presenceName) {
    setMyPseudo(presenceName, { silentAnnounce: true });
  }
}

function consumeRoomInviteFromQuery() {
  try {
    var current = new URL(window.location.href);
    var roomId = normalizeRoomCode(current.searchParams.get('room') || '');
    if (!roomId) return '';
    return roomId;
  } catch (_) {
    return '';
  }
}

// A join attempt that failed owns a live Peer: a broker socket, an id the
// broker still hands out, and handlers that would accept a joiner. Every caller
// that falls back (to the next candidate host, or to creating the room) must
// tear it down first, or the fallback runs beside an orphan that is still being
// told about the dead host — see discardJoinPeer()'s callers.
function discardJoinPeer() {
  if (peer && !peer.destroyed) { try { peer.destroy(); } catch (_) {} }
  peer = null;
}

function isNonFatalPeerRuntimeError(err) {
  if (!err) return false;
  var type = err.type || '';
  var message = err.message || String(err);
  return type === 'peer-unavailable' || /Could not connect to peer\b/.test(message);
}

// PeerJS reports an unreachable peer as a 'peer-unavailable' error whose message
// is "Could not connect to peer <id>". Extract that id (or null).
function unavailablePeerIdFromError(err) {
  var message = (err && (err.message || String(err))) || '';
  var m = message.match(/Could not connect to peer\s+([^\s]+)/i);
  return m ? m[1] : null;
}

function friendlyPeerError(err) {
  var type = err && (err.type || '');
  var message = err && (err.message || String(err));
  if (type === 'network' || type === 'disconnected' || /network/i.test(message))
    return tr('js.network_error_please_check_your_connection_a', 'Network error — please check your connection and try again.');
  if (type === 'server-error' || type === 'unavailable-id')
    return tr('js.could_not_reach_the_signalling_server_try_ag', 'Could not reach the signalling server. Try again in a moment.');
  if (type === 'peer-unavailable' || /Could not connect to peer\b/.test(message))
    return tr('js.room_not_found_or_host_is_unreachable', 'Room not found or host is unreachable.');
  return message || tr('js.an_unexpected_error_occurred', 'An unexpected error occurred.');
}

function handlePeerRuntimeError(err, settled, reject) {
  if (!settled) {
    err.message = friendlyPeerError(err);
    reject(err);
    return true;
  }
  if (inRoom && isNonFatalPeerRuntimeError(err)) {
    // Fast-fail a dead migration target. If the broker says the host we are
    // currently migrating to is unavailable, it is gone (not merely slow to
    // promote), so skip the connect-retry budget: exclude it and re-elect the
    // next successor immediately. This keeps host+deputy (or deeper) simultaneous
    // failure fast while still being patient with a deputy that is just slow.
    if (roomState === ROOM_STATE_MIGRATING && _migrationCandidateId) {
      var unreachableId = unavailablePeerIdFromError(err);
      if (unreachableId && unreachableId === _migrationCandidateId) {
        console.warn('[migration] Broker reports elected host ' +
          migrationPeerLabel(_migrationCandidateId) + ' unavailable; re-electing next successor.');
        initiateHostMigration(_migrationCandidateId);
      }
    }
    console.warn('[peer-runtime]', err);
    return true;
  }
  showError(friendlyPeerError(err));
  return true;
}

// --- Shortcut helpers --------------------------------------------------------

const MODIFIER_CODES = [
  'ControlLeft','ControlRight','AltLeft','AltRight',
  'ShiftLeft','ShiftRight','MetaLeft','MetaRight',
];

const MODIFIER_ONLY_MAP = {
  'AltLeft': 'Alt',     'AltRight': 'Alt',
  'ShiftLeft': 'Shift', 'ShiftRight': 'Shift',
  'ControlLeft': 'Ctrl','ControlRight': 'Ctrl',
  'MetaLeft': 'Meta',   'MetaRight': 'Meta',
};

const MODIFIER_ONLY_VARIANTS = {
  'Alt':   ['AltLeft',     'AltRight'],
  'Shift': ['ShiftLeft',   'ShiftRight'],
  'Ctrl':  ['ControlLeft', 'ControlRight'],
  'Meta':  ['MetaLeft',    'MetaRight'],
};

function isModifierOnly(s) { return s in MODIFIER_ONLY_VARIANTS; }

function shortcutFromEvent(e) {
  if (MODIFIER_CODES.includes(e.code)) return null;
  const mods = [];
  if (e.ctrlKey || e.metaKey) mods.push('Ctrl');
  if (e.altKey)               mods.push('Alt');
  if (e.shiftKey)             mods.push('Shift');
  return [...mods, e.code].join('+');
}

// Returns the bare key code part of a shortcut string e.g. "Ctrl+Backquote" -> "Backquote"
function keyCodeOf(sc) { const parts = sc.split('+'); return parts[parts.length - 1]; }

// Returns true if a keydown event matches the current shortcut
function matchesShortcut(e) {
  if (isModifierOnly(shortcutStr)) {
    return (MODIFIER_ONLY_VARIANTS[shortcutStr] || []).includes(e.code);
  }
  const parts = shortcutStr.split('+');
  const keyCode = parts[parts.length - 1];
  const needCtrl  = parts.includes('Ctrl');
  const needAlt   = parts.includes('Alt');
  const needShift = parts.includes('Shift');
  return e.code === keyCode
    && (e.ctrlKey || e.metaKey) === needCtrl
    && e.altKey   === needAlt
    && e.shiftKey === needShift;
}

function shouldIgnorePTTShortcuts() {
  if (editingSelfPseudo) return true;
  // A focused text field owns the keyboard. In the chat composer Space is a
  // space and Enter sends a message — neither may reach push-to-talk.
  var el = document.activeElement;
  return !!(el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable));
}

function displayShortcut(raw) {
  return raw
    .replace('Backquote', '`').replace(/Key([A-Z])/g, '$1').replace(/Digit(\d)/g, '$1')
    .replace('Semicolon', ';').replace('Comma', ',').replace('Period', '.')
    .replace('Slash', '/').replace('BracketLeft', '[').replace('BracketRight', ']')
    .replace('Backslash', '\\\\').replace("Quote", "'").replace('Minus', '-').replace('Equal', '=');
}

var _editShortcutIconHtml = '<button id="btn-edit-shortcut" class="btn-icon shortcut-edit-inline" title="Change shortcut"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg></button>';

// What the talk button says on a touch screen. There is no keyboard to name and
// no shortcut to edit, so the phone hint is a plain string rather than the
// `Hold <kbd>Space</kbd> …` markup pttHintHtml() builds — and it names the thing
// the finger is actually on, which is the mic itself.
function pttHintMobile()         { return tr('js.hint_mobile', 'Hold the mic to talk · x2 for hands-free'); }
function pttHintMobileFreehand() { return tr('js.hint_mobile_freehand', 'Hands-free · tap to stop'); }

function pttHintHtml(prefix, suffix) {
  return prefix + '<kbd id="shortcut-hint-kbd">' + displayShortcut(shortcutStr) + '</kbd>' + _editShortcutIconHtml + suffix;
}

// The talk hint is built here, not in the markup, so a language change has to
// rebuild it. Until then the markup's English stands (and so does its note).
var _pttHintBuilt = false;
function refreshPttHint() {
  var hint = $('ptt-hint');
  if (!hint) return;
  _pttHintBuilt = true;
  if (IS_MOBILE_DEVICE) {
    hint.textContent = freeHandMode ? pttHintMobileFreehand() : pttHintMobile();
  } else if (freeHandMode) {
    hint.innerHTML = pttHintHtml(tr('js.hint_handsfree_prefix', 'Hands-free · press '), tr('js.hint_handsfree_suffix', ' to stop'));
  } else {
    hint.innerHTML = pttHintHtml(tr('js.hint_hold_prefix', 'Hold '), tr('js.hint_hold_suffix', ' anywhere to talk · x2 for hands-free'));
  }
  if (!IS_MOBILE_DEVICE) {
    hint.insertAdjacentHTML('beforeend', '<span id="shortcut-focused-note" class="shortcut-focused-note hidden"> ' +
      tr('ui.works_when_app_is_focused_only', '· works when app is focused only') + '</span>');
  }
  updateShortcutDisplay();
}

function updateShortcutDisplay() {
  const label = displayShortcut(shortcutStr);
  const kbd = document.getElementById('shortcut-kbd');
  if (kbd) kbd.textContent = label;
  const hintKbd = $('shortcut-hint-kbd');
  if (hintKbd) hintKbd.textContent = label;
  const note = $('shortcut-focused-note');
  if (note) note.classList.toggle('hidden', !(window.__TAURI__ && isModifierOnly(shortcutStr)));
}

function startRecordingShortcut() {
  recordingShortcut = true;
  $('shortcut-recording').classList.remove('hidden');
}

function stopRecordingShortcut() {
  recordingShortcut = false;
  $('shortcut-recording').classList.add('hidden');
}

function clearRoomCodeInput() {
  var input = $('input-code');
  if (!input) return;
  input.value = '';
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function startInviteRoomJoin(rawRoomCode) {
  var roomId = normalizeRoomCode(rawRoomCode);
  if (!roomId) return;
  showInviteLoading(roomId, 'Connecting…');
  if (_audioCtx.state === 'suspended') _audioCtx.resume();
  var joinPromise = !UUID_RE.test(roomId)
    ? joinOrCreateByChannelName(roomId)
    : joinRoom(roomId);
  joinPromise.catch(function(err) {
    if (err && err.message === 'Connection cancelled.') return;
    showError(err.message);
  });
}

// On web: try to open the native Voxal app first (voxal:// scheme).
// If the page goes hidden the app launched → cancel the web join.
// If 800 ms pass with the page still visible → fall back to browser join.
function _tryNativeAppThenJoin(roomId) {
  if (IS_TINY_EMBED || FORCE_WEB_JOIN) {
    startInviteRoomJoin(roomId);
    return;
  }
  showInviteLoading(roomId, tr('js.opening_voxal', 'Opening Voxal…'));

  var appLaunched = false;
  var WAIT_MS = 2000;
  var timeout = null;
  var cleanedUp = false;

  function markNativeLaunch() {
    appLaunched = true;
    clearTimeout(timeout);
    cleanupSignals();
    // Native app took over — keep a web fallback CTA if the user comes back.
    showInviteLoading(roomId, tr('js.redirected_to_the_desktop_app', 'Redirected to the desktop app.'));
    setInviteLoadingSpinnerVisible(false);
    _inviteWebFallbackRoomId = roomId;
    setInviteLoadingCtaMode('join-web');
  }

  function cleanupSignals() {
    if (cleanedUp) return;
    cleanedUp = true;
    document.removeEventListener('visibilitychange', onVis);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('pagehide', onPageHide);
  }

  var onVis = function() {
    if (document.hidden) markNativeLaunch();
  };
  var onBlur = function() {
    // Some desktop/browser combinations don't toggle document.hidden
    // immediately when handing off to a custom URL scheme.
    markNativeLaunch();
  };
  var onPageHide = function() {
    markNativeLaunch();
  };
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('blur', onBlur);
  window.addEventListener('pagehide', onPageHide);

  // Trigger the custom scheme via a hidden link (avoids page-navigation errors)
  var a = document.createElement('a');
  a.href = 'voxal://join?room=' + encodeURIComponent(roomId) +
           (AUTO_VIDEO_JOIN ? '&video=1' : '');
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);

  timeout = setTimeout(function() {
    cleanupSignals();
    if (appLaunched) return;
    // App not installed or didn't respond — join in the browser
    showInviteLoading(roomId, 'Connecting…');
    if (_audioCtx.state === 'suspended') _audioCtx.resume();
    // A named code has to go through joinOrCreateByChannelName like every other
    // entry point: joinRoom() alone resolves the name to whatever host the
    // service last published and gives up when that host is gone, instead of
    // claiming the empty room.
    var joinFn = !UUID_RE.test(roomId) ? joinOrCreateByChannelName : joinRoom;
    joinFn(roomId).catch(function(err) { showError(err.message); });
  }, WAIT_MS);
}

function showInviteLoading(roomLabel, statusText) {
  if (IS_TINY_EMBED) {
    roomLabel = '';
    statusText = tr('js.connecting', 'Connecting …');
    var tinyScreen = $('screen-invite-loading');
    if (tinyScreen) tinyScreen.classList.add('tiny-connecting');
  }
  var roomCodeEl = $('invite-room-code');
  if (roomCodeEl) roomCodeEl.textContent = roomLabel || '';
  var statusEl = $('invite-join-status');
  if (statusEl) statusEl.textContent = statusText || tr('ui.connecting', 'Connecting…');
  setInviteLoadingSpinnerVisible(true);
  _inviteWebFallbackRoomId = '';
  setInviteLoadingCtaMode((!IS_TINY_EMBED && _prevScreen) ? 'back' : 'cancel');
  showScreen('invite-loading');
}

var _inviteWebFallbackRoomId = '';
function setInviteLoadingSpinnerVisible(visible) {
  var spinner = $('invite-spinner') || document.querySelector('.invite-spinner');
  if (!spinner) return;
  spinner.classList.toggle('hidden', !visible);
}

function setInviteLoadingCtaMode(mode) {
  var btn = $('btn-cancel-invite-join');
  if (!btn) return;
  btn.classList.toggle('hidden', false);
  if (mode === 'join-web') {
    btn.dataset.action = 'join-web';
    btn.textContent = tr('js.join_on_web', 'Join on web');
    return;
  }
  if (mode === 'connect') {
    btn.dataset.action = 'connect';
    btn.textContent = tr('js.start', 'Start');
    return;
  }
  btn.dataset.action = mode === 'cancel' ? 'cancel' : 'back';
  btn.textContent = mode === 'cancel' ? tr('ui.cancel', 'Cancel') : tr('ui.back', 'Back');
}

function setTinyInvitePeerCount(peerCount) {
  _invitePendingPeerCount = Number.isFinite(peerCount) ? peerCount : null;
  var peerEl = $('invite-peer-count');
  if (!peerEl) return;
  if (_invitePendingPeerCount === null) {
    peerEl.textContent = '';
    peerEl.classList.add('hidden');
    return;
  }
  peerEl.textContent = _invitePendingPeerCount + ' peer' + (_invitePendingPeerCount !== 1 ? 's' : '') + ' connected';
  peerEl.classList.remove('hidden');
}

function showTinyInviteConnect(roomId, peerCount) {
  var normalized = normalizeRoomCode(roomId);
  if (!normalized) return;
  _invitePendingRoomId = normalized;
  var tinyScreen = $('screen-invite-loading');
  if (tinyScreen) tinyScreen.classList.remove('tiny-connecting');
  var roomCodeEl = $('invite-room-code');
  if (roomCodeEl) roomCodeEl.textContent = '';
  var statusEl = $('invite-join-status');
  if (statusEl) statusEl.textContent = tr('js.tap_start_to_join_this_room', 'Tap Start to join this room.');
  setInviteLoadingSpinnerVisible(false);
  setTinyInvitePeerCount(Number.isFinite(peerCount) ? peerCount : null);
  setInviteLoadingCtaMode('connect');
  // Prefill a manual name; leave the field empty for an auto-assigned name so a
  // no-op interaction can't commit it as a manual pseudo (and drop its color).
  var invitePseudoEl = $('input-pseudo-invite');
  if (invitePseudoEl) {
    var _prof = selfPseudoProfile();
    invitePseudoEl.value = _prof.anonymous ? '' : (_prof.pseudo || '');
    invitePseudoEl.placeholder = tr('js.your_name', 'Your Name');
  }
  showScreen('invite-loading');
  lookupRoomInfo(normalized).then(function(info) {
    if (!_invitePendingRoomId || _invitePendingRoomId !== normalized || !info) return;
    // Don't replace a named code with its UUID — stale-host recovery in
    // joinOrCreateByChannelName needs the original slug.
    if (Number.isFinite(info.peerCount)) setTinyInvitePeerCount(info.peerCount);
  }).catch(function() {});
}

function syncTinyPeerLabelCrowding(othersWrap) {
  if (!othersWrap) return;
  var items = othersWrap.querySelectorAll('.peer-item-compact');
  var crowded = items.length > 4;
  if (!crowded && othersWrap.scrollWidth > othersWrap.clientWidth) crowded = true;
  othersWrap.classList.toggle('crowded', crowded);
}

function applyNewShortcut(newShortcut) {
  stopRecordingShortcut();
  const old = shortcutStr;
  shortcutStr = newShortcut;
  localStorage.setItem('ptt-shortcut', newShortcut);
  updateShortcutDisplay();
  if (window.__TAURI__) {
    // Modifier-only shortcuts can't be registered as global hotkeys — they work only when focused
    const tauriShortcut = isModifierOnly(newShortcut) ? '' : newShortcut;
    window.__TAURI__.core.invoke('update_ptt_shortcut', { shortcut: tauriShortcut })
      .catch(function(err) { console.warn('Failed to update global shortcut:', err); shortcutStr = old; updateShortcutDisplay(); });
  }
}

// --- Peer list UI ------------------------------------------------------------

function shortId(id) {
  return id.length > 14 ? id.slice(0, 6) + '\u2026' + id.slice(-4) : id;
}

function isDevModeEnabled() {
  if (IS_TINY_EMBED) return false;
  return localStorage.getItem(DEV_MODE_KEY) === 'true';
}

// Device-info sharing is opt-in with explicit consent: nothing is transmitted
// until the user accepts. Consent is global (managed in Settings → Advanced):
// 'accepted' | 'declined' | 'unset'. ('true'/'false' are migrated from the old
// opt-out preference.)
function deviceInfoConsent() {
  var v = localStorage.getItem(DEBUG_INFO_SHARE_KEY);
  if (v === 'accepted' || v === 'true') return 'accepted';
  if (v === 'declined' || v === 'false') return 'declined';
  return 'unset';
}

function setDeviceInfoConsent(state) {
  localStorage.setItem(DEBUG_INFO_SHARE_KEY, state === 'accepted' ? 'accepted' : 'declined');
}

function isDeviceInfoSharingEnabled() {
  return deviceInfoConsent() === 'accepted';
}

// The "i" device-info button is shown only when local dev mode is on AND either
// we are the host (the debugger) or the host itself advertised debug mode — so
// the feature is active "only if the host is in debug mode".
function deviceInfoButtonVisible() {
  if (IS_TINY_EMBED) return false;
  if (!isDevModeEnabled()) return false;
  return isHost || _hostDebugMode;
}

// Show the consent warning to a participant when the host has debug mode on and
// they haven't decided yet. Nothing is shared while the choice is 'unset'.
function updateDebugConsentBanner() {
  var el = document.getElementById('debug-consent-banner');
  if (!el) return;
  var show = !IS_TINY_EMBED && inRoom && !isHost && _hostDebugMode && deviceInfoConsent() === 'unset';
  el.classList.toggle('hidden', !show);
}

// Reflect the current consent in the Settings → Advanced toggles (if present).
function syncDeviceShareToggles() {
  var on = isDeviceInfoSharingEnabled();
  var btn = document.getElementById('toggle-debug-share-modal');
  if (btn) {
    btn.setAttribute('aria-checked', String(on));
    btn.classList.toggle('active', on);
    btn.textContent = on ? 'ON' : 'OFF';
  }
}

function devLog(msg, level) {
  var lvl = level || 'info';
  if (lvl === 'warn') console.warn('[dev]', msg);
  else if (lvl === 'error') console.error('[dev]', msg);
  else console.log('[dev]', msg);

  var now = new Date();
  var t = now.toTimeString().slice(0, 8) + '.' + String(now.getMilliseconds()).padStart(3, '0');
  var entry = { t: t, msg: String(msg), lvl: lvl };

  _devLogBuffer.push(entry);
  while (_devLogBuffer.length > 200) _devLogBuffer.shift();

  if (_devLogChannel) {
    try { _devLogChannel.postMessage({ type: 'entry', entry: entry }); } catch (_) {}
  }

  if (!isDevModeEnabled()) return;
  var panel = document.getElementById('dev-log-entries');
  if (!panel) return;
  appendDevLogEntryToContainer(panel, entry);
}

function appendDevLogEntryToContainer(container, entry) {
  var el = document.createElement('div');
  el.className = 'dev-log-entry' + (entry.lvl !== 'info' ? ' ' + entry.lvl : '');
  var safe = entry.msg.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  el.innerHTML = '<span class="dev-log-time">' + entry.t + '</span><span class="dev-log-msg">' + safe + '</span>';
  container.appendChild(el);
  container.scrollTop = container.scrollHeight;
  while (container.children.length > 200) container.removeChild(container.firstChild);
}

function updateDevLogPanel() {
  var panel = document.getElementById('dev-log-panel');
  if (!panel) return;
  panel.classList.toggle('hidden', !isDevModeEnabled());
}

// --- Rejoin snapshot ---------------------------------------------------------

function saveRejoinSnapshot() {
  if (!inRoom || !peer || !roomCode) return;
  _rejoinDismissed = false;
  var peerIds = Array.from(knownPeerIds).filter(function(id) { return id !== (peer && peer.id); });
  // Prefer activeChannel (presence), then activeChannelRoomId, then _publishedRoomId —
  // whichever is a non-UUID named code worth re-resolving on rejoin.
  var channelName = activeChannel
    || (activeChannelRoomId && !UUID_RE.test(activeChannelRoomId) ? activeChannelRoomId : null)
    || (_publishedRoomId   && !UUID_RE.test(_publishedRoomId)     ? _publishedRoomId   : null)
    || null;
  var snapshot = {
    hostId:      roomCode,
    deputyId:    currentDeputyId() || null,
    peerIds:     peerIds,
    wasHost:     isHost,
    channelName: channelName,
    savedAt:     Date.now()
  };
  localStorage.setItem(REJOIN_SNAPSHOT_KEY, JSON.stringify(snapshot));
  // Track the named anonymous room code (not presence channel names — those
  // already live in the Channels panel).
  var anonCode = (activeChannelRoomId && !UUID_RE.test(activeChannelRoomId) ? activeChannelRoomId : null)
    || (_publishedRoomId && !UUID_RE.test(_publishedRoomId) ? _publishedRoomId : null);
  if (anonCode && !activeChannel) recordRecentRoom(anonCode);
}

function loadRejoinSnapshot() {
  try {
    var raw = localStorage.getItem(REJOIN_SNAPSHOT_KEY);
    if (!raw) return null;
    var s = JSON.parse(raw);
    if (!s || !s.hostId || !s.savedAt) return null;
    if (Date.now() - s.savedAt > REJOIN_TTL_MS) { clearRejoinSnapshot(); return null; }
    return s;
  } catch (_) { return null; }
}

function clearRejoinSnapshot() {
  localStorage.removeItem(REJOIN_SNAPSHOT_KEY);
}

// --- Chat --------------------------------------------------------------------
//
// Chat rides the signaling star that is already there: a peer sends to the host,
// the host stamps the sender's id and fans the message out to EVERYONE, itself
// and the sender included. Two things fall out of that fan-out for free:
//
//   * the echo back to the sender is its ack (see _chatPending), and
//   * every peer ends up holding a full replica of the transcript, so whoever
//     becomes host after a migration can serve the backfill out of its own log.
//     Nothing has to be handed over in becomeHost(), and nothing has to be added
//     to the peer-list.
//
// Dedupe is by `id`, which the SENDER mints as `<peerId>:<n>` — that is what
// makes the echo, the backfill and a post-migration resend all idempotent.

var chatLog      = [];         // [{ id, peerId, text, at, reactions:Map<emoji,Set<peerId>> }]
var _chatIds     = new Set();  // ids present in chatLog
var _chatPending = new Map();  // id -> { id, text } sent but not yet echoed back
var _chatTyping  = new Map();  // peerId -> expiry timestamp
var _chatUnread  = 0;
var _chatSeq     = 0;
var _chatReplyTo = null;       // id of the message the composer is answering, or null
var _chatEditing = null;       // id of your own message the composer is correcting, or null
var _chatTypingActive     = false;
var _chatLastTypingSentAt = 0;
var _chatTypingIdleTimer  = null;
var _chatTypingSweep      = null;

// --- Chat: wire format -------------------------------------------------------

// A body is trimmed and length-capped. Over the cap is dropped rather than
// truncated: a conforming client clamps before sending, so an oversize packet is
// not a long message, it is someone probing.
function chatTextFromWire(text) {
  if (typeof text !== 'string') return null;
  var trimmed = text.trim();
  if (!trimmed || trimmed.length > CHAT_TEXT_MAX) return null;
  return trimmed;
}

// The host enforces the `<senderId>:` prefix on an id. Without that check a peer
// could mint the id another peer is about to use and pre-empt that message
// through everyone's dedupe — a silent, targeted mute.
function chatIdFromWire(id, senderId) {
  if (typeof id !== 'string' || !id || id.length > CHAT_ID_MAX) return null;
  if (senderId && id.indexOf(senderId + ':') !== 0) return null;
  return id;
}

function serializeChatMessage(m) {
  var reactions = {};
  m.reactions.forEach(function(peers, emoji) { reactions[emoji] = Array.from(peers); });
  return { id: m.id, peerId: m.peerId, text: m.text, at: m.at, editedAt: m.editedAt || null,
           replyTo: m.replyTo || null, reactions: reactions };
}

// The id of the message being answered. Unlike a message's OWN id this carries
// no sender prefix to check — it names somebody else's message by definition —
// so the only thing that can be enforced here is the shape.
function chatReplyToFromWire(id) {
  if (typeof id !== 'string' || !id || id.length > CHAT_ID_MAX) return null;
  return id;
}

function deserializeChatMessage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || !raw.id || raw.id.length > CHAT_ID_MAX) return null;
  var text = chatTextFromWire(raw.text);
  if (!text) return null;
  var reactions = new Map();
  var src = (raw.reactions && typeof raw.reactions === 'object') ? raw.reactions : {};
  Object.keys(src).forEach(function(emoji) {
    // The same admission test the live path uses (isChatEmoji), not the seed
    // row: a restored transcript must come back with the reactions it was
    // saved with, and any emoji in the catalog may be one.
    if (!isChatEmoji(emoji)) return;
    var peers = src[emoji];
    if (Array.isArray(peers) && peers.length) reactions.set(emoji, new Set(peers));
  });
  return {
    id: raw.id,
    peerId: typeof raw.peerId === 'string' ? raw.peerId : '',
    text: text,
    at: typeof raw.at === 'number' ? raw.at : Date.now(),
    // Absent on a message nobody has corrected, which is what the "(edited)"
    // marker tests — never a zero.
    editedAt: typeof raw.editedAt === 'number' ? raw.editedAt : null,
    replyTo: chatReplyToFromWire(raw.replyTo),
    reactions: reactions
  };
}

// --- Chat: state -------------------------------------------------------------

function trimChatLog() {
  while (chatLog.length > CHAT_LOG_MAX) {
    var dropped = chatLog.shift();
    _chatIds.delete(dropped.id);
  }
}

// Every path into the transcript comes through here — your own message coming
// back from the host, someone else's message, and the joiner backfill.
function appendChatMessage(raw, opts) {
  var m = deserializeChatMessage(raw);
  if (!m) return false;
  _chatPending.delete(m.id);
  if (_chatIds.has(m.id)) return false;
  _chatIds.add(m.id);
  chatLog.push(m);
  trimChatLog();
  var mine = !!(peer && m.peerId === peer.id);
  if (!(opts && opts.quiet) && !mine) {
    // The peek is no longer the panel's stand-in. Anchored, it is a bubble at
    // the name that just spoke — which is worth having whether or not the
    // transcript is also on screen, because the transcript cannot say WHO in
    // the room the voice belongs to. layoutChatPeeks() is what withholds it
    // when it would only be a second copy of the panel (see peekWouldDuplicate).
    showChatPeek(m);
    if (!chatPanelOpen()) {
      _chatUnread++;
      playChatPing();
    } else if (chatMessageMentionsMe(m.text)) {
      // Named, with the panel open: no badge to add, but being addressed by
      // name is worth a sound even while you are looking at the conversation.
      playChatPing();
    }
  }
  return true;
}

// Any emoji in the vendored catalog may be a reaction, and nothing else may:
// checking membership of a known set rather than a pattern means a reaction can
// never be a sentence, a control character or markup, whatever a peer sends.
// A peer running a newer Unicode than ours has its unknown emoji dropped, which
// is the safe direction to fail in.
var _emojiSet = null;

function isChatEmoji(ch) {
  if (typeof ch !== 'string' || !ch || ch.length > 32) return false;
  if (!_emojiSet) {
    _emojiSet = new Set();
    emojiCatalog().forEach(function(group) {
      group.items.forEach(function(item) { _emojiSet.add(item[0]); });
    });
  }
  // No catalog (a page that did not load emoji-data.js): fall back to the seed
  // set rather than refusing every reaction.
  if (!_emojiSet.size) return CHAT_REACTIONS.indexOf(ch) !== -1;
  return _emojiSet.has(ch);
}

// Toggle, not set: the same peer sending the same emoji twice takes it back. A
// reaction for a message we no longer hold (trimmed, or never received) is
// dropped — there is nothing to attach it to.
//
// Returns 'added' / 'removed' / false. Both of the first two mean "re-render",
// which is why the callers can keep testing this for truth; the distinction is
// for the peek, which announces an added reaction and not a retracted one.
function applyChatReaction(msgId, emoji, peerId) {
  if (!peerId || typeof msgId !== 'string') return false;
  if (!isChatEmoji(emoji)) return false;
  var m = chatMessageById(msgId);
  if (!m) return false;
  var set = m.reactions.get(emoji);
  if (!set) { set = new Set(); m.reactions.set(emoji, set); }
  if (set.has(peerId)) {
    set.delete(peerId);
    if (!set.size) m.reactions.delete(emoji);
    return 'removed';
  }
  set.add(peerId);
  return 'added';
}

// Announced only once the transcript has been re-rendered around it: the glyph
// aims at the row it belongs to, and a render that came after would replace the
// row it had just measured. Only an ADDED reaction is announced — taking one
// back is a correction, and a correction that flies across the screen reads as
// a second reaction.
function noteChatReactionApplied(applied, msgId, emoji, peerId) {
  if (applied === 'added') showChatReactPeek(msgId, emoji, peerId);
}

// --- Chat: correcting what you said ------------------------------------------
//
// A message stays yours to correct for CHAT_EDIT_WINDOW_MS. Only the author may
// edit it — enforced at the host, which is also the only clock the window can
// honestly be measured against, since the host is what stamped `at` in the
// first place. Everyone else applies what the host fans out.

// Whether a message is still open to correction, from this device's point of
// view. The host re-checks on arrival, so a peer whose clock has drifted is
// merely offered the affordance, never allowed past it.
function chatMessageEditable(m, now) {
  if (!m || !peer || m.peerId !== peer.id) return false;
  return ((typeof now === 'number' ? now : Date.now()) - m.at) <= CHAT_EDIT_WINDOW_MS;
}

// The newest message of your own that is still inside the window — what the up
// arrow on an empty composer reaches for.
function lastEditableChatMessage() {
  if (!peer) return null;
  var now = Date.now();
  for (var i = chatLog.length - 1; i >= 0; i--) {
    if (chatLog[i].peerId !== peer.id) continue;
    return chatMessageEditable(chatLog[i], now) ? chatLog[i] : null;
  }
  return null;
}

// Returns true when the transcript changed. `peerId` is the host's stamp of who
// asked, so a peer cannot rewrite somebody else's line by naming its id.
function applyChatEdit(msgId, text, peerId, editedAt) {
  if (!peerId || typeof msgId !== 'string') return false;
  var body = chatTextFromWire(text);
  if (!body) return false;
  var m = chatMessageById(msgId);
  if (!m || m.peerId !== peerId) return false;
  if (m.text === body) return false;
  m.text = body;
  m.editedAt = typeof editedAt === 'number' ? editedAt : Date.now();
  return true;
}

function chatMessageById(msgId) {
  for (var i = chatLog.length - 1; i >= 0; i--) { if (chatLog[i].id === msgId) return chatLog[i]; }
  return null;
}

function lastChatMessage() {
  return chatLog.length ? chatLog[chatLog.length - 1] : null;
}

// A typing flag expires on its own, so a peer that vanishes mid-sentence does
// not stay "typing…" for the rest of the call.
function noteChatTyping(peerId, active) {
  if (!peerId || (peer && peerId === peer.id)) return;
  if (active) {
    _chatTyping.set(peerId, Date.now() + CHAT_TYPING_TTL_MS);
    ensureChatTypingSweep();
  } else {
    _chatTyping.delete(peerId);
  }
  renderChatTyping();
}

function activeChatTypists() {
  var now = Date.now();
  var out = [];
  Array.from(_chatTyping.keys()).forEach(function(peerId) {
    if (_chatTyping.get(peerId) <= now || !connections.has(peerId)) _chatTyping.delete(peerId);
    else out.push(peerId);
  });
  return out;
}

// Expiry is a display concern only, so it is swept by a timer that exists only
// while somebody is actually typing.
function ensureChatTypingSweep() {
  if (_chatTypingSweep) return;
  _chatTypingSweep = setInterval(function() {
    renderChatTyping();
    if (!_chatTyping.size) stopChatTypingSweep();
  }, 1000);
}

function stopChatTypingSweep() {
  if (_chatTypingSweep) { clearInterval(_chatTypingSweep); _chatTypingSweep = null; }
}

function resetChatState() {
  _chatCollapsedHere = false;
  _chatReplyTo = null;
  _chatEditing = null;
  closeChatSuggest();
  chatLog = [];
  _chatIds.clear();
  _chatPending.clear();
  _chatTyping.clear();
  _chatUnread = 0;
  _chatSeq = 0;
  _chatTypingActive = false;
  _chatLastTypingSentAt = 0;
  if (_chatTypingIdleTimer) { clearTimeout(_chatTypingIdleTimer); _chatTypingIdleTimer = null; }
  stopChatTypingSweep();
  clearChatPeek();
  renderChat();
  renderChatReplyBar();
  renderChatEditBar();
  updateChatUnreadBadge();
}

// --- Chat: persistence -------------------------------------------------------
//
// One entry, keyed by the room it belongs to and sharing the rejoin snapshot's
// TTL — a transcript is exactly as useful as the offer to rejoin the room it
// came from. After a host migration `roomCode` is the new host's id, so the next
// save re-keys the entry on its own; saveChatLog() is called on migration
// success so that happens even if nobody speaks again.

function saveChatLog() {
  if (!roomCode) return;
  try {
    localStorage.setItem(CHAT_LOG_KEY, JSON.stringify({
      roomCode: roomCode,
      savedAt: Date.now(),
      messages: chatLog.map(serializeChatMessage)
    }));
  } catch (_) {}  // quota or a private window — the in-memory log still works
}

function loadChatLog(code) {
  if (!code) return;
  try {
    var raw = localStorage.getItem(CHAT_LOG_KEY);
    if (!raw) return;
    var stored = JSON.parse(raw);
    if (!stored || stored.roomCode !== code || !stored.savedAt) return;
    if (Date.now() - stored.savedAt > REJOIN_TTL_MS) { clearChatLog(); return; }
    (stored.messages || []).forEach(function(entry) { appendChatMessage(entry, { quiet: true }); });
    renderChat();
  } catch (_) {}
}

function clearChatLog() {
  try { localStorage.removeItem(CHAT_LOG_KEY); } catch (_) {}
}

// --- Chat: sending -----------------------------------------------------------

function chatMessageId() {
  return (peer && peer.id ? peer.id : 'self') + ':' + (++_chatSeq);
}

function sendChatMessage(text, opts) {
  if (!inRoom || !peer) return false;
  var body = typeof text === 'string' ? text.trim().slice(0, CHAT_TEXT_MAX) : '';
  if (!body) return false;
  // A reply to a message that has since been trimmed out of the log is sent as
  // a plain message: the quote it would draw has nothing to quote.
  var replyTo = (opts && opts.replyTo) || null;
  if (replyTo && !chatMessageById(replyTo)) replyTo = null;
  sendChatTyping(false);
  var id = chatMessageId();
  if (isHost) {
    fanOutChatMessage(peer.id, id, body, replyTo);
  } else {
    // Held until the host echoes it back. Rendered dimmed meanwhile, and
    // re-sent if the host dies before the echo arrives.
    _chatPending.set(id, { id: id, text: body, replyTo: replyTo });
    _sendToHostData({ type: 'chat', id: id, text: body, replyTo: replyTo });
    renderChat();
  }
  return true;
}

// A correction goes out the same way a message does: the host is asked, and the
// transcript changes when the host says so. Nothing is applied locally first —
// an edit the host refuses (the window has closed) must not be visible here and
// nowhere else.
function sendChatEdit(msgId, text) {
  if (!inRoom || !peer) return false;
  var body = typeof text === 'string' ? text.trim().slice(0, CHAT_TEXT_MAX) : '';
  if (!body) return false;
  var m = chatMessageById(msgId);
  if (!chatMessageEditable(m)) return false;
  if (m.text === body) return true;   // nothing to say, and the strip still closes
  if (isHost) fanOutChatEdit(peer.id, msgId, body);
  else _sendToHostData({ type: 'chat-edit', msgId: msgId, text: body });
  return true;
}

function sendChatReaction(msgId, emoji) {
  if (!inRoom || !peer || !isChatEmoji(emoji)) return false;
  if (isHost) fanOutChatReaction(peer.id, msgId, emoji);
  else _sendToHostData({ type: 'chat-react', msgId: msgId, emoji: emoji });
  return true;
}

function sendChatTyping(active) {
  if (!inRoom || !peer) return;
  var now = Date.now();
  if (active) {
    if (_chatTypingActive && now - _chatLastTypingSentAt < CHAT_TYPING_THROTTLE_MS) return;
  } else if (!_chatTypingActive) {
    return;
  }
  _chatTypingActive = !!active;
  _chatLastTypingSentAt = now;
  if (isHost) fanOutChatTyping(peer.id, active);
  else _sendToHostData({ type: 'chat-typing', active: !!active });
  if (_chatTypingIdleTimer) { clearTimeout(_chatTypingIdleTimer); _chatTypingIdleTimer = null; }
  if (active) _chatTypingIdleTimer = setTimeout(function() { sendChatTyping(false); }, CHAT_TYPING_IDLE_MS);
}

// Anything the host never got an echo for goes out again once a new host is in
// place. The receivers' dedupe makes a double delivery harmless, so this is
// allowed to be optimistic.
function resendPendingChat() {
  if (!inRoom || !peer || !_chatPending.size) return;
  Array.from(_chatPending.values()).forEach(function(p) {
    if (isHost) fanOutChatMessage(peer.id, p.id, p.text, p.replyTo || null);
    else _sendToHostData({ type: 'chat', id: p.id, text: p.text, replyTo: p.replyTo || null });
  });
}

// --- Chat: host fan-out ------------------------------------------------------
//
// The host is the only stamp of authority on a chat message: it decides the
// sender id — so a peer cannot post under someone else's name — and the
// timestamp, then sends one identical object to everybody.

function fanOutChatMessage(senderId, id, text, replyTo) {
  if (!isHost) return;
  var out = { type: 'chat', id: id, peerId: senderId, text: text, at: Date.now(),
              replyTo: chatReplyToFromWire(replyTo) };
  connections.forEach(function(c) { if (c.data) sendDataIfOpen(c.data, out); });
  if (appendChatMessage(out)) { renderChat(); saveChatLog(); updateChatUnreadBadge(); }
}

// The host is where the edit window is actually enforced: it stamped `at`, so
// it is the one clock every peer in the room has already agreed to. A request
// for somebody else's message, or one that arrives late, is dropped silently —
// there is nothing useful to tell the sender that they cannot see themselves.
function fanOutChatEdit(senderId, msgId, text) {
  if (!isHost) return;
  var body = chatTextFromWire(text);
  if (!body || typeof msgId !== 'string') return;
  var m = chatMessageById(msgId);
  if (!m || m.peerId !== senderId) return;
  var now = Date.now();
  if (now - m.at > CHAT_EDIT_WINDOW_MS) return;
  var out = { type: 'chat-edit', msgId: msgId, text: body, peerId: senderId, editedAt: now };
  connections.forEach(function(c) { if (c.data) sendDataIfOpen(c.data, out); });
  if (applyChatEdit(msgId, body, senderId, now)) {
    renderChat();
    saveChatLog();
    refreshChatPeekText(msgId);
  }
}

function fanOutChatReaction(senderId, msgId, emoji) {
  if (!isHost) return;
  if (typeof msgId !== 'string' || !isChatEmoji(emoji)) return;
  var out = { type: 'chat-react', msgId: msgId, emoji: emoji, peerId: senderId };
  connections.forEach(function(c) { if (c.data) sendDataIfOpen(c.data, out); });
  var applied = applyChatReaction(msgId, emoji, senderId);
  if (applied) {
    renderChat();
    saveChatLog();
    noteChatReactionApplied(applied, msgId, emoji, senderId);
  }
}

function fanOutChatTyping(senderId, active) {
  if (!isHost) return;
  var out = { type: 'chat-typing', peerId: senderId, active: !!active };
  connections.forEach(function(c, id) { if (id !== senderId && c.data) sendDataIfOpen(c.data, out); });
  noteChatTyping(senderId, active);  // no-op when the host is the one typing
}

// --- Chat: rendering ---------------------------------------------------------

function chatAuthorName(peerId) {
  if (peer && peerId === peer.id) return pseudoForPeer();
  return peerDisplayName(peerId);
}

function chatAuthorColor(peerId) {
  if (peer && peerId === peer.id) return pseudoColorForSelf();
  var c = peerId ? connections.get(peerId) : null;
  return (c && c.pseudoColor) || null;
}

function chatTimeLabel(at) {
  try {
    return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch (_) { return ''; }
}

// Static, author-written markup — the only innerHTML the chat uses, and never
// on anything that came off the wire.
var ICON_REPLY = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>';
var ICON_ADD_REACTION = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M21.5 12a9.5 9.5 0 1 1-6.6-9.04"/>'
  + '<path d="M8.2 14.4s1.3 1.6 3.8 1.6 3.8-1.6 3.8-1.6"/>'
  + '<line x1="9" y1="10" x2="9.01" y2="10"/><line x1="15" y1="10" x2="15.01" y2="10"/>'
  + '<line x1="19" y1="2" x2="19" y2="8"/><line x1="16" y1="5" x2="22" y2="5"/></svg>';
var ICON_EDIT_MESSAGE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>';
var ICON_COPY_MESSAGE = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>'
  + '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

// A chat body is the one string in this app that arrives verbatim from another
// person, so it never goes near innerHTML. The only markup it can produce is an
// <a> whose href we built and validated ourselves.
var CHAT_URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()]+[^\s<>().,;:!?'"]/gi;

function chatSafeHref(raw) {
  var candidate = /^www\./i.test(raw) ? 'https://' + raw : raw;
  try {
    var u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href;
  } catch (_) { return null; }
}

// --- Chat: mentions ----------------------------------------------------------
//
// A mention is not a token in the text — it is a NAME. Display names in this app
// may contain spaces, punctuation, an emoji, so "@" followed by one word is the
// wrong thing to look for. Instead the text is matched against the names that
// are actually in the room right now, longest first, so "@Ana Lucia" wins over
// "@Ana". Two things follow, both wanted: nothing can be highlighted that is not
// somebody present, and a name that leaves the room stops lighting up.
//
// Nothing about a mention goes on the wire. It is derived on every render from
// the roster the reader holds, which is what makes "@me" mean the READER — the
// same message is highlighted differently on each screen, correctly.

var _chatMentionCache = null;

// Every rendered body asks for this list, and a transcript is up to 200 bodies.
// The roster is rebuilt wholesale on every change, so that rebuild is the one
// place the cache can go stale — see updatePeerList().
function invalidateChatMentions() { _chatMentionCache = null; }

function chatMentionNames() {
  if (_chatMentionCache) return _chatMentionCache;
  var out = [];
  var seen = new Set();
  var push = function(name, peerId, self) {
    name = String(name || '').trim();
    if (!name || seen.has(name.toLowerCase())) return;
    seen.add(name.toLowerCase());
    out.push({ name: name, peerId: peerId || '', self: !!self });
  };
  if (peer) push(pseudoForPeer(), peer.id, true);
  connections.forEach(function(conn, id) { push(conn.pseudo || shortId(id), id, false); });
  // Longest first: the scan takes the first match it finds, so the order IS the
  // precedence.
  out.sort(function(a, b) { return b.name.length - a.name.length; });
  _chatMentionCache = out.slice(0, CHAT_MENTION_MAX_NAMES);
  return _chatMentionCache;
}

// The name mentioned at `at` (the index of the '@'), or null. The character
// after the name has to be a boundary, or "@Ann" would light up inside "@Anna".
function chatMentionAt(text, at, names) {
  for (var i = 0; i < names.length; i++) {
    var name = names[i].name;
    if (text.substr(at + 1, name.length).toLowerCase() !== name.toLowerCase()) continue;
    var after = text.charAt(at + 1 + name.length);
    if (after && /[A-Za-z0-9_]/.test(after)) continue;
    return names[i];
  }
  return null;
}

function chatMessageMentionsMe(text) {
  var names = chatMentionNames().filter(function(n) { return n.self; });
  if (!names.length) return false;
  var s = String(text || '');
  for (var at = s.indexOf('@'); at !== -1; at = s.indexOf('@', at + 1)) {
    if (at > 0 && /[A-Za-z0-9@._-]/.test(s.charAt(at - 1))) continue;  // an email address is not a mention
    if (chatMentionAt(s, at, names)) return true;
  }
  return false;
}

// --- Chat: a message that is only emoji --------------------------------------
//
// Printed large, the way every messenger prints one: a thumbs-up is a gesture,
// not a sentence, and at 13px it reads as a typo. Past CHAT_JUMBO_MAX glyphs it
// is a sentence written in emoji again, and goes back to the normal size.
//
// Both regexes are built inside a try: unicode property escapes are old enough
// to rely on everywhere this app runs, and the cost of being wrong about that
// is a message at the normal size — never a page that fails to parse.

var _emojiOnlyRe = (function() {
  try { return new RegExp('^(?:\\p{Extended_Pictographic}|\\p{Emoji_Component}|\\uFE0F|\\u200D|\\s)+$', 'u'); }
  catch (_) { return null; }
})();
var _emojiPieceRe = (function() {
  try { return new RegExp('\\p{Extended_Pictographic}', 'gu'); }
  catch (_) { return null; }
})();

// How many glyphs a message is, if it is nothing but emoji; 0 if it is not.
// Counted as GRAPHEMES where the engine can segment them, because a ZWJ family
// and a flag are each one thing on screen however many code points they are.
function chatEmojiOnlyCount(text) {
  if (!_emojiOnlyRe) return 0;
  var s = String(text || '').trim();
  if (!s || s.length > 64) return 0;   // a long one is a wall of emoji, not a gesture
  if (!_emojiOnlyRe.test(s)) return 0;
  try {
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
      var n = 0;
      var seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s);
      Array.from(seg).forEach(function(part) { if (part.segment.trim()) n++; });
      return n;
    }
  } catch (_) {}
  if (!_emojiPieceRe) return 0;
  var m = s.match(_emojiPieceRe);
  return m ? m.length : 0;
}

function chatIsJumbo(text) {
  var n = chatEmojiOnlyCount(text);
  return n > 0 && n <= CHAT_JUMBO_MAX;
}

// --- Chat: a body on screen --------------------------------------------------

// Links first, then mentions inside whatever is left over: a URL with an '@' in
// it (a mailto-shaped path, a user page) must stay one link rather than being
// cut in half by a name that happens to be in the room.
function chatTextTokens(text, names) {
  var out = [];
  CHAT_URL_RE.lastIndex = 0;
  var last = 0;
  var match;
  while ((match = CHAT_URL_RE.exec(text)) !== null) {
    var href = chatSafeHref(match[0]);
    if (!href) continue;  // not a link we are willing to make — leave it as text
    if (match.index > last) pushChatPlainTokens(out, text.slice(last, match.index), names);
    out.push({ kind: 'link', text: match[0], href: href });
    last = match.index + match[0].length;
  }
  if (last < text.length) pushChatPlainTokens(out, text.slice(last), names);
  return out;
}

function pushChatPlainTokens(out, chunk, names) {
  if (!chunk) return;
  if (!names.length) { out.push({ kind: 'text', text: chunk }); return; }
  var emitted = 0;
  var i = 0;
  while (i < chunk.length) {
    var at = chunk.indexOf('@', i);
    if (at === -1) break;
    // Preceded by a word character, this is the '@' of an address, not a name.
    var before = at > 0 ? chunk.charAt(at - 1) : '';
    var hit = (before && /[A-Za-z0-9@._-]/.test(before)) ? null : chatMentionAt(chunk, at, names);
    if (!hit) { i = at + 1; continue; }
    if (at > emitted) out.push({ kind: 'text', text: chunk.slice(emitted, at) });
    out.push({ kind: 'mention', text: chunk.substr(at, hit.name.length + 1), self: hit.self, peerId: hit.peerId });
    emitted = i = at + hit.name.length + 1;
  }
  if (emitted < chunk.length) out.push({ kind: 'text', text: chunk.slice(emitted) });
}

function renderChatText(target, text, opts) {
  var names = (opts && opts.mentions === false) ? [] : chatMentionNames();
  chatTextTokens(String(text), names).forEach(function(tok) {
    if (tok.kind === 'link') {
      var a = document.createElement('a');
      a.href = tok.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = tok.text;
      target.appendChild(a);
      return;
    }
    if (tok.kind === 'mention') {
      var span = document.createElement('span');
      span.className = 'chat-mention' + (tok.self ? ' chat-mention-me' : '');
      span.textContent = tok.text;
      target.appendChild(span);
      return;
    }
    target.appendChild(document.createTextNode(tok.text));
  });
}

// A one-line stand-in for a message, for the places that quote one: the reply
// strip over the composer, and the quote above a reply in the transcript. Emoji
// and links come through as their own text — a quote is a reminder, not a
// second rendering of the message.
function chatQuoteText(m) {
  var text = String(m && m.text || '').replace(/\s+/g, ' ').trim();
  return text.length > 90 ? text.slice(0, 89) + '…' : text;
}

// One row is one line: name then text, with everything periodic (the time, the
// react button) pulled out of the flow into a hover strip. A transcript read
// down a 360px column is mostly whitespace otherwise.
function renderChatMessage(m, opts) {
  var pending = !!(opts && opts.pending);
  var grouped = !!(opts && opts.grouped);
  var mine = !!(peer && m.peerId === peer.id);
  var jumbo = chatIsJumbo(m.text);
  var row = document.createElement('div');
  row.className = 'chat-msg'
    + (mine ? ' chat-msg-self' : '')
    + (pending ? ' chat-msg-pending' : '')
    + (grouped ? ' chat-msg-grouped' : '')
    + (jumbo ? ' chat-msg-jumbo' : '')
    + ((!mine && chatMessageMentionsMe(m.text)) ? ' chat-msg-mention' : '');
  row.dataset.msgId = m.id;

  // What this message is answering, above it and pointing back at it. A quote
  // for a message that is no longer held (trimmed, or joined after it was sent)
  // says so rather than disappearing: the reply reads as a non-sequitur
  // otherwise.
  if (m.replyTo) row.appendChild(renderChatQuote(m.replyTo));

  var line = document.createElement('div');
  line.className = 'chat-msg-line';
  // A run of messages from one person names them once. The name is still in the
  // DOM for a screen reader on every row — it is only hidden visually.
  var author = document.createElement('span');
  author.className = 'chat-msg-author' + (grouped ? ' chat-msg-author-repeat' : '');
  // The separating space belongs INSIDE the span, not to a ::after: it has to
  // disappear with the name on a grouped row, and it has to survive a
  // copy-paste of the transcript, which a generated one would not.
  author.textContent = chatAuthorName(m.peerId) + ' ';
  var color = chatAuthorColor(m.peerId);
  if (color) author.style.color = color;
  line.appendChild(author);
  var body = document.createElement('span');
  body.className = 'chat-msg-body';
  renderChatText(body, m.text);
  line.appendChild(body);
  // Corrected after the fact. Said once, quietly, at the end of the line: a
  // transcript that silently changes under a reader is the thing to avoid, and
  // a badge on its own row would cost every edited message a line of height.
  if (m.editedAt) {
    var edited = document.createElement('span');
    edited.className = 'chat-msg-edited';
    edited.textContent = tr('js.edited', ' (edited)');
    edited.title = tr('js.edited_at', 'Edited {time}', { time: chatFullTimeLabel(m.editedAt) });
    line.appendChild(edited);
  }
  row.appendChild(line);

  if (m.reactions.size) {
    var foot = document.createElement('div');
    foot.className = 'chat-msg-foot';
    m.reactions.forEach(function(peers, emoji) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chat-reaction' + (peer && peers.has(peer.id) ? ' chat-reaction-mine' : '');
      chip.dataset.emoji = emoji;
      chip.dataset.msgId = m.id;
      chip.textContent = emoji + ' ' + peers.size;
      chip.title = Array.from(peers).map(chatAuthorName).join(', ');
      foot.appendChild(chip);
    });
    row.appendChild(foot);
  }

  // No stamp on the row: the separator above it already says when this stretch
  // of conversation happened, and repeating that per message is what made the
  // column mostly chrome. The exact time stays one hover away.
  row.title = pending ? tr('js.not_acknowledged_by_the_host_yet', 'Not acknowledged by the host yet') : chatFullTimeLabel(m.at);

  // The hover strip. Absolute, so the button costs neither a line of height nor
  // a column of width while you are just reading.
  if (!pending) {
    var tools = document.createElement('div');
    tools.className = 'chat-msg-tools';
    var reply = document.createElement('button');
    reply.type = 'button';
    reply.className = 'chat-reply-open';
    reply.dataset.msgId = m.id;
    reply.title = tr('js.reply', 'Reply');
    reply.setAttribute('aria-label', tr('js.reply_to_this_message', 'Reply to this message'));
    reply.innerHTML = ICON_REPLY;
    tools.appendChild(reply);
    // Yours, and still inside the window: the line is open to correction. The
    // button is absent rather than disabled once the window closes — a control
    // that is only ever greyed out is a control nobody learns.
    if (chatMessageEditable(m)) {
      var edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'chat-edit-open';
      edit.dataset.msgId = m.id;
      edit.title = tr('js.edit', 'Edit');
      edit.setAttribute('aria-label', tr('js.edit_this_message', 'Edit this message'));
      edit.innerHTML = ICON_EDIT_MESSAGE;
      tools.appendChild(edit);
    }
    var add = document.createElement('button');
    add.type = 'button';
    add.className = 'chat-react-open';
    add.dataset.msgId = m.id;
    add.title = tr('js.react', 'React');
    add.setAttribute('aria-label', tr('js.react_to_this_message', 'React to this message'));
    // An icon, not an emoji: a literal ☺ on the button reads as "insert this
    // one" next to a row of emoji that do exactly that.
    add.innerHTML = ICON_ADD_REACTION;
    tools.appendChild(add);
    row.appendChild(tools);
  }
  return row;
}

// The quote above a reply. A button, not a decoration: it is the way back to
// what is being answered.
function renderChatQuote(replyTo) {
  var src = chatMessageById(replyTo);
  var el = document.createElement('button');
  el.type = 'button';
  el.className = 'chat-quote';
  el.dataset.jumpTo = replyTo;
  if (!src) {
    el.classList.add('chat-quote-gone');
    el.disabled = true;
    el.textContent = tr('js.message_no_longer_available', 'Message no longer available');
    return el;
  }
  var who = document.createElement('span');
  who.className = 'chat-quote-author';
  who.textContent = chatAuthorName(src.peerId);
  var color = chatAuthorColor(src.peerId);
  if (color) who.style.color = color;
  var body = document.createElement('span');
  body.className = 'chat-quote-body';
  body.textContent = chatQuoteText(src);
  el.appendChild(who);
  el.appendChild(body);
  el.title = tr('js.go_to_this_message', 'Go to this message');
  return el;
}

// Scroll the answered message into view and flash it, rather than only moving
// the viewport: in a column of near-identical rows a silent jump leaves the
// reader hunting for which line they were sent to.
function jumpToChatMessage(msgId) {
  var list = chatEl('chat-messages');
  if (!list) return false;
  var row = chatRowFor(list, msgId);
  if (!row) return false;
  try { row.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (_) { row.scrollIntoView(); }
  row.classList.remove('chat-msg-flash');
  // Reading offsetWidth restarts the animation on a row that is flashed twice.
  void row.offsetWidth;
  row.classList.add('chat-msg-flash');
  setTimeout(function() { row.classList.remove('chat-msg-flash'); }, 1200);
  return true;
}

// Found by scanning, not by a selector: a message id is a peer id and a counter
// joined by ':', and building a selector out of a value that came off the wire
// is a step this never has to take.
function chatRowFor(list, msgId) {
  var rows = list ? list.querySelectorAll('.chat-msg') : [];
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].dataset.msgId === msgId) return rows[i];
  }
  return null;
}

// A separator carries the stamp for everything under it, which is what lets the
// messages themselves go unstamped.
function renderChatBreak(at) {
  var el = document.createElement('div');
  el.className = 'chat-break';
  var label = document.createElement('span');
  label.textContent = chatBreakLabel(at);
  el.appendChild(label);
  return el;
}

function chatSameDay(a, b) {
  var da = new Date(a);
  var db = new Date(b);
  return da.getFullYear() === db.getFullYear()
    && da.getMonth() === db.getMonth()
    && da.getDate() === db.getDate();
}

function chatBreakLabel(at) {
  var now = Date.now();
  var time = chatTimeLabel(at);
  if (chatSameDay(at, now)) return time;
  if (chatSameDay(at, now - 86400000)) return 'Yesterday ' + time;
  try {
    var opts = { day: 'numeric', month: 'short' };
    if (!chatSameDay(at, now) && new Date(at).getFullYear() !== new Date(now).getFullYear()) opts.year = 'numeric';
    return new Date(at).toLocaleDateString([], opts) + ' ' + time;
  } catch (_) { return time; }
}

function chatFullTimeLabel(at) {
  try { return new Date(at).toLocaleString(); } catch (_) { return ''; }
}

// Stay pinned to the newest message unless the reader has scrolled up to read
// something — then a new arrival must not yank the view away from them.
function chatStuckToBottom(list) {
  return (list.scrollHeight - list.scrollTop - list.clientHeight) < 48;
}

function renderChat() {
  var list = chatEl('chat-messages');
  if (!list) return;
  var stick = chatStuckToBottom(list);
  closeEmojiPicker();          // its anchor row is about to be replaced
  list.innerHTML = '';
  if (!chatLog.length && !_chatPending.size) {
    var empty = document.createElement('p');
    empty.className = 'chat-empty';
    empty.textContent = tr('js.no_messages_yet', 'No messages yet.');
    list.appendChild(empty);
  }
  var prev = null;
  chatLog.forEach(function(m) {
    var broke = !prev || !chatSameDay(prev.at, m.at) || (m.at - prev.at) > CHAT_BREAK_MS;
    if (broke) list.appendChild(renderChatBreak(m.at));
    // A reply draws a quote above itself, and a quote with no name over it
    // belongs to whoever spoke last — which is exactly who it is not. So a
    // reply always names its author, even mid-run.
    var grouped = !broke && !m.replyTo && !!prev && prev.peerId === m.peerId && (m.at - prev.at) <= CHAT_GROUP_MS;
    list.appendChild(renderChatMessage(m, { grouped: grouped }));
    prev = m;
  });
  _chatPending.forEach(function(p) {
    var at = Date.now();
    var grouped = !p.replyTo && !!prev && !!peer && prev.peerId === peer.id && (at - prev.at) <= CHAT_GROUP_MS;
    var draft = { id: p.id, peerId: peer ? peer.id : '', text: p.text, at: at,
                  replyTo: p.replyTo || null, reactions: new Map() };
    list.appendChild(renderChatMessage(draft, { pending: true, grouped: grouped }));
    prev = draft;
  });
  if (stick) list.scrollTop = list.scrollHeight;
  // The message the composer is answering — or correcting — can be trimmed out
  // of the log by the very render that is running, so the strips are re-derived
  // with the list.
  renderChatReplyBar();
  renderChatEditBar();
  renderChatTyping();
}

// --- Chat: answering a message -----------------------------------------------
//
// The composer grows a strip naming what it is about to answer. The strip IS
// the state: `_chatReplyTo` with nothing on screen would be a message that
// quotes something the sender never saw themselves choose.

function setChatReplyTo(msgId) {
  var next = (msgId && chatMessageById(msgId)) ? msgId : null;
  _chatReplyTo = next;
  renderChatReplyBar();
  if (next) {
    var input = chatEl('chat-input');
    if (input) { try { input.focus(); } catch (_) {} }
  }
}

function clearChatReply() { setChatReplyTo(null); }

// --- Chat: correcting your own message from the composer ---------------------
//
// The composer becomes the message: its text is loaded in, and sending replaces
// the line rather than adding one. A strip over it says so — without that, the
// box looks exactly like a fresh message that happens to be pre-filled.
//
// The window closes while you are in the box, so it is watched: a strip that
// went on offering an edit the host would refuse is a promise the room cannot
// keep.
var _chatEditExpiry = null;

function setChatEditing(msgId) {
  var m = msgId ? chatMessageById(msgId) : null;
  if (!chatMessageEditable(m)) { clearChatEdit(); return false; }
  // Answering and correcting are two different things to be doing to a
  // transcript; the composer can only be doing one of them.
  _chatReplyTo = null;
  _chatEditing = m.id;
  var input = chatEl('chat-input');
  if (input) {
    input.value = m.text;
    autoGrowChatInput(input);
    try {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    } catch (_) {}
  }
  armChatEditExpiry(m);
  renderChatReplyBar();
  renderChatEditBar();
  return true;
}

// Leaves the composer as it is: the caller decides whether the text in the box
// was a correction being abandoned (clear it) or one just sent (already gone).
function clearChatEdit(opts) {
  if (_chatEditExpiry) { clearTimeout(_chatEditExpiry); _chatEditExpiry = null; }
  var was = _chatEditing;
  _chatEditing = null;
  if (was && opts && opts.clearInput) {
    var input = chatEl('chat-input');
    if (input) { input.value = ''; autoGrowChatInput(input); }
  }
  renderChatEditBar();
}

function armChatEditExpiry(m) {
  if (_chatEditExpiry) { clearTimeout(_chatEditExpiry); _chatEditExpiry = null; }
  var left = CHAT_EDIT_WINDOW_MS - (Date.now() - m.at);
  if (left <= 0) return;
  _chatEditExpiry = setTimeout(function() {
    _chatEditExpiry = null;
    // The text stays in the box — it is what the person typed, and throwing it
    // away because a timer ran out is worse than the edit not landing.
    clearChatEdit();
  }, left);
}

function renderChatEditBar() {
  var bar = chatEl('chat-edit-bar');
  if (!bar) return;
  var src = _chatEditing ? chatMessageById(_chatEditing) : null;
  if (!src) {
    _chatEditing = null;
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  bar.innerHTML = '';
  var label = document.createElement('span');
  label.className = 'chat-edit-bar-label';
  label.textContent = tr('js.editing_your_message', 'Editing your message');
  var hint = document.createElement('span');
  hint.className = 'chat-edit-bar-hint';
  hint.textContent = tr('js.esc_to_cancel', 'Esc to cancel');
  var drop = document.createElement('button');
  drop.type = 'button';
  drop.id = 'btn-chat-edit-cancel';
  drop.className = 'btn-icon chat-edit-bar-cancel';
  drop.title = tr('js.cancel_edit', 'Cancel edit');
  drop.setAttribute('aria-label', tr('js.cancel_edit', 'Cancel edit'));
  drop.textContent = '✕';
  bar.appendChild(label);
  bar.appendChild(hint);
  bar.appendChild(drop);
  bar.classList.remove('hidden');
}

function renderChatReplyBar() {
  var bar = chatEl('chat-reply-bar');
  if (!bar) return;
  var src = _chatReplyTo ? chatMessageById(_chatReplyTo) : null;
  // The message being answered can be trimmed out from under the composer
  // while it is being typed at. Dropping the strip is the honest outcome: the
  // send path drops the reference for the same reason.
  if (!src) {
    _chatReplyTo = null;
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  bar.innerHTML = '';
  var label = document.createElement('span');
  label.className = 'chat-reply-bar-label';
  label.textContent = tr('js.replying_to', 'Replying to ');
  var who = document.createElement('span');
  who.className = 'chat-reply-bar-author';
  who.textContent = chatAuthorName(src.peerId);
  var color = chatAuthorColor(src.peerId);
  if (color) who.style.color = color;
  var body = document.createElement('span');
  body.className = 'chat-reply-bar-body';
  body.textContent = chatQuoteText(src);
  var drop = document.createElement('button');
  drop.type = 'button';
  drop.id = 'btn-chat-reply-cancel';
  drop.className = 'btn-icon chat-reply-bar-cancel';
  drop.title = tr('js.cancel_reply', 'Cancel reply');
  drop.setAttribute('aria-label', tr('js.cancel_reply', 'Cancel reply'));
  drop.textContent = '\u2715';
  bar.appendChild(label);
  bar.appendChild(who);
  bar.appendChild(body);
  bar.appendChild(drop);
  bar.classList.remove('hidden');
}

function renderChatTyping() {
  var el = chatEl('chat-typing');
  if (!el) return;
  var names = activeChatTypists().map(chatAuthorName);
  if (!names.length) { el.textContent = ''; el.classList.add('hidden'); return; }
  var text;
  if (names.length === 1) text = names[0] + ' is typing…';
  else if (names.length === 2) text = names[0] + ' and ' + names[1] + ' are typing…';
  else text = tr('js.several_people_are_typing', 'Several people are typing…');
  el.textContent = text;
  el.classList.remove('hidden');
}

// The count appears on every way in that is currently on screen: the header
// button on a desktop, the edge handle on a phone (where the header itself has
// slid away).
function updateChatUnreadBadge() {
  var label = _chatUnread > 99 ? '99+' : String(_chatUnread);
  document.querySelectorAll('.chat-unread').forEach(function(badge) {
    badge.textContent = label;
    badge.classList.toggle('hidden', _chatUnread === 0);
  });
  var handle = document.getElementById('stage-handle-chat');
  if (handle) handle.setAttribute('aria-pressed', String(chatPanelOpen()));
}

// --- Chat: the peek over the call --------------------------------------------
//
// While the panel is not on screen, a new message surfaces briefly and then
// gets out of the way. It is a glance, not a second transcript: three at most,
// and never while the panel is showing the same thing.
//
// Two shapes, decided by layoutChatPeeks() on every pass rather than at the
// moment a message lands:
//
//   * Anchored — the bubble opens at the last character of the name that sent
//     it, with a tail back into that name. On a desktop the sender is already
//     on screen in the participants panel, so the message and who it came from
//     are read in one glance instead of two — and the name is left out of the
//     bubble entirely, because the tail has already said it.
//   * Stacked  — the original column low over the stage, used whenever there is
//     nothing to point at (a phone's roster is off screen, the sender's row is
//     scrolled out of the list, the window is too narrow to fit a bubble beside
//     the name — which is what keeps a phone on the shape it already had). All or nothing: one bubble that cannot be anchored puts the
//     whole set back in the stack, because a set split between the two shapes
//     reads as two unrelated notifications.

var _chatPeekTimers = new Set();

function showChatPeek(m) {
  var host = document.getElementById('chat-peek');
  if (!host || !inRoom) return;
  var el = document.createElement('div');
  el.className = 'chat-peek-item' + (chatIsJumbo(m.text) ? ' chat-peek-jumbo' : '');
  // Which roster row this bubble points at. Kept as the peer id, not the
  // element: updatePeerList() throws the whole list away and rebuilds it, so an
  // element captured here would be detached within a heartbeat.
  el._voxalPeekPeerId = m.peerId;
  el._voxalPeekKind   = 'message';
  el._voxalPeekMsgId  = m.id;
  var line = document.createElement('span');
  line.className = 'chat-peek-line';
  var author = document.createElement('span');
  author.className = 'chat-peek-author';
  author.textContent = chatAuthorName(m.peerId) + ' ';
  var color = chatAuthorColor(m.peerId);
  if (color) author.style.color = color;
  line.appendChild(author);
  // What this one answers, in a single quoted line above the body — the same
  // thing the transcript shows, at the size a glance can take.
  if (m.replyTo) {
    var src = chatMessageById(m.replyTo);
    if (src) {
      var quote = document.createElement('span');
      quote.className = 'chat-peek-quote';
      quote.textContent = '↱ ' + chatAuthorName(src.peerId) + ': ' + chatQuoteText(src);
      el.appendChild(quote);
    }
  }
  var body = document.createElement('span');
  body.className = 'chat-peek-body';
  renderChatText(body, m.text);
  line.appendChild(body);
  el.appendChild(line);
  addChatPeek(host, el, CHAT_PEEK_MS);
}

// A message corrected while its own bubble is still up must not go on showing
// the sentence it no longer is. The bubble is re-typeset in place rather than
// replaced: it keeps its position, its tail and the rest of its seven seconds.
function refreshChatPeekText(msgId) {
  var host = document.getElementById('chat-peek');
  if (!host || !msgId) return;
  var m = chatMessageById(msgId);
  if (!m) return;
  var touched = false;
  Array.prototype.slice.call(host.children).forEach(function(el) {
    if (el._voxalPeekKind !== 'message' || el._voxalPeekMsgId !== msgId) return;
    var body = el.querySelector('.chat-peek-body');
    if (!body) return;
    renderChatText(body, m.text);
    el.classList.toggle('chat-peek-jumbo', chatIsJumbo(m.text));
    touched = true;
  });
  // A longer or shorter line changes the bubble's box, and the run it belongs
  // to was packed around the old one.
  if (touched) layoutChatPeeks();
}

// A reaction peeks the same way a message does — at the name that sent it —
// but as the bare glyph: a bubble around a thumbs-up is a bubble around a
// gesture. It then flies to whatever is on screen of the message it belongs
// to, which is what says WHICH message was reacted to without a word of text.
// See flyChatReactPeek().
function showChatReactPeek(msgId, emoji, peerId) {
  var host = document.getElementById('chat-peek');
  if (!host || !inRoom) return;
  // Your own reaction is one you just made; it does not need announcing back.
  if (peer && peerId === peer.id) return;
  var el = document.createElement('div');
  el.className = 'chat-peek-item chat-peek-react';
  el._voxalPeekPeerId = peerId;
  el._voxalPeekKind   = 'react';
  el._voxalPeekMsgId  = msgId;
  var glyph = document.createElement('span');
  glyph.className = 'chat-peek-react-glyph';
  glyph.textContent = emoji;
  el.appendChild(glyph);
  var who = document.createElement('span');
  // The stacked shape has nothing pointing at a roster row, so there the name
  // is the only thing that says who reacted — same rule as a message's.
  who.className = 'chat-peek-author';
  who.textContent = ' ' + chatAuthorName(peerId);
  el.appendChild(who);
  el.setAttribute('aria-label', chatAuthorName(peerId) + ' reacted ' + emoji);
  addChatPeek(host, el, CHAT_REACT_PEEK_MS);
}

function addChatPeek(host, el, ttl) {
  host.appendChild(el);
  while (host.children.length > CHAT_PEEK_MAX) dropChatPeek(host.firstChild);
  var timer = setTimeout(function() { dropChatPeek(el); }, ttl);
  _chatPeekTimers.add(timer);
  el._voxalPeekTimer = timer;
  watchChatPeekLayout(true);
  layoutChatPeeks();
}

function dropChatPeek(el) {
  if (!el) return;
  if (el._voxalPeekTimer) { clearTimeout(el._voxalPeekTimer); _chatPeekTimers.delete(el._voxalPeekTimer); }
  var host = el.parentNode;
  el.remove();
  if (host) layoutChatPeeks();
  if (!host || !host.children.length) watchChatPeekLayout(false);
}

function clearChatPeek() {
  var host = document.getElementById('chat-peek');
  _chatPeekTimers.forEach(function(t) { clearTimeout(t); });
  _chatPeekTimers.clear();
  if (host) { host.innerHTML = ''; anchorChatPeekHost(host, false); host.classList.remove('chat-peek-muted'); }
  watchChatPeekLayout(false);
}

// --- Chat: the peek anchored to the name that sent it ------------------------

// What a bubble is placed against: the sender's name. It opens at the last
// character of it, so the message reads as coming out of that name — over
// whatever else is in the row, deliberately. It is on screen for seven seconds
// and it is the thing being read.
//
// The participants LIST comes back separately, and only to answer a different
// question: is there clear space beside the roster at all? That is what decides
// whether this shape applies, without a breakpoint — a phone's roster is the
// full width of the screen, so there is nowhere for a bubble to be, and the
// stack over the stage is used instead.
function chatPeekAnchorFor(peerId) {
  if (!peerId || IS_TINY_EMBED) return null;
  var row = document.getElementById('peer-item-' + peerId);
  if (!row || !row.offsetParent) return null;
  var el = row.querySelector('.peer-name') || row.querySelector('.peer-label-row') || row;
  var name = el.getBoundingClientRect();
  if (name.width < 1 || name.height < 1) return null;
  var list = document.getElementById('peers-list');
  var listRect = list ? list.getBoundingClientRect() : row.getBoundingClientRect();
  // Scrolled out of the participants list: the row still has a box, it is just
  // not one the user can see.
  if (name.bottom <= listRect.top + 1 || name.top >= listRect.bottom - 1) return null;
  return { name: name, list: listRect };
}

// Which side of the roster a bubble opens on, and how much width it may take
// once it is out there. The SIDE is chosen from the participants list, whose
// edges are where the room actually runs out; the WIDTH is measured from the
// name, which is further in, so a bubble is never narrower than the side it
// was granted. `null` means neither side has room, which is what sends the
// whole set back to the stack over the stage.
function chatPeekAnchorSide(at, view) {
  var room = function(rect, side) {
    return side === 'right'
      ? view.width - rect.right - CHAT_PEEK_ANCHOR_GAP - CHAT_PEEK_ANCHOR_EDGE
      : rect.left - CHAT_PEEK_ANCHOR_GAP - CHAT_PEEK_ANCHOR_EDGE;
  };
  var right = room(at.list, 'right');
  var left  = room(at.list, 'left');
  // `space` caps one bubble; `line` is what the whole run has to share. Beside
  // the roster they are the same number — the run reaches to the same edge.
  if (right >= CHAT_PEEK_ANCHOR_MIN_WIDTH && right >= left) {
    return { side: 'right', space: room(at.name, 'right'), line: room(at.name, 'right') };
  }
  if (left  >= CHAT_PEEK_ANCHOR_MIN_WIDTH) {
    return { side: 'left', space: room(at.name, 'left'), line: room(at.name, 'left') };
  }
  // Nothing either side — a phone, whose roster is the whole width of the
  // screen. The one direction still free is DOWN: the bubble opens under the
  // name with the tail pointing back up into it, over whatever row is beneath.
  // It is the same idea, turned ninety degrees, and it is what gives a phone
  // the anchored shape instead of the anonymous stack over the stage.
  var below = view.height - at.name.bottom - CHAT_PEEK_ANCHOR_BELOW_GAP - CHAT_PEEK_ANCHOR_EDGE;
  var across = view.width - 2 * CHAT_PEEK_ANCHOR_EDGE;
  if (below >= 32 && across >= CHAT_PEEK_ANCHOR_MIN_WIDTH) {
    // One bubble is still capped at MAX_WIDTH, but the LINE is the whole width
    // of the screen: that difference is what lets a message and the reaction
    // chasing it sit side by side instead of one under the other.
    return { side: 'below', space: Math.min(CHAT_PEEK_ANCHOR_MAX_WIDTH, across), line: across };
  }
  return null;
}

// Anchored, the host is a fixed overlay on the WINDOW rather than a column
// inside `#screen-room`, and it is moved to <body> to get there. Two reasons,
// both about the room being the wrong box: it is `overflow: hidden`, so a
// bubble reaching past the roster would be cut off at its edge; and on a
// desktop a voice-only room is a ~480px column centred in the window, so the
// space a bubble opens into is largely outside it. Being last in <body> is also
// what puts it over the roster's own controls rather than under them.
var _chatPeekHome = null;

function anchorChatPeekHost(host, on) {
  if (on) host.classList.remove('chat-peek-muted');
  if (on) {
    if (host.parentNode && host.parentNode !== document.body) {
      _chatPeekHome = host.parentNode;
      document.body.appendChild(host);
    }
    host.classList.add('chat-peek-anchored');
  } else {
    host.classList.remove('chat-peek-anchored');
    if (_chatPeekHome && host.parentNode !== _chatPeekHome) _chatPeekHome.appendChild(host);
  }
}

// The part of the window a bubble may be drawn in. The window itself, minus an
// open chat drawer: the drawer is opaque and paints above the peek host, so a
// bubble that reached under it was simply gone — and one that reached PART of
// the way under it read as a bubble sliding behind the conversation, which is
// what the drawer is there to show properly. Clipping the layout instead means
// a sender whose row is still visible keeps an anchored bubble beside their
// name, and one whose row the drawer covers has no anchor at all and falls back
// (muted, see unanchorChatPeeks) rather than drawing on top of the transcript.
function chatPeekViewport() {
  var view = { width: window.innerWidth, height: window.innerHeight };
  if (!chatPanelOpen()) return view;
  var panel = document.querySelector('#screen-room .room-chat-panel');
  if (!panel) return view;
  // `offsetWidth`, not the client rect: the drawer is `position: fixed` (so
  // `offsetParent` is null however visible it is) and it is slid in by a
  // transform (so its rect is the one it is LEAVING on the frame the class
  // changes). The width it takes is the same either way, and it is pinned to
  // the window's right edge in every regime — docked and side included, where
  // only the room's grid changes, not the panel's own placement.
  var width = panel.offsetWidth;
  if (!width) return view;
  view.width = Math.max(0, view.width - width - CHAT_PEEK_ANCHOR_EDGE);
  return view;
}

// Coordinates are the window's: the host fills it exactly, so a child's
// left/top is the same number a getBoundingClientRect() reads back.
function layoutChatPeeks() {
  var host = document.getElementById('chat-peek');
  if (!host) return;
  var items = Array.prototype.slice.call(host.children);
  if (!items.length) { unanchorChatPeeks(host, items); return; }

  var view = chatPeekViewport();
  var plans = [];
  for (var i = 0; i < items.length; i++) {
    var at = chatPeekAnchorFor(items[i]._voxalPeekPeerId);
    // A roster slid off the side of the screen (a phone's drawer, mid-close)
    // still reports a rect — one nobody can see.
    if (at && (at.name.right <= 0 || at.name.left >= view.width ||
               at.name.bottom <= 0 || at.name.top >= view.height)) at = null;
    var fit = at ? chatPeekAnchorSide(at, view) : null;
    if (!fit) { unanchorChatPeeks(host, items); return; }
    plans.push({ name: at.name, list: at.list, side: fit.side, space: fit.space,
                 line: fit.line !== undefined ? fit.line : fit.space });
  }

  anchorChatPeekHost(host, true);
  // Width first, for every bubble, then measure: a max-width set after the
  // measurement would reflow the text and leave every height stale.
  items.forEach(function(el, n) {
    el.style.maxWidth = Math.round(Math.min(CHAT_PEEK_ANCHOR_MAX_WIDTH, plans[n].space)) + 'px';
  });

  // Placed down the screen rather than in arrival order, so a run is only ever
  // nudged away from a name ABOVE it: the bubbles then read in the same order
  // as the names they came from.
  var order = items.map(function(_, n) { return n; })
    .sort(function(a, b) { return plans[a].name.top - plans[b].name.top; });

  // Everything one person said is one run, laid out ALONG their name rather
  // than down the screen: three messages from one person is one line coming out
  // of that name, not three bubbles walking away from it. The sort above is
  // stable and every bubble in a run shares a name.top, so a run is already a
  // contiguous stretch of `order` — and inside it, arrival order.
  var runs = [];
  order.forEach(function(n) {
    var last = runs[runs.length - 1];
    if (last && items[last[0]]._voxalPeekPeerId === items[n]._voxalPeekPeerId) last.push(n);
    else runs.push([n]);
  });

  // Side by side before one under the other: a run is squeezed onto ONE line
  // wherever the line can be made to hold it, and only wraps when even the
  // narrowest bubbles would not fit. Done per run, before any measurement is
  // taken, because it is a max-width change and every height depends on it.
  runs.forEach(function(run) { fitChatPeekRunWidths(items, plans, run); });

  var bands = [];  // vertical space already spoken for, so two runs never overlap
  runs.forEach(function(run) { placeChatPeekRun(items, plans, run, view, bands); });
  // Placement first, flight second: a reaction's path is measured from where it
  // ended up, not from where it was appended.
  items.forEach(function(el) { if (el._voxalPeekKind === 'react') flyChatReactPeek(el); });
}

// Everything one person said on one line, if the line can be made to hold it.
// Under the name only — see the guard below for why.
//
// The reason is a phone: a message and the reaction chasing it are one run, and
// with every bubble allowed the full 320px the message eats the line and the
// glyph is pushed under it — two rows of notification for one exchange. So the
// run's natural widths are measured and, when they overrun, the WIDE ones give
// way: a narrow item (a bare reaction glyph, a one-word answer) keeps what it
// needs and the long bubble takes what is left. Max-min fair, which is the
// allocation that shrinks nothing that was not already the problem.
//
// Nothing is squeezed past CHAT_PEEK_RUN_MIN_WIDTH — below that a bubble is a
// column of one word per line, which is worse than wrapping the run. A run that
// still does not fit at that floor falls through to placeChatPeekRun()'s
// wrapping, which is the "impossible horizontally" case.
function fitChatPeekRunWidths(items, plans, run) {
  var plan = plans[run[0]];
  var cap = Math.round(Math.min(CHAT_PEEK_ANCHOR_MAX_WIDTH, plan.space));
  run.forEach(function(n) { items[n].style.maxWidth = cap + 'px'; });
  if (run.length < 2) return;
  // Only under the name — the phone's shape. Beside the roster there is real
  // room to run into, and wrapping a long run onto a second line there is the
  // right answer rather than shrinking three bubbles that each had space.
  if (plan.side !== 'below') return;

  var budget = plan.line - CHAT_PEEK_ANCHOR_HGAP * (run.length - 1);
  if (!(budget > 0)) return;
  var natural = run.map(function(n) { return items[n].offsetWidth; });
  var total = natural.reduce(function(sum, w) { return sum + w; }, 0);
  if (total <= budget) return;   // already one line; nothing to take from anyone

  // Ascending, so the smallest claim is settled first and whatever it did not
  // need is re-offered to the ones that are still over their share.
  var order = run.map(function(_, i) { return i; })
    .sort(function(a, b) { return natural[a] - natural[b]; });
  var left = budget;
  var pending = run.length;
  order.forEach(function(i) {
    var share = left / pending;
    var give = natural[i] <= share ? natural[i] : Math.max(CHAT_PEEK_RUN_MIN_WIDTH, share);
    items[run[i]].style.maxWidth = Math.round(give) + 'px';
    left -= give;
    pending--;
  });
}

// One person's messages, side by side out of their name. Wrapping onto a second
// line is the escape hatch for a window that runs out before the run does; the
// block is then moved as a whole, so a wrapped line never parts from its own
// first line to dodge somebody else's.
//
// `below` is the phone's shape: the same run, laid rightwards from the name's
// own left edge and hanging under the row instead of reaching past it. It is
// the only case where the line has to be shifted after packing — the block may
// start anywhere across the screen, so it can run out of window on the right
// and has to slide back left to fit.
function placeChatPeekRun(items, plans, run, view, bands) {
  var plan = plans[run[0]];
  var below = plan.side === 'below';
  var rightwards = below || plan.side === 'right';
  var edge, limit;
  if (below) {
    edge  = CHAT_PEEK_ANCHOR_EDGE;
    limit = view.width - CHAT_PEEK_ANCHOR_EDGE;
  } else {
    edge  = rightwards ? plan.name.right + CHAT_PEEK_ANCHOR_GAP
                       : plan.name.left  - CHAT_PEEK_ANCHOR_GAP;
    limit = rightwards ? view.width - CHAT_PEEK_ANCHOR_EDGE : CHAT_PEEK_ANCHOR_EDGE;
  }

  var lines = [];
  var line = null;
  var cursor = edge;
  run.forEach(function(n) {
    var el = items[n];
    var w = el.offsetWidth, h = el.offsetHeight;
    var far = rightwards ? cursor + w : cursor - w;
    if (!line || (line.entries.length && (rightwards ? far > limit : far < limit))) {
      line = { height: 0, width: 0, entries: [] };
      lines.push(line);
      cursor = edge;
      far = rightwards ? cursor + w : cursor - w;
    }
    line.entries.push({ n: n, h: h, w: w, left: rightwards ? cursor : far });
    if (h > line.height) line.height = h;
    line.width = Math.abs(far - edge);
    cursor = far + (rightwards ? CHAT_PEEK_ANCHOR_HGAP : -CHAT_PEEK_ANCHOR_HGAP);
  });

  // Under the name, the block starts at the name rather than at the screen's
  // edge — but never so far right that its own end falls off the screen.
  if (below) {
    lines.forEach(function(l) {
      var start = Math.max(CHAT_PEEK_ANCHOR_EDGE,
                           Math.min(plan.name.left, view.width - CHAT_PEEK_ANCHOR_EDGE - l.width));
      var shift = start - edge;
      l.entries.forEach(function(entry) { entry.left += shift; });
    });
  }

  var block = lines.reduce(function(sum, l) { return sum + l.height; }, 0) +
              CHAT_PEEK_ANCHOR_VGAP * (lines.length - 1);
  // The FIRST line is what sits on the name; anything that wrapped hangs below.
  var centre = plan.name.top + plan.name.height / 2;
  var wanted = below ? plan.name.bottom + CHAT_PEEK_ANCHOR_BELOW_GAP
                     : centre - lines[0].height / 2;
  var top = clampChatPeekTop(wanted, block, view.height);
  top = pushChatPeekClear(bands, top, block, view.height);
  bands.push([top, top + block]);

  lines.forEach(function(l, i) {
    l.entries.forEach(function(entry, j) {
      var el = items[entry.n];
      var y = top + (l.height - entry.h) / 2;
      // Only the bubble the run starts at touches the name; the rest continue
      // the line, and a tail on one of those would point at the bubble before
      // it rather than at the person. A reaction never grows one at all: it is
      // a bare glyph, and a bare glyph with a tail is a bubble again.
      var tailed = i === 0 && j === 0 && el._voxalPeekKind !== 'react';
      el.classList.toggle('peek-tail-left',  tailed && !below && rightwards);
      el.classList.toggle('peek-tail-right', tailed && !below && !rightwards);
      el.classList.toggle('peek-tail-up',    tailed && below);
      el.style.left = Math.round(entry.left) + 'px';
      el.style.top  = Math.round(y) + 'px';
      if (!tailed) {
        el.style.removeProperty('--peek-tail');
        el.style.removeProperty('--peek-tail-x');
        return;
      }
      if (below) {
        // Sideways along the bubble's own top edge, to land under the middle of
        // the name however far the block had to slide to fit.
        var tailX = (plan.name.left + plan.name.width / 2) - entry.left;
        el.style.removeProperty('--peek-tail');
        el.style.setProperty('--peek-tail-x', Math.round(clampChatPeekTail(tailX, entry.w)) + 'px');
        return;
      }
      // The tail keeps pointing at the name even when the run had to shuffle
      // down out of another one's way.
      el.style.removeProperty('--peek-tail-x');
      el.style.setProperty('--peek-tail', Math.round(clampChatPeekTail(centre - y, entry.h)) + 'px');
    });
    top += l.height + CHAT_PEEK_ANCHOR_VGAP;
  });
}

// Keep the tail off the bubble's own corners, where it would draw half over the
// border radius and stop reading as a point.
function clampChatPeekTail(offset, extent) {
  if (offset < CHAT_PEEK_TAIL_INSET) return CHAT_PEEK_TAIL_INSET;
  if (offset > extent - CHAT_PEEK_TAIL_INSET) return Math.max(CHAT_PEEK_TAIL_INSET, extent - CHAT_PEEK_TAIL_INSET);
  return offset;
}

// --- Chat: a reaction's flight to the message it belongs to -------------------
//
// The glyph opens at the name that sent it and then travels to the message it
// reacted to, which is the whole answer to "which message?" — no text, no
// second bubble, and the two ends of the line are the two things that matter.
//
// What it aims at, in order of how directly it answers that question:
//
//   1. the peek bubble for that message, if it is still on screen;
//   2. the message's row in the chat panel, if the panel is open;
//   3. the NAME of whoever wrote it, which is always there while they are in
//      the room — the reaction then reads as "that person's message".
//
// Nothing here runs per frame: the path is one transform keyframe with the
// distance handed to it as a custom property, so the browser composites it and
// this function is called exactly once per reaction.
function flyChatReactPeek(el) {
  if (el._voxalFlying) return;
  var target = chatReactFlyTarget(el._voxalPeekMsgId, el._voxalPeekPeerId);
  if (!target) return;
  var from = el.getBoundingClientRect();
  if (!from.width || !from.height) return;
  var dx = (target.left + target.width / 2)  - (from.left + from.width / 2);
  var dy = (target.top  + target.height / 2) - (from.top  + from.height / 2);
  if (!isFinite(dx) || !isFinite(dy)) return;
  el._voxalFlying = true;
  el.style.setProperty('--react-fly-x', Math.round(dx) + 'px');
  el.style.setProperty('--react-fly-y', Math.round(dy) + 'px');
  // Halfway, lifted: a straight line between two points on a busy screen is
  // hard to follow, and one control point is enough to make it a throw.
  el.style.setProperty('--react-fly-mx', Math.round(dx / 2) + 'px');
  el.style.setProperty('--react-fly-my', Math.round(dy / 2 - 26) + 'px');
  el.classList.add('peek-react-fly');
  if (target.flash) target.flash();
  // Gone when it lands, whatever its own TTL said: an emoji parked on top of
  // the message it hit is not a reaction any more, it is a sticker.
  setTimeout(function() { dropChatPeek(el); }, CHAT_REACT_FLY_MS);
}

function chatReactFlyTarget(msgId, reactorId) {
  var host = document.getElementById('chat-peek');
  var peeks = host ? Array.prototype.slice.call(host.children) : [];
  for (var i = 0; i < peeks.length; i++) {
    if (peeks[i]._voxalPeekKind !== 'message' || peeks[i]._voxalPeekMsgId !== msgId) continue;
    var bubble = peeks[i];
    return withChatFlash(bubble.getBoundingClientRect(), function() {
      bubble.classList.remove('chat-peek-hit');
      void bubble.offsetWidth;
      bubble.classList.add('chat-peek-hit');
    });
  }
  if (chatPanelOpen()) {
    var row = chatRowFor(chatEl('chat-messages'), msgId);
    if (row && row.offsetParent) {
      var rect = row.getBoundingClientRect();
      if (rect.width && rect.height) {
        return withChatFlash(rect, function() {
          row.classList.remove('chat-msg-flash');
          void row.offsetWidth;
          row.classList.add('chat-msg-flash');
          setTimeout(function() { row.classList.remove('chat-msg-flash'); }, 1200);
        });
      }
    }
  }
  var src = chatMessageById(msgId);
  // Not at the reactor's own name: a glyph that flies nowhere is a glyph that
  // did not fly.
  if (!src || !src.peerId || src.peerId === reactorId) return null;
  var at = chatPeekAnchorFor(src.peerId);
  return at ? withChatFlash(at.name, null) : null;
}

function withChatFlash(rect, flash) {
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height, flash: flash };
}

function clampChatPeekTop(top, h, limit) {
  if (top + h > limit) top = limit - h;
  return top < 0 ? 0 : top;
}

// Slide down past anything already placed. One person's messages are one run
// and are never each other's problem; this is for two people whose roster rows
// are closer together than the bubbles coming out of them are tall.
function pushChatPeekClear(bands, top, h, limit) {
  for (var pass = 0; pass <= bands.length; pass++) {
    var moved = false;
    for (var i = 0; i < bands.length; i++) {
      if (top < bands[i][1] + CHAT_PEEK_ANCHOR_VGAP && top + h > bands[i][0] - CHAT_PEEK_ANCHOR_VGAP) {
        top = bands[i][1] + CHAT_PEEK_ANCHOR_VGAP;
        moved = true;
      }
    }
    if (!moved) break;
  }
  return clampChatPeekTop(top, h, limit);
}

function unanchorChatPeeks(host, items) {
  anchorChatPeekHost(host, false);
  // The stack over the stage is the anonymous shape: it says WHAT was said and
  // not who is saying it in the room. That is worth having when the transcript
  // is not on screen, and it is nothing but a second copy of the transcript
  // when it is — so with the panel open the fallback shape stands down and only
  // the anchored one is ever shown. See appendChatMessage().
  host.classList.toggle('chat-peek-muted', chatPanelOpen());
  items.forEach(function(el) {
    el.classList.remove('peek-tail-left', 'peek-tail-right', 'peek-tail-up');
    el.style.left = '';
    el.style.top = '';
    el.style.maxWidth = '';
    el.style.removeProperty('--peek-tail');
    el.style.removeProperty('--peek-tail-x');
  });
}

// Everything the anchored layout reads moves under it: the roster scrolls, the
// window resizes, and updatePeerList() rebuilds the rows outright (which calls
// layoutChatPeeks() directly). Listeners only while something is on screen.
var _chatPeekWatch = null;

function watchChatPeekLayout(on) {
  if (on === !!_chatPeekWatch) return;
  var list = document.getElementById('peers-list');
  if (on) {
    _chatPeekWatch = function() { layoutChatPeeks(); };
    window.addEventListener('resize', _chatPeekWatch);
    if (list) list.addEventListener('scroll', _chatPeekWatch, { passive: true });
  } else {
    window.removeEventListener('resize', _chatPeekWatch);
    if (list) list.removeEventListener('scroll', _chatPeekWatch);
    _chatPeekWatch = null;
  }
}

// --- Chat: the panel ---------------------------------------------------------
//
// The panel is a right-hand drawer in every layout regime, driven by one body
// class. It is deliberately NOT a STAGE_PANELS entry: those are torn down by
// applyVideoStageMode() whenever the stage is not immersive, which would slam
// the chat shut on desktop on every relayout. It only borrows their mutual
// exclusion — on a phone the roster and the chat cannot share the screen.

function chatPanelOpen() {
  return document.body.classList.contains('chat-open') || chatPoppedOut();
}

// Every element inside the chat panel is looked up through here, never through
// `document`: in the `window` mode (see openChatWindow()) the panel — the very
// same nodes, listeners and all — lives in another document, and main.js keeps
// driving it from this one.
var _chatPanelNode = null;
function chatPanelNode() {
  if (!_chatPanelNode) _chatPanelNode = document.getElementById('room-chat-panel');
  return _chatPanelNode;
}

function chatEl(id) {
  var panel = chatPanelNode();
  var doc = (panel && panel.ownerDocument) || document;
  return doc.getElementById(id);
}

// Wide enough, and a stage to sit beside: the chat stops being a drawer over
// the room and becomes the right-hand column of it, opposite the participants.
// Decided here rather than in a media query for the same reason videoStageMode()
// is — CSS would have to re-derive the is-web / tiny-embed reasoning and could
// then disagree with the JS that decides whether a peek is a duplicate.
function chatDocked() {
  if (IS_TINY_EMBED || !inRoom) return false;
  if (chatLayoutMode() !== 'pinned') return false;
  if (!document.body.classList.contains('video-stage')) return false;
  if (document.body.classList.contains('video-stage-immersive')) return false;
  return window.innerWidth >= CHAT_DOCK_MIN_WIDTH;
}

// The desktop app's variant of the same idea, for a room with no stage to dock
// against. The Mac window itself grows to the right by the drawer's width when
// the chat opens (applyDesktopWindowShape()), so there the drawer is beside the
// room at ANY window width — the room is not losing space, the window is
// gaining it. Only a live stage takes it back: then the docked column above is
// the right shape, and this one would reserve the strip twice.
function chatBesideRoom() {
  if (!IS_TAURI_DESKTOP || IS_TINY_EMBED || !inRoom) return false;
  if (chatLayoutMode() !== 'pinned') return false;
  if (document.body.classList.contains('video-stage')) return false;
  // Grown for it: the strip is the window's new right-hand side.
  if (_desktopChatGrowth && !desktopShapeStandsDown()) return true;
  // A window that could not grow — already as wide as the screen, full screen,
  // Fill, a tile — opens the drawer INSIDE: its strip comes out of the room, but
  // only where that still leaves a voice column. Narrower, it lies over the
  // room like anywhere else.
  return window.innerWidth - storedChatWidth() >= DESKTOP_VOICE_WIDTH;
}

// Whether the open drawer is sitting ON the room rather than beside it. Measured
// rather than derived from a breakpoint, because the three regimes that give the
// drawer a column of its own — docked, beside the window on the Mac, and the
// plain wide desktop where the room is a narrow centred column — cannot be told
// apart by width alone. The answer decides one thing: whether there is a scrim,
// i.e. whether tapping the room behind the drawer puts it away.
//
// It is what makes the gesture the same in landscape as in portrait. Before
// this, only the immersive video stage published a scrim, so a phone turned on
// its side — where the drawer covers just as much of the room — had a drawer
// that could only be closed from the handle.
function chatOverlaysRoom() {
  if (!chatPanelOpen()) return false;
  // Over the room by CHOICE is not a drawer waiting to be dismissed: floating on
  // the picture is the point, so there is no scrim to tap it away with. And a
  // chat in its own window covers nothing here at all.
  if (chatLayoutMode() !== 'pinned') return false;
  if (document.body.classList.contains('chat-docked')) return false;
  if (document.body.classList.contains('chat-side')) return false;
  var panel = document.querySelector('#screen-room .room-chat-panel');
  var room  = document.getElementById('screen-room');
  if (!panel || !room) return false;
  // `offsetWidth`, never the client rect: the drawer is slid in and out by a
  // transform, so its rect on the frame the class changes is still the one it
  // is leaving. The width it WILL take is the same either way, and the panel is
  // pinned to the window's right edge, which is all this needs.
  var width = panel.offsetWidth;
  if (!width) return false;
  var r = room.getBoundingClientRect();
  if (!r.width) return false;
  return (window.innerWidth - width) < (r.right - 1);
}

// Where the room header ends, for the chat floating over the desktop stage — it
// starts below it, so Leave and Settings are never under the card. Measured a
// frame later, never inside applyChatDock(): a layout read there flushes the
// class changes it just made and starts their transitions early.
var _chatOverlayTopRaf = 0;
function scheduleChatOverlayTop() {
  if (_chatOverlayTopRaf || typeof requestAnimationFrame !== 'function') return;
  _chatOverlayTopRaf = requestAnimationFrame(function() {
    _chatOverlayTopRaf = 0;
    var header = document.querySelector('#screen-room .room-header');
    if (!header) return;
    var bottom = Math.max(0, Math.round(header.getBoundingClientRect().bottom));
    document.documentElement.style.setProperty('--room-header-bottom', bottom + 'px');
  });
}

// Docking decides WHERE an open chat goes, never whether it is open — that is
// chatOpensOnEntry()'s call.
function applyChatDock() {
  document.body.classList.toggle('chat-mode-overlay', chatLayoutMode() === 'overlay');
  document.body.classList.toggle('chat-popped', chatPoppedOut());
  document.body.classList.toggle('chat-docked', chatDocked());
  document.body.classList.toggle('chat-side', chatBesideRoom());
  // Read after the two above: both change where the drawer lands, and this is
  // a measurement of where it landed.
  document.body.classList.toggle('chat-overlay', chatOverlaysRoom());
  if (chatLayoutMode() === 'overlay' && document.body.classList.contains('video-stage-desktop')) {
    scheduleChatOverlayTop();
  }
  // There used to be a `--room-bar-inset` measured here, so the scrim behind an
  // overlaying chat drawer could stop above the talk button. The scrim stops
  // nowhere now — it covers the window and the bar is lifted OVER it — so the
  // measurement (and the layout flush it forced on every stage update) is gone
  // with it.
}

// --- Chat: shut by default, and it remembers -----------------------------------
//
// The conversation starts out of the way. Opening it (the edge handle, the
// palette, the shortcut) is a choice, and it is remembered: a drawer left open
// is open again on the next launch, a drawer closed stays closed. A phone never
// restores it, though — there the drawer covers the room, and a call must not
// open over its own controls.

// Shut during THIS room, deliberately or not. Restoring answers the question
// "has anyone put this away yet?", and a resize is not a new answer to it — a
// window dragged wider must not push a drawer back over a call. Cleared by
// resetChatState(), so the next room starts from the stored choice again.
var _chatCollapsedHere = false;

function chatLeftOpen() {
  if (_chatCollapsedHere) return false;
  try { return localStorage.getItem(CHAT_OPEN_KEY) === '1'; } catch (_) { return false; }
}

function rememberChatOpen(open) {
  try {
    if (open) localStorage.setItem(CHAT_OPEN_KEY, '1');
    else localStorage.removeItem(CHAT_OPEN_KEY);
  } catch (_) { /* private mode / disabled storage */ }
}

// Wide enough that an open drawer sits BESIDE the room rather than over it, and
// not the phone/native stage, where there is only ever one column to have. The
// threshold is the docking one on purpose: the same width that lets the chat be
// a column is the width at which it can be open without costing anything.
function chatOpensOnEntry() {
  if (IS_TINY_EMBED || !inRoom) return false;
  if (videoStageMode() === 'immersive') return false;
  if (!chatLeftOpen()) return false;
  return window.innerWidth >= CHAT_DOCK_MIN_WIDTH;
}

// Idempotent, and never re-opens what is already open: safe to call on every
// entry to the room screen and on every resize.
function applyChatAutoOpen() {
  if (chatPanelOpen() || !chatOpensOnEntry()) return;
  // No focus: the composer owns the keyboard while it has it, and a chat that
  // opened by itself must not take push-to-talk away from a room nobody has
  // typed in yet.
  toggleChatPanel(true, { focus: false });
}

// `opts.focus` is false for an open nobody asked for (see applyChatAutoOpen);
// `opts.remember` marks the deliberate gestures — the collapse icon and the
// edge handle — whose choice outlives the room.
function toggleChatPanel(open, opts) {
  var next = (open === undefined) ? !chatPanelOpen() : !!open;
  _chatCollapsedHere = !next;
  if (opts && opts.remember) rememberChatOpen(next);
  if (next) closeStagePanels();
  // In the `window` mode opening the chat IS opening its window; a window that
  // could not be opened (a pop-up blocker, no gesture) leaves the panel in the
  // room instead, laid out as if pinned (chatLayoutMode()).
  var popped = false;
  if (next && chatMode() === 'window') popped = chatPoppedOut() || openChatWindow();
  else if (chatPoppedOut()) closeChatWindow();
  document.body.classList.toggle('chat-open', next && !popped);
  // How much window there is for the drawer (the Mac grows it), then where the
  // drawer goes — chatBesideRoom() reads the growth. All read `chat-open`, so
  // all run after the toggle.
  applyDesktopChatGrowth();
  applyChatDock();
  syncChatModeButtons();
  var handle = document.getElementById('stage-handle-chat');
  if (handle) handle.setAttribute('aria-expanded', String(next));
  if (next) {
    _chatUnread = 0;
    clearChatPeek();
    var list = chatEl('chat-messages');
    if (list) list.scrollTop = list.scrollHeight;
    var input = chatEl('chat-input');
    if (input && !(opts && opts.focus === false)) {
      setTimeout(function() { try { input.focus(); } catch (_) {} }, 60);
    }
  } else {
    sendChatTyping(false);
    closeEmojiPicker();
  }
  // The drawer is what the anchored layout is clipped against (chatPeekViewport),
  // so opening or closing it changes where every bubble may be. Twice: now for
  // the class, and again once the 0.25s slide has settled on its final edge.
  layoutChatPeeks();
  setTimeout(function() { applyChatDock(); layoutChatPeeks(); }, 300);
  updateChatUnreadBadge();
}

// --- Chat: how it is shown ----------------------------------------------------
//
// Three ways, picked from the chat's own header and remembered (CHAT_MODE_KEY):
//
//   pinned  — a column of its own: docked beside a live stage, beside the room in
//             a voice call; on the Mac the window grows to the right for it, or
//             shifts left and grows, or — already as wide as the screen —
//             gives up the strip from inside (applyDesktopChatGrowth()).
//   overlay — a drawer over the room. Nothing reflows, the window never changes
//             size, and there is no scrim: floating on the picture is the point.
//   window  — the panel moves into a window of its own (openChatWindow()). The
//             same nodes and listeners: main.js keeps driving it, which is why
//             every lookup inside the panel goes through chatEl().
//
// Only on a desktop-sized device. A phone has one column to give, so its chat is
// the drawer it always was (`pinned` keeps every legacy rule), and the control is
// not offered there.

var CHAT_MODES = ['pinned', 'overlay', 'window'];

function chatModesOffered() {
  return !IS_TINY_EMBED && !IS_MOBILE_DEVICE;
}

function chatWindowSupported() {
  return chatModesOffered() && typeof window.open === 'function';
}

// The stored preference.
function readChatMode() {
  var v = null;
  try { v = localStorage.getItem(CHAT_MODE_KEY); } catch (_) { /* private mode */ }
  if (v === 'overlay') return 'overlay';
  if (v === 'window' && chatWindowSupported()) return 'window';
  return 'pinned';
}

// The preference, where it applies. The phone stage is always the drawer.
function chatMode() {
  if (!chatModesOffered()) return 'pinned';
  if (document.body.classList.contains('video-stage-immersive')) return 'pinned';
  return readChatMode();
}

// How the panel is actually laid out: a `window` chat that is not (or not yet)
// in its window is in the room, and is laid out as pinned.
function chatLayoutMode() {
  if (chatPoppedOut()) return 'window';
  var mode = chatMode();
  return mode === 'window' ? 'pinned' : mode;
}

function setChatMode(mode) {
  if (CHAT_MODES.indexOf(mode) < 0) return;
  if (mode === 'window' && !chatWindowSupported()) return;
  try {
    if (mode === 'pinned') localStorage.removeItem(CHAT_MODE_KEY);
    else localStorage.setItem(CHAT_MODE_KEY, mode);
  } catch (_) { /* private mode: the choice lasts this page */ }
  if (chatPanelOpen()) {
    if (mode === 'window') {
      if (!chatPoppedOut() && openChatWindow()) document.body.classList.remove('chat-open');
    } else if (chatPoppedOut()) {
      // Back into the room, still open.
      closeChatWindow();
      document.body.classList.add('chat-open');
      try { window.focus(); } catch (_) { /* not ours to raise */ }
    }
  }
  applyDesktopChatGrowth();
  applyChatDock();
  syncChatModeButtons();
  layoutChatPeeks();
  setTimeout(function() { applyChatDock(); layoutChatPeeks(); }, 300);
}

function syncChatModeButtons() {
  var group = chatEl('chat-mode-group');
  if (!group) return;
  group.hidden = !chatModesOffered();
  var current = chatMode();
  CHAT_MODES.forEach(function(mode) {
    var b = chatEl('btn-chat-mode-' + mode);
    if (!b) return;
    if (mode === 'window') b.hidden = !chatWindowSupported();
    b.setAttribute('aria-pressed', String(current === mode));
  });
}

// --- Chat: in a window of its own ---------------------------------------------
//
// The panel's own nodes are MOVED into a blank same-origin window, exactly the
// way the segmentation diagnostic pops out (video-effects.js, diagPopOut): its
// listeners travel with it and every render keeps landing in it, so the chat
// has one implementation, not two. The window gets copies of this document's
// stylesheets and follows its theme, language and classes.
//
// Watched by polling `closed`, never by its `pagehide` alone: the blank page can
// be replaced once while it opens (Tauri), and then the panel is put back in.
// Its `pagehide` still brings the panel home at once, so nodes are never left
// in a document that is going away.

var _chatWin = null;   // { win, home: { parent, next }, timer, observer }

function chatPoppedOut() {
  return !!_chatWin;
}

function chatWindowDoc(w) {
  try { return w && !w.closed && w.document && w.document.body ? w.document : null; } catch (_) { return null; }
}

// Beside the room window when the screen has space on its right, else on its
// left; the drawer's own width, the room's height.
function chatWindowFeatures() {
  var width  = storedChatWidth();
  var height = Math.max(420, window.outerHeight || window.innerHeight);
  var scr    = window.screen || {};
  var left   = scr.availLeft || 0;
  var right  = left + (scr.availWidth || 0);
  var sx = window.screenX || 0;
  var x  = sx + (window.outerWidth || window.innerWidth);
  if (right && x + width > right) x = Math.max(left, sx - width);
  return 'popup=yes,width=' + width + ',height=' + Math.round(height) +
    ',left=' + Math.round(x) + ',top=' + Math.round(window.screenY || 0);
}

function openChatWindow() {
  var panel = chatPanelNode();
  if (!panel || !chatWindowSupported()) return false;
  if (_chatWin) {
    try { _chatWin.win.focus(); } catch (_) { /* ignore */ }
    return true;
  }
  // A browser only lets a click open a window. An open nobody clicked for (the
  // remembered chat, on entering a room) stays in the room rather than being
  // counted as a blocked pop-up. The Mac app is allowed to (lib.rs).
  if (!IS_TAURI_DESKTOP) {
    var ua = navigator.userActivation;
    if (ua && !ua.isActive) return false;
  }
  var w;
  try { w = window.open('about:blank', 'voxal-chat', chatWindowFeatures()); } catch (_) { w = null; }
  var doc = chatWindowDoc(w);
  if (!doc) {
    try { if (w) w.close(); } catch (_) { /* ignore */ }
    devLog('[Chat] its own window could not be opened (pop-ups blocked?) — kept in the room', 'warn');
    return false;
  }
  _chatWin = { win: w, home: { parent: panel.parentNode, next: panel.nextSibling }, timer: 0, observer: null };
  if (_chatResizeDrag) _onChatResizePointerUp();
  mountChatWindow(doc);
  _chatWin.timer = setInterval(watchChatWindow, 250);
  if (typeof MutationObserver === 'function') {
    _chatWin.observer = new MutationObserver(syncChatWindowChrome);
    _chatWin.observer.observe(document.documentElement, { attributes: true });
  }
  try { w.focus(); } catch (_) { /* ignore */ }
  return true;
}

function mountChatWindow(doc) {
  var panel = chatPanelNode();
  if (!panel || !doc.body) return;
  if (!doc.getElementById('voxal-chat-window')) {
    // The app's own stylesheets, by absolute URL: about:blank has no base to
    // resolve a relative one against.
    document.querySelectorAll('link[rel="stylesheet"], style').forEach(function(node) {
      var copy;
      if (node.tagName === 'LINK') {
        copy = doc.createElement('link');
        copy.rel = 'stylesheet';
        copy.href = node.href;
      } else {
        copy = doc.createElement('style');
        copy.textContent = node.textContent;
      }
      (doc.head || doc.documentElement).appendChild(copy);
    });
    var marker = doc.createElement('meta');
    marker.id = 'voxal-chat-window';
    (doc.head || doc.documentElement).appendChild(marker);
    doc.addEventListener('pointerdown', _onChatOutsidePointerDown);
    doc.addEventListener('keydown', forwardChatWindowKey);
    doc.addEventListener('keyup', forwardChatWindowKey);
    try {
      doc.defaultView.addEventListener('pagehide', function() { chatPanelHome(); });
    } catch (_) { /* the poll covers it */ }
  }
  syncChatWindowChrome();
  doc.body.appendChild(panel);
  var list = chatEl('chat-messages');
  if (list) list.scrollTop = list.scrollHeight;
}

// Theme, language, platform classes and the root's custom properties.
function syncChatWindowChrome() {
  var doc = _chatWin && chatWindowDoc(_chatWin.win);
  if (!doc) return;
  var src = document.documentElement;
  var dst = doc.documentElement;
  dst.className = src.className + ' chat-window-doc';
  ['data-theme', 'data-text-dir', 'data-hand', 'lang', 'dir', 'style'].forEach(function(attr) {
    var v = src.getAttribute(attr);
    if (v === null) dst.removeAttribute(attr); else dst.setAttribute(attr, v);
  });
  try { doc.title = tr('js.chat_window_title', 'Chat — Voxal'); } catch (_) { /* ignore */ }
}

// Push-to-talk and the room's shortcuts listen on THIS document. A key pressed
// while the chat window has focus — and not typed into one of its fields — is
// handed on, so the window never takes the talk key away.
function forwardChatWindowKey(e) {
  var t = e.target;
  if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.isContentEditable)) return;
  var copy;
  try {
    copy = new KeyboardEvent(e.type, {
      key: e.key, code: e.code, location: e.location, repeat: e.repeat,
      shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey,
      bubbles: true, cancelable: true,
    });
  } catch (_) { return; }
  document.dispatchEvent(copy);
  if (copy.defaultPrevented) e.preventDefault();
}

function watchChatWindow() {
  var cw = _chatWin;
  if (!cw) return;
  var gone = true;
  try { gone = cw.win.closed; } catch (_) { /* treat as closed */ }
  if (gone) {
    // Closed from its own title bar: that is the chat put away.
    closeChatWindow();
    toggleChatPanel(false, { remember: true });
    return;
  }
  var doc = chatWindowDoc(cw.win);
  var panel = chatPanelNode();
  if (doc && panel && !doc.body.contains(panel)) mountChatWindow(doc);
}

// Back where it came from in the room's markup.
function chatPanelHome(home) {
  home = home || (_chatWin && _chatWin.home);
  var panel = chatPanelNode();
  if (!panel || !home || !home.parent) return;
  if (panel.parentNode === home.parent) return;
  var next = (home.next && home.next.parentNode === home.parent) ? home.next : null;
  home.parent.insertBefore(panel, next);
}

function closeChatWindow() {
  var cw = _chatWin;
  if (!cw) return;
  _chatWin = null;
  if (cw.timer) clearInterval(cw.timer);
  if (cw.observer) cw.observer.disconnect();
  closeEmojiPicker();
  chatPanelHome(cw.home);
  try { if (!cw.win.closed) cw.win.close(); } catch (_) { /* ignore */ }
}

// A window left behind by the page that drove it would be a frozen chat.
window.addEventListener('pagehide', function() {
  try { if (_chatWin && !_chatWin.win.closed) _chatWin.win.close(); } catch (_) { /* ignore */ }
});

function submitChatInput() {
  var input = chatEl('chat-input');
  if (!input) return;
  // Correcting a line replaces it; it never adds one, so none of what follows
  // applies — a `+:tada` typed into an edit is the message becoming that text.
  if (_chatEditing) {
    var editing = _chatEditing;
    if (!input.value.trim()) return;   // an empty edit is a delete, which this is not
    sendChatEdit(editing, input.value);
    clearChatEdit({ clearInput: true });
    closeChatSuggest();
    sendChatTyping(false);
    return;
  }
  // `+:tada` is a reaction, not a message. Checked before anything is sent, so
  // the line never lands in the transcript on its way to becoming a reaction.
  var quick = chatQuickReactionFor(input.value);
  if (quick) {
    var target = lastChatMessage();
    if (target) {
      sendChatReaction(target.id, quick);
      noteRecentEmoji(quick);
      input.value = '';
      autoGrowChatInput(input);
      sendChatTyping(false);
      closeChatSuggest();
      return;
    }
    // Nothing to react to yet: fall through and send it as what it looks like.
  }
  if (sendChatMessage(input.value, { replyTo: _chatReplyTo })) {
    input.value = '';
    autoGrowChatInput(input);
    clearChatReply();
    closeChatSuggest();
  }
}

// The `+:shortcode` shortcut: react to the last message without leaving the
// composer or opening the picker. Accepts the emoji itself too (`+👍`), because
// the phone keyboard offers that and not a shortcode.
//
// Returns the emoji, or null when the line is an ordinary message that merely
// starts with a plus.
function chatQuickReactionFor(text) {
  var s = String(text || '').trim();
  if (s.charAt(0) !== '+' || s.length < 2) return null;
  var rest = s.slice(1).trim();
  if (!rest) return null;
  if (isChatEmoji(rest)) return rest;
  var code = /^:?([a-z0-9_+-]{1,64}):?$/i.exec(rest);
  if (!code) return null;
  var hit = emojiForShortcode(code[1]);
  return hit || null;
}

// The composer is one line until it needs more. `overflow-y` is toggled rather
// than left on `auto`: a one-row textarea whose scrollHeight includes its own
// padding reports itself overflowing by a pixel or two, and every engine then
// paints a permanent scrollbar down an empty box.
function autoGrowChatInput(input) {
  input.style.height = 'auto';
  var wanted = input.scrollHeight;
  // A phone on its side is ~390px tall and the transcript is the only thing in
  // the drawer that can give, so four lines of draft would be the conversation
  // gone. The ceiling is the smaller of the fixed one and a share of the window
  // — and it is enforced HERE rather than in CSS, because the same number is
  // what decides whether the box scrolls.
  var ceiling = Math.max(48, Math.min(CHAT_INPUT_MAX_HEIGHT, Math.round(window.innerHeight * 0.22)));
  input.style.height = Math.min(wanted, ceiling) + 'px';
  input.style.overflowY = wanted > ceiling ? 'auto' : 'hidden';
}

// --- Chat: the long press on a message ---------------------------------------
//
// A phone has no hover, so the reply and react buttons on every row were simply
// always there — and in a conversation of any length that is a column of chrome
// running down the side of the words. They move behind the gesture a phone
// already means "tell me about this one": a long press.
//
// The same sheet answers the other question a touch screen cannot: a reaction
// chip's `title` lists who reacted, and a title is a hover. Long-pressing the
// chip prints that list instead.

const CHAT_LONG_PRESS_MS   = 450;
const CHAT_LONG_PRESS_SLOP = 10;   // px of travel that makes it a scroll, not a press

var _chatPress = null;
var _chatPressFired = false;   // swallow the click the press leaves behind

function chatLongPressAvailable() {
  // The gesture is what REPLACES the hover strip, so it is offered exactly
  // where that strip is not: a pointer that cannot hover.
  return typeof window.matchMedia === 'function' && window.matchMedia('(hover: none)').matches;
}

function _chatPressDown(e) {
  if (!chatLongPressAvailable()) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  var chip = e.target.closest('.chat-reaction');
  var row  = e.target.closest('.chat-msg');
  if (!chip && !row) return;
  if (row && row.classList.contains('chat-msg-pending')) return;
  _cancelChatPress();
  _chatPress = {
    pointerId: e.pointerId,
    x: e.clientX,
    y: e.clientY,
    chip: chip || null,
    msgId: chip ? chip.dataset.msgId : row.dataset.msgId,
    emoji: chip ? chip.dataset.emoji : null,
    timer: setTimeout(function() {
      var p = _chatPress;
      _chatPress = null;
      if (!p) return;
      // The click this press leaves behind is swallowed below. It may never
      // arrive — the finger comes up on the sheet that just opened over the
      // row, so the click lands on a common ancestor the list never sees — so
      // the flag also expires on its own rather than eating the next real tap.
      _chatPressFired = true;
      setTimeout(function() { _chatPressFired = false; }, 700);
      if (p.emoji) openChatReactionMenu(p.msgId, p.emoji);
      else openChatMessageMenu(p.msgId);
    }, CHAT_LONG_PRESS_MS)
  };
}

function _chatPressMove(e) {
  var p = _chatPress;
  if (!p || (e.pointerId !== undefined && e.pointerId !== p.pointerId)) return;
  if (Math.abs(e.clientX - p.x) <= CHAT_LONG_PRESS_SLOP &&
      Math.abs(e.clientY - p.y) <= CHAT_LONG_PRESS_SLOP) return;
  _cancelChatPress();   // the finger is scrolling the transcript
}

function _cancelChatPress() {
  if (!_chatPress) return;
  clearTimeout(_chatPress.timer);
  _chatPress = null;
}

function chatMessageMenuOpen() {
  var el = document.getElementById('chat-msg-menu');
  return !!el && !el.classList.contains('hidden');
}

function closeChatMessageMenu() {
  var el = document.getElementById('chat-msg-menu');
  if (!el) return;
  el.classList.add('hidden');
  var body = document.getElementById('chat-msg-menu-body');
  if (body) body.innerHTML = '';
}

function _openChatMenu(title) {
  var el = document.getElementById('chat-msg-menu');
  var head = document.getElementById('chat-msg-menu-title');
  var body = document.getElementById('chat-msg-menu-body');
  if (!el || !body) return null;
  closeEmojiPicker();
  if (head) head.textContent = title;
  body.innerHTML = '';
  el.classList.remove('hidden');
  return body;
}

// The row's own actions, in the order a phone reaches for them.
function openChatMessageMenu(msgId) {
  var m = chatMessageById(msgId);
  if (!m) return;
  var body = _openChatMenu(chatAuthorName(m.peerId) + ' · ' + chatQuoteText(m));
  if (!body) return;
  var add = function(label, icon, run) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'chat-msg-menu-action';
    var glyph = document.createElement('span');
    glyph.className = 'chat-msg-menu-icon';
    glyph.innerHTML = icon;          // static, author-written markup
    var text = document.createElement('span');
    text.textContent = label;
    b.appendChild(glyph);
    b.appendChild(text);
    b.addEventListener('click', function() { closeChatMessageMenu(); run(); });
    body.appendChild(b);
  };
  add('Reply', ICON_REPLY, function() { setChatReplyTo(m.id); });
  add('React', ICON_ADD_REACTION, function() { openEmojiPicker({ mode: 'react', msgId: m.id }); });
  if (chatMessageEditable(m)) add('Edit', ICON_EDIT_MESSAGE, function() { setChatEditing(m.id); });
  // The transcript is the one thing in this app worth copying, and taking the
  // long press for a menu takes the selection gesture that used to do it. So
  // the sheet hands it back — one message rather than a dragged range, which is
  // what a finger was picking out anyway.
  add('Copy text', ICON_COPY_MESSAGE, function() { copyTextToClipboard(m.text, tr('js.message_copied', 'Message copied!')); });
}

// Who reacted, which on a desktop is the chip's tooltip and on a phone was
// nothing at all.
function openChatReactionMenu(msgId, emoji) {
  var m = chatMessageById(msgId);
  var peers = m && m.reactions.get(emoji);
  if (!peers || !peers.size) return;
  var body = _openChatMenu(emoji + ' · ' + peers.size + (peers.size === 1 ? ' reaction' : ' reactions'));
  if (!body) return;
  var list = document.createElement('ul');
  list.className = 'chat-react-who';
  Array.from(peers).forEach(function(peerId) {
    var li = document.createElement('li');
    li.className = 'chat-react-who-item';
    li.textContent = chatAuthorName(peerId);
    var color = chatAuthorColor(peerId);
    if (color) li.style.color = color;
    if (peer && peerId === peer.id) li.classList.add('chat-react-who-me');
    list.appendChild(li);
  });
  body.appendChild(list);
}

// --- Chat: the emoji picker --------------------------------------------------
//
// One picker for both jobs — inserting into the composer, and reacting to a
// message — because they differ only in what happens to the emoji you pick. It
// docks above the composer instead of anchoring to whatever opened it: the
// drawer is 280–720px wide, and there is nowhere for a floating popover to land
// that is not on top of the thing you are reacting to.

var _emojiCatalog = null;
var _emojiTarget  = null;   // { mode:'compose' } | { mode:'react', msgId }
var _emojiGroup   = 'recent';

// Parsed once, from the vendored dataset. Each group's `data` is one string of
// "<emoji> <name>" lines, so this is a split, not a JSON parse.
function emojiCatalog() {
  if (_emojiCatalog) return _emojiCatalog;
  var groups = (typeof window !== 'undefined' && window.EMOJI_GROUPS) || [];
  _emojiCatalog = groups.map(function(g) {
    return {
      name: g.name,
      icon: g.icon,
      items: String(g.data || '').split('\n').filter(Boolean).map(function(line) {
        var sp = line.indexOf(' ');
        var name = line.slice(sp + 1);
        // [emoji, display name, folded name] — folded once here rather than on
        // every keystroke of a search over nineteen hundred entries.
        return [line.slice(0, sp), name, name.toLowerCase()];
      })
    };
  });
  return _emojiCatalog;
}

function emojiNameOf(ch) {
  var found = '';
  emojiCatalog().some(function(g) {
    return g.items.some(function(it) {
      if (it[0] !== ch) return false;
      found = it[1];
      return true;
    });
  });
  return found;
}

// Recents are what makes a 1900-emoji grid usable, so they are seeded with the
// reaction row rather than starting empty.
function readRecentEmoji() {
  var stored = [];
  try {
    var raw = localStorage.getItem(EMOJI_RECENT_KEY);
    if (raw) stored = JSON.parse(raw);
  } catch (_) {}
  if (!Array.isArray(stored)) stored = [];
  var out = stored.filter(isChatEmoji);
  CHAT_REACTIONS.forEach(function(ch) {
    if (out.length < EMOJI_RECENT_MAX && out.indexOf(ch) === -1) out.push(ch);
  });
  return out.slice(0, EMOJI_RECENT_MAX);
}

function noteRecentEmoji(ch) {
  if (!isChatEmoji(ch)) return;
  var list = readRecentEmoji().filter(function(x) { return x !== ch; });
  list.unshift(ch);
  try { localStorage.setItem(EMOJI_RECENT_KEY, JSON.stringify(list.slice(0, EMOJI_RECENT_MAX))); } catch (_) {}
}

function emojiPickerOpen() {
  var el = chatEl('emoji-picker');
  return !!el && !el.classList.contains('hidden');
}

function openEmojiPicker(target) {
  var el = chatEl('emoji-picker');
  if (!el) return;
  // The picker floats over the composer; the shortcode menu docks above it.
  // Two ways to pick an emoji, on top of each other, is one too many.
  closeChatSuggest();
  _emojiTarget = target;
  el.classList.remove('hidden');
  el.dataset.mode = target.mode;
  var search = chatEl('emoji-search');
  if (search) { search.value = ''; }
  renderEmojiTabs();
  renderEmojiGrid('');
  var btn = chatEl('btn-emoji');
  if (btn) btn.setAttribute('aria-expanded', String(target.mode === 'compose'));
  if (search) setTimeout(function() { try { search.focus(); } catch (_) {} }, 40);
}

function closeEmojiPicker() {
  var el = chatEl('emoji-picker');
  if (!el || el.classList.contains('hidden')) return;
  el.classList.add('hidden');
  _emojiTarget = null;
  var btn = chatEl('btn-emoji');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function renderEmojiTabs() {
  var tabs = chatEl('emoji-tabs');
  if (!tabs) return;
  tabs.innerHTML = '';
  var entries = [{ key: 'recent', icon: '\u{1F553}', name: 'Recent' }].concat(
    emojiCatalog().map(function(g, i) { return { key: String(i), icon: g.icon, name: g.name }; })
  );
  entries.forEach(function(entry) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'emoji-tab' + (entry.key === _emojiGroup ? ' emoji-tab-active' : '');
    b.dataset.group = entry.key;
    b.textContent = entry.icon;
    b.title = entry.name;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(entry.key === _emojiGroup));
    b.setAttribute('aria-label', entry.name);
    tabs.appendChild(b);
  });
}

// A search spans every group; without one only the selected group is built, so
// the grid is a few hundred buttons rather than nineteen hundred.
function emojiMatches(query) {
  var q = String(query || '').trim().toLowerCase();
  if (!q) {
    if (_emojiGroup === 'recent') {
      return readRecentEmoji().map(function(ch) { return [ch, emojiNameOf(ch) || '', '']; });
    }
    var group = emojiCatalog()[Number(_emojiGroup)];
    return group ? group.items : [];
  }
  var out = [];
  emojiCatalog().some(function(g) {
    return g.items.some(function(it) {
      if (it[2].indexOf(q) !== -1 || it[0] === q) out.push(it);
      return out.length >= EMOJI_SEARCH_MAX;
    });
  });
  return out;
}

function renderEmojiGrid(query) {
  var grid = chatEl('emoji-grid');
  if (!grid) return;
  var items = emojiMatches(query);
  grid.innerHTML = '';
  if (!items.length) {
    var none = document.createElement('p');
    none.className = 'emoji-none';
    none.textContent = tr('js.no_emoji_match_that', 'No emoji match that.');
    grid.appendChild(none);
    return;
  }
  var frag = document.createDocumentFragment();
  items.forEach(function(it) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'emoji-cell';
    b.dataset.emoji = it[0];
    b.textContent = it[0];
    b.title = it[1];
    b.setAttribute('aria-label', it[1]);
    frag.appendChild(b);
  });
  grid.appendChild(frag);
  grid.scrollTop = 0;
}

function chooseEmoji(ch) {
  if (!isChatEmoji(ch) || !_emojiTarget) return;
  noteRecentEmoji(ch);
  if (_emojiTarget.mode === 'react') {
    sendChatReaction(_emojiTarget.msgId, ch);
    closeEmojiPicker();
    return;
  }
  insertIntoComposer(ch);
  closeEmojiPicker();
}

// Insert at the caret, not at the end: an emoji picked mid-sentence belongs
// where the sentence was.
function insertIntoComposer(text) {
  var input = chatEl('chat-input');
  if (!input) return;
  var start = input.selectionStart;
  var end = input.selectionEnd;
  if (typeof start !== 'number' || typeof end !== 'number') {
    input.value += text;
  } else {
    input.value = input.value.slice(0, start) + text + input.value.slice(end);
    var caret = start + text.length;
    try { input.setSelectionRange(caret, caret); } catch (_) {}
  }
  autoGrowChatInput(input);
  try { input.focus(); } catch (_) {}
  sendChatTyping(true);
}

// --- Chat: typing a shortcode, typing a name ---------------------------------
//
// Two menus, one mechanism: what is being typed just before the caret decides
// which list to offer, and accepting one rewrites exactly that stretch of text.
// `:` offers emoji by name, `@` offers the people in the room.
//
// The list is built off the SAME catalog the picker uses, so there is no second
// emoji dataset to keep in step — a shortcode is just the emoji's own name with
// its spaces folded to underscores.

var _emojiShortcodes = null;

function emojiShortcodeIndex() {
  if (_emojiShortcodes) return _emojiShortcodes;
  var out = [];
  var seen = new Set();
  emojiCatalog().forEach(function(g) {
    g.items.forEach(function(it) {
      var code = it[2].replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      // Two emoji can fold to one shortcode (skin tones, gendered pairs). The
      // first through wins, which is catalog order — the order the picker shows
      // them in, so the menu agrees with the grid.
      if (!code || seen.has(code)) return;
      seen.add(code);
      out.push([it[0], code, it[1]]);
    });
  });
  _emojiShortcodes = out;
  return out;
}

function foldEmojiShortcode(raw) {
  return String(raw || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

// Exact name first, then the shortest thing it is the start of: `:tada` should
// find 🎉 without anyone having typed `party_popper`.
function emojiForShortcode(code) {
  var want = foldEmojiShortcode(code);
  if (!want) return null;
  var idx = emojiShortcodeIndex();
  var i;
  for (i = 0; i < idx.length; i++) { if (idx[i][1] === want) return idx[i][0]; }
  var best = null;
  for (i = 0; i < idx.length; i++) {
    if (idx[i][1].indexOf(want) !== 0) continue;
    if (!best || idx[i][1].length < best[1].length) best = idx[i];
  }
  return best ? best[0] : null;
}

function emojiShortcodeMatches(query, max) {
  var want = foldEmojiShortcode(query);
  if (!want) return [];
  var starts = [];
  var contains = [];
  var idx = emojiShortcodeIndex();
  for (var i = 0; i < idx.length; i++) {
    var at = idx[i][1].indexOf(want);
    if (at === 0) starts.push(idx[i]);
    else if (at > 0 && contains.length < max) contains.push(idx[i]);
    if (starts.length >= max) break;
  }
  // Shortest first among the prefix hits: `:smi` should offer "smile" before
  // "smiling face with hearts".
  starts.sort(function(a, b) { return a[1].length - b[1].length; });
  return starts.concat(contains).slice(0, max);
}

// { kind, from, to, items, index } — `from`/`to` are the stretch of the
// composer the accepted item replaces.
var _chatSuggest = null;

function chatSuggestOpen() { return !!_chatSuggest; }

// What is being typed immediately before the caret, if it is a trigger. Both
// triggers must start a word: an address has an '@' in the middle of one and a
// time of day has a ':'.
function chatSuggestQueryAt(value, caret) {
  var head = value.slice(0, caret);
  var emoji = /(^|\s)(:)([a-z0-9_+-]*)$/i.exec(head);
  if (emoji) {
    return { kind: 'emoji', from: caret - (emoji[3].length + 1), to: caret, query: emoji[3] };
  }
  var mention = /(^|\s)@([^\s@]{0,40})$/.exec(head);
  if (mention) {
    return { kind: 'mention', from: caret - (mention[2].length + 1), to: caret, query: mention[2] };
  }
  return null;
}

function chatSuggestItemsFor(hit) {
  if (hit.kind === 'emoji') {
    // A colon on its own is a colon. Two characters is where a menu stops being
    // in the way and starts being an answer.
    if (hit.query.length < EMOJI_SHORTCODE_MIN) return [];
    return emojiShortcodeMatches(hit.query, EMOJI_SHORTCODE_SUGGEST_MAX).map(function(it) {
      return { icon: it[0], label: ':' + it[1] + ':', hint: it[2], insert: it[0] };
    });
  }
  var q = hit.query.toLowerCase();
  return chatMentionNames()
    .filter(function(n) { return !n.self && (!q || n.name.toLowerCase().indexOf(q) !== -1); })
    // Back to roster order: chatMentionNames() sorts longest-first for matching,
    // which is not an order anybody reads a list of people in.
    .sort(function(a, b) { return a.name.localeCompare(b.name); })
    .slice(0, CHAT_MENTION_SUGGEST_MAX)
    .map(function(n) {
      return { icon: '@', label: n.name, hint: '', insert: '@' + n.name };
    });
}

function updateChatSuggest() {
  var input = chatEl('chat-input');
  if (!input) return;
  var caret = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length;
  // Only with the caret at one end of the selection: a menu that rewrites a
  // range the user has highlighted would eat the highlight.
  if (input.selectionEnd !== caret) { closeChatSuggest(); return; }
  var hit = chatSuggestQueryAt(input.value, caret);
  if (!hit) { closeChatSuggest(); return; }
  var items = chatSuggestItemsFor(hit);
  if (!items.length) { closeChatSuggest(); return; }
  _chatSuggest = { kind: hit.kind, from: hit.from, to: hit.to, items: items, index: 0 };
  renderChatSuggest();
}

function closeChatSuggest() {
  _chatSuggest = null;
  var el = chatEl('chat-suggest');
  if (el) { el.classList.add('hidden'); el.innerHTML = ''; }
  var input = chatEl('chat-input');
  if (input) {
    input.removeAttribute('aria-activedescendant');
    input.setAttribute('aria-expanded', 'false');
  }
}

function renderChatSuggest() {
  var el = chatEl('chat-suggest');
  if (!el || !_chatSuggest) return;
  el.innerHTML = '';
  el.dataset.kind = _chatSuggest.kind;
  _chatSuggest.items.forEach(function(item, i) {
    var b = document.createElement('button');
    b.type = 'button';
    b.id = 'chat-suggest-' + i;
    b.className = 'chat-suggest-item' + (i === _chatSuggest.index ? ' chat-suggest-active' : '');
    b.dataset.index = String(i);
    b.setAttribute('role', 'option');
    b.setAttribute('aria-selected', String(i === _chatSuggest.index));
    var icon = document.createElement('span');
    icon.className = 'chat-suggest-icon';
    icon.textContent = item.icon;
    var label = document.createElement('span');
    label.className = 'chat-suggest-label';
    label.textContent = item.label;
    b.appendChild(icon);
    b.appendChild(label);
    if (item.hint) {
      var hint = document.createElement('span');
      hint.className = 'chat-suggest-hint';
      hint.textContent = item.hint;
      b.appendChild(hint);
    }
    el.appendChild(b);
  });
  el.classList.remove('hidden');
  var input = chatEl('chat-input');
  if (input) {
    input.setAttribute('aria-activedescendant', 'chat-suggest-' + _chatSuggest.index);
    input.setAttribute('aria-expanded', 'true');
  }
  var active = el.children[_chatSuggest.index];
  if (active && active.scrollIntoView) { try { active.scrollIntoView({ block: 'nearest' }); } catch (_) {} }
}

function moveChatSuggest(delta) {
  if (!_chatSuggest) return;
  var n = _chatSuggest.items.length;
  _chatSuggest.index = ((_chatSuggest.index + delta) % n + n) % n;
  renderChatSuggest();
}

function acceptChatSuggest(index) {
  var input = chatEl('chat-input');
  if (!_chatSuggest || !input) return false;
  var item = _chatSuggest.items[typeof index === 'number' ? index : _chatSuggest.index];
  if (!item) return false;
  var text = item.insert + ' ';
  input.value = input.value.slice(0, _chatSuggest.from) + text + input.value.slice(_chatSuggest.to);
  var caret = _chatSuggest.from + text.length;
  try { input.setSelectionRange(caret, caret); } catch (_) {}
  if (_chatSuggest.kind === 'emoji') noteRecentEmoji(item.insert);
  closeChatSuggest();
  autoGrowChatInput(input);
  try { input.focus(); } catch (_) {}
  sendChatTyping(true);
  return true;
}

// --- Chat: the drawer's own width --------------------------------------------
//
// The separator is the panel's left edge. Width is a CSS variable so the drag
// costs one custom-property write per frame rather than a re-layout of the
// room behind it, and it is only persisted on release.

var _chatResizeDrag = null;

function readChatWidth() {
  return clampChatWidth(storedChatWidth());
}

// The stored width clamped to its OWN bounds only — never to the window, the
// way clampChatWidth() also does. The desktop app sizes its window to fit the
// drawer, and a width clamped to the narrow window it has *before* growing
// would reserve a strip narrower than the drawer that lands in it.
function storedChatWidth() {
  var stored = parseInt(localStorage.getItem(CHAT_WIDTH_KEY), 10);
  if (isNaN(stored)) stored = CHAT_WIDTH_DEFAULT;
  return Math.max(CHAT_WIDTH_MIN, Math.min(CHAT_WIDTH_MAX, Math.round(stored)));
}

function clampChatWidth(px) {
  var max = Math.min(CHAT_WIDTH_MAX, Math.max(CHAT_WIDTH_MIN, Math.round(window.innerWidth * 0.9)));
  return Math.max(CHAT_WIDTH_MIN, Math.min(max, Math.round(px)));
}

function applyChatWidth(px) {
  document.documentElement.style.setProperty('--chat-width', clampChatWidth(px) + 'px');
  // A narrower drawer hands space back to the bubbles, a wider one takes it —
  // both are the clip chatPeekViewport() reads.
  layoutChatPeeks();
}

function saveChatWidth(px) {
  try { localStorage.setItem(CHAT_WIDTH_KEY, String(clampChatWidth(px))); } catch (_) {}
}

function _chatResizePointerDown(e) {
  if (_chatResizeDrag || (e.button !== undefined && e.button !== 0)) return;
  var panel = chatEl('room-chat-panel');
  if (!panel) return;
  _chatResizeDrag = { pointerId: e.pointerId, width: panel.getBoundingClientRect().width };
  // On the window: the pointer routinely leaves a 6px grip mid-drag, and a lost
  // pointerup would strand the drawer at whatever width the cursor was over.
  window.addEventListener('pointermove', _onChatResizePointerMove);
  window.addEventListener('pointerup', _onChatResizePointerUp);
  window.addEventListener('pointercancel', _onChatResizePointerUp);
  document.body.classList.add('chat-resizing');
  e.preventDefault();
}

function _onChatResizePointerMove(e) {
  var d = _chatResizeDrag;
  if (!d || (e.pointerId !== undefined && e.pointerId !== d.pointerId)) return;
  d.width = window.innerWidth - e.clientX;
  applyChatWidth(d.width);
}

function _onChatResizePointerUp(e) {
  var d = _chatResizeDrag;
  if (!d || (e && e.pointerId !== undefined && e.pointerId !== d.pointerId)) return;
  window.removeEventListener('pointermove', _onChatResizePointerMove);
  window.removeEventListener('pointerup', _onChatResizePointerUp);
  window.removeEventListener('pointercancel', _onChatResizePointerUp);
  _chatResizeDrag = null;
  document.body.classList.remove('chat-resizing');
  saveChatWidth(d.width);
  // On the Mac the window follows the separator — but only on release. Resizing
  // it mid-drag would move the very edge the width is measured from
  // (`innerWidth - clientX`), and the drawer would chase its own growth.
  applyDesktopChatGrowth();
  applyChatDock();
}

function nudgeChatWidth(delta) {
  var panel = chatEl('room-chat-panel');
  var width = clampChatWidth((panel ? panel.getBoundingClientRect().width : readChatWidth()) + delta);
  applyChatWidth(width);
  saveChatWidth(width);
  applyDesktopChatGrowth();
  applyChatDock();
}

// --- The desktop window's own shape (Tauri) ----------------------------------
//
// On the Mac the window IS part of the layout. The app ships as a narrow voice
// column — the right shape for a push-to-talk room, and the wrong shape for
// anything that has to sit beside it — so the two configurations that need more
// room take it from the window rather than from the room:
//
//   chat open   → the window grows by the drawer's width, so the conversation
//                 lands beside the room, not over it (`body.chat-side`, see
//                 chatBesideRoom()). It is a DELTA on the window as it is now —
//                 never a size recomputed from scratch, which threw away every
//                 size the user had given it — and only for the pinned chat:
//                 see applyDesktopChatGrowth().
//   stage live  → the window takes the landscape shape the desktop web app uses
//                 (tiles left, roster and PTT railed right), which is what
//                 videoStageMode() reports as soon as the width crosses its
//                 861px breakpoint — the CSS is shared, not re-implemented.
//
// Both are reversible: the size the window had as a plain voice column is
// remembered and handed back the moment the reason for the extra space goes
// away. A resize the USER made becomes the new voice size (see
// noteDesktopWindowResize), so growing for the chat never undoes their sizing.
//
// Everything here is a no-op off Tauri, and every Tauri call is best-effort: a
// missing window permission must cost a window that did not resize, never a
// room that did not open.

const DESKTOP_MIN_WIDTH    = 280;    // tauri.conf.json's own minWidth
const DESKTOP_VOICE_WIDTH  = 350;    // …and its starting width
// Wide enough for the desktop stage (VIDEO_STAGE_MIN_WIDTH) and for the chat to
// dock beside it (CHAT_DOCK_MIN_WIDTH). A video window that could not take the
// chat as a column would open the drawer back over the tiles it just made room
// for — so the smaller breakpoint is not enough here.
const DESKTOP_VIDEO_WIDTH  = 1180;
const DESKTOP_VIDEO_HEIGHT = 760;

var _desktopVoiceSize   = null;   // {width,height} of the plain column: no chat, no stage
var _desktopAppliedSize = null;   // the last size WE set, to tell ours from theirs
// Full screen (green button, View → Toggle Full Screen, ⌃⌘F) is the user's
// choice of shape, and the screen's: while it lasts the window is never resized
// and no size it takes is remembered as the voice column. On the way out macOS
// puts back the frame the window had going in, and once that has landed
// (DESKTOP_FULLSCREEN_SETTLE_MS) the shape is re-applied, since the chat or the
// stage may have come or gone meanwhile.
//
// A window macOS has PLACED is the same kind of choice: Window → Fill, Zoom,
// Move & Resize (halves, quarters), a drag onto a screen edge, the green
// button's tile menu. Growing it for the chat would pull it out of its tile, so
// while it sits there the shape stands down too. There is no event for a tile,
// so it is read from the frame (desktopFramePlaced): which edges of the screen's
// work area it touches, and whether it is a half or a quarter of it.
var _desktopFullscreen  = false;
var _desktopPlaced      = false;
var _desktopSettleUntil = 0;
const DESKTOP_FULLSCREEN_SETTLE_MS = 800;
// How far from an edge (logical px) still counts as on it: Sequoia's "Tiled
// windows have margins" insets every tile a little.
const DESKTOP_TILE_SLACK = 24;

function desktopShapeStandsDown() {
  return _desktopFullscreen || _desktopPlaced;
}

function desktopWindowShapeActive() {
  return IS_TAURI_DESKTOP && !IS_TINY_EMBED;
}

// The Tauri window handle, or null wherever the bridge is absent or older than
// the v2 API (the E2E fakes install only the namespaces they exercise).
function tauriWindowHandle() {
  try {
    var api = window.__TAURI__ && window.__TAURI__.window;
    return (api && typeof api.getCurrentWindow === 'function') ? api.getCurrentWindow() : null;
  } catch (_) { return null; }
}

// The webview fills the window's inner box, and `setSize` sets that same inner
// box in logical pixels — so the window's current size is readable as plain CSS
// pixels, with no scale factor and no extra permission.
function currentDesktopSize() {
  return { width: window.innerWidth, height: window.innerHeight };
}

function desktopScreenLimits() {
  var w = (window.screen && window.screen.availWidth)  || window.innerWidth;
  var h = (window.screen && window.screen.availHeight) || window.innerHeight;
  return { width: Math.max(DESKTOP_MIN_WIDTH, w), height: Math.max(240, h) };
}

// What the window should be, given what the room is currently showing. Pure
// apart from reading the body classes and the stored chat width, so the sizing
// rules can be tested without a window to resize.
function desktopWindowTarget() {
  var voice = _desktopVoiceSize || { width: DESKTOP_VOICE_WIDTH, height: window.innerHeight };
  var target = { width: voice.width, height: voice.height };
  if (inRoom && document.body.classList.contains('video-stage')) {
    target.width  = DESKTOP_VIDEO_WIDTH;
    // Height is only ever raised: a taller window the user chose is theirs.
    target.height = Math.max(voice.height, DESKTOP_VIDEO_HEIGHT);
  }
  // Whatever the open chat added to the window stays added across a change of
  // stage (applyDesktopChatGrowth() recorded it).
  if (inRoom && _desktopChatGrowth) target.width += _desktopChatGrowth.width;
  var limit = desktopScreenLimits();
  return {
    width:  Math.max(DESKTOP_MIN_WIDTH, Math.min(target.width,  limit.width)),
    height: Math.max(240,               Math.min(target.height, limit.height)),
  };
}

// What the shape depends on, besides the voice column: whether the stage is up,
// whether the chat is open, and how wide. The window is resized only when THIS
// changes — never because a layout pass ran. updateVideoStage() calls in here
// on every resize (scheduleStageRelayout), so a shape re-asserted on each call
// threw back every size the user or macOS gave the window: a manual resize, a
// double-click on the title bar (Zoom / Fill), a tile — each snapped back on the
// next frame, before the resize could even be read as theirs.
var _desktopShapeKey = null;
// The chat is not part of it: opening and closing it is a delta of its own
// (applyDesktopChatGrowth()), applied to whatever frame the window has.
function desktopShapeKey() {
  var stage = inRoom && document.body.classList.contains('video-stage');
  return stage ? 'stage' : 'voice';
}

// Idempotent: safe to call from anywhere the room's configuration changes.
// `force` re-applies an unchanged configuration — on the way out of full screen
// or a tile, where the frame macOS hands back may not be the room's shape.
function applyDesktopWindowShape(opts) {
  if (!desktopWindowShapeActive() || desktopShapeStandsDown()) return;
  var key = desktopShapeKey();
  if (key === _desktopShapeKey && !(opts && opts.force)) return;
  _desktopShapeKey = key;
  var win = tauriWindowHandle();
  var dpi = window.__TAURI__ && window.__TAURI__.dpi;
  if (!win || typeof win.setSize !== 'function' || !dpi || !dpi.LogicalSize) return;
  var target = desktopWindowTarget();
  var now = currentDesktopSize();
  if (Math.abs(now.width - target.width) < 2 && Math.abs(now.height - target.height) < 2) return;
  _desktopAppliedSize = target;
  try {
    var done = win.setSize(new dpi.LogicalSize(target.width, target.height));
    if (done && done.then) {
      done.then(keepDesktopWindowOnScreen, function(e) {
        console.warn('[window] resize refused:', e && e.message ? e.message : e);
      });
    }
  } catch (e) {
    console.warn('[window] resize failed:', e && e.message ? e.message : e);
  }
}

// Growing to the right can walk the window off the screen it is on. Pulling it
// back is best-effort on purpose: it needs three more window permissions than
// the resize itself, and a refusal must cost nothing worse than a window that
// hangs over the edge until the user drags it.
function keepDesktopWindowOnScreen() {
  var win = tauriWindowHandle();
  var dpi = window.__TAURI__ && window.__TAURI__.dpi;
  if (!win || !dpi || !dpi.LogicalPosition || typeof win.outerPosition !== 'function') return;
  Promise.all([win.scaleFactor(), win.outerPosition()]).then(function(both) {
    var pos = both[1].toLogical(both[0]);
    var limit = desktopScreenLimits();
    var overhang = (pos.x + window.innerWidth) - limit.width;
    if (overhang <= 0) return;
    return win.setPosition(new dpi.LogicalPosition(Math.max(0, pos.x - overhang), pos.y));
  }).catch(function() { /* no permission, or no monitor to speak of */ });
}

// The user's own resizing is authoritative. Whatever the window is while the
// room is plain — minus the drawer, while the chat is open — becomes the size
// the chat and the stage grow FROM, and the size they hand back. The landscape
// shape is ours rather than theirs, so a resize made under a live stage is left
// alone: it would otherwise record 1180px as "the voice column".
function noteDesktopWindowResize() {
  if (!desktopWindowShapeActive()) return;
  // Our own setSize echoes back as a resize: it says nothing about full screen
  // or a tile — the frame we asked for can touch the screen's edges (clamped to
  // it, nudged back onto it) without macOS having placed anything.
  if (desktopSizeIsOurs()) return;
  // Entering and leaving full screen or a tile are resizes too, and the only
  // way to tell them apart is to ask the window. Older bridges (and the E2E
  // fakes) have no isFullscreen: there the resize is read as it always was.
  var win = tauriWindowHandle();
  if (win && typeof win.isFullscreen === 'function') {
    var asked;
    try { asked = Promise.all([win.isFullscreen(), desktopWindowPlaced(win)]); } catch (_) { asked = null; }
    if (asked) {
      asked.then(function(r) { noteDesktopPlacement(!!r[0], !!r[1]); }, recordDesktopVoiceSize);
      return;
    }
  }
  recordDesktopVoiceSize();
}

function desktopSizeIsOurs() {
  var now = currentDesktopSize();
  var mine = _desktopAppliedSize;
  return !!mine && Math.abs(now.width - mine.width) < 2 && Math.abs(now.height - mine.height) < 2;
}

// Whether the window's frame is one macOS gave it: zoomed (Fill, Zoom,
// double-click on the title bar), or a half or a quarter of the work area.
// Resolves false wherever the bridge cannot say.
function desktopWindowPlaced(win) {
  var api = window.__TAURI__ && window.__TAURI__.window;
  var maximized = typeof win.isMaximized === 'function' ? win.isMaximized() : false;
  return Promise.resolve(maximized).then(function(zoomed) {
    if (zoomed) return true;
    if (!api || typeof api.currentMonitor !== 'function' ||
        typeof win.outerPosition !== 'function' || typeof win.outerSize !== 'function') return false;
    return Promise.all([api.currentMonitor(), win.outerPosition(), win.outerSize()]).then(function(r) {
      var mon = r[0];
      if (!mon || !mon.workArea) return false;
      var k = mon.scaleFactor || 1;
      var wa = mon.workArea;
      return desktopFramePlaced(
        { x: r[1].x / k, y: r[1].y / k, width: r[2].width / k, height: r[2].height / k },
        { x: wa.position.x / k, y: wa.position.y / k, width: wa.size.width / k, height: wa.size.height / k });
    });
  }).catch(function() { return false; });
}

// Pure: frame and work area in the same (logical) units. Three edges or more
// is Fill, a half, or a window the user pinned to fill one side — all theirs to
// keep. A quarter touches exactly one corner and is about half the area each
// way.
function desktopFramePlaced(frame, area) {
  var slack = DESKTOP_TILE_SLACK;
  var l = Math.abs(frame.x - area.x) <= slack;
  var r = Math.abs((frame.x + frame.width) - (area.x + area.width)) <= slack;
  var t = Math.abs(frame.y - area.y) <= slack;
  var b = Math.abs((frame.y + frame.height) - (area.y + area.height)) <= slack;
  var edges = (l ? 1 : 0) + (r ? 1 : 0) + (t ? 1 : 0) + (b ? 1 : 0);
  if (edges >= 3) return true;
  if (edges !== 2 || l === r || t === b) return false;
  return Math.abs(frame.width - area.width / 2) <= 2 * slack &&
         Math.abs(frame.height - area.height / 2) <= 2 * slack;
}

function noteDesktopPlacement(fs, placed) {
  var was = desktopShapeStandsDown();
  var wasFullscreen = _desktopFullscreen;
  _desktopFullscreen = fs;
  _desktopPlaced = placed && !fs;
  var now = desktopShapeStandsDown();
  if (now !== was && inRoom) applyChatDock();
  if (now) return;
  if (!was) { recordDesktopVoiceSize(); return; }
  if (wasFullscreen) {
    // macOS animates the frame back: wait for it before reading or resizing.
    _desktopSettleUntil = Date.now() + DESKTOP_FULLSCREEN_SETTLE_MS;
    setTimeout(function() {
      // macOS hands back the frame from before full screen — the room's, with
      // no strip for a chat opened inside the full-screen window since. The
      // shape grows it by the drawer then, as opening it would have.
      if (!_desktopChatGrowth && desktopChatWantsGrowth()) {
        _desktopChatGrowth = { width: storedChatWidth(), shift: 0 };
      }
      applyDesktopWindowShape({ force: true });
      applyChatDock();
    }, DESKTOP_FULLSCREEN_SETTLE_MS);
    return;
  }
  // Out of a tile: the frame it lands in (its size from before the tile, or
  // one the user just dragged) is theirs, and the room's shape grows from it.
  recordDesktopVoiceSize();
  applyDesktopWindowShape({ force: true });
}

function recordDesktopVoiceSize() {
  // A placed window's frame, and the frames of the way out of full screen, are
  // macOS's, not the user's.
  if (desktopShapeStandsDown() || Date.now() < _desktopSettleUntil) return;
  // Our own setSize echoes back as a resize; only a size we did not ask for
  // says anything about what the user wants.
  if (desktopSizeIsOurs()) return;
  var now = currentDesktopSize();
  if (inRoom && document.body.classList.contains('video-stage')) return;
  var width = now.width - ((inRoom && _desktopChatGrowth) ? _desktopChatGrowth.width : 0);
  _desktopVoiceSize = { width: Math.max(DESKTOP_MIN_WIDTH, width), height: now.height };
}

// --- The pinned chat's share of the window (Tauri) ----------------------------
//
// Opening the pinned chat asks the screen for the drawer's width, in this order:
//
//   1. room on the right  → the window grows to the right; it does not move.
//   2. room on the screen → it shifts left by just enough, and grows.
//   3. no room            → nothing changes size: the window is already as wide
//                           as the screen, and the drawer opens inside it
//                           (chatBesideRoom() decides beside vs over).
//
// Only the width changes; height and position are the user's. What was added
// (and how far it moved) is remembered, and closing gives back exactly that —
// so open → close returns the window to the frame it had, wherever that was.
// Overlay and window chats never touch the window.

var _desktopChatGrowth = null;   // { width, shift } — what opening the chat added
const DESKTOP_CHAT_MIN_GROWTH = 40;   // less than this is "already full width"

function desktopChatWantsGrowth() {
  return inRoom && chatPanelOpen() && chatLayoutMode() === 'pinned';
}

// The window's frame and its screen's usable band, synchronously and in CSS
// (= logical) pixels, so the decision lands in the same frame as the class
// change that depends on it.
function desktopWindowFrame() {
  return {
    x: window.screenX || 0,
    y: window.screenY || 0,
    width: window.innerWidth,
    height: window.innerHeight,
  };
}

function desktopWorkArea() {
  var scr = window.screen || {};
  var limit = desktopScreenLimits();
  return { x: scr.availLeft || 0, width: limit.width };
}

// Pure. Where a window `frame` ({x, width}) goes to make `extra` px of room on
// its right inside the screen band `area` ({x, width}); null when it is already
// (nearly) as wide as the screen allows.
function desktopChatPlacement(frame, extra, area) {
  var grown = Math.min(extra, area.width - frame.width);
  if (grown < DESKTOP_CHAT_MIN_GROWTH) return null;
  var right = area.x + area.width;
  var x = Math.max(area.x, Math.min(frame.x, right - (frame.width + grown)));
  return { grown: Math.round(grown), x: Math.round(x), shift: Math.round(frame.x - x) };
}

function applyDesktopChatGrowth() {
  if (!desktopWindowShapeActive()) return;
  var want = desktopChatWantsGrowth();
  var g = _desktopChatGrowth;
  if (!want && !g) return;
  // A window macOS has placed keeps its frame: the drawer opens inside it, and
  // whatever was added before it was placed is part of that frame now.
  if (desktopShapeStandsDown()) {
    if (!want) _desktopChatGrowth = null;
    return;
  }
  var win = tauriWindowHandle();
  var dpi = window.__TAURI__ && window.__TAURI__.dpi;
  if (!win || typeof win.setSize !== 'function' || !dpi || !dpi.LogicalSize) return;
  var frame = desktopWindowFrame();
  // The window as it was before the chat: the base every decision starts from.
  var base = {
    x: frame.x + (g ? g.shift : 0),
    width: Math.max(DESKTOP_MIN_WIDTH, frame.width - (g ? g.width : 0)),
  };
  var place = want ? desktopChatPlacement(base, storedChatWidth(), desktopWorkArea()) : null;
  var next = place ? { width: place.grown, shift: place.shift } : null;
  if ((!next && !g) || (next && g && next.width === g.width && next.shift === g.shift)) return;
  _desktopChatGrowth = next;
  var width = base.width + (next ? next.width : 0);
  var x = next ? place.x : base.x;
  resizeDesktopWindow(win, dpi, width, frame.height, x !== frame.x ? { x: x, y: frame.y } : null);
}

// The height `applyDesktopChatGrowth()` has is `window.innerHeight`, which is the PAGE's viewport —
// not always the window's inner box `setSize` sets: a docked Web Inspector (or
// anything else taking a strip off the bottom of the webview) makes it shorter,
// and handing it back to `setSize` shrank the window by that strip on every chat
// toggle. So the height is re-read from the window itself (`innerSize()`, the
// same box `setSize` writes) and the page's value is only the fallback.
function desktopRealInnerHeight(win, fallback) {
  if (typeof win.innerSize !== 'function' || typeof win.scaleFactor !== 'function') return null;
  try {
    return Promise.all([win.innerSize(), win.scaleFactor()]).then(function(r) {
      var h = r[0] && r[1] ? r[0].height / r[1] : 0;
      return h > 0 ? Math.round(h) : fallback;
    }, function() { return fallback; });
  } catch (_) { return null; }
}

// Growing: move first, so the window never hangs past the screen's edge.
// Shrinking: size first, for the same reason the other way round. Both
// best-effort — a refused move costs a window that did not shift, nothing more.
function resizeDesktopWindow(win, dpi, width, pageHeight, pos) {
  function warn(e) { console.warn('[window] chat resize refused:', e && e.message ? e.message : e); }
  function apply(height) {
    var growing = width > window.innerWidth;
    _desktopAppliedSize = { width: width, height: height };
    function size() {
      return win.setSize(new dpi.LogicalSize(width, height));
    }
    function move() {
      if (!pos || !dpi.LogicalPosition || typeof win.setPosition !== 'function') return null;
      return win.setPosition(new dpi.LogicalPosition(pos.x, pos.y));
    }
    try {
      if (!pos) { Promise.resolve(size()).catch(warn); return; }
      var first = growing ? move() : size();
      Promise.resolve(first).then(function() { return growing ? size() : move(); }).catch(warn);
    } catch (e) { warn(e); }
  }
  var real = desktopRealInnerHeight(win, pageHeight);
  if (real) real.then(apply); else apply(pageHeight);
}

function initDesktopWindowShape() {
  if (!desktopWindowShapeActive()) return;
  _desktopVoiceSize = currentDesktopSize();
  window.addEventListener('resize', noteDesktopWindowResize);
}

function _onChatOutsidePointerDown(e) {
  if (!emojiPickerOpen()) return;
  var picker = chatEl('emoji-picker');
  var t = e.target;
  if (picker && picker.contains(t)) return;
  if (t && t.closest && t.closest('#btn-emoji, .chat-react-open')) return;
  closeEmojiPicker();
}

function initChatUI() {
  var input = chatEl('chat-input');
  var list  = chatEl('chat-messages');
  if (!input || !list || input._voxalChatWired) return;
  input._voxalChatWired = true;

  applyChatWidth(readChatWidth());
  // The other two handles belong to the immersive phone stage and are wired
  // when it appears; the chat's is on screen in every room, so it is wired here
  // — without this the bubble is a button that does nothing on a desktop.
  initStagePanelHandles();

  initCommandPalette();

  var close = chatEl('btn-chat-close');
  if (close) close.addEventListener('click', function() { toggleChatPanel(false, { remember: true }); });
  CHAT_MODES.forEach(function(mode) {
    var b = chatEl('btn-chat-mode-' + mode);
    if (b) b.addEventListener('click', function() { setChatMode(mode); });
  });
  syncChatModeButtons();
  var send = chatEl('btn-chat-send');
  if (send) send.addEventListener('click', submitChatInput);

  input.addEventListener('keydown', function(e) {
    // The suggestion menu gets the arrows, Enter, Tab and Escape first — while
    // it is open those keys are steering it, not the composer.
    if (chatSuggestOpen()) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveChatSuggest(1); return; }
      if (e.key === 'ArrowUp')   { e.preventDefault(); moveChatSuggest(-1); return; }
      if (e.key === 'Enter' || e.key === 'Tab') {
        if (acceptChatSuggest()) { e.preventDefault(); return; }
      }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeChatSuggest(); return; }
    }
    // Enter sends, Shift+Enter is a newline. The composer must never see the
    // push-to-talk key as a talk trigger — see the global handler's guard.
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitChatInput(); return; }
    // Escape drops whichever strip is over the composer — they are mutually
    // exclusive, so there is never a question of which the key meant. An
    // abandoned edit takes its text with it: the box was the message, and
    // leaving it there would look like a draft nobody typed.
    if (e.key === 'Escape' && _chatEditing) {
      e.preventDefault(); e.stopPropagation();
      clearChatEdit({ clearInput: true });
      return;
    }
    if (e.key === 'Escape' && _chatReplyTo) { e.preventDefault(); e.stopPropagation(); clearChatReply(); return; }
    // An empty composer and the up arrow reaches back for the last thing YOU
    // said, while it is still yours to correct — the gesture Slack, Discord and
    // every shell have trained into people. With nothing of your own in the
    // window it falls through to answering the last thing anyone said, which is
    // what the key did before editing existed.
    if (e.key === 'ArrowUp' && !input.value) {
      var mine = lastEditableChatMessage();
      if (mine) { e.preventDefault(); setChatEditing(mine.id); return; }
      var last = lastChatMessage();
      if (last) { e.preventDefault(); setChatReplyTo(last.id); }
    }
  });
  input.addEventListener('input', function() {
    autoGrowChatInput(input);
    updateChatSuggest();
    if (input.value.trim()) sendChatTyping(true); else sendChatTyping(false);
  });
  // A caret moved with the arrows or the mouse changes what is "just before the
  // caret", which is the whole input to the menu.
  input.addEventListener('click', updateChatSuggest);
  input.addEventListener('keyup', function(e) {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') updateChatSuggest();
  });
  input.addEventListener('blur', function() {
    sendChatTyping(false);
    // Late enough for a click on the menu to land first — a mousedown on a
    // suggestion blurs the composer before the click fires.
    setTimeout(closeChatSuggest, 120);
  });
  autoGrowChatInput(input);

  var suggest = chatEl('chat-suggest');
  if (suggest) {
    // mousedown, not click: the composer must not lose the caret before the
    // insertion is made against it.
    suggest.addEventListener('mousedown', function(e) {
      var item = e.target.closest('.chat-suggest-item');
      if (!item) return;
      e.preventDefault();
      acceptChatSuggest(Number(item.dataset.index));
    });
  }

  var replyBar = chatEl('chat-reply-bar');
  if (replyBar) replyBar.addEventListener('click', function(e) {
    if (e.target.closest('.chat-reply-bar-cancel')) clearChatReply();
  });

  var editBar = chatEl('chat-edit-bar');
  if (editBar) editBar.addEventListener('click', function(e) {
    if (e.target.closest('.chat-edit-bar-cancel')) clearChatEdit({ clearInput: true });
  });

  // The long press, on the same delegated list: the rows are replaced on every
  // render, so nothing may be bound to one of them.
  list.addEventListener('pointerdown', _chatPressDown);
  list.addEventListener('pointermove', _chatPressMove, { passive: true });
  list.addEventListener('pointerup', _cancelChatPress);
  list.addEventListener('pointercancel', _cancelChatPress);
  list.addEventListener('scroll', _cancelChatPress, { passive: true });
  // The platform's own long-press menu would land on top of ours.
  list.addEventListener('contextmenu', function(e) {
    if (chatLongPressAvailable() && e.target.closest('.chat-msg')) e.preventDefault();
  });

  var msgMenu = document.getElementById('chat-msg-menu');
  if (msgMenu) {
    // The backdrop IS the element; a tap on the sheet inside it is not a
    // dismissal, exactly as the command palette does it.
    msgMenu.addEventListener('click', function(e) {
      if (e.target === msgMenu) closeChatMessageMenu();
    });
  }

  // Reactions are delegated: the list is re-rendered whole on every change.
  list.addEventListener('click', function(e) {
    // The click a long press leaves behind must not also toggle the reaction it
    // was asking about.
    if (_chatPressFired) { _chatPressFired = false; e.preventDefault(); e.stopPropagation(); return; }
    var chip = e.target.closest('.chat-reaction');
    if (chip) { sendChatReaction(chip.dataset.msgId, chip.dataset.emoji); return; }
    var quote = e.target.closest('.chat-quote');
    if (quote && quote.dataset.jumpTo) { jumpToChatMessage(quote.dataset.jumpTo); return; }
    var answer = e.target.closest('.chat-reply-open');
    if (answer) { setChatReplyTo(answer.dataset.msgId); return; }
    var correct = e.target.closest('.chat-edit-open');
    if (correct) { setChatEditing(correct.dataset.msgId); return; }
    var open = e.target.closest('.chat-react-open');
    if (open) {
      var already = emojiPickerOpen() && _emojiTarget && _emojiTarget.msgId === open.dataset.msgId;
      if (already) closeEmojiPicker();
      else openEmojiPicker({ mode: 'react', msgId: open.dataset.msgId });
    }
  });

  var emojiBtn = chatEl('btn-emoji');
  if (emojiBtn) {
    emojiBtn.addEventListener('click', function() {
      if (emojiPickerOpen() && _emojiTarget && _emojiTarget.mode === 'compose') closeEmojiPicker();
      else openEmojiPicker({ mode: 'compose' });
    });
  }

  var search = chatEl('emoji-search');
  var tabs   = chatEl('emoji-tabs');
  var grid   = chatEl('emoji-grid');
  if (search) {
    search.addEventListener('input', function() { renderEmojiGrid(search.value); });
    search.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') { e.stopPropagation(); closeEmojiPicker(); }
    });
  }
  if (tabs) {
    tabs.addEventListener('click', function(e) {
      var tab = e.target.closest('.emoji-tab');
      if (!tab) return;
      _emojiGroup = tab.dataset.group;
      if (search) search.value = '';
      renderEmojiTabs();
      renderEmojiGrid('');
    });
  }
  if (grid) {
    grid.addEventListener('click', function(e) {
      var cell = e.target.closest('.emoji-cell');
      if (cell) chooseEmoji(cell.dataset.emoji);
    });
  }
  // A click anywhere else dismisses it — but not the click that opened it. The
  // chat's own window registers the same listener on its document.
  document.addEventListener('pointerdown', _onChatOutsidePointerDown);

  var resizer = chatEl('chat-resizer');
  if (resizer) {
    resizer.addEventListener('pointerdown', _chatResizePointerDown);
    resizer.addEventListener('dblclick', function() {
      applyChatWidth(CHAT_WIDTH_DEFAULT);
      saveChatWidth(CHAT_WIDTH_DEFAULT);
    });
    // Keyboard parity: it is a real separator, so it has to be steerable.
    resizer.addEventListener('keydown', function(e) {
      if (e.key === 'ArrowLeft')  { e.preventDefault(); nudgeChatWidth(24); }
      if (e.key === 'ArrowRight') { e.preventDefault(); nudgeChatWidth(-24); }
    });
  }
  // A window that shrank below the stored width must not leave the drawer
  // hanging off the side.
  window.addEventListener('resize', function() {
    applyChatWidth(readChatWidth());
    applyChatDock();
    // A window that grew into desktop territory gets the desktop default.
    applyChatAutoOpen();
  });

  // A peek is a shortcut into the conversation it came from.
  var peek = document.getElementById('chat-peek');
  if (peek) peek.addEventListener('click', function() { toggleChatPanel(true, { remember: true }); });

  renderChat();
  updateChatUnreadBadge();
}

// --- The quick-actions palette ------------------------------------------------
//
// Cmd/Ctrl+K, the convention every tool the user already has open uses for
// exactly this. It exists because the room's controls do not all fit on every
// screen at once: the participants list is behind an edge handle on a phone,
// the chat is a drawer, and the camera row is off the bottom of an immersive
// stage. One key gets to all of them, in one place, with their own shortcuts
// printed beside them so the palette teaches its way out of being needed.
//
// Which actions exist is read off the room's own BUTTONS rather than
// re-derived: a control that is not on screen (video mode off, screen share on
// a phone) is not an action, and asking the button is how that stays true
// without a second copy of the rules.
//
// Direct shortcuts, and why these:
//   ⌘/Ctrl+K      the palette          — Slack, Linear, Notion, Discord
//   ⌘/Ctrl+U      camera               — see below
//   ⌘/Ctrl+⇧+U    screen share         — the same key, one modifier up
//   ⌘/Ctrl+B      chat drawer          — "toggle the side panel" everywhere else
// Everything else stays in the palette on purpose. A single letter cannot be a
// shortcut here (Space is push-to-talk and any letter may be being typed into
// the composer), and the combinations the browser has already taken — ⌘/Ctrl+
// T, W, N, L, D, J, ⇧+J, ⇧+C — are not available to a page whatever it does
// with the event.
//
// The camera used to be ⌘E, Google Meet's own key. It never arrived: on macOS
// ⌘E is the system's "Use Selection for Find", taken above the page in both
// WebKit and Chromium, so the room simply never saw the event. ⌘U is free
// there. Each entry therefore carries a LIST of keys — the first is the one the
// palette prints, the rest still work — so the old binding keeps working for
// anyone who learned it on a platform where it did reach us.
var ROOM_ACCEL_SHORTCUTS = [
  { id: 'palette', keys: ['k'],      shift: false },
  { id: 'camera',  keys: ['u', 'e'], shift: false },
  { id: 'screen',  keys: ['u', 'e'], shift: true  },
  { id: 'chat',    keys: ['b'],      shift: false }
];

function isAppleKeyboard() {
  var s = (navigator.platform || '') + ' ' + (navigator.userAgent || '');
  return /Mac|iPhone|iPad|iPod/i.test(s);
}

// Written the way the platform writes it: a Mac stacks glyphs, everything else
// spells the modifiers out and joins them with '+'.
function shortcutLabelFor(id) {
  var spec = null;
  ROOM_ACCEL_SHORTCUTS.forEach(function(s) { if (s.id === id) spec = s; });
  if (!spec) return '';
  // The first key is the one the shortcut is CALLED; the rest are kept working
  // and left unprinted, so the palette teaches one binding rather than two.
  var key = spec.keys[0].toUpperCase();
  return isAppleKeyboard()
    ? '⌘' + (spec.shift ? '⇧' : '') + key
    : 'Ctrl+' + (spec.shift ? 'Shift+' : '') + key;
}

// A control is offered when it is on screen and usable. `el.offsetParent` is
// not consulted: the palette can be opened over an immersive stage where the
// whole control row is slid away, and those actions are exactly the ones it is
// there to reach.
function roomActionAvailable(id) {
  var el = document.getElementById(id);
  return !!el && !el.classList.contains('hidden') && !el.disabled;
}

function commandPaletteActions() {
  var out = [];
  if (roomActionAvailable('btn-share-camera')) {
    out.push({
      id: 'camera',
      label: localVideoActive ? tr('js.turn_camera_off', 'Turn camera off') : tr('js.turn_camera_on', 'Turn camera on'),
      hint: 'Camera',
      on: localVideoActive,
      keys: shortcutLabelFor('camera'),
      run: function() { if (localVideoActive) stopVideoShare(); else startVideoShare(); }
    });
  }
  if (roomActionAvailable('btn-share-screen')) {
    out.push({
      id: 'screen',
      label: localScreenActive ? tr('js.stop_sharing_your_screen', 'Stop sharing your screen') : tr('ui.share_your_screen', 'Share your screen'),
      hint: 'Screen',
      on: localScreenActive,
      keys: shortcutLabelFor('screen'),
      run: function() { if (localScreenActive) stopScreenShare(); else startScreenShare(); }
    });
  }
  out.push({
    id: 'chat',
    label: chatPanelOpen() ? tr('js.hide_the_chat', 'Hide the chat') : tr('ui.show_the_chat', 'Show the chat'),
    hint: 'Chat',
    on: chatPanelOpen(),
    keys: shortcutLabelFor('chat'),
    run: function() { toggleChatPanel(!chatPanelOpen(), { remember: true }); }
  });
  // Only where the roster is something you have to go and get. Everywhere else
  // it is a column that is already on screen, and "show participants" would be
  // an action that visibly does nothing.
  if (videoStageMode() === 'immersive') {
    out.push({
      id: 'roster',
      label: stagePanelOpen('roster') ? tr('js.hide_the_participants', 'Hide the participants') : tr('js.show_the_participants', 'Show the participants'),
      hint: 'Participants',
      on: stagePanelOpen('roster'),
      run: function() { setStagePanel('roster', !stagePanelOpen('roster')); }
    });
  }
  // The two that already have keys of their own, kept at the bottom as their
  // own group: the palette is where you find out they exist.
  out.push({
    id: 'freehand',
    label: freeHandMode ? tr('js.stop_hands_free', 'Stop hands-free') : tr('js.go_hands_free', 'Go hands-free'),
    hint: 'Audio',
    on: freeHandMode,
    keys: 'Enter',
    group: 'audio',
    run: function() { setFreeHand(!freeHandMode); }
  });
  out.push({
    id: 'talk',
    label: tr('js.hold_to_talk', 'Hold to talk'),
    hint: 'Audio',
    keys: displayShortcut(shortcutStr) || 'Space',
    group: 'audio',
    // Nothing to run: a key you hold cannot be a menu item. It is here so the
    // list of what the keyboard does in a room is complete.
    note: true
  });
  return out;
}

var _paletteItems = [];
var _paletteIndex = 0;

function commandPaletteOpen() {
  var el = document.getElementById('command-palette');
  return !!el && !el.classList.contains('hidden');
}

function openCommandPalette() {
  var el = document.getElementById('command-palette');
  if (!el || !inRoom || IS_TINY_EMBED) return;
  el.classList.remove('hidden');
  var input = document.getElementById('command-palette-input');
  if (input) input.value = '';
  renderCommandPalette('');
  // The focus is the point: while it is here the composer does not have it and
  // push-to-talk is correctly out of the way (shouldIgnorePTTShortcuts). Taken
  // now AND on a timer — now so the very next keystroke lands in the box, on a
  // timer because a panel animating in can steal it back.
  if (input) {
    try { input.focus(); input.select(); } catch (_) {}
    setTimeout(function() { try { input.focus(); input.select(); } catch (_) {} }, 30);
  }
}

function closeCommandPalette() {
  var el = document.getElementById('command-palette');
  if (!el || el.classList.contains('hidden')) return;
  el.classList.add('hidden');
  _paletteItems = [];
  _paletteIndex = 0;
}

function toggleCommandPalette() {
  if (commandPaletteOpen()) closeCommandPalette(); else openCommandPalette();
}

function renderCommandPalette(query) {
  var list = document.getElementById('command-palette-list');
  if (!list) return;
  var q = String(query || '').trim().toLowerCase();
  _paletteItems = commandPaletteActions().filter(function(a) {
    return !q || a.label.toLowerCase().indexOf(q) !== -1 || (a.hint || '').toLowerCase().indexOf(q) !== -1;
  });
  if (_paletteIndex >= _paletteItems.length) _paletteIndex = 0;
  // Never park the highlight on the row that cannot be run.
  if (_paletteItems[_paletteIndex] && _paletteItems[_paletteIndex].note) _paletteIndex = firstRunnablePaletteIndex();
  list.innerHTML = '';
  if (!_paletteItems.length) {
    var none = document.createElement('p');
    none.className = 'command-palette-none';
    none.textContent = tr('js.nothing_matches_that', 'Nothing matches that.');
    list.appendChild(none);
    return;
  }
  var lastGroup = null;
  _paletteItems.forEach(function(action, i) {
    if ((action.group || '') !== lastGroup && i > 0) {
      var rule = document.createElement('div');
      rule.className = 'command-palette-rule';
      list.appendChild(rule);
    }
    lastGroup = action.group || '';
    var row = document.createElement('button');
    row.type = 'button';
    row.className = 'command-palette-item'
      + (i === _paletteIndex ? ' command-palette-active' : '')
      + (action.on ? ' command-palette-on' : '')
      + (action.note ? ' command-palette-note' : '');
    row.dataset.index = String(i);
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(i === _paletteIndex));
    if (action.note) row.tabIndex = -1;
    var label = document.createElement('span');
    label.className = 'command-palette-label';
    label.textContent = action.label;
    row.appendChild(label);
    if (action.keys) {
      var keys = document.createElement('kbd');
      keys.className = 'command-palette-keys';
      keys.textContent = action.keys;
      row.appendChild(keys);
    }
    list.appendChild(row);
  });
}

function firstRunnablePaletteIndex() {
  for (var i = 0; i < _paletteItems.length; i++) { if (!_paletteItems[i].note) return i; }
  return 0;
}

function moveCommandPalette(delta) {
  var n = _paletteItems.length;
  if (!n) return;
  var i = _paletteIndex;
  for (var step = 0; step < n; step++) {
    i = ((i + delta) % n + n) % n;
    if (!_paletteItems[i].note) break;
  }
  _paletteIndex = i;
  renderCommandPalette(document.getElementById('command-palette-input').value);
}

function runCommandPalette(index) {
  var action = _paletteItems[typeof index === 'number' ? index : _paletteIndex];
  if (!action || action.note || typeof action.run !== 'function') return;
  closeCommandPalette();
  action.run();
}

// The one key the palette itself needs, plus the direct toggles. Returns true
// when it consumed the event, so the caller stops.
function handleRoomAccelShortcut(e) {
  // ⌘ on a Mac and Ctrl everywhere else — not "either one". Ctrl+E on macOS is
  // the system's own "move to end of line" inside a text field, and taking it
  // would break the composer for anyone who uses it.
  var accel = isAppleKeyboard() ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
  if (!accel || e.altKey) return false;
  var key = String(e.key || '').toLowerCase();
  var spec = null;
  ROOM_ACCEL_SHORTCUTS.forEach(function(s) {
    if (s.keys.indexOf(key) !== -1 && !!s.shift === !!e.shiftKey) spec = s;
  });
  if (!spec) return false;
  // Push-to-talk is the user's own binding and it wins: they chose it, and
  // nothing here is worth taking the talk key away from them.
  if (matchesShortcut(e)) return false;
  if (spec.id === 'palette') {
    if (!inRoom || IS_TINY_EMBED) return false;
    e.preventDefault();
    toggleCommandPalette();
    return true;
  }
  if (!inRoom) return false;
  if (spec.id === 'chat') {
    if (IS_TINY_EMBED) return false;
    e.preventDefault();
    toggleChatPanel(!chatPanelOpen(), { remember: true });
    return true;
  }
  if (spec.id === 'camera') {
    if (!roomActionAvailable('btn-share-camera')) return false;
    e.preventDefault();
    if (localVideoActive) stopVideoShare(); else startVideoShare();
    return true;
  }
  if (spec.id === 'screen') {
    if (!roomActionAvailable('btn-share-screen')) return false;
    e.preventDefault();
    if (localScreenActive) stopScreenShare(); else startScreenShare();
    return true;
  }
  return false;
}

function initCommandPalette() {
  var el = document.getElementById('command-palette');
  if (!el || el._voxalWired) return;
  el._voxalWired = true;
  var input = document.getElementById('command-palette-input');
  var list  = document.getElementById('command-palette-list');
  if (input) {
    input.addEventListener('input', function() { _paletteIndex = 0; renderCommandPalette(input.value); });
    input.addEventListener('keydown', function(e) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveCommandPalette(1); return; }
      if (e.key === 'ArrowUp')   { e.preventDefault(); moveCommandPalette(-1); return; }
      if (e.key === 'Enter')     { e.preventDefault(); runCommandPalette(); return; }
      if (e.key === 'Escape')    { e.preventDefault(); e.stopPropagation(); closeCommandPalette(); }
    });
  }
  if (list) {
    list.addEventListener('click', function(e) {
      var row = e.target.closest('.command-palette-item');
      if (row) runCommandPalette(Number(row.dataset.index));
    });
  }
  // The backdrop is the element itself; a click on the box must not close it.
  el.addEventListener('click', function(e) {
    if (e.target === el) closeCommandPalette();
  });
}

function rejoinCandidates(snapshot) {
  var seen = new Set();
  var result = [];
  // If we were the host, hostId was our own peer ID — skip it (it no longer exists)
  var ids = snapshot.wasHost
    ? [snapshot.deputyId].concat(snapshot.peerIds || [])
    : [snapshot.hostId, snapshot.deputyId].concat(snapshot.peerIds || []);
  ids.forEach(function(id) {
    if (id && !seen.has(id)) { seen.add(id); result.push(id); }
  });
  return result;
}

// --- Recent rooms ---------------------------------------------------------
// Last few *named* anonymous room codes joined, newest first, for one-tap
// rejoin from the home screen. UUID codes are excluded — they are PeerJS peer
// IDs that die with the host's session, so they can't be re-resolved later.

function loadRecentRooms() {
  try {
    var list = JSON.parse(localStorage.getItem(RECENT_ROOMS_KEY) || '[]');
    if (!Array.isArray(list)) return [];
    return list.filter(function(c) { return typeof c === 'string' && c && !UUID_RE.test(c); });
  } catch (_) { return []; }
}

function recordRecentRoom(code) {
  code = String(code || '').trim();
  if (!code || UUID_RE.test(code)) return;
  var list = loadRecentRooms().filter(function(c) { return c !== code; });
  list.unshift(code);
  localStorage.setItem(RECENT_ROOMS_KEY, JSON.stringify(list.slice(0, RECENT_ROOMS_MAX)));
  if (window._updateRecentRooms) window._updateRecentRooms();
}

function removeRecentRoom(code) {
  var list = loadRecentRooms().filter(function(c) { return c !== code; });
  localStorage.setItem(RECENT_ROOMS_KEY, JSON.stringify(list));
  if (window._updateRecentRooms) window._updateRecentRooms();
}

// --- Audio quality tuning ----------------------------------------------------
//
// Voxal is a push-to-talk walkie-talkie over a full audio mesh, so a speaker
// uploads one Opus stream per listener and anonymous rooms have no org TURN —
// they fall back to a shared, rate-limited public relay. Both make the outgoing
// stream the fragile part, and untuned WebRTC defaults turn a lossy uplink into
// chopped ("robotic") audio on the *listener's* side. Three knobs fix that:
//
//   1. Opus fmtp: in-band FEC on, DTX on, mono, capped bitrate, 40 ms
//      packets (below).
//   2. Sender: an explicit bitrate cap + high network priority (DSCP), so one
//      speaker's N uploads don't congest each other.
//   3. Receiver: a jitter-buffer floor via `jitterBufferTarget` (the standard
//      knob; `playoutDelayHint`, Chromium's older name, where only that one
//      exists). Chromium's default target delay is tiny; a few tens of ms of
//      jitter then produce audible chopping. Trading ~80 ms of latency for
//      smoothness is the right call for PTT, lossy/relayed links get a bigger
//      buffer still — and a direct link that has stayed clean gets a smaller
//      one, since there the floor is latency bought for nothing.

// Speech at 16 kHz mono is transparent well under this; the cap matters because
// the mesh multiplies it by the number of listeners.
const OPUS_MAX_BITRATE = 32000;

// Jitter-buffer targets (seconds). Base applies to every link; poor kicks in on
// measurable loss/jitter or a relayed path; good on a direct path that has
// measured clean for AUDIO_GOOD_MIN_TICKS stats ticks in a row (5 s each).
// The target is a floor, not a fixed delay: the browser's own buffer still
// grows past it when jitter appears, so "good" only stops us from forcing
// 80 ms onto a link that never needed it.
const AUDIO_PLAYOUT_DELAY_BASE = 0.08;
const AUDIO_PLAYOUT_DELAY_POOR = 0.20;
const AUDIO_PLAYOUT_DELAY_GOOD = 0.04;
const AUDIO_POOR_LOSS_PERCENT  = 3;
const AUDIO_POOR_JITTER_MS     = 30;
const AUDIO_GOOD_LOSS_PERCENT  = 1;
const AUDIO_GOOD_JITTER_MS     = 10;
const AUDIO_GOOD_MIN_TICKS     = 2;

// Opus parameters we force into every audio offer/answer. `useinbandfec=1`
// lets the decoder reconstruct isolated lost packets instead of dropping them.
//
// `usedtx=1` is what makes a listener cheap. PTT releases the mic by disabling
// the track, not removing it, so without DTX every released peer still sent 50
// packets of silence a second to every other peer — measured at 33-46 kb/s per
// link, not far off the speaker's 61. With DTX the encoder sends one packet
// every 400 ms instead (~5 kb/s per link, RTCP included). It used to be off for
// fear the first word after a press would be clipped; measured, speech onset
// to the far side is no later with it on (see KNOWLEDGE/learning.md).
const OPUS_FMTP_PARAMS = {
  stereo: '0',
  'sprop-stereo': '0',
  useinbandfec: '1',
  usedtx: '1',
  maxaveragebitrate: String(OPUS_MAX_BITRATE)
};

// Opus frame length we ask peers to send us, as `a=ptime` on the audio section.
// WebRTC's default is 20 ms: 50 packets a second per listener, and at speech
// bitrates the IP/UDP/RTP/SRTP headers on each are about as big as the audio in
// it. 40 ms halves the packet count for 20 ms more latency (measured: -23%
// speaker upload per link, speech onset +19-21 ms). 60 ms is NOT better in
// Chromium: it measured more bytes than 40, not fewer, and a later onset.
//
// It is a receiver preference: libwebrtc copies the REMOTE description's
// `a=ptime` into the codec it sends with and picks the next Opus frame size at
// or above it. So a peer on an older build still sends us 20 ms until it
// updates, and we send it 20 ms — mixed rooms simply negotiate per direction.
const OPUS_PTIME_MS = 40;

// PeerJS `sdpTransform` hook — rewrites (or adds) the Opus fmtp line, and sets
// the audio section's ptime.
function opusSdpTransform(sdp) {
  if (typeof sdp !== 'string' || !sdp) return sdp;
  try {
    var rtpmap = /^a=rtpmap:(\d+)[ \t]+opus\/48000[^\r\n]*/im.exec(sdp);
    if (!rtpmap) return sdp;
    var pt = rtpmap[1];
    var fmtpRe = new RegExp('^a=fmtp:' + pt + '[ \\t]+([^\\r\\n]*)', 'im');
    var existing = fmtpRe.exec(sdp);

    var params = {};
    if (existing) {
      existing[1].split(';').forEach(function(kv) {
        var eq = kv.indexOf('=');
        if (eq > 0) params[kv.slice(0, eq).trim()] = kv.slice(eq + 1).trim();
        else if (kv.trim()) params[kv.trim()] = null;
      });
    }
    Object.keys(OPUS_FMTP_PARAMS).forEach(function(k) { params[k] = OPUS_FMTP_PARAMS[k]; });

    var line = 'a=fmtp:' + pt + ' ' + Object.keys(params).map(function(k) {
      return params[k] === null ? k : k + '=' + params[k];
    }).join(';');

    var tuned = existing ? sdp.replace(fmtpRe, line) : sdp.replace(rtpmap[0], rtpmap[0] + '\r\n' + line);
    return setOpusPtime(tuned, line);
  } catch (_) {
    return sdp; // never break call setup over a tuning nicety
  }
}

// `a=ptime` is a media-level attribute, so it belongs to the m= section that
// carries Opus and nowhere else. Any ptime already in that section is replaced
// rather than duplicated, and it always lands right after the fmtp line — which
// keeps the transform idempotent.
function setOpusPtime(sdp, fmtpLine) {
  var lines = sdp.split('\r\n');
  var at = lines.indexOf(fmtpLine);
  if (at < 0) return sdp;
  var start = at;
  while (start > 0 && lines[start].indexOf('m=') !== 0) start--;
  var end = at + 1;
  while (end < lines.length && lines[end].indexOf('m=') !== 0) end++;

  var section = lines.slice(start, end).filter(function(l) { return l.indexOf('a=ptime:') !== 0; });
  var fmtpAt = section.indexOf(fmtpLine);
  section.splice(fmtpAt + 1, 0, 'a=ptime:' + OPUS_PTIME_MS);
  return lines.slice(0, start).concat(section, lines.slice(end)).join('\r\n');
}

// Options passed to every audio `peer.call()` / `call.answer()`.
function audioCallOptions() {
  return { sdpTransform: opusSdpTransform };
}

// The two MediaConnections that can carry audio for a peer: the one we answered
// (`media`) and the one we opened (`audioMediaOut`).
function audioPeerConnections(conn) {
  if (!conn) return [];
  return [conn.media, conn.audioMediaOut]
    .filter(function(mc) { return mc && !mc.closed && mc.peerConnection; })
    .map(function(mc) { return mc.peerConnection; });
}

// The video/screen equivalents of audioPeerConnections(). Each of the three
// media kinds has its own independent MediaConnection set (see the topology note
// in CLAUDE.md), so which set a peer connection belongs to is what attributes
// its bytes to a kind. The SFU subscription shim exposes `.peerConnection` too,
// so one accessor covers both the mesh and the relay.
function videoPeerConnections(conn) {
  if (!conn) return [];
  return [conn.videoMedia, conn.videoMediaOut]
    .filter(function(mc) { return mc && !mc.closed && mc.peerConnection; })
    .map(function(mc) { return mc.peerConnection; });
}

function screenPeerConnections(conn) {
  if (!conn) return [];
  return [conn.screenMedia, conn.screenMediaOut]
    .filter(function(mc) { return mc && !mc.closed && mc.peerConnection; })
    .map(function(mc) { return mc.peerConnection; });
}

function tuneAudioSenders(pc) {
  if (!pc || typeof pc.getSenders !== 'function') return;
  pc.getSenders().forEach(function(sender) {
    if (!sender.track || sender.track.kind !== 'audio') return;
    if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') return;
    try {
      var params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      var enc = params.encodings[0];
      if (enc.maxBitrate === OPUS_MAX_BITRATE && enc.networkPriority === 'high') return; // already tuned
      enc.maxBitrate = OPUS_MAX_BITRATE;
      enc.networkPriority = 'high';
      enc.priority = 'high';
      var res = sender.setParameters(params);
      if (res && typeof res.catch === 'function') res.catch(function() {});
    } catch (_) {}
  });
}

// Video senders got none of the tuning audio senders get, which mattered less
// while only one remote camera could be on screen at a time. A tile grid makes
// every stream live at once, and a sharer uploads one encode PER PEER, so the
// uplink is the ceiling — hence a bitrate cap plus a resolution scale that grows
// with the room.
var CAMERA_MAX_BITRATE = 600000;    // ~600 kbps per listener
var CAMERA_MAX_BITRATE_MOBILE = 300000;
var CAMERA_MAX_BITRATE_FRUGAL = 150000;  // save-data, or a 2g/3g link
var CAMERA_MAX_BITRATE_FHD = 2500000;    // Full HD (Settings → Video), desktop only
var SCREEN_MAX_BITRATE = 1500000;   // screens need more; text must stay legible

// A phone uploads one encode per listener over a metered link, so it gets a
// tighter ceiling than a desktop, tighter still when the connection says so.
//
// `navigator.connection` is Chromium-only — WebKit (every iOS browser, and
// Safari) has no Network Information API at all. Its ABSENCE must therefore
// fall through to the plain mobile cap, never to the desktop one.
function cameraMaxBitrate() {
  if (!IS_MOBILE_DEVICE) return fullHDVideo() ? CAMERA_MAX_BITRATE_FHD : CAMERA_MAX_BITRATE;
  var conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  if (conn) {
    if (conn.saveData) return CAMERA_MAX_BITRATE_FRUGAL;
    var effective = String(conn.effectiveType || '');
    if (effective === 'slow-2g' || effective === '2g' || effective === '3g') {
      return CAMERA_MAX_BITRATE_FRUGAL;
    }
  }
  return CAMERA_MAX_BITRATE_MOBILE;
}

// The share of the camera cap a keyed sender gets. Set near libwebrtc's
// resolution-step thresholds, so the lower cap buys bits rather than a smaller
// picture: three quarters on the desktop and plain-mobile tiers, and nothing
// taken from the frugal tier, which is already as low as a face survives.
var KEYED_BITRATE_SHARE = 0.75;

function keyedVideoBitrate(cameraCap) {
  if (cameraCap <= CAMERA_MAX_BITRATE_FRUGAL) return cameraCap;
  return Math.round(cameraCap * KEYED_BITRATE_SHARE);
}

function videoScaleForPeerCount(count) {
  if (count <= 2) return 1;
  if (count <= 4) return 1.5;
  return 2;
}

function tuneVideoSenders(pc, kind) {
  if (!pc || typeof pc.getSenders !== 'function') return;
  var isScreen = kind === 'screen';
  // Computed once, so the "already tuned" comparison below stays stable across
  // the senders of one call even if the network readings shift mid-loop.
  var maxBitrate = isScreen ? SCREEN_MAX_BITRATE : cameraMaxBitrate();
  // A screen share must keep its resolution — dropping it to save frames makes
  // text unreadable, which defeats the point of sharing a screen at all.
  var degradation = isScreen ? 'maintain-resolution' : 'balanced';
  var scale = isScreen ? 1 : videoScaleForPeerCount(connections.size + 1);

  pc.getSenders().forEach(function(sender) {
    if (!sender.track || sender.track.kind !== 'video') return;
    try { sender.track.contentHint = isScreen ? 'detail' : 'motion'; } catch (_) {}
    if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') return;
    // A keyed picture (you over flat green) costs far fewer bits for the same
    // quality, but an encoder spends whatever cap it is given — so the saving
    // only reaches the uplink as a lower cap. Per sender: the track decides.
    var cap = (!isScreen && isKeyedVideoTrack(sender.track)) ? keyedVideoBitrate(maxBitrate) : maxBitrate;
    try {
      var params = sender.getParameters();
      // A simulcast sender (an SFU camera leg): each layer has its own size
      // already, so cap each one by its share and leave the sizes alone — the
      // room-size scale is a mesh measure (one encode per peer).
      if (params.encodings && params.encodings.length > 1) {
        var changed = params.degradationPreference !== degradation;
        params.encodings.forEach(function(e) {
          var layerCap = sfuLayerBitrate(e.rid, cap);
          if (e.maxBitrate !== layerCap) { e.maxBitrate = layerCap; changed = true; }
        });
        if (!changed) return;  // already tuned
        params.degradationPreference = degradation;
        var resLayers = sender.setParameters(params);
        if (resLayers && typeof resLayers.catch === 'function') resLayers.catch(function() {});
        return;
      }
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      var enc = params.encodings[0];
      if (enc.maxBitrate === cap &&
          enc.scaleResolutionDownBy === scale &&
          params.degradationPreference === degradation) return;  // already tuned
      enc.maxBitrate = cap;
      if (scale > 1) enc.scaleResolutionDownBy = scale;
      else delete enc.scaleResolutionDownBy;
      params.degradationPreference = degradation;
      var res = sender.setParameters(params);
      if (res && typeof res.catch === 'function') res.catch(function() {});
    } catch (_) {}
  });
}

// PeerJS creates the RTCPeerConnection asynchronously, so the senders may not
// exist yet at call time. Tune on the next tick and again once negotiated.
function tuneVideoCall(call, kind) {
  if (!call) return;
  var apply = function() {
    if (call.peerConnection) tuneVideoSenders(call.peerConnection, kind);
  };
  setTimeout(apply, 0);
  call.on('stream', apply);
}

// --- Video codec preference (mesh only) --------------------------------------
//
// Nothing chose a video codec before, so Chromium sent VP8 — its oldest one. On
// a desktop Chromium the SENDER now puts a newer codec first in its offer: VP9
// for the camera, AV1 (then VP9) for a shared screen, whose screen-content
// tools keep text legible for fewer bits. Each is listed only if this engine
// can encode it (`RTCRtpSender.getCapabilities`), and negotiation still drops
// whatever the receiver cannot decode.
//
// Why the sender decides: in a mesh the sharer pays one encode PER PEER, and
// only it knows what that costs. libwebrtc's answer keeps the offer's codec
// order, and the offerer sends the answer's first codec — so the offer's order
// IS the choice (unit-video-codec.spec.js pins this on two real peer
// connections). A phone or a WebKit receiver can still veto: its answer moves
// VP9 and AV1 behind everything else, so it is sent what it was sent before
// (it may have no hardware decoder for either). A phone or WebKit SENDER keeps
// its engine's own order — hardware H.264 or VP8 — untouched.
//
// The SFU path is NOT touched here: one encode is forwarded to every receiver
// and nobody can veto it, so it stays on the codec every device decodes.
// Applies to the camera's keyed track too (same sender, same negotiation).
//
// `localStorage['video-codec'] = 'default'` turns all of this off (diagnosis
// only, never written by the app), read at every call.
var VIDEO_CODEC_KEY = 'video-codec';
var VIDEO_CODEC_ORDER = { camera: ['VP9'], screen: ['AV1', 'VP9'] };
var VIDEO_CODEC_DEMOTE = ['AV1', 'VP9'];

function chromiumEngine() {
  try {
    var uad = navigator.userAgentData;
    if (uad && uad.brands && uad.brands.some(function(b) { return /Chromium/i.test(b.brand); })) return true;
    var ua = navigator.userAgent || '';
    if (/CriOS|EdgiOS|FxiOS|OPiOS/.test(ua)) return false; // every iOS browser is WebKit
    return /Chrome\/|Chromium\//.test(ua) && !/Firefox\//.test(ua);
  } catch (_) { return false; }
}

function videoCodecTuningEnabled() {
  try { return localStorage.getItem(VIDEO_CODEC_KEY) !== 'default'; } catch (_) { return true; }
}

// The codec names this device would put first when SENDING `kind`, in order,
// or [] to leave the engine's own order.
function preferredVideoCodecs(kind) {
  if (!videoCodecTuningEnabled() || IS_MOBILE_DEVICE || !chromiumEngine()) return [];
  var wanted = VIDEO_CODEC_ORDER[kind === 'screen' ? 'screen' : 'camera'];
  var caps = null;
  try {
    caps = window.RTCRtpSender && RTCRtpSender.getCapabilities && RTCRtpSender.getCapabilities('video');
  } catch (_) {}
  if (!caps || !Array.isArray(caps.codecs)) return [];
  var encodable = {};
  caps.codecs.forEach(function(c) {
    var name = String(c.mimeType || '').split('/')[1];
    if (name) encodable[name.toUpperCase()] = true;
  });
  return wanted.filter(function(name) { return encodable[name]; });
}

// The codec names this device wants AFTER everything else when RECEIVING.
function demotedVideoCodecs() {
  if (!videoCodecTuningEnabled()) return [];
  return (IS_MOBILE_DEVICE || !chromiumEngine()) ? VIDEO_CODEC_DEMOTE.slice() : [];
}

// Reorders the payload types on every m=video line: `first` codecs lead, in
// that order; `last` codecs trail; everything else (VP8, H.264, rtx, red,
// ulpfec) keeps its relative place. Only the m= line moves — the rtpmap/fmtp
// lines are untouched, so rtx stays bound to its codec by `apt`. Idempotent,
// and any parse surprise returns the SDP unchanged.
function reorderVideoCodecs(sdp, first, last) {
  if (typeof sdp !== 'string' || !sdp) return sdp;
  first = (first || []).map(function(n) { return String(n).toUpperCase(); });
  last = (last || []).map(function(n) { return String(n).toUpperCase(); });
  if (!first.length && !last.length) return sdp;
  try {
    var lines = sdp.split('\r\n');
    for (var i = 0; i < lines.length; i++) {
      var m = /^m=video (\S+) (\S+) (.*)$/.exec(lines[i]);
      if (!m) continue;
      var end = i + 1;
      while (end < lines.length && lines[end].indexOf('m=') !== 0) end++;
      var names = {};
      for (var j = i + 1; j < end; j++) {
        var r = /^a=rtpmap:(\d+) ([^/\s]+)\//.exec(lines[j]);
        if (r) names[r[1]] = r[2].toUpperCase();
      }
      var pts = m[3].split(' ').filter(Boolean);
      var rank = function(pt) {
        var at = first.indexOf(names[pt]);
        if (at !== -1) return at;
        return last.indexOf(names[pt]) !== -1 ? first.length + 1 : first.length;
      };
      var sorted = pts.map(function(pt, idx) { return { pt: pt, idx: idx, r: rank(pt) }; })
        .sort(function(a, b) { return a.r - b.r || a.idx - b.idx; })
        .map(function(e) { return e.pt; });
      lines[i] = 'm=video ' + m[1] + ' ' + m[2] + ' ' + sorted.join(' ');
      i = end - 1;
    }
    return lines.join('\r\n');
  } catch (_) {
    return sdp; // never break call setup over a tuning nicety
  }
}

// Options for every outgoing camera/screen `peer.call()`: the offer leads with
// this device's preferred codec.
function videoCallOptions(type) {
  var prefs = preferredVideoCodecs(type === 'screen' ? 'screen' : 'camera');
  var opts = { metadata: { type: type } };
  if (prefs.length) opts.sdpTransform = function(sdp) { return reorderVideoCodecs(sdp, prefs, null); };
  return opts;
}

// Options for answering an incoming camera/screen call: a desktop Chromium
// keeps the sender's order; a phone or WebKit pushes VP9/AV1 to the back.
function videoAnswerOptions() {
  var demote = demotedVideoCodecs();
  if (!demote.length) return undefined;
  return { sdpTransform: function(sdp) { return reorderVideoCodecs(sdp, null, demote); } };
}

// --- Video/screen topology selection (P2P mesh vs Cloudflare SFU) ------------
//
// Applies ONLY to camera/screen-share tracks — audio is never passed through
// this function and is never routed through an SFU, under any preference. See
// docs/video-routing.md for the full privacy rationale.
//
// selectVideoTopology() is a pure function: no fetch, no DOM, no state
// mutation. Its single most important property, unit-tested explicitly, is
// that it can only ever return mode:'sfu' when preference === 'allow-sfu' — a
// 'prefer-p2p' user is never silently moved onto an SFU; a degraded mesh under
// that preference is reported back as a p2p decision with a reason the caller
// turns into an explicit "allow relay?" prompt instead.
var VIDEO_TOPOLOGY_REASON = {
  OK: 'ok',
  SFU_UNAVAILABLE: 'sfu-unavailable',
  P2P_FAILED_TEMPORARY: 'p2p-failed-temporary',
  P2P_UNSUITABLE: 'p2p-unsuitable',
  PREFERENCE_P2P_ONLY: 'preference-p2p-only',
  PREFERENCE_ALLOW_SFU: 'preference-allow-sfu'
};

// Video/screen is far heavier per participant than audio, so it gets its own,
// much lower capacity threshold than ROOM_SOFT_WARN_PEERS (main.js:5729, the
// audio-only room-size warning) — deliberately decoupled, not reused. Tuned
// down from an earlier reuse of ROOM_SOFT_WARN_PEERS (8) after testing showed
// that bar was too high: an 8-peer room with a camera on still read "Direct".
var VIDEO_SFU_THRESHOLD_PEERS = 2; // "overCapacity" once participantCount > this

/**
 * @param {'video'|'screen'} kind
 * @param {{preference?: string, participantCount?: number, meshHealthy?: boolean, sfuConfigured?: boolean}} opts
 * @returns {{mode: 'p2p'|'sfu', reason: string}}
 */
function selectVideoTopology(kind, opts) {
  opts = opts || {};
  var preference = opts.preference || VIDEO_ROUTING_DEFAULT;
  var participantCount = opts.participantCount || 0;
  var meshHealthy = opts.meshHealthy !== false;
  var sfuConfigured = !!opts.sfuConfigured;
  var overCapacity = participantCount > VIDEO_SFU_THRESHOLD_PEERS;

  if (preference === 'p2p-only') {
    // Never returns 'sfu' for this preference, full stop — regardless of
    // participant count or whether an SFU is configured.
    return { mode: 'p2p', reason: meshHealthy ? VIDEO_TOPOLOGY_REASON.OK : VIDEO_TOPOLOGY_REASON.P2P_FAILED_TEMPORARY };
  }
  if (!sfuConfigured) {
    // Even 'allow-sfu' can't use a backend that isn't configured/reachable.
    return { mode: 'p2p', reason: meshHealthy ? VIDEO_TOPOLOGY_REASON.OK : VIDEO_TOPOLOGY_REASON.SFU_UNAVAILABLE };
  }
  if (preference === 'prefer-p2p') {
    if (!overCapacity && meshHealthy) return { mode: 'p2p', reason: VIDEO_TOPOLOGY_REASON.OK };
    return {
      mode: 'p2p',
      reason: overCapacity ? VIDEO_TOPOLOGY_REASON.P2P_UNSUITABLE : VIDEO_TOPOLOGY_REASON.P2P_FAILED_TEMPORARY
    };
  }
  // preference === 'allow-sfu': still prefers P2P when it looks viable.
  if (!overCapacity && meshHealthy) return { mode: 'p2p', reason: VIDEO_TOPOLOGY_REASON.OK };
  return { mode: 'sfu', reason: VIDEO_TOPOLOGY_REASON.PREFERENCE_ALLOW_SFU };
}

// `jitterBufferTarget` is the standard receiver knob, in MILLISECONDS (Chrome
// 124, Firefox 115, Safari 27); `playoutDelayHint` is Chromium's older,
// non-standard one, in SECONDS. Prefer the standard one where it exists — it
// is also what reaches WebKit (Safari, iOS, Tauri's WKWebView), which never
// had the old name. An engine with neither is skipped.
var JITTER_BUFFER_TARGET_MAX_MS = 4000; // the spec's range; beyond it the setter throws

function tuneAudioReceivers(pc, delaySeconds) {
  if (!pc || typeof pc.getReceivers !== 'function') return;
  var ms = Math.max(0, Math.min(Math.round(delaySeconds * 1000), JITTER_BUFFER_TARGET_MAX_MS));
  pc.getReceivers().forEach(function(receiver) {
    if (!receiver.track || receiver.track.kind !== 'audio') return;
    try {
      if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = ms;
      else if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = delaySeconds;
    } catch (_) {}
  });
}

// A link that earns the small buffer: a direct path (never relayed), with
// MEASURED inbound loss and jitter both under the "good" bars. An unmeasured
// figure is not a clean one — a fresh link stays on the base buffer until its
// loss window has filled (AUDIO_LOSS_MIN_PACKETS).
function audioLinkIsClean(stats) {
  if (!stats) return false;
  if (stats.iceType !== 'host' && stats.iceType !== 'srflx' && stats.iceType !== 'prflx') return false;
  return typeof stats.lossPercent === 'number' && stats.lossPercent < AUDIO_GOOD_LOSS_PERCENT &&
         typeof stats.jitterMs === 'number' && stats.jitterMs < AUDIO_GOOD_JITTER_MS;
}

// A relayed path is the anonymous-room default (shared public TURN), so treat it
// as poor up front rather than waiting for loss to show up. A clean direct link
// drops to the small buffer only after `cleanTicks` (counted by
// _collectPeerStats) says it has stayed clean — and leaves it at the first bad
// sample, since poor is checked first and any unclean tick resets the count.
// This is the *adaptive* value; `effectivePlayoutDelay` layers the manual
// overrides on top.
function audioPlayoutDelayFor(stats) {
  if (!stats) return AUDIO_PLAYOUT_DELAY_BASE;
  var poor = stats.iceType === 'relay'
    || (typeof stats.lossPercent === 'number' && stats.lossPercent >= AUDIO_POOR_LOSS_PERCENT)
    || (typeof stats.outLossPercent === 'number' && stats.outLossPercent >= AUDIO_POOR_LOSS_PERCENT)
    || (typeof stats.jitterMs === 'number' && stats.jitterMs >= AUDIO_POOR_JITTER_MS);
  if (poor) return AUDIO_PLAYOUT_DELAY_POOR;
  if ((stats.cleanTicks || 0) >= AUDIO_GOOD_MIN_TICKS) return AUDIO_PLAYOUT_DELAY_GOOD;
  return AUDIO_PLAYOUT_DELAY_BASE;
}

// --- Jitter buffer override (Settings → Advanced, + host push in dev mode) ---
//
// `playoutDelayHint` is a RECEIVER-side knob: it changes how much audio *we*
// buffer before playing what a peer sends. So a host wanting to smooth out a
// choppy room has to have the *listeners* widen their buffers — which is why the
// host can push a room-wide value (below) rather than only setting its own.

const JITTER_BUFFER_MAX_MS = 500;

// { mode: 'auto' | 'manual', ms: number }. Anything unparseable reads as auto,
// so a corrupt value can never wedge audio at a silly buffer size.
function jitterBufferSetting() {
  var raw = localStorage.getItem(JITTER_BUFFER_KEY);
  if (raw === null || raw === 'auto') return { mode: 'auto', ms: 0 };
  var ms = parseInt(raw, 10);
  if (!isFinite(ms) || ms < 0) return { mode: 'auto', ms: 0 };
  return { mode: 'manual', ms: Math.min(ms, JITTER_BUFFER_MAX_MS) };
}

function setJitterBufferSetting(mode, ms) {
  if (mode !== 'manual') { localStorage.removeItem(JITTER_BUFFER_KEY); }
  else {
    var n = Math.max(0, Math.min(parseInt(ms, 10) || 0, JITTER_BUFFER_MAX_MS));
    localStorage.setItem(JITTER_BUFFER_KEY, String(n));
  }
  reapplyAudioTuningToAllPeers();
}

// The host's room-wide value, mirrored from peer-list/heartbeat. Only set while
// the host has dev mode on; `null` means "no override in effect".
var _hostJitterMs = null;

// Treat it as untrusted input like every other host-supplied field: a peer drives
// this channel, so clamp before it reaches a live PeerConnection.
function sanitizeJitterMs(value) {
  if (typeof value !== 'number' || !isFinite(value)) return null;
  return Math.max(0, Math.min(Math.round(value), JITTER_BUFFER_MAX_MS));
}

// The value this host wants every listener in the room to use, or null. Gated on
// dev mode so a stale manual setting can't quietly govern other people's audio.
function hostJitterBroadcastMs() {
  if (!isHost || !isDevModeEnabled()) return null;
  var setting = jitterBufferSetting();
  return setting.mode === 'manual' ? setting.ms : null;
}

// Precedence: an explicit local choice wins, then the host's room-wide push,
// then the adaptive value. Local-first keeps the host from silently overriding
// someone who deliberately set their own buffer.
function effectivePlayoutDelay(stats) {
  var local = jitterBufferSetting();
  if (local.mode === 'manual') return local.ms / 1000;
  if (!isHost && typeof _hostJitterMs === 'number') return _hostJitterMs / 1000;
  return audioPlayoutDelayFor(stats);
}

// Which source is deciding the buffer right now — shown in the stats popover so
// "is my override actually applied?" is answerable.
function playoutDelaySource() {
  if (jitterBufferSetting().mode === 'manual') return 'manual';
  if (!isHost && typeof _hostJitterMs === 'number') return 'host';
  return 'auto';
}

// Idempotent — safe to call on every stats tick and whenever a stream arrives.
function applyAudioTuning(conn, delaySeconds) {
  var delay = typeof delaySeconds === 'number'
    ? delaySeconds
    : effectivePlayoutDelay(conn && conn.webrtcStats);
  audioPeerConnections(conn).forEach(function(pc) {
    tuneAudioSenders(pc);
    tuneAudioReceivers(pc, delay);
  });
}

function applyAudioTuningToPeer(peerId) {
  applyAudioTuning(connections.get(peerId));
}

// Push the current buffer choice to every live link at once — used when the
// setting changes locally and when the host's pushed value arrives.
function reapplyAudioTuningToAllPeers() {
  connections.forEach(function(conn) { applyAudioTuning(conn); });
  if (typeof _refreshOpenStatsPopover === 'function') _refreshOpenStatsPopover();
}

// --- WebRTC stats helpers ----------------------------------------------------

function _round1(n) { return Math.round(n * 10) / 10; }

// How many 5s samples of loss history to keep per peer (~5 minutes). A single
// percentage from the last window hides brief dropouts entirely, which is what
// made "it cut out for a second" impossible to confirm.
const LOSS_HISTORY_MAX = 60;

function _pushLossHistory(prevHistory, value) {
  var history = (prevHistory || []).slice();
  history.push(typeof value === 'number' ? value : 0);
  if (history.length > LOSS_HISTORY_MAX) history = history.slice(history.length - LOSS_HISTORY_MAX);
  return history;
}

// A loss rate over a handful of packets is noise. With Opus DTX a peer whose
// talk button is up sends one packet every 400 ms, so a 5 s tick can hold a
// dozen — and ONE lost packet among them reads as 8% loss, which would widen
// the jitter buffer and flag a healthy link. So a window stays open (its cursor
// does not move, the previous rate is carried forward) until it holds this many
// packets: two seconds of continuous 40 ms audio.
const AUDIO_LOSS_MIN_PACKETS = 50;

// One direction's loss window: `cursor` is the raw counters the window started
// from, `raw` the current ones, `countKey` the packet counter that direction
// has (packetsReceived in, packetsSent out). `done` means `count` and `lost`
// are worth a rate; either way `cursor` is what the next tick measures from.
function _lossWindow(cursor, raw, countKey) {
  var from = cursor || {};
  var count = raw[countKey] - (from[countKey] || 0);
  // RTP's cumulative loss can dip when duplicates arrive — that is no loss.
  var lost = Math.max(0, raw.packetsLost - (from.packetsLost || 0));
  // The counters are summed over every audio link to the peer, so one closing
  // makes them go backwards. Start again from here rather than wait for them to
  // climb back past a cursor that no longer means anything.
  if (count < 0) return { done: false, cursor: raw };
  var total = countKey === 'packetsReceived' ? count + lost : count;
  if (total < AUDIO_LOSS_MIN_PACKETS) return { done: false, cursor: cursor || {} };
  return { done: true, count: count, lost: lost, cursor: raw };
}

async function _collectPeerStats(peerId, conn) {
  var pcs = audioPeerConnections(conn);
  if (!pcs.length) return;
  try {
    var stats = {};
    // Deltas are computed against the previous tick, so raw counters are summed
    // across every audio link to this peer (a mesh peer can have two).
    var inRaw  = { packetsLost: 0, packetsReceived: 0 };
    var outRaw = { packetsLost: 0, packetsSent: 0 };
    var rtts = [], jitters = [], iceTypes = [];

    for (var i = 0; i < pcs.length; i++) {
      var reports = await pcs[i].getStats();
      var selectedPairId = null;
      var pairs = {};
      var localCandidates = {};

      reports.forEach(function(report) {
        if (report.type === 'candidate-pair' && report.nominated) {
          pairs[report.id] = report;
          if (!selectedPairId || report.state === 'succeeded') selectedPairId = report.id;
        }
        if (report.type === 'local-candidate') localCandidates[report.id] = report;

        if (report.type === 'inbound-rtp' && report.kind === 'audio') {
          inRaw.packetsLost     += report.packetsLost || 0;
          inRaw.packetsReceived += report.packetsReceived || 0;
          if (typeof report.jitter === 'number') jitters.push(report.jitter * 1000);
        }
        if (report.type === 'outbound-rtp' && report.kind === 'audio') {
          outRaw.packetsSent += report.packetsSent || 0;
        }
        // What the remote peer reports about the stream *we* send it. Without
        // this there is no way to see "they can't hear me" from our own side —
        // inbound-rtp only ever describes the direction we receive.
        if (report.type === 'remote-inbound-rtp' && report.kind === 'audio') {
          outRaw.packetsLost += report.packetsLost || 0;
          if (typeof report.roundTripTime === 'number') rtts.push(report.roundTripTime * 1000);
        }
      });

      var pair = selectedPairId ? pairs[selectedPairId] : null;
      if (pair) {
        if (typeof pair.currentRoundTripTime === 'number') rtts.push(pair.currentRoundTripTime * 1000);
        var localCand = localCandidates[pair.localCandidateId];
        if (localCand && localCand.candidateType) iceTypes.push(localCand.candidateType);
      }
    }

    // Report the worst link to this peer — that is the one degrading the call.
    if (iceTypes.length) {
      stats.iceType = iceTypes.indexOf('relay') !== -1 ? 'relay'
        : iceTypes.indexOf('srflx') !== -1 ? 'srflx'
        : iceTypes[0]; // 'host', 'prflx', …
    }
    if (rtts.length)    stats.rttMs    = Math.round(Math.max.apply(null, rtts));
    if (jitters.length) stats.jitterMs = Math.round(Math.max.apply(null, jitters));

    var prev = conn.webrtcStats || {};

    var inWindow = _lossWindow(prev._inboundRaw, inRaw, 'packetsReceived');
    if (inWindow.done) {
      stats.lossPercent = _round1((inWindow.lost / (inWindow.count + inWindow.lost)) * 100);
    } else if (typeof prev.lossPercent === 'number') {
      stats.lossPercent = prev.lossPercent; // carry forward
    }
    stats._inboundRaw = inWindow.cursor;

    var outWindow = _lossWindow(prev._outboundRaw, outRaw, 'packetsSent');
    if (outWindow.done) {
      stats.outLossPercent = _round1(Math.min(100, (outWindow.lost / outWindow.count) * 100));
    } else if (typeof prev.outLossPercent === 'number') {
      stats.outLossPercent = prev.outLossPercent; // carry forward
    }
    stats._outboundRaw = outWindow.cursor;

    // Cumulative totals + peaks + a rolling window, so a brief dropout is still
    // visible minutes later instead of being averaged away by the next sample.
    stats.packetsLostTotal     = inRaw.packetsLost;
    stats.packetsReceivedTotal = inRaw.packetsReceived;
    stats.outPacketsLostTotal  = outRaw.packetsLost;
    stats.outPacketsSentTotal  = outRaw.packetsSent;
    stats.peakLossPercent = Math.max(prev.peakLossPercent || 0, stats.lossPercent || 0);
    stats.peakOutLossPercent = Math.max(prev.peakOutLossPercent || 0, stats.outLossPercent || 0);
    stats.lossHistory    = _pushLossHistory(prev.lossHistory, stats.lossPercent);
    stats.outLossHistory = _pushLossHistory(prev.outLossHistory, stats.outLossPercent);

    // How many ticks in a row this link has measured clean — what lets the
    // adaptive buffer shrink (audioPlayoutDelayFor). One bad tick resets it.
    stats.cleanTicks = audioLinkIsClean(stats) ? (prev.cleanTicks || 0) + 1 : 0;

    // The buffer actually in force on this link, for the popover readout.
    stats.playoutDelayMs = Math.round(effectivePlayoutDelay(stats) * 1000);
    stats.playoutDelaySource = playoutDelaySource();

    conn.webrtcStats = stats;

    // Re-apply tuning with the freshly measured quality — this is what widens
    // the jitter buffer once a link turns out to be lossy or relayed.
    applyAudioTuning(conn, effectivePlayoutDelay(stats));
  } catch (_) {}
}

// --- Network usage sampling --------------------------------------------------
//
// Bytes actually moved on the wire, split by media kind and direction, sampled
// on the same 5s tick as the loss stats. Surfaced in Settings → Advanced; the
// point of the breakdown is that switching camera/screen onto the SFU should
// show up as a visible step down in upload while audio stays flat.

// NET_USAGE_KINDS / NET_USAGE_HISTORY_MAX / formatBitrate / netUsageTotals come
// from net-usage.js, a plain classic script both this window and settings.html
// load — the rendering has to be identical in both and hand-duplicating it is
// how settings.html's constants drifted from main.js before.

// Byte counters are cumulative PER PEER CONNECTION. Summing the whole set and
// diffing that total would spike when a peer joins (their lifetime bytes land in
// one tick) and go negative when one leaves. Comparing each pc only against its
// own previous reading is immune to both, and a departed pc simply stops
// contributing. WeakMap so a closed pc is collectable.
var _pcByteCursors = new WeakMap();
var _bandwidthHistory = [];
var _bandwidthCurrent = null;

function _emptyBandwidthSample(at) {
  return {
    at: at,
    in:  { audio: 0, camera: 0, screen: 0 },
    out: { audio: 0, camera: 0, screen: 0 }
  };
}

// Bits/second moved by one peer connection since its previous reading, or null
// when there is no baseline yet — counting a pc's lifetime total as a single
// tick's worth would render as an enormous false spike the first time it is seen.
async function _pcByteDelta(pc, now) {
  if (!pc || typeof pc.getStats !== 'function') return null;
  var sent = 0, received = 0, found = false;
  try {
    var reports = await pc.getStats();
    reports.forEach(function(report) {
      // Transport level, not per-track: this includes RTP, RTCP, STUN and DTLS
      // overhead, which is what "network usage" means to someone watching a
      // data plan. Each pc carries exactly one kind, so nothing is lost by not
      // reading the individual rtp reports.
      if (report.type !== 'candidate-pair' || !report.nominated) return;
      if (report.state && report.state !== 'succeeded') return;
      sent     += report.bytesSent || 0;
      received += report.bytesReceived || 0;
      found = true;
    });
  } catch (_) { return null; }
  if (!found) return null;

  var prev = _pcByteCursors.get(pc);
  _pcByteCursors.set(pc, { sent: sent, received: received, at: now });
  if (!prev) return null;
  var elapsedSec = (now - prev.at) / 1000;
  if (elapsedSec <= 0) return null;
  return {
    inBits:  Math.max(0, received - prev.received) * 8 / elapsedSec,
    outBits: Math.max(0, sent - prev.sent) * 8 / elapsedSec
  };
}

async function _collectBandwidthSample() {
  var now = Date.now();
  var sample = _emptyBandwidthSample(now);
  var pending = [];

  function measure(pc, kind) {
    pending.push(_pcByteDelta(pc, now).then(function(delta) {
      if (!delta) return;
      sample.in[kind]  += delta.inBits;
      sample.out[kind] += delta.outBits;
    }));
  }

  connections.forEach(function(conn) {
    audioPeerConnections(conn).forEach(function(pc) { measure(pc, 'audio'); });
    videoPeerConnections(conn).forEach(function(pc) { measure(pc, 'camera'); });
    screenPeerConnections(conn).forEach(function(pc) { measure(pc, 'screen'); });
  });
  // Our own SFU publish legs belong to no peer — one per kind, not per peer,
  // which is the whole point of routing through a relay.
  if (_sfuPublishSessions.video && _sfuPublishSessions.video.pc) measure(_sfuPublishSessions.video.pc, 'camera');
  if (_keyedSfu && _keyedSfu.pc) measure(_keyedSfu.pc, 'camera');
  if (_sfuPublishSessions.screen && _sfuPublishSessions.screen.pc) measure(_sfuPublishSessions.screen.pc, 'screen');

  await Promise.all(pending);

  NET_USAGE_KINDS.forEach(function(kind) {
    sample.in[kind]  = Math.round(sample.in[kind]);
    sample.out[kind] = Math.round(sample.out[kind]);
  });

  _bandwidthCurrent = sample;
  _bandwidthHistory.push(sample);
  if (_bandwidthHistory.length > NET_USAGE_HISTORY_MAX) {
    _bandwidthHistory = _bandwidthHistory.slice(_bandwidthHistory.length - NET_USAGE_HISTORY_MAX);
  }
  publishNetworkUsage();
  renderNetUsagePanel();
  return sample;
}

function networkUsageSnapshot() {
  return {
    inRoom: !!inRoom,
    current: _bandwidthCurrent,
    history: _bandwidthHistory.slice(),
    at: Date.now()
  };
}

function resetBandwidthHistory() {
  _bandwidthHistory = [];
  _bandwidthCurrent = null;
  _pcByteCursors = new WeakMap();
}

// The in-page settings modal (web / mobile) reads the snapshot straight from
// here — no bridge needed, this window owns the data. settings.html receives the
// same shape over localStorage and renders it with the same net-usage.js
// helpers, so the two surfaces cannot drift.
var _netUsageExpanded = false;

function renderNetUsagePanel() {
  var inEl = document.getElementById('net-usage-in');
  if (!inEl) return; // this surface has no usage panel
  var snapshot = networkUsageSnapshot();
  renderNetUsageSummary(inEl, document.getElementById('net-usage-out'), snapshot);
  if (_netUsageExpanded) renderNetUsageDetail(document.getElementById('net-usage-detail'), snapshot);
}

function setNetUsageExpanded(expanded) {
  _netUsageExpanded = !!expanded;
  var detail = document.getElementById('net-usage-detail');
  var summary = document.getElementById('net-usage-summary');
  if (detail) detail.classList.toggle('hidden', !_netUsageExpanded);
  if (summary) summary.setAttribute('aria-expanded', String(_netUsageExpanded));
  renderNetUsagePanel();
}

function startStatsPolling() {
  stopStatsPolling();
  _statsIntervalId = setInterval(function() {
    if (!inRoom) { stopStatsPolling(); return; }
    connections.forEach(function(conn, peerId) { _collectPeerStats(peerId, conn); });
    // Recorded continuously, not only while the usage panel is open, so the
    // 10-minute graph is already populated the moment someone opens it.
    _collectBandwidthSample();
    // Always: update dot color to reflect ICE type
    connections.forEach(function(conn, peerId) {
      if (conn.webrtcStats && conn.webrtcStats.iceType) {
        _applyDotIceClass(document.getElementById('peer-item-' + peerId), conn.webrtcStats.iceType);
      }
    });
    // In dev mode: re-render inline badges without full peer list rebuild
    if (isDevModeEnabled()) {
      connections.forEach(function(conn, peerId) {
        var el = document.getElementById('peer-item-' + peerId);
        if (!el || !conn.webrtcStats) return;
        var existing = el.querySelector('.peer-webrtc-stats');
        if (existing) existing.remove();
        el.appendChild(_buildStatsBadge(conn.webrtcStats));
      });
    }
    // If a stats popover is open, refresh its contents
    _refreshOpenStatsPopover();
  }, 5000);
}

function stopStatsPolling() {
  if (_statsIntervalId) { clearInterval(_statsIntervalId); _statsIntervalId = null; }
}

var ICE_LABELS = { host: 'Direct', srflx: 'STUN', relay: 'TURN' };
var ICE_CLASSES = { host: 'ice-direct', srflx: 'ice-stun', relay: 'ice-relay' };
var ICE_DOT_CLASSES = ['peer-dot-direct', 'peer-dot-stun', 'peer-dot-relay'];

// The three ICE classes are plain `background` rules, so they compose onto any
// round element — the roster dot and the video-tile dot share them.
function iceDotClass(iceType) {
  return { host: 'peer-dot-direct', srflx: 'peer-dot-stun', relay: 'peer-dot-relay' }[iceType] || '';
}

function _setDotIceClass(dot, iceType) {
  if (!dot) return;
  ICE_DOT_CLASSES.forEach(function(c) { dot.classList.remove(c); });
  var cls = iceDotClass(iceType);
  if (cls) dot.classList.add(cls);
}

function _applyDotIceClass(el, iceType) {
  if (!el) return;
  _setDotIceClass(el.querySelector('.peer-dot'), iceType);
}

function _buildStatsBadge(stats) {
  var wrap = document.createElement('span');
  wrap.className = 'peer-webrtc-stats';
  if (stats.iceType) {
    var ice = document.createElement('span');
    ice.className = 'stat-badge ' + (ICE_CLASSES[stats.iceType] || 'ice-unknown');
    ice.textContent = ICE_LABELS[stats.iceType] || stats.iceType;
    wrap.appendChild(ice);
  }
  if (typeof stats.rttMs === 'number') {
    var rtt = document.createElement('span');
    rtt.className = 'stat-badge stat-neutral';
    rtt.textContent = stats.rttMs + ' ms';
    wrap.appendChild(rtt);
  }
  if (typeof stats.lossPercent === 'number') {
    var loss = document.createElement('span');
    loss.className = 'stat-badge ' + (stats.lossPercent > 5 ? 'stat-warn' : 'stat-neutral');
    loss.textContent = '↓ ' + stats.lossPercent.toFixed(1) + '% loss';
    wrap.appendChild(loss);
  }
  // Loss on the stream we send, as reported back by the peer — the only way to
  // see "they can't hear me" (a chopped uplink) from this side.
  if (typeof stats.outLossPercent === 'number') {
    var outLoss = document.createElement('span');
    outLoss.className = 'stat-badge ' + (stats.outLossPercent > 5 ? 'stat-warn' : 'stat-neutral');
    outLoss.textContent = '↑ ' + stats.outLossPercent.toFixed(1) + '% loss';
    wrap.appendChild(outLoss);
  }
  if (typeof stats.jitterMs === 'number') {
    var jitter = document.createElement('span');
    jitter.className = 'stat-badge stat-neutral';
    jitter.textContent = stats.jitterMs + ' ms jitter';
    wrap.appendChild(jitter);
  }
  return wrap;
}

// --- Stats popover -----------------------------------------------------------

var _statsPopoverPeerId = null;

function _refreshOpenStatsPopover() {
  if (!_statsPopoverPeerId) return;
  var popover = document.getElementById('stats-popover');
  if (!popover) return;
  var conn = connections.get(_statsPopoverPeerId);
  var body = popover.querySelector('.stats-popover-body');
  if (!body) return;
  body.innerHTML = '';
  if (!conn || !conn.webrtcStats || !Object.keys(conn.webrtcStats).filter(function(k) { return k[0] !== '_'; }).length) {
    body.textContent = tr('js.no_stats_yet', 'No stats yet…');
    return;
  }
  body.appendChild(_buildStatsBadge(conn.webrtcStats));
  body.appendChild(_buildLossDetail(conn.webrtcStats));
}

// A compact SVG sparkline of recent loss samples. Scaled to the worst sample in
// the window (min 5%) so a flat-but-nonzero line still reads as "some loss"
// rather than being squashed against the axis.
function _buildLossSparkline(history, className) {
  var W = 132, H = 22;
  var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
  svg.setAttribute('class', 'loss-spark ' + (className || ''));
  svg.setAttribute('preserveAspectRatio', 'none');
  var samples = history && history.length ? history : [0];
  var peak = Math.max(5, Math.max.apply(null, samples));
  var step = samples.length > 1 ? W / (samples.length - 1) : W;

  var points = samples.map(function(v, i) {
    var x = samples.length > 1 ? i * step : W / 2;
    var y = H - (Math.min(v, peak) / peak) * (H - 2) - 1;
    return x.toFixed(1) + ',' + y.toFixed(1);
  }).join(' ');

  // Filled area under the line reads better at this size than a bare stroke.
  var area = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
  area.setAttribute('points', '0,' + H + ' ' + points + ' ' + W + ',' + H);
  area.setAttribute('class', 'loss-spark-area');
  svg.appendChild(area);

  var line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  line.setAttribute('points', points);
  line.setAttribute('class', 'loss-spark-line');
  svg.appendChild(line);
  return svg;
}

function _lossDetailRow(label, value) {
  var row = document.createElement('div');
  row.className = 'stats-row';
  var k = document.createElement('span');
  k.className = 'stats-row-key';
  k.textContent = label;
  var v = document.createElement('span');
  v.className = 'stats-row-val';
  v.textContent = value == null ? '—' : value;
  row.appendChild(k);
  row.appendChild(v);
  return row;
}

// Dropped packets in detail: totals since the link came up (a brief dropout
// stays on the record), the worst sample seen, and the recent trend.
function _buildLossDetail(stats) {
  var wrap = document.createElement('div');
  wrap.className = 'stats-detail';

  // `expected` is the denominator the percentage is taken against: packets we
  // should have received (received + lost) inbound, packets we sent outbound.
  function direction(title, cls, pct, peak, lost, expected, history) {
    if (typeof pct !== 'number' && !lost) return;
    var head = document.createElement('div');
    head.className = 'stats-detail-head';
    head.textContent = title;
    wrap.appendChild(head);
    wrap.appendChild(_buildLossSparkline(history, cls));
    wrap.appendChild(_lossDetailRow('Now / peak',
      (typeof pct === 'number' ? pct.toFixed(1) : '—') + '% / ' +
      (typeof peak === 'number' ? peak.toFixed(1) : '—') + '%'));
    wrap.appendChild(_lossDetailRow('Dropped',
      (lost || 0).toLocaleString() + ' of ' + (expected || 0).toLocaleString()));
  }

  direction('↓ Incoming', 'loss-spark-in', stats.lossPercent, stats.peakLossPercent,
    stats.packetsLostTotal, (stats.packetsReceivedTotal || 0) + (stats.packetsLostTotal || 0),
    stats.lossHistory);
  direction('↑ Outgoing (reported by peer)', 'loss-spark-out', stats.outLossPercent, stats.peakOutLossPercent,
    stats.outPacketsLostTotal, stats.outPacketsSentTotal, stats.outLossHistory);

  if (typeof stats.playoutDelayMs === 'number') {
    var srcLabel = { manual: 'manual', host: 'set by host', auto: 'auto' }[stats.playoutDelaySource] || 'auto';
    var head = document.createElement('div');
    head.className = 'stats-detail-head';
    head.textContent = tr('ui.jitter_buffer', 'Jitter buffer');
    wrap.appendChild(head);
    wrap.appendChild(_lossDetailRow('Target', stats.playoutDelayMs + ' ms (' + srcLabel + ')'));
  }
  return wrap;
}

// Place a body-appended popover against its anchor without ever running off the
// screen. Both popovers are `position: fixed`, so getBoundingClientRect's
// viewport coordinates are used as-is — adding scrollY (as this once did) pushes
// them off by the scroll offset.
//
// The height cap is computed from the space actually available on the chosen
// side rather than a flat `Nvh`, which is what made the device panel overflow on
// a phone: the content grew past what fits below a roster row near the bottom of
// the screen, and a 70vh cap knows nothing about where the anchor is. Anchoring
// the *bottom* edge when opening upwards means async content grows away from the
// anchor, so a panel that fills in later still cannot escape the viewport — it
// scrolls instead.
function _positionAnchoredPopover(popover, anchorEl, width) {
  var MARGIN = 8;   // keep clear of the viewport edges
  var GAP    = 4;   // between the anchor and the panel
  var MIN_H  = 120; // below this a panel is useless, so allow it to overlap a little
  var rect = anchorEl.getBoundingClientRect();

  var left = rect.left;
  if (left + width > window.innerWidth - MARGIN) left = window.innerWidth - width - MARGIN;
  if (left < MARGIN) left = MARGIN;
  popover.style.left = left + 'px';

  var below = window.innerHeight - rect.bottom - GAP - MARGIN;
  var above = rect.top - GAP - MARGIN;
  // Open downwards by default; flip up only when below is genuinely cramped and
  // above is roomier — not merely because the content happens to be tall.
  var useAbove = below < 200 && above > below;

  if (useAbove) {
    popover.style.top    = 'auto';
    popover.style.bottom = (window.innerHeight - rect.top + GAP) + 'px';
    popover.style.maxHeight = Math.max(MIN_H, above) + 'px';
  } else {
    popover.style.bottom = 'auto';
    popover.style.top    = (rect.bottom + GAP) + 'px';
    popover.style.maxHeight = Math.max(MIN_H, below) + 'px';
  }
}

function showStatsPopover(peerId, anchorEl) {
  closeStatsPopover();
  _statsPopoverPeerId = peerId;

  var popover = document.createElement('div');
  popover.id = 'stats-popover';
  popover.className = 'stats-popover';

  var title = document.createElement('div');
  title.className = 'stats-popover-title';
  var conn = connections.get(peerId);
  title.textContent = (conn && conn.pseudo) || shortId(peerId);
  popover.appendChild(title);

  var body = document.createElement('div');
  body.className = 'stats-popover-body';
  body.textContent = tr('js.loading', 'Loading…');
  popover.appendChild(body);

  document.body.appendChild(popover);

  // Position near the anchor dot (200px = min-width from CSS).
  _positionAnchoredPopover(popover, anchorEl, 200);

  // Collect fresh stats then render
  _collectPeerStats(peerId, conn).then(function() { _refreshOpenStatsPopover(); });

  // Dismiss on click outside
  setTimeout(function() {
    document.addEventListener('click', _onDocClickDismissPopover, { capture: true, once: true });
  }, 0);
}

function _onDocClickDismissPopover(e) {
  var popover = document.getElementById('stats-popover');
  if (popover && popover.contains(e.target)) {
    // Click inside popover — re-attach listener
    setTimeout(function() {
      document.addEventListener('click', _onDocClickDismissPopover, { capture: true, once: true });
    }, 0);
    return;
  }
  closeStatsPopover();
}

function closeStatsPopover() {
  var existing = document.getElementById('stats-popover');
  if (existing) existing.remove();
  _statsPopoverPeerId = null;
  document.removeEventListener('click', _onDocClickDismissPopover, { capture: true });
}

// --- Device info diagnostics (dev mode) --------------------------------------
//
// Collected strictly on demand (only when a device-info panel is opened and,
// for remote peers, only after the host asks). Nothing is polled or sent in the
// steady state, so this has no effect on runtime performance. All probes are
// best-effort and wrapped in try/catch — anything the platform can't expose is
// rendered as "—" rather than failing.

var _uaHighEntropy = null; // cached getHighEntropyValues() result (immutable per session)

function _getUAHighEntropy() {
  if (_uaHighEntropy) return Promise.resolve(_uaHighEntropy);
  try {
    if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
      return navigator.userAgentData
        .getHighEntropyValues(['architecture', 'bitness', 'model', 'platformVersion'])
        .then(function(v) { _uaHighEntropy = v || {}; return _uaHighEntropy; })
        .catch(function() { return {}; });
    }
  } catch (_) {}
  return Promise.resolve({});
}

function _detectDeviceType() {
  var ua = navigator.userAgent || '';
  var uaData = navigator.userAgentData;
  var isTablet = /iPad/.test(ua) ||
                 (/Android/.test(ua) && !/Mobile/.test(ua)) ||
                 (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); // iPadOS desktop UA
  if (isTablet) return 'Tablet';
  var mobile = uaData ? !!uaData.mobile : /Mobi|Android|iPhone|iPod/i.test(ua);
  if (mobile) return 'Phone';
  return 'Desktop';
}

function _detectOS() {
  var ua = navigator.userAgent || '';
  var p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
  if (/iPhone|iPad|iPod/.test(ua) || (p === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'iOS';
  if (/Android/.test(ua) || /Android/i.test(p)) return 'Android';
  if (/Mac/i.test(p) || /Mac OS X/.test(ua)) return 'macOS';
  if (/Win/i.test(p) || /Windows/.test(ua)) return 'Windows';
  if (/Linux|X11|CrOS/i.test(p) || /Linux|CrOS/.test(ua)) return 'Linux';
  return p || 'Unknown';
}

function _archLabel(he) {
  if (!he || !he.architecture) return null;
  var a = he.architecture, bits = he.bitness;
  if (a === 'arm') return bits === '64' ? 'arm64' : 'arm';
  if (a === 'x86') return bits === '64' ? 'x64' : 'x86';
  return a + (bits ? bits : '');
}

function _detectAppSetup() {
  if (window.__TAURI__) return 'Desktop app (Tauri)';
  if (window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()) {
    var plat = window.Capacitor.getPlatform ? window.Capacitor.getPlatform() : '';
    if (plat === 'ios') return 'iOS app (native)';
    if (plat === 'android') return 'Android app (native)';
    return 'Native app';
  }
  return 'Web browser';
}

function _guessMicConnection(label) {
  if (!label) return null;
  var l = label.toLowerCase();
  if (/bluetooth|airpod|buds|wireless|hands-?free/.test(l)) return 'Bluetooth';
  if (/\busb\b/.test(l)) return 'USB';
  if (/built-?in|internal|macbook|default|iphone|ipad/.test(l)) return 'Built-in';
  return 'Wired / other';
}

function _collectAudioInfo() {
  var info = { micName: null, micConnection: null, sampleRate: null, channels: null, volume: null };
  try {
    var track = audioTrack || (stream && stream.getAudioTracks ? stream.getAudioTracks()[0] : null);
    if (track) {
      info.micName = track.label || null;
      info.micConnection = _guessMicConnection(track.label);
      var s = track.getSettings ? track.getSettings() : {};
      if (s.sampleRate) info.sampleRate = s.sampleRate;
      if (s.channelCount) info.channels = s.channelCount;
      if (typeof s.volume === 'number') info.volume = s.volume;
    }
    if (!info.sampleRate && _audioCtx && _audioCtx.sampleRate) info.sampleRate = _audioCtx.sampleRate;
  } catch (_) {}
  return info;
}

function _detectHeadset() {
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return Promise.resolve(null);
    return navigator.mediaDevices.enumerateDevices().then(function(devs) {
      var re = /head(set|phone)|airpod|buds|bluetooth|hands-?free/i;
      var outputs = devs.filter(function(d) { return d.kind === 'audiooutput'; });
      if (!outputs.length || !outputs.some(function(d) { return d.label; })) return null; // no label permission
      return outputs.some(function(d) { return re.test(d.label || ''); });
    }).catch(function() { return null; });
  } catch (_) { return Promise.resolve(null); }
}

function _labelConnType(c) {
  if (!c) return null;
  if (c.type === 'wifi') return 'Wi-Fi';
  if (c.type === 'ethernet') return 'Ethernet';
  if (c.type === 'cellular') return 'Cellular' + (c.effectiveType ? ' (' + c.effectiveType.toUpperCase() + ')' : '');
  if (c.type === 'bluetooth') return 'Bluetooth';
  if (c.type === 'none') return 'Offline';
  if (c.effectiveType) return c.effectiveType.toUpperCase(); // desktop Chrome exposes only effectiveType
  return null;
}

function _deriveSignal(c) {
  if (!c) return null;
  var et = c.effectiveType, dl = c.downlink;
  if (et === '4g' || (typeof dl === 'number' && dl >= 5)) return 'Excellent';
  if (et === '3g' || (typeof dl === 'number' && dl >= 1.5)) return 'Good';
  if (et) return 'Poor';
  return null;
}

function _collectNetworkInfo() {
  var info = { connType: null, signal: null, downlink: null, rttMs: null };
  try {
    var c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (c) {
      info.connType = _labelConnType(c);
      info.signal = _deriveSignal(c);
      if (typeof c.downlink === 'number') info.downlink = c.downlink;
      if (typeof c.rtt === 'number') info.rttMs = c.rtt;
    }
  } catch (_) {}
  return info;
}

function _collectBatteryInfo() {
  try {
    if (navigator.getBattery) {
      return navigator.getBattery().then(function(b) {
        return { present: true, level: Math.round(b.level * 100), charging: !!b.charging };
      }).catch(function() { return { present: false }; });
    }
  } catch (_) {}
  return Promise.resolve({ present: false });
}

// On Tauri desktop the WebView (WKWebView on macOS) exposes none of
// performance.memory / navigator.getBattery / per-process CPU, so we read them
// from the native side via the `get_device_stats` command. Returns null off Tauri
// or on any error. Values: bytes for memory, percent for CPU, 0..100 for battery.
function _getNativeDeviceStats() {
  try {
    if (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
      return window.__TAURI__.core.invoke('get_device_stats').catch(function() { return null; });
    }
  } catch (_) {}
  return Promise.resolve(null);
}

// Gather the full device snapshot. Always resolves (never rejects).
async function collectDeviceInfo() {
  var he = {}, battery = { present: false }, headset = null, native = null;
  try { he = await _getUAHighEntropy(); } catch (_) {}
  try { battery = await _collectBatteryInfo(); } catch (_) {}
  try { headset = await _detectHeadset(); } catch (_) {}
  try { native = await _getNativeDeviceStats(); } catch (_) {}

  // Memory + CPU (bytes / percent). Web APIs first, native overrides when present.
  var memApp = null, memTotal = null, cpuApp = null, cpuTotal = null;
  try { if (window.performance && performance.memory) memApp = performance.memory.usedJSHeapSize; } catch (_) {} // JS heap (Chromium only)
  try { if (navigator.deviceMemory) memTotal = navigator.deviceMemory * 1024 * 1024 * 1024; } catch (_) {} // GB → bytes, coarse
  if (native) {
    if (native.mem_app != null)   memApp   = native.mem_app;   // real process RSS
    if (native.mem_total != null) memTotal = native.mem_total;
    if (native.cpu_app != null)   cpuApp   = Math.round(native.cpu_app * 10) / 10;
    if (native.cpu_total != null) cpuTotal = Math.round(native.cpu_total * 10) / 10;
  }

  // Battery: web getBattery() first (Chromium/Android), native fallback (desktop).
  var batLevel   = battery && battery.present ? battery.level : null;
  var batCharging = battery && battery.present ? battery.charging : null;
  if (native) {
    if (native.battery_level != null)    batLevel = native.battery_level;
    if (native.battery_charging != null) batCharging = native.battery_charging;
  }

  var type = _detectDeviceType();
  // A device running on battery power (not charging) is a portable — call it a laptop.
  if (type === 'Desktop' && batCharging === false) type = 'Laptop';

  var audio = _collectAudioInfo();
  audio.headset = headset;

  var net = _collectNetworkInfo();
  if (native && native.net_type) net.connType = native.net_type; // desktop: fills what navigator.connection can't
  net.battery = {
    present: batLevel != null,
    level: batLevel,
    charging: batCharging,
    lowPower: (native && native.low_power != null) ? native.low_power : null, // native only; not web-exposed
    background: (typeof document !== 'undefined' && document.visibilityState === 'hidden')
  };

  return {
    ts: Date.now(),
    device: {
      type: type,
      arch: _archLabel(he),
      os: _detectOS(),
      osVersion: he.platformVersion || null,
      setup: _detectAppSetup(),
      appVersion: (typeof VOXAL_VERSION !== 'undefined' ? VOXAL_VERSION : null),
      timezone: (function() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (_) { return null; } })(),
      cores: (typeof navigator.hardwareConcurrency === 'number' ? navigator.hardwareConcurrency : null),
      cpuApp: cpuApp,
      cpuTotal: cpuTotal,
      memApp: memApp,
      memTotal: memTotal   // bytes
    },
    audio: audio,
    network: net
  };
}

// --- Device info panel (host-side viewer) ------------------------------------

var _deviceInfoPeerId = null; // id currently shown ('self' sentinel for own row)

function _sendToHostData(msg) {
  if (isHost || !roomCode) return false;
  var hc = connections.get(roomCode);
  if (hc && hc.data) { sendDataIfOpen(hc.data, msg); return true; }
  return false;
}

// A non-host peer answers a device-info request relayed by the host. Honors the
// per-peer sharing preference; if disabled, replies with a "declined" marker.
function respondToDeviceInfoRequest(from) {
  if (!isDeviceInfoSharingEnabled()) {
    _sendToHostData({ type: 'device-info-response', peerId: peer && peer.id, info: null, declined: true, from: from || null });
    return;
  }
  collectDeviceInfo().then(function(info) {
    _sendToHostData({ type: 'device-info-response', peerId: peer && peer.id, info: info, declined: false, from: from || null });
  }).catch(function() {
    _sendToHostData({ type: 'device-info-response', peerId: peer && peer.id, info: null, declined: false, from: from || null });
  });
}

// Host receives a request from `requesterId` about `targetId`. Answers directly
// if it's about the host itself, otherwise relays to the target peer.
function handleDeviceInfoRequestAtHost(requesterId, targetId) {
  if (!targetId || targetId === (peer && peer.id)) {
    var reply = function(info, declined) {
      var rc = connections.get(requesterId);
      if (rc && rc.data) sendDataIfOpen(rc.data, { type: 'device-info-response', peerId: peer && peer.id, info: info, declined: declined });
    };
    if (!isDeviceInfoSharingEnabled()) { reply(null, true); return; }
    collectDeviceInfo().then(function(info) { reply(info, false); }).catch(function() { reply(null, false); });
    return;
  }
  var tc = connections.get(targetId);
  if (tc && tc.data) sendDataIfOpen(tc.data, { type: 'device-info-request', peerId: targetId, from: requesterId });
}

function updatePeerDeviceInfo(peerId, info, declined) {
  var c = connections.get(peerId);
  if (!c) return;
  c.deviceInfo = { info: info || null, declined: !!declined, at: Date.now() };
}

function onDeviceInfoResponse(peerId, info, declined) {
  updatePeerDeviceInfo(peerId, info, declined);
  if (_deviceInfoPeerId && _deviceInfoPeerId === peerId) _refreshDeviceInfoPopover();
}

// --- Audio check plumbing (mirrors the device-info relay) --------------------

// A peer answers an audio check: sample, wait out the window, sample again.
// Gated on the same sharing consent as device info — it reports on this
// device's playback state, so it is the same promise to the user.
function respondToAudioCheckRequest(from, durationMs) {
  var requesterId = from || roomCode;
  var reply = function(report, declined) {
    var msg = { type: 'audio-check-response', peerId: peer && peer.id, report: report,
                declined: !!declined, from: from || null };
    if (isHost) {
      var rc = connections.get(requesterId);
      if (rc && rc.data) sendDataIfOpen(rc.data, msg);
    } else {
      _sendToHostData(msg);
    }
  };
  if (!isDeviceInfoSharingEnabled()) { reply(null, true); return; }

  var window = Math.max(500, Math.min(Number(durationMs) || AUDIO_CHECK_WINDOW_MS, 10000));
  sampleInboundAudio(requesterId).then(function(before) {
    setTimeout(function() {
      sampleInboundAudio(requesterId).then(function(after) {
        reply(buildAudioCheckReport(before, after), false);
      }).catch(function() { reply({ ok: false, reason: 'sample-failed' }, false); });
    }, window);
  }).catch(function() { reply({ ok: false, reason: 'sample-failed' }, false); });
}

// Host receives an audio-check request from `requesterId` about `targetId`.
function handleAudioCheckRequestAtHost(requesterId, targetId, durationMs) {
  if (!targetId || targetId === (peer && peer.id)) {
    respondToAudioCheckRequest(requesterId, durationMs);
    return;
  }
  var tc = connections.get(targetId);
  if (tc && tc.data) {
    sendDataIfOpen(tc.data, { type: 'audio-check-request', peerId: targetId, from: requesterId, durationMs: durationMs });
  }
}

// Kick off a check against one peer: ask them to measure, and transmit for the
// same window so there is something to measure.
function startAudioCheck(peerId) {
  if (!inRoom || !peerId) return;
  // Only a check still in flight blocks a new one. Once it has a result the
  // button reads "Test again", so a finished (or failed) check must not stop
  // the retry it is offering.
  if (_audioCheck && _audioCheck.peerId === peerId && !_audioCheck.result) return;
  cancelAudioCheck();

  _audioCheck = { peerId: peerId, startedAt: Date.now(), localEnergyStart: null, timer: null };

  if (isHost) {
    var c = connections.get(peerId);
    if (c && c.data) sendDataIfOpen(c.data, { type: 'audio-check-request', durationMs: AUDIO_CHECK_WINDOW_MS });
  } else {
    _sendToHostData({ type: 'audio-check-request', peerId: peerId, durationMs: AUDIO_CHECK_WINDOW_MS });
  }

  // Transmit through the normal talking path so the mic is acquired exactly as a
  // real press would, and measure our own energy across the same window. The
  // peer's reply cannot be scored until this resolves, so hold it as a promise
  // rather than a field the response might race.
  var check = _audioCheck;
  check.localEnergyPromise = new Promise(function(resolve) {
    sampleLocalMicEnergy().then(function(start) {
      setTalking(true);
      setTimeout(function() {
        setTalking(false);
        sampleLocalMicEnergy().then(function(end) {
          resolve((typeof end === 'number' && typeof start === 'number') ? Math.max(0, end - start) : null);
        }).catch(function() { resolve(null); });
      }, AUDIO_CHECK_WINDOW_MS);
    }).catch(function() { resolve(null); });
  });

  _audioCheck.timer = setTimeout(function() {
    if (!_audioCheck) return;
    _audioCheck.result = { status: 'error', headline: 'No response',
                           detail: 'That peer did not answer the check.' };
    _refreshDeviceInfoPopover();
  }, AUDIO_CHECK_TIMEOUT_MS);

  _refreshDeviceInfoPopover();
}

function cancelAudioCheck() {
  if (_audioCheck && _audioCheck.timer) clearTimeout(_audioCheck.timer);
  _audioCheck = null;
}

function onAudioCheckResponse(peerId, report, declined) {
  var check = _audioCheck;
  if (!check || check.peerId !== peerId) return;
  if (check.timer) clearTimeout(check.timer);
  check.report = report || null;

  if (declined) {
    check.result = { status: 'error', headline: 'Declined',
                     detail: 'That peer has diagnostics sharing turned off.' };
    _refreshDeviceInfoPopover();
    return;
  }
  // Score only once our own mic energy for the window is known.
  Promise.resolve(check.localEnergyPromise).then(function(localEnergy) {
    if (_audioCheck !== check) return; // superseded or cancelled
    check.localEnergy = localEnergy;
    check.result = summarizeAudioCheck(report, localEnergy);
    _refreshDeviceInfoPopover();
  });
}

// Ask a remote peer for its device info. Host asks the peer directly; a non-host
// viewer routes the request through the host (which answers or relays).
function requestDeviceInfo(peerId) {
  if (isHost) {
    var c = connections.get(peerId);
    if (c && c.data) sendDataIfOpen(c.data, { type: 'device-info-request' });
  } else {
    _sendToHostData({ type: 'device-info-request', peerId: peerId });
  }
}

// --- "Can you hear me?" audio check (dev mode) -------------------------------
//
// `remote-inbound-rtp` proves our packets ARRIVED at a peer; it cannot prove the
// peer HEARD them. Whether audio was decoded, whether their <audio> element is
// actually playing, and how much of it NetEq had to fabricate are all
// receiver-side facts, so the peer has to measure and report them.
//
// The check: we transmit for a fixed window while the peer samples its own
// inbound stats across the same window and sends back the deltas. Deltas (not
// absolutes) because the link may have been up for minutes.

const AUDIO_CHECK_WINDOW_MS = 2500;
const AUDIO_CHECK_TIMEOUT_MS = 8000;
// Energy is Σ(sample²)·duration; even quiet speech clears this comfortably,
// while a muted or disconnected mic sits at ~0.
const AUDIO_CHECK_MIN_ENERGY = 0.0005;
// Fraction of samples NetEq had to invent. This is measured AFTER FEC recovery
// and jitter-buffer success, so it tracks what was actually heard far better
// than packet loss does.
const AUDIO_CHECK_CONCEAL_GOOD = 0.02;
const AUDIO_CHECK_CONCEAL_POOR = 0.10;

var _audioCheck = null; // { peerId, startedAt, timer, localEnergyStart }

// Read the inbound audio counters for one peer, plus how its playback element is
// configured. `null` when there is no audio link to sample.
async function sampleInboundAudio(peerId) {
  var conn = connections.get(peerId);
  var pcs = audioPeerConnections(conn);
  if (!pcs.length) return null;
  return sampleInboundFromPeerConnections(pcs, document.getElementById('audio-' + peerId));
}

// The stats walk itself, over an arbitrary set of PeerConnections — shared by
// the per-peer audio check and the loopback echo test, which measure the same
// things over different plumbing.
async function sampleInboundFromPeerConnections(pcs, audioEl) {
  if (!pcs || !pcs.length) return null;

  var sample = {
    at: Date.now(),
    energy: 0, samples: 0, concealed: 0, silentConcealed: 0, concealmentEvents: 0,
    packets: 0, packetsLost: 0, jbDelay: 0, jbEmitted: 0,
    synthesizedMs: 0, playoutSamples: 0
  };
  var sawInbound = false;

  for (var i = 0; i < pcs.length; i++) {
    var reports = await pcs[i].getStats();
    reports.forEach(function(r) {
      if (r.type === 'inbound-rtp' && r.kind === 'audio') {
        sawInbound = true;
        sample.energy            += r.totalAudioEnergy || 0;
        sample.samples           += r.totalSamplesReceived || 0;
        sample.concealed         += r.concealedSamples || 0;
        sample.silentConcealed   += r.silentConcealedSamples || 0;
        sample.concealmentEvents += r.concealmentEvents || 0;
        sample.packets           += r.packetsReceived || 0;
        sample.packetsLost       += r.packetsLost || 0;
        sample.jbDelay           += r.jitterBufferDelay || 0;
        sample.jbEmitted         += r.jitterBufferEmittedCount || 0;
      }
      // What the speaker actually rendered — one step past decode.
      if (r.type === 'media-playout') {
        sample.synthesizedMs  += (r.synthesizedSamplesDuration || 0) * 1000;
        sample.playoutSamples += r.totalSamplesCount || 0;
      }
    });
  }
  if (!sawInbound) return null;

  // Element state catches autoplay blocks and a dead output device, which no RTP
  // statistic can see. The sink id itself is a device identifier, so only report
  // whether one is set — never the value.
  var el = audioEl;
  sample.playback = el
    ? { present: true, paused: !!el.paused, muted: !!el.muted, volume: typeof el.volume === 'number' ? el.volume : 1,
        customSink: !!selectedSpeakerDeviceId() }
    : { present: false };
  return sample;
}

// Our own microphone energy over the window, so "you were silent" is
// distinguishable from "your audio never arrived".
async function sampleLocalMicEnergy() {
  var pcs = [];
  connections.forEach(function(c) { pcs = pcs.concat(audioPeerConnections(c)); });
  for (var i = 0; i < pcs.length; i++) {
    var reports = await pcs[i].getStats();
    var energy = null;
    reports.forEach(function(r) {
      if (r.type === 'media-source' && r.kind === 'audio' && typeof r.totalAudioEnergy === 'number') {
        energy = r.totalAudioEnergy;
      }
    });
    if (energy !== null) return energy;
  }
  return null;
}

function _delta(b, a, key) { return Math.max(0, (b[key] || 0) - (a[key] || 0)); }

// Turn two samples into the report we send back to the requester.
//
// A null `before` with a live `after` means the audio link came up *during* the
// window — which is normal, since the requester starts transmitting as it asks,
// and that may be what creates the connection. Everything `after` counted
// accumulated inside the window, so a zero baseline is exactly right; treating
// it as "no link" would report a false negative on a perfectly healthy peer.
function buildAudioCheckReport(before, after) {
  if (!after) return { ok: false, reason: 'no-audio-link' };
  if (!before) before = { at: after.at - AUDIO_CHECK_WINDOW_MS };
  var samples = _delta(after, before, 'samples');
  var jbEmitted = _delta(after, before, 'jbEmitted');
  var jbDelay = _delta(after, before, 'jbDelay');
  return {
    ok: true,
    windowMs: Math.max(0, after.at - before.at),
    energy: _delta(after, before, 'energy'),
    samples: samples,
    concealed: _delta(after, before, 'concealed'),
    silentConcealed: _delta(after, before, 'silentConcealed'),
    concealmentEvents: _delta(after, before, 'concealmentEvents'),
    packets: _delta(after, before, 'packets'),
    packetsLost: _delta(after, before, 'packetsLost'),
    jitterBufferMs: jbEmitted > 0 ? Math.round((jbDelay / jbEmitted) * 1000) : null,
    synthesizedMs: Math.round(_delta(after, before, 'synthesizedMs')),
    playback: after.playback || null
  };
}

// Verdict, computed by the requester. `localEnergy` is our own mic energy over
// the same window — without it, "nothing arrived" and "you said nothing" look
// identical from the peer's report.
//
// Returns { status: 'good'|'choppy'|'bad'|'silent'|'unheard'|'error', … }.
function summarizeAudioCheck(report, localEnergy) {
  if (!report || !report.ok) {
    return { status: 'error', headline: 'No audio link to that peer',
             detail: 'They have no audio connection from you to measure.' };
  }
  var pb = report.playback || {};
  if (pb.present === false) {
    return { status: 'unheard', headline: 'Not being played',
             detail: 'Your stream reached them but is not attached to any audio output.' };
  }
  if (pb.paused || pb.muted || pb.volume === 0) {
    var why = pb.muted ? 'muted' : pb.paused ? 'paused' : 'at zero volume';
    return { status: 'unheard', headline: 'Their playback is ' + why,
             detail: 'Audio is arriving, but their end is not playing it' +
                     (pb.paused ? ' — often a blocked autoplay.' : '.') };
  }
  var weSpoke = typeof localEnergy !== 'number' || localEnergy > AUDIO_CHECK_MIN_ENERGY;
  if (report.energy <= AUDIO_CHECK_MIN_ENERGY) {
    if (!weSpoke) {
      return { status: 'silent', headline: 'No sound was sent',
               detail: 'Your microphone picked up nothing — try again and speak during the test.' };
    }
    return { status: 'unheard', headline: 'They received silence',
             detail: 'You were speaking, but no audio energy reached them.' };
  }
  var conceal = report.samples > 0 ? report.concealed / report.samples : 0;
  var pct = (conceal * 100).toFixed(1);
  if (conceal < AUDIO_CHECK_CONCEAL_GOOD) {
    return { status: 'good', headline: 'They hear you clearly',
             detail: 'Only ' + pct + '% of audio needed filling in.', concealPercent: conceal * 100 };
  }
  if (conceal < AUDIO_CHECK_CONCEAL_POOR) {
    return { status: 'choppy', headline: 'They hear you, but it is choppy',
             detail: pct + '% of audio had to be filled in across ' + report.concealmentEvents + ' dropout(s).',
             concealPercent: conceal * 100 };
  }
  return { status: 'bad', headline: 'They hear you badly',
           detail: pct + '% of audio had to be filled in across ' + report.concealmentEvents + ' dropout(s).',
           concealPercent: conceal * 100 };
}

// --- Remote debug logs (dev mode) --------------------------------------------
//
// A device-info snapshot answers "what is that device?"; it cannot answer "what
// happened on it". That needs the peer's own log stream — every console line,
// uncaught error and rejection the app produced — which only that device can
// see. So a debugging viewer asks, the peer's device raises an explicit
// authorization prompt, and nothing is captured or sent until the person there
// allows it.
//
// Consent is per session and deliberately NOT the global device-info
// preference: a snapshot is one bounded payload, a log stream is open-ended and
// carries whatever the app happens to print. So it is re-authorized every time,
// auto-expires, and the sharing device keeps a visible banner with a Stop
// button for as long as it runs. An explicit global "declined" still wins —
// someone who refused diagnostics outright is never prompted again.

const REMOTE_LOG_MAX_MS       = 10 * 60 * 1000; // a session stops itself after this
const REMOTE_LOG_FLUSH_MS     = 400;            // batching interval on the sharing device
const REMOTE_LOG_BATCH_MAX    = 40;             // entries per `log-entries` message
const REMOTE_LOG_QUEUE_MAX    = 200;            // unsent entries held before dropping the oldest
const REMOTE_LOG_MSG_MAX      = 400;            // characters per line
const REMOTE_LOG_VIEW_MAX     = 1000;           // entries the viewer keeps per peer
const REMOTE_LOG_REQUEST_TIMEOUT_MS = 60000;    // give the person time to answer the prompt
const REMOTE_LOG_DECLINE_COOLDOWN_MS = 2 * 60 * 1000; // a refusal is not re-askable straight away

// Sharing device (the one being debugged).
var _logShare        = null; // { requesterId, startedAt, queue, dropped, flushTimer, expiryTimer, sent }
var _logSharePrompt  = null; // { requesterId, pseudo, at } — pending authorization
var _logCaptureRestore = null;
var _logCaptureBusy  = false; // re-entrancy guard: sending can itself log
var _logDeclineCooldown = new Map(); // peerId -> "do not ask again before" timestamp

// Viewer device (the one debugging).
var _remoteLogSessions   = new Map(); // peerId -> { state, entries, startedAt, note, timer }
var _remoteLogViewPeerId = null;      // peer whose log panel is open

function logTimestamp() {
  var now = new Date();
  return now.toTimeString().slice(0, 8) + '.' + String(now.getMilliseconds()).padStart(3, '0');
}

function truncateLogMessage(msg) {
  var s = String(msg == null ? '' : msg);
  return s.length > REMOTE_LOG_MSG_MAX ? s.slice(0, REMOTE_LOG_MSG_MAX) + '…' : s;
}

// Peer-supplied text is untrusted: bound it here, and render it with
// textContent everywhere so it can never be markup.
function sanitizeLogPseudo(name) {
  if (typeof name !== 'string') return null;
  var s = name.trim().slice(0, 40);
  return s || null;
}

function peerDisplayName(peerId) {
  var c = peerId ? connections.get(peerId) : null;
  return (c && c.pseudo) || (peerId ? shortId(peerId) : 'a peer');
}

// One console argument as a line of text. Errors keep the head of their stack —
// that is usually the whole point of asking for the log.
function formatLogArg(a) {
  if (typeof a === 'string') return a;
  if (a === null) return 'null';
  if (a === undefined) return 'undefined';
  if (a instanceof Error) {
    var head = (a.name || 'Error') + ': ' + a.message;
    var frames = a.stack ? String(a.stack).split('\n').slice(1, 4).map(function(l) { return l.trim(); }) : [];
    return frames.length ? head + ' | ' + frames.join(' ⏎ ') : head;
  }
  if (typeof a === 'object') {
    try { return JSON.stringify(a); } catch (_) { return String(a); }
  }
  return String(a);
}

// --- Sharing side ------------------------------------------------------------

function logSharingActive() { return !!_logShare; }

// Route a reply (response / entries / end) back to the requester: the host
// answers it directly, a non-host hands it to the host to relay — the same path
// the device-info round trip uses.
function sendLogReply(requesterId, msg) {
  var full = Object.assign({ peerId: peer && peer.id, from: requesterId || null }, msg);
  if (isHost) {
    var rc = requesterId ? connections.get(requesterId) : null;
    return !!(rc && rc.data && sendDataIfOpen(rc.data, full));
  }
  return _sendToHostData(full);
}

function sendLogBatches(requesterId, entries) {
  var ok = true;
  for (var i = 0; i < entries.length; i += REMOTE_LOG_BATCH_MAX) {
    ok = sendLogReply(requesterId, { type: 'log-entries', entries: entries.slice(i, i + REMOTE_LOG_BATCH_MAX) }) && ok;
  }
  return ok;
}

// A viewer wants this device's logs. Never starts anything on its own: it either
// refuses outright or raises the authorization prompt.
function handleLogSessionRequest(requesterId, requesterPseudo) {
  var from = requesterId || roomCode;
  if (!from) return;
  if (IS_TINY_EMBED || !inRoom || deviceInfoConsent() === 'declined') {
    sendLogReply(from, { type: 'log-session-response', granted: false, reason: 'declined' });
    return;
  }
  // Saying no sticks for a while: without this, a peer can re-raise the prompt
  // the instant it is dismissed and badger someone into accepting.
  var declinedUntil = _logDeclineCooldown.get(from) || 0;
  if (Date.now() < declinedUntil) {
    sendLogReply(from, { type: 'log-session-response', granted: false, reason: 'declined' });
    return;
  }
  if (_logShare) {
    // Already streaming: same viewer is a no-op, a second one is refused rather
    // than silently fanning this device's log out to two places.
    if (_logShare.requesterId !== from) {
      sendLogReply(from, { type: 'log-session-response', granted: false, reason: 'busy' });
    }
    return;
  }
  if (_logSharePrompt) {
    // One prompt at a time — a second request must not swap out the name the
    // person is deciding about.
    if (_logSharePrompt.requesterId !== from) {
      sendLogReply(from, { type: 'log-session-response', granted: false, reason: 'busy' });
    }
    return;
  }
  _logSharePrompt = {
    requesterId: from,
    pseudo: sanitizeLogPseudo(requesterPseudo) || peerDisplayName(from),
    at: Date.now()
  };
  renderLogConsentPrompt();
}

function acceptLogSessionRequest() {
  var p = _logSharePrompt;
  if (!p) return;
  _logSharePrompt = null;
  renderLogConsentPrompt();
  startLogSharing(p.requesterId);
}

function declineLogSessionRequest() {
  var p = _logSharePrompt;
  if (!p) return;
  _logSharePrompt = null;
  _logDeclineCooldown.set(p.requesterId, Date.now() + REMOTE_LOG_DECLINE_COOLDOWN_MS);
  renderLogConsentPrompt();
  sendLogReply(p.requesterId, { type: 'log-session-response', granted: false, reason: 'declined' });
}

function dismissLogConsentPrompt() {
  if (!_logSharePrompt) return;
  _logSharePrompt = null;
  renderLogConsentPrompt();
}

function startLogSharing(requesterId) {
  if (_logShare) stopLogSharing('superseded');
  _logShare = {
    requesterId: requesterId,
    startedAt: Date.now(),
    queue: [], dropped: 0, failures: 0,
    flushTimer: null, expiryTimer: null
  };
  sendLogReply(requesterId, { type: 'log-session-response', granted: true, expiresInMs: REMOTE_LOG_MAX_MS });

  // Ship what already happened, not just what happens next — the interesting
  // failure is usually already in the ring buffer by the time anyone asks.
  var backfill = [logContextEntry()].concat(_devLogBuffer.slice(-REMOTE_LOG_QUEUE_MAX).map(function(e) {
    return { t: e.t, msg: truncateLogMessage(e.msg), lvl: e.lvl };
  }));
  sendLogBatches(requesterId, backfill);

  installLogCapture();
  _logShare.flushTimer  = setInterval(flushLogShareQueue, REMOTE_LOG_FLUSH_MS);
  _logShare.expiryTimer = setTimeout(function() { stopLogSharing('expired'); }, REMOTE_LOG_MAX_MS);
  updateLogShareIndicator();
}

// What the log is FROM — a stream of lines with no idea which build or platform
// produced them is a lot less useful.
function logContextEntry() {
  var bits = [
    'remote log started',
    'v' + (typeof VOXAL_VERSION !== 'undefined' ? VOXAL_VERSION : '?'),
    _detectAppSetup(),
    isHost ? 'host' : 'peer'
  ];
  return { t: logTimestamp(), msg: '— ' + bits.join(' · ') + ' —', lvl: 'info' };
}

// `reason` is reported to the viewer so an ended session says why it ended.
function stopLogSharing(reason) {
  var s = _logShare;
  if (!s) return;
  _logShare = null;
  if (s.flushTimer)  clearInterval(s.flushTimer);
  if (s.expiryTimer) clearTimeout(s.expiryTimer);
  removeLogCapture();
  if (reason !== 'peer-gone') {
    if (s.queue.length) sendLogBatches(s.requesterId, s.queue.splice(0, s.queue.length));
    sendLogReply(s.requesterId, { type: 'log-session-end', reason: reason || 'stopped' });
  }
  updateLogShareIndicator();
}

// The viewer asked to stop (or cancelled a pending request).
function handleLogSessionStop(requesterId) {
  var from = requesterId || roomCode;
  if (_logSharePrompt && _logSharePrompt.requesterId === from) dismissLogConsentPrompt();
  if (_logShare && _logShare.requesterId === from) stopLogSharing('stopped-by-viewer');
}

function captureLogLine(lvl, args) {
  var s = _logShare;
  if (!s || _logCaptureBusy) return;
  var msg;
  try { msg = args.map(formatLogArg).join(' '); } catch (_) { return; }
  if (!msg) return;
  if (s.queue.length >= REMOTE_LOG_QUEUE_MAX) { s.queue.shift(); s.dropped++; }
  s.queue.push({ t: logTimestamp(), msg: truncateLogMessage(msg), lvl: lvl });
}

function flushLogShareQueue() {
  var s = _logShare;
  if (!s || !s.queue.length) return;
  var batch = s.queue.splice(0, REMOTE_LOG_BATCH_MAX);
  if (s.dropped) {
    batch.unshift({ t: logTimestamp(), msg: '… ' + s.dropped + ' line(s) dropped (logging faster than the link)', lvl: 'warn' });
    s.dropped = 0;
  }
  // Sending can itself log (PeerJS warns on a closed channel), which would feed
  // the capture that produced this batch and never settle. Hold the hook off.
  _logCaptureBusy = true;
  var ok;
  try { ok = sendLogReply(s.requesterId, { type: 'log-entries', entries: batch }); }
  finally { _logCaptureBusy = false; }
  if (ok) { s.failures = 0; return; }
  // The link to the viewer is gone; give it a couple of ticks, then give up
  // rather than capturing into a queue nobody will ever read.
  if (++s.failures >= 3) stopLogSharing('peer-gone');
}

// Capture everything the page prints, not just devLog(): third-party warnings
// (PeerJS, the browser) and uncaught errors are exactly what is missing when
// someone says "it just stopped working". devLog also goes to the console, so
// hooking the console alone captures it without duplicating it.
function installLogCapture() {
  if (_logCaptureRestore) return;
  var methods = ['log', 'info', 'warn', 'error', 'debug'];
  var saved = {};
  methods.forEach(function(m) {
    if (typeof console[m] !== 'function') return;
    saved[m] = console[m];
    console[m] = function() {
      try { captureLogLine(m === 'debug' || m === 'log' ? 'info' : m, Array.prototype.slice.call(arguments)); } catch (_) {}
      return saved[m].apply(console, arguments);
    };
  });
  var onError = function(e) {
    captureLogLine('error', ['Uncaught ' + (e && e.message ? e.message : 'error')
      + (e && e.filename ? ' @ ' + e.filename + ':' + (e.lineno || 0) : '')]);
  };
  var onRejection = function(e) { captureLogLine('error', ['Unhandled rejection:', e && e.reason]); };
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);

  _logCaptureRestore = function() {
    methods.forEach(function(m) { if (saved[m]) console[m] = saved[m]; });
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}

function removeLogCapture() {
  if (!_logCaptureRestore) return;
  var restore = _logCaptureRestore;
  _logCaptureRestore = null;
  try { restore(); } catch (_) {}
}

function renderLogConsentPrompt() {
  var el = document.getElementById('log-consent-prompt');
  if (!el) return;
  var p = _logSharePrompt;
  el.classList.toggle('hidden', !p);
  if (!p) return;
  var who = document.getElementById('log-consent-who');
  if (who) who.textContent = p.pseudo;
}

function updateLogShareIndicator() {
  var el = document.getElementById('log-share-indicator');
  if (!el) return;
  el.classList.toggle('hidden', !_logShare);
  if (!_logShare) return;
  var who = document.getElementById('log-share-with');
  if (who) who.textContent = peerDisplayName(_logShare.requesterId);
}

// --- Viewer side -------------------------------------------------------------

// Route a control message (request / stop) to the target: the host talks to it
// directly, a non-host addresses it through the host.
function sendLogControlMessage(targetId, msg) {
  var full = Object.assign({ fromPseudo: displayPseudoForSelf() }, msg);
  if (isHost) {
    var c = targetId ? connections.get(targetId) : null;
    return !!(c && c.data && sendDataIfOpen(c.data, full));
  }
  if (!targetId || targetId === roomCode) return _sendToHostData(full);
  return _sendToHostData(Object.assign({ peerId: targetId }, full));
}

function remoteLogSession(peerId) { return _remoteLogSessions.get(peerId) || null; }

function requestRemoteLogs(peerId) {
  if (!inRoom || !peerId || peerId === 'self' || peerId === (peer && peer.id)) return;
  var existing = _remoteLogSessions.get(peerId);
  if (existing && (existing.state === 'requesting' || existing.state === 'active')) return;

  // A new session replays the peer's ring buffer, so keeping the previous
  // entries would show that overlap twice. Start clean.
  var session = existing || { entries: [] };
  session.entries = [];
  session.state = 'requesting';
  session.note = null;
  session.startedAt = Date.now();
  if (session.timer) clearTimeout(session.timer);
  _remoteLogSessions.set(peerId, session);

  if (!sendLogControlMessage(peerId, { type: 'log-session-request' })) {
    session.state = 'ended';
    session.note = 'Could not reach that peer.';
  } else {
    session.timer = setTimeout(function() {
      var s = _remoteLogSessions.get(peerId);
      if (!s || s.state !== 'requesting') return;
      s.state = 'ended';
      s.note = 'No answer — nobody responded to the prompt.';
      _refreshRemoteLogUi(peerId);
    }, REMOTE_LOG_REQUEST_TIMEOUT_MS);
  }
  _refreshRemoteLogUi(peerId);
}

function stopRemoteLogs(peerId) {
  var session = _remoteLogSessions.get(peerId);
  sendLogControlMessage(peerId, { type: 'log-session-stop' });
  if (!session) return;
  if (session.timer) clearTimeout(session.timer);
  session.timer = null;
  session.state = 'ended';
  session.note = 'Stopped.';
  _refreshRemoteLogUi(peerId);
}

function onRemoteLogResponse(peerId, granted, reason) {
  var session = _remoteLogSessions.get(peerId);
  if (!session) return;
  if (session.timer) { clearTimeout(session.timer); session.timer = null; }
  if (granted) {
    session.state = 'active';
    session.note = null;
    _refreshRemoteLogUi(peerId);
    return;
  }
  session.state = 'denied';
  session.note = reason === 'busy'
    ? 'That device is already sharing its log with someone else.'
    : 'They declined.';
  _refreshRemoteLogUi(peerId);
}

function onRemoteLogEntries(peerId, entries) {
  var session = _remoteLogSessions.get(peerId);
  // Never requested, already stopped, or malformed — a peer cannot push its log
  // at us just by sending the message.
  if (!session || session.state !== 'active' || !Array.isArray(entries)) return;
  var clean = entries.filter(function(e) { return e && typeof e === 'object'; }).map(function(e) {
    return {
      t:   typeof e.t === 'string' ? e.t.slice(0, 16) : logTimestamp(),
      msg: truncateLogMessage(e.msg),
      lvl: (e.lvl === 'warn' || e.lvl === 'error') ? e.lvl : 'info'
    };
  });
  if (!clean.length) return;
  session.entries = session.entries.concat(clean);
  if (session.entries.length > REMOTE_LOG_VIEW_MAX) {
    session.entries = session.entries.slice(-REMOTE_LOG_VIEW_MAX);
  }
  if (_remoteLogViewPeerId === peerId) _appendRemoteLogEntries(clean);
  _refreshRemoteLogUi(peerId, true);
}

function onRemoteLogEnd(peerId, reason) {
  var session = _remoteLogSessions.get(peerId);
  if (!session) return;
  if (session.timer) { clearTimeout(session.timer); session.timer = null; }
  session.state = 'ended';
  session.note = reason === 'expired' ? 'Session expired on their device.'
    : reason === 'left' ? 'They left the room.'
    : reason === 'peer-gone' ? 'The link to that peer dropped.'
    : 'They stopped sharing.';
  _refreshRemoteLogUi(peerId);
}

// Host receives a viewer's control message about `targetId`: answer for itself,
// otherwise relay to the target.
function handleLogControlAtHost(requesterId, targetId, type, fromPseudo) {
  var self = peer && peer.id;
  if (!targetId || targetId === self) {
    if (type === 'log-session-request') handleLogSessionRequest(requesterId, fromPseudo);
    else handleLogSessionStop(requesterId);
    return;
  }
  var tc = connections.get(targetId);
  if (!tc || !tc.data) return;
  var rc = connections.get(requesterId);
  sendDataIfOpen(tc.data, {
    type: type,
    peerId: targetId,
    from: requesterId,
    // Prefer the roster's name for the requester over their own claim.
    fromPseudo: (rc && rc.pseudo) || sanitizeLogPseudo(fromPseudo) || null
  });
}

// Target -> viewer, seen by the host: relay when the request came from another
// peer, otherwise the host is the viewer and handles it itself.
function handleLogReplyAtHost(targetId, msg) {
  if (msg.from && msg.from !== (peer && peer.id)) {
    var rc = connections.get(msg.from);
    if (rc && rc.data) sendDataIfOpen(rc.data, Object.assign({}, msg, { peerId: targetId }));
    return;
  }
  handleLogReplyMessage(targetId, msg);
}

// Dispatch a target's reply (response / entries / end) arriving at the viewer.
function handleLogReplyMessage(peerId, msg) {
  if (msg.type === 'log-session-response') onRemoteLogResponse(peerId, !!msg.granted, msg.reason);
  else if (msg.type === 'log-session-end')  onRemoteLogEnd(peerId, msg.reason);
  else if (msg.type === 'log-entries')      onRemoteLogEntries(peerId, msg.entries);
}

// A peer disappeared: end anything pointed at it in both directions.
function noteLogPeerGone(peerId) {
  if (!peerId) return;
  if (_logSharePrompt && _logSharePrompt.requesterId === peerId) dismissLogConsentPrompt();
  if (_logShare && _logShare.requesterId === peerId) stopLogSharing('peer-gone');
  var session = _remoteLogSessions.get(peerId);
  if (session && (session.state === 'requesting' || session.state === 'active')) {
    onRemoteLogEnd(peerId, 'peer-gone');
  }
}

function resetRemoteLogState() {
  dismissLogConsentPrompt();
  stopLogSharing('left');
  _logDeclineCooldown.clear();
  _remoteLogSessions.forEach(function(s) { if (s.timer) clearTimeout(s.timer); });
  _remoteLogSessions.clear();
  closeRemoteLogPanel();
}

// --- Viewer UI ---------------------------------------------------------------

function _remoteLogButton(label, onClick) {
  var btn = document.createElement('button');
  btn.className = 'audio-check-btn remote-log-btn';
  btn.textContent = label;
  btn.addEventListener('click', function(e) { e.stopPropagation(); onClick(); });
  return btn;
}

// The device-info popover's log section. Sessions live outside the popover, so
// closing it (which updatePeerList does routinely) never stops a stream.
function _buildRemoteLogSection(peerId) {
  var wrap = document.createElement('div');
  wrap.className = 'remote-log';

  var head = document.createElement('div');
  head.className = 'di-section';
  head.textContent = tr('js.debug_logs', '🪵 Debug logs');
  wrap.appendChild(head);

  var session = _remoteLogSessions.get(peerId);
  var state = session ? session.state : 'idle';
  var count = session ? session.entries.length : 0;

  if (state === 'requesting') {
    var pending = document.createElement('div');
    pending.className = 'audio-check-pending';
    pending.textContent = tr('js.waiting_for_them_to_allow_it', 'Waiting for them to allow it…');
    wrap.appendChild(pending);
    wrap.appendChild(_remoteLogButton('Cancel', function() { stopRemoteLogs(peerId); }));
    return wrap;
  }

  if (state === 'active') {
    var live = document.createElement('div');
    live.className = 'remote-log-live';
    live.textContent = '● Streaming — ' + count + ' line' + (count === 1 ? '' : 's');
    wrap.appendChild(live);
    wrap.appendChild(_remoteLogButton('Open log', function() { showRemoteLogPanel(peerId); }));
    wrap.appendChild(_remoteLogButton('Stop', function() { stopRemoteLogs(peerId); }));
    return wrap;
  }

  wrap.appendChild(_remoteLogButton(count ? 'Request again' : 'Request debug logs', function() {
    requestRemoteLogs(peerId);
  }));
  if (count) {
    wrap.appendChild(_remoteLogButton('Open log (' + count + ')', function() { showRemoteLogPanel(peerId); }));
  }
  var note = document.createElement('div');
  note.className = 'remote-log-hint';
  note.textContent = (session && session.note)
    ? session.note + ' They must allow it on their device.'
    : 'They must allow it on their device first.';
  wrap.appendChild(note);
  return wrap;
}

function _refreshRemoteLogUi(peerId, entriesOnly) {
  if (_remoteLogViewPeerId === peerId) _updateRemoteLogPanelStatus();
  if (entriesOnly) return;
  if (_deviceInfoPeerId && _deviceInfoPeerId === peerId) _refreshDeviceInfoPopover();
}

function showRemoteLogPanel(peerId) {
  var panel = document.getElementById('remote-log-panel');
  if (!panel) return;
  _remoteLogViewPeerId = peerId;
  var title = document.getElementById('remote-log-title');
  if (title) title.textContent = '🪵 ' + peerDisplayName(peerId);
  var entries = document.getElementById('remote-log-entries');
  if (entries) {
    entries.innerHTML = '';
    var session = _remoteLogSessions.get(peerId);
    (session ? session.entries : []).slice(-REMOTE_LOG_VIEW_MAX).forEach(function(e) {
      appendDevLogEntryToContainer(entries, e);
    });
  }
  panel.classList.remove('hidden');
  _updateRemoteLogPanelStatus();
}

function closeRemoteLogPanel() {
  var panel = document.getElementById('remote-log-panel');
  if (panel) panel.classList.add('hidden');
  _remoteLogViewPeerId = null;
}

function _appendRemoteLogEntries(entries) {
  var container = document.getElementById('remote-log-entries');
  if (!container) return;
  entries.forEach(function(e) { appendDevLogEntryToContainer(container, e); });
}

function _updateRemoteLogPanelStatus() {
  var status = document.getElementById('remote-log-status');
  if (!status) return;
  var session = _remoteLogViewPeerId ? _remoteLogSessions.get(_remoteLogViewPeerId) : null;
  if (!session) { status.textContent = ''; return; }
  var count = session.entries.length;
  status.textContent = (session.state === 'active' ? tr('js.live', '● live') : session.state === 'requesting' ? tr('js.waiting', 'waiting') : tr('js.ended', 'ended'))
    + ' · ' + tr('js.lines_count', { one: '{n} line', other: '{n} lines' }, { n: count });
  status.classList.toggle('live', session.state === 'active');
}

function remoteLogAsText(peerId) {
  var session = _remoteLogSessions.get(peerId);
  if (!session) return '';
  return session.entries.map(function(e) {
    return e.t + '  ' + (e.lvl === 'info' ? '' : e.lvl.toUpperCase() + ' ') + e.msg;
  }).join('\n');
}

// The self row has no single peer link, so summarize the WebRTC link stats
// across all current connections (mean RTT, worst packet loss) — this is what
// lets the Network section show latency/loss on your own row too.
function _aggregateLinkStats() {
  var rtts = [], losses = [], outLosses = [];
  connections.forEach(function(c) {
    if (!c || !c.webrtcStats) return;
    if (typeof c.webrtcStats.rttMs === 'number') rtts.push(c.webrtcStats.rttMs);
    if (typeof c.webrtcStats.lossPercent === 'number') losses.push(c.webrtcStats.lossPercent);
    if (typeof c.webrtcStats.outLossPercent === 'number') outLosses.push(c.webrtcStats.outLossPercent);
  });
  if (!rtts.length && !losses.length && !outLosses.length) return null;
  var stats = {};
  if (rtts.length) stats.rttMs = Math.round(rtts.reduce(function(a, b) { return a + b; }, 0) / rtts.length);
  if (losses.length) stats.lossPercent = Math.max.apply(null, losses);
  if (outLosses.length) stats.outLossPercent = Math.max.apply(null, outLosses);
  return stats;
}

function _fmtBytes(n) {
  if (typeof n !== 'number' || !isFinite(n)) return null;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
  return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

function _diRow(label, value) {
  var row = document.createElement('div');
  row.className = 'di-row';
  var k = document.createElement('span');
  k.className = 'di-key';
  k.textContent = label;
  var v = document.createElement('span');
  v.className = 'di-val';
  v.textContent = (value === null || value === undefined || value === '') ? '—' : String(value);
  row.appendChild(k);
  row.appendChild(v);
  return row;
}

function _diSection(icon, title) {
  var h = document.createElement('div');
  h.className = 'di-section';
  h.textContent = icon + ' ' + title;
  return h;
}

// Build the panel body from a self-reported snapshot merged with locally-known
// WebRTC link stats (rtt / packet loss) the viewer measured for that peer.
function _renderDeviceInfo(container, info, wstats) {
  container.innerHTML = '';
  var d = (info && info.device) || {};
  var a = (info && info.audio) || {};
  var n = (info && info.network) || {};
  var bat = n.battery || {};

  container.appendChild(_diSection('📱', 'Device'));
  var deviceLine = d.type || null;
  if (d.type && d.arch) deviceLine = d.type + ' · ' + d.arch;
  container.appendChild(_diRow('Type', deviceLine));
  container.appendChild(_diRow('OS', d.os ? (d.os + (d.osVersion ? ' ' + d.osVersion : '')) : null));
  container.appendChild(_diRow('App', d.setup ? (d.setup + (d.appVersion ? ' · v' + d.appVersion : '')) : null));
  container.appendChild(_diRow('Timezone', d.timezone));
  container.appendChild(_diRow('CPU', d.cpuApp != null ? (d.cpuApp + '% / ' + d.cpuTotal + '%')
    : (d.cores != null ? d.cores + ' cores (usage N/A)' : 'N/A')));
  var memStr = null;
  if (d.memApp != null || d.memTotal != null) {
    memStr = (d.memApp != null ? _fmtBytes(d.memApp) : '—') + ' / ' + (d.memTotal != null ? _fmtBytes(d.memTotal) : '—');
  }
  container.appendChild(_diRow('Memory', memStr));

  container.appendChild(_diSection('🎤', 'Audio'));
  container.appendChild(_diRow('Microphone', a.micName ? (a.micName + (a.micConnection ? ' · ' + a.micConnection : '')) : (a.micName === null ? 'Not acquired' : null)));
  container.appendChild(_diRow('Headset', a.headset === true ? 'Yes' : a.headset === false ? 'No' : null));
  container.appendChild(_diRow('Sample rate', a.sampleRate ? (a.sampleRate / 1000).toFixed(a.sampleRate % 1000 ? 1 : 0) + ' kHz' : null));
  container.appendChild(_diRow('Channels', a.channels === 1 ? 'Mono' : a.channels === 2 ? 'Stereo' : a.channels ? a.channels + ' ch' : null));
  container.appendChild(_diRow('Volume', typeof a.volume === 'number' ? Math.round(a.volume * 100) + '%' : null));

  container.appendChild(_diSection('🌐', 'Network'));
  container.appendChild(_diRow('Connection', n.connType));
  container.appendChild(_diRow('Signal', n.signal));
  var latency = (wstats && typeof wstats.rttMs === 'number') ? wstats.rttMs + ' ms (link)'
    : (typeof n.rttMs === 'number' ? n.rttMs + ' ms' : null);
  container.appendChild(_diRow('Latency', latency));
  // Both directions: "in" is what we fail to receive, "out" is what the peer
  // reports missing from the stream we send it (i.e. why they can't hear us).
  var lossParts = [];
  if (wstats && typeof wstats.lossPercent === 'number') lossParts.push('↓ ' + wstats.lossPercent.toFixed(1) + '%');
  if (wstats && typeof wstats.outLossPercent === 'number') lossParts.push('↑ ' + wstats.outLossPercent.toFixed(1) + '%');
  container.appendChild(_diRow('Packet loss', lossParts.length ? lossParts.join(' · ') : null));
  var batStr = null;
  if (bat.present) {
    batStr = bat.level + '%' + (bat.charging ? ' ⚡ charging' : '')
      + (bat.lowPower ? ' · low power' : '')
      + (bat.background ? ' · background' : '');
  } else if (bat.lowPower) {
    batStr = 'Low power mode';
  }
  container.appendChild(_diRow('Battery', batStr));
}

function _refreshDeviceInfoPopover() {
  var popover = document.getElementById('device-info-popover');
  if (!popover) return;
  var body = popover.querySelector('.di-body');
  if (!body) return;
  var isSelf = _deviceInfoPeerId === 'self';

  if (isSelf) {
    // The sharing preference gates our own device too — when off, this device
    // neither collects nor shows diagnostics, so the toggle has a visible effect.
    if (!isDeviceInfoSharingEnabled()) {
      body.innerHTML = '';
      var off = document.createElement('div');
      off.className = 'di-empty';
      off.textContent = tr('js.device_sharing_is_off_turn_on_share_device_i', 'Device sharing is off. Turn on “Share device info in dev mode” in Settings → Advanced to collect diagnostics.');
      body.appendChild(off);
      return;
    }
    collectDeviceInfo().then(function(info) {
      if (_deviceInfoPeerId !== 'self') return;
      _renderDeviceInfo(body, info, _aggregateLinkStats());
      var ks = keyedStatus();
      var kw = document.createElement('div');
      kw.appendChild(_diSection('🎬', 'Drawn scene'));
      kw.appendChild(_diRow('Let others draw my scene', ks.state === 'off' ? 'Off' : 'On'));
      kw.appendChild(_diRow('Status', ks.state === 'off' ? null : (keyedStatusText(ks) || null)));
      body.appendChild(kw);
    });
    return;
  }

  var conn = connections.get(_deviceInfoPeerId);
  var stored = conn && conn.deviceInfo;
  var wstats = conn && conn.webrtcStats;
  var info = stored && stored.info ? stored.info : null;

  // Always render — even before the peer's self-report arrives or when it's
  // declined — so the viewer still sees the link stats (latency/packet loss) it
  // measured locally for this peer, rather than a blank "requesting" panel.
  _renderDeviceInfo(body, info, wstats);

  var note = null;
  if (stored && stored.declined) {
    note = 'This peer has device sharing turned off — showing link stats only.';
  } else if (!info) {
    note = 'Requesting device info…';
  }
  if (note) {
    var el = document.createElement('div');
    el.className = 'di-empty';
    el.style.marginTop = '8px';
    el.textContent = note;
    body.appendChild(el);
  }

  body.appendChild(_buildKeyedSection(_deviceInfoPeerId));
  body.appendChild(_buildAudioCheckSection(_deviceInfoPeerId));
  body.appendChild(_buildRemoteLogSection(_deviceInfoPeerId));
}

// "Let others draw my scene", as it stands with ONE peer: what our camera sends
// them, and what theirs does here. Read live from the same state the tracks are
// chosen by (keyedFor(), _keyedReceivers), so it can say why a peer is still on
// the plain composite.
function _keyedSendingState(peerId) {
  if (!keyedSubjectOnlyOn()) return 'Off (setting)';
  if (!localVideoActive || !localVideoStream) return 'Camera off';
  if (videoBackgroundMode().indexOf('preset:') !== 0 || !localVideoStream._effectsProcessor) {
    return 'Composite (no animated scene)';
  }
  if (localVideoViaRelay()) {
    if (!peerKeyableOverRelay(peerId)) return 'Composite (through the relay, which their app or the host cannot key)';
    var a = _keyedAcks.get(peerId);
    if (_keyedSfu && a && a.ok && a.call === KEYED_SFU_CALL && Date.now() - a.at <= KEYED_ACK_TTL_MS) {
      return 'Scene drawn on their device (keyed track through the relay)';
    }
    return 'Composite (through the relay; waiting for their device to confirm)';
  }
  if (!peerSupports(peerId, KEYED_VIDEO_CAP)) return 'Composite (their app cannot draw scenes)';
  if (!keyedRelayCapable(peerId)) return 'Composite (their connection cannot)';
  if (keyedFor(peerId)) return 'Scene drawn on their device';
  return 'Composite (waiting for their device to confirm)';
}

function _keyedReceivingState(peerId) {
  var conn = connections.get(peerId);
  var entry = _keyedReceivers.get(peerId);
  if (entry) {
    if (entry.gaveUp) return 'Gave up (' + entry.gaveUp + ')';
    if (entry.state === 'ready') {
      var st = _keyedStageShape.get(peerId);
      var via = remoteVideoViaRelay(conn) ? (keyedSfuPulling(conn) ? ' · keyed track from the relay' : ' · relay, on their composite') : '';
      return 'Drawing their scene here' + via + (st && st.want ? ' · filling the tile (' + st.want.toFixed(2) + ')' : '');
    }
    return entry.state === 'closing' ? 'Going back to their composite' : 'Starting';
  }
  if (conn && conn.keyedOffer && conn.keyedOffer.scene) return 'Offered, not drawing (' + (keyedReceiveEligible(peerId, conn) ? 'waiting' : 'not eligible here') + ')';
  return conn && conn.videoActive ? 'Plain picture' : 'No camera';
}

function _buildKeyedSection(peerId) {
  var wrap = document.createElement('div');
  wrap.appendChild(_diSection('🎬', 'Drawn scene'));
  var conn = connections.get(peerId);
  wrap.appendChild(_diRow('Their app', peerSupports(peerId, KEYED_VIDEO_CAP) ? 'Can draw scenes' : 'Cannot draw scenes'));
  wrap.appendChild(_diRow('Your camera → them', _keyedSendingState(peerId)));
  wrap.appendChild(_diRow('Their camera → you', _keyedReceivingState(peerId)));
  var offer = conn && conn.keyedOffer;
  wrap.appendChild(_diRow('Their scene', offer && offer.scene ? offer.scene : null));
  return wrap;
}

// "Can you hear me?" — the one thing local stats can never answer.
function _buildAudioCheckSection(peerId) {
  var wrap = document.createElement('div');
  wrap.className = 'audio-check';

  var head = document.createElement('div');
  head.className = 'di-section';
  head.textContent = tr('js.can_they_hear_me', '🔊 Can they hear me?');
  wrap.appendChild(head);

  var active = _audioCheck && _audioCheck.peerId === peerId;
  var result = active ? _audioCheck.result : null;

  if (active && !result) {
    var pending = document.createElement('div');
    pending.className = 'audio-check-pending';
    pending.textContent = tr('js.speak_now_testing', 'Speak now — testing…');
    wrap.appendChild(pending);
    return wrap;
  }

  var btn = document.createElement('button');
  btn.className = 'audio-check-btn';
  btn.textContent = result ? tr('js.test_again', 'Test again') : tr('js.run_check', 'Run check');
  btn.addEventListener('click', function(e) {
    e.stopPropagation();
    startAudioCheck(peerId);
  });
  wrap.appendChild(btn);

  if (result) {
    var verdict = document.createElement('div');
    verdict.className = 'audio-check-verdict ac-' + result.status;
    var icon = { good: '✓', choppy: '⚠', bad: '✕', unheard: '✕', silent: '⚠', error: '—' }[result.status] || '—';
    verdict.textContent = icon + ' ' + result.headline;
    wrap.appendChild(verdict);

    var detail = document.createElement('div');
    detail.className = 'audio-check-detail';
    detail.textContent = result.detail;
    wrap.appendChild(detail);

    // The raw numbers behind the verdict, so it can be second-guessed.
    var r = _audioCheck && _audioCheck.report;
    if (r && r.ok) {
      wrap.appendChild(_diRow('Filled in', r.samples ? (r.concealed / r.samples * 100).toFixed(1) + '%' : null));
      wrap.appendChild(_diRow('Dropouts', r.concealmentEvents != null ? String(r.concealmentEvents) : null));
      wrap.appendChild(_diRow('Their buffer', r.jitterBufferMs != null ? r.jitterBufferMs + ' ms' : null));
      wrap.appendChild(_diRow('Packets', r.packets != null ? r.packets + ' (' + (r.packetsLost || 0) + ' lost)' : null));
    }
  }
  return wrap;
}

function showDeviceInfoPopover(peerId, anchorEl, isSelf) {
  closeDeviceInfoPopover();
  closeStatsPopover();
  // A fresh open starts from a clean slate: an old verdict ("No sound was
  // sent", "No response") must not survive the popover that produced it.
  cancelAudioCheck();
  _deviceInfoPeerId = isSelf ? 'self' : peerId;

  var popover = document.createElement('div');
  popover.id = 'device-info-popover';
  popover.className = 'device-info-popover';

  var title = document.createElement('div');
  title.className = 'di-title';
  if (isSelf) {
    title.textContent = displayPseudoForSelf() + ' (you)';
  } else {
    var conn = connections.get(peerId);
    title.textContent = (conn && conn.pseudo) || shortId(peerId);
  }
  popover.appendChild(title);

  var body = document.createElement('div');
  body.className = 'di-body';
  popover.appendChild(body);

  document.body.appendChild(popover);

  // Position against the anchor, capped to the space actually available there
  // (260px = width from CSS). This panel keeps growing — device + audio +
  // network + audio check + debug logs — so it must scroll inside the viewport
  // rather than run off the bottom of a phone screen.
  _positionAnchoredPopover(popover, anchorEl, 260);

  _refreshDeviceInfoPopover();
  if (!isSelf) {
    requestDeviceInfo(peerId);
    // Collect fresh WebRTC link stats immediately (getStats works on every
    // engine, incl. WebKit) so latency/packet loss show without waiting for the
    // 5s poll — this is what fills the Network section on Safari/WKWebView peers.
    var lc = connections.get(peerId);
    if (lc) {
      try {
        _collectPeerStats(peerId, lc).then(function() {
          if (_deviceInfoPeerId === peerId) _refreshDeviceInfoPopover();
        });
      } catch (_) {}
    }
  }

  setTimeout(function() {
    document.addEventListener('click', _onDocClickDismissDeviceInfo, { capture: true, once: true });
  }, 0);
}

function _onDocClickDismissDeviceInfo(e) {
  var popover = document.getElementById('device-info-popover');
  if (popover && popover.contains(e.target)) {
    setTimeout(function() {
      document.addEventListener('click', _onDocClickDismissDeviceInfo, { capture: true, once: true });
    }, 0);
    return;
  }
  closeDeviceInfoPopover();
}

function closeDeviceInfoPopover() {
  var existing = document.getElementById('device-info-popover');
  if (existing) existing.remove();
  _deviceInfoPeerId = null;
  document.removeEventListener('click', _onDocClickDismissDeviceInfo, { capture: true });
}


function updatePeerList() {
  closeStatsPopover();
  closeDeviceInfoPopover();
  // Every membership change already funnels through here (join, leave, host
  // migration), and this is a memoized no-op unless the count actually moved.
  reconcileVideoTopologyForRoster();
  const list = $('peers-list');
  list.innerHTML = '';
  const deputyPeerId = roomCode ? currentDeputyId() : null;
  const showPeerUuids = isDevModeEnabled();
  const showDeviceInfo = deviceInfoButtonVisible();

  if (IS_TINY_EMBED) {
    // Singleton tooltip shown on click/touch for all peer chips
    var _tinyTooltipEl = null;
    var _tinyTooltipTimer = null;
    function showTinyTooltip(anchor, text) {
      if (!_tinyTooltipEl) {
        _tinyTooltipEl = document.createElement('div');
        _tinyTooltipEl.className = 'tiny-tooltip';
        document.body.appendChild(_tinyTooltipEl);
        document.addEventListener('click', function() {
          if (_tinyTooltipEl) _tinyTooltipEl.style.display = 'none';
          clearTimeout(_tinyTooltipTimer);
        });
      }
      clearTimeout(_tinyTooltipTimer);
      _tinyTooltipEl.textContent = text;
      _tinyTooltipEl.style.display = 'block';
      // position above the chip, horizontally centered
      var rect = anchor.getBoundingClientRect();
      var x = rect.left + rect.width / 2;
      var y = rect.top - 6;
      _tinyTooltipEl.style.left = x + 'px';
      _tinyTooltipEl.style.top = y + 'px';
      _tinyTooltipEl.style.transform = 'translateX(-50%) translateY(-100%)';
      _tinyTooltipTimer = setTimeout(function() {
        if (_tinyTooltipEl) _tinyTooltipEl.style.display = 'none';
      }, 2500);
    }

    var addTinyItem = function(id, label, self, talking, labelColor) {
      var div = document.createElement('div');
      div.id = 'peer-item-' + id;
      div.className = 'peer-item peer-item-compact' + (self ? ' peer-self' : '') + (talking ? ' talking' : '');

      if (self) {
        var micIcon = document.createElement('span');
        micIcon.className = 'peer-mic-icon';
        micIcon.setAttribute('aria-hidden', 'true');
        micIcon.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg><span class="ptt-emoji" aria-hidden="true">🎙️</span>';
        
        // Wrap mic icon and add loading spinner for tiny mode
        var micWrapper = document.createElement('div');
        micWrapper.className = 'peer-mic-wrapper';
        micWrapper.appendChild(micIcon);
        
        if (IS_TINY_EMBED) {
          var spinner = document.createElement('div');
          spinner.className = 'peer-mic-spinner';
          spinner.setAttribute('aria-hidden', 'true');
          micWrapper.appendChild(spinner);
        }
        
        div.appendChild(micWrapper);
        var acquiringLabel = document.createElement('span');
        acquiringLabel.className = 'acquiring-mic-label';
        acquiringLabel.textContent = tr('js.acquiring_mic', 'Acquiring mic…');
        div.appendChild(acquiringLabel);
        div.addEventListener('pointerdown', function(e) {
          if (e.button !== undefined && e.button !== 0) return;
          if (editingSelfPseudo) return;
          e.preventDefault();
          e.stopPropagation();
          setTalking(true);
        });
        div.addEventListener('pointerup', function(e) {
          if (editingSelfPseudo) return;
          e.preventDefault();
          e.stopPropagation();
          setTalking(false);
        });
        div.addEventListener('pointercancel', function(e) {
          if (editingSelfPseudo) return;
          e.preventDefault();
          e.stopPropagation();
          setTalking(false);
        });
      } else {
        div.addEventListener('click', function(e) {
          e.stopPropagation();
          showTinyTooltip(div, label);
        });
      }

      if (self && editingSelfPseudo) {
        var input = document.createElement('textarea');
        input.rows = 2;
        input.maxLength = 20;
        input.className = 'peer-name-inline';
        input.placeholder = tr('ui.your_name', 'Your name…');
        input.value = myPseudo;
        input.addEventListener('click', function(e) { e.stopPropagation(); });
        input.addEventListener('pointerdown', function(e) { e.stopPropagation(); });
        input.addEventListener('keydown', function(e) {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            editingSelfPseudo = false;
            setMyPseudo(input.value.replace(/\s+/g, ' ').trim());
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            editingSelfPseudo = false;
            updatePeerList();
          }
        });
        input.addEventListener('blur', function() {
          editingSelfPseudo = false;
          setMyPseudo(input.value.replace(/\s+/g, ' ').trim());
        });
        div.appendChild(input);
        setTimeout(function() { input.focus(); input.select(); }, 0);
      } else {
        var txt = document.createElement('span');
        txt.className = 'peer-compact-label';
        txt.textContent = label;
        txt.title = label;
        if (labelColor) txt.style.color = labelColor;
        div.appendChild(txt);
        if (self) {
          var editBtn = document.createElement('button');
          editBtn.className = 'btn-icon peer-edit-btn';
          editBtn.title = tr('js.edit_name', 'Edit name');
          editBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>';
          editBtn.addEventListener('pointerdown', function(e) { e.stopPropagation(); });
          editBtn.addEventListener('click', function(e) {
            e.stopPropagation();
            editingSelfPseudo = true;
            updatePeerList();
          });
          div.appendChild(editBtn);
        }
      }

      return div;
    };

    list.classList.add('tiny-peers-list');
    var selfChip = addTinyItem('self', displayPseudoForSelf(), true, isTalking || freeHandMode, pseudoColorForSelf());
    if (selfChip) list.appendChild(selfChip);
    var othersWrap = document.createElement('div');
    othersWrap.className = 'tiny-peers-others';
    connections.forEach(function(conn, id) {
      var peerChip = addTinyItem(id, conn.pseudo || shortId(id), false, conn.talking || false, conn.pseudoColor || null);
      if (peerChip) othersWrap.appendChild(peerChip);
    });
    list.appendChild(othersWrap);
    if (IS_TINY_EMBED) {
      requestAnimationFrame(function() { syncTinyPeerLabelCrowding(othersWrap); });
    }

    // ── Compact mode extras ────────────────────────────────────────────
    // Peer count — appended to the list as a flex sibling right of the self chip.
    // List is rebuilt each call so we create fresh every time.
    if (connections.size > 0) {
      var tinyCountEl = document.createElement('div');
      tinyCountEl.className = 'tiny-peer-count';
      var _peerWord = connections.size === 1 ? 'peer' : 'peers';
      tinyCountEl.innerHTML = connections.size + ' ' + _peerWord + '<br>connected';
      list.appendChild(tinyCountEl);
    }

    // Current-speaker status — persistent in the panel (below the chip row).
    var tinyStatusEl = $('tiny-compact-status');
    if (!tinyStatusEl) {
      tinyStatusEl = document.createElement('div');
      tinyStatusEl.id = 'tiny-compact-status';
      tinyStatusEl.className = 'tiny-compact-status';
      tinyStatusEl.setAttribute('aria-live', 'polite');
      var _panel = $('room-peers-panel');
      if (_panel) _panel.appendChild(tinyStatusEl);
    }
    updateTinyCompactStatus();

    if (window._updateTinyPeersToggle) window._updateTinyPeersToggle();
    if (_isIframe && inRoom) {
      let peers = [{
        id: peer ? peer.id : 'self',
        pseudo: displayPseudoForSelf(),
        pseudoColor: pseudoColorForSelf(),
        self: true,
        talking: isTalking || freeHandMode
      }];
      connections.forEach(function(conn, id) {
        peers.push({
          id: id,
          pseudo: conn.pseudo || shortId(id),
          pseudoColor: conn.pseudoColor || null,
          self: false,
          talking: conn.talking || false
        });
      });
      iframeEmit({ type: 'peers', peers: peers });
    }
    return;
  }

  const appendRole = function(parent, label) {
    const role = document.createElement('span');
    role.className = 'peer-role';
    role.textContent = '· ' + label;
    parent.appendChild(role);
  };

  const appendPeerRole = function(parent, peerId) {
    if (!showPeerUuids) return;
    if (peerId === roomCode) appendRole(parent, 'host');
    else if (peerId && peerId === deputyPeerId) appendRole(parent, 'deputy');
  };

  const appendPeerUuid = function(parent, actualPeerId) {
    if (!showPeerUuids || !actualPeerId) return;
    const uuid = document.createElement('code');
    uuid.className = 'peer-uuid';
    uuid.textContent = actualPeerId;
    parent.appendChild(uuid);
  };

  const appendCopyPeerButton = function(parent, actualPeerId, label) {
    if (!showPeerUuids || !actualPeerId) return;
    const btn = document.createElement('button');
    btn.className = 'btn-icon peer-copy-btn';
    btn.title = tr('js.copy_peerjs_uuid', 'Copy PeerJS UUID');
    btn.setAttribute('aria-label', 'Copy PeerJS UUID for ' + (label || actualPeerId));
    btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    btn.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      copyTextToClipboard(actualPeerId, tr('js.peer_uuid_copied', 'Peer UUID copied!'));
    });
    parent.appendChild(btn);
  };

  const appendWebrtcStats = function(parent, peerId) {
    if (!showPeerUuids || !peerId) return;
    var conn = connections.get(peerId);
    if (!conn || !conn.webrtcStats) return;
    parent.appendChild(_buildStatsBadge(conn.webrtcStats));
  };

  const appendDeviceInfoButton = function(parent, peerId, isSelf) {
    if (!showDeviceInfo) return;
    const btn = document.createElement('button');
    btn.className = 'btn-icon peer-info-btn';
    btn.title = tr('js.device_diagnostics', 'Device diagnostics');
    btn.setAttribute('aria-label', tr('js.show_device_info', 'Show device info'));
    btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>';
    btn.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      var key = isSelf ? 'self' : peerId;
      if (_deviceInfoPeerId === key) { closeDeviceInfoPopover(); return; }
      showDeviceInfoPopover(peerId, btn, isSelf);
    });
    parent.appendChild(btn);
  };

  const appendCameraLiveDot = function(parent, active, title) {
    if (!active) return;
    const dot = document.createElement('span');
    dot.className = 'peer-video-live-dot';
    dot.title = title || tr('js.camera_live', 'Camera live');
    dot.setAttribute('aria-label', title || tr('js.camera_live', 'Camera live'));
    parent.appendChild(dot);
  };

  const appendScreenLiveDot = function(parent, active, title) {
    if (!active) return;
    const dot = document.createElement('span');
    dot.className = 'peer-screen-live-dot';
    dot.title = title || tr('js.screen_shared', 'Screen shared');
    dot.setAttribute('aria-label', title || tr('js.screen_shared', 'Screen shared'));
    parent.appendChild(dot);
  };

  const addItem = (id, label, self, talking, editable, actualPeerId, labelColor) => {
    const div = document.createElement('div');
    div.id = 'peer-item-' + id;
    div.className = 'peer-item' + (self ? ' peer-self' : '') + (talking ? ' talking' : '');
    const videoLive = self && localVideoActive;
    const screenLive = self && localScreenActive;

    const dot = document.createElement('span');
    dot.className = 'peer-dot' + (!self ? ' peer-dot-clickable' : '');
    if (!self && actualPeerId) {
      dot.title = tr('js.connection_stats', 'Connection stats');
      dot.addEventListener('click', function(e) {
        e.stopPropagation();
        if (_statsPopoverPeerId === actualPeerId) { closeStatsPopover(); return; }
        showStatsPopover(actualPeerId, dot);
      });
    }
    div.appendChild(dot);
    const peerMain = document.createElement('span');
    peerMain.className = 'peer-main';

    if (!editable) {
      const nameWrap = document.createElement('span');
      nameWrap.className = 'peer-label-row';
      const nameEl = document.createElement('span');
      // Classed so an anchored chat peek can point at the name itself. The row
      // around it stretches to the full width of the roster column, which in a
      // voice-only room is most of the window — a tail aimed at that box would
      // land nowhere near the name.
      nameEl.className = 'peer-name';
      nameEl.textContent = label;
      if (labelColor) nameEl.style.color = labelColor;
      nameWrap.appendChild(nameEl);
      appendPeerRole(nameWrap, actualPeerId);
      peerMain.appendChild(nameWrap);
      appendPeerUuid(peerMain, actualPeerId);
      div.appendChild(peerMain);
      appendCopyPeerButton(div, actualPeerId, label);
      appendDeviceInfoButton(div, actualPeerId, false);
      appendPeerVideoButtons(div, actualPeerId, false);
      appendWebrtcStats(div, actualPeerId);
      // Apply cached ICE dot color immediately
      const cachedConn = connections.get(actualPeerId);
      if (cachedConn && cachedConn.webrtcStats && cachedConn.webrtcStats.iceType) {
        _applyDotIceClass(div, cachedConn.webrtcStats.iceType);
      }
      list.appendChild(div);
      return;
    }

    const nameWrap = document.createElement('span');
    nameWrap.className = 'peer-self-main peer-label-row';

    if (editingSelfPseudo) {
      const input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 20;
      input.className = 'peer-name-inline';
      input.placeholder = tr('ui.your_name', 'Your name…');
      input.value = myPseudo;
      input.addEventListener('keydown', function(e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          editingSelfPseudo = false;
          setMyPseudo(input.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          editingSelfPseudo = false;
          updatePeerList();
        }
      });
      input.addEventListener('blur', function() {
        editingSelfPseudo = false;
        setMyPseudo(input.value);
      });
      nameWrap.appendChild(input);
      appendCameraLiveDot(nameWrap, videoLive, tr('js.your_camera_is_live', 'Your camera is live'));
      appendScreenLiveDot(nameWrap, screenLive, tr('js.your_screen_is_shared', 'Your screen is shared'));
      appendPeerRole(nameWrap, actualPeerId);
      peerMain.appendChild(nameWrap);
      appendPeerUuid(peerMain, actualPeerId);
      div.appendChild(peerMain);
      appendCopyPeerButton(div, actualPeerId, label || 'You');
      list.appendChild(div);
      setTimeout(function() { input.focus(); input.select(); }, 0);
      return;
    }

    const name = document.createElement('span');
    name.textContent = displayPseudoForSelf();
    if (labelColor) name.style.color = labelColor;
    nameWrap.appendChild(name);
    appendCameraLiveDot(nameWrap, videoLive, tr('js.your_camera_is_live', 'Your camera is live'));
    appendScreenLiveDot(nameWrap, screenLive, tr('js.your_screen_is_shared', 'Your screen is shared'));
    appendPeerRole(nameWrap, peer && peer.id);
    const editBtn = document.createElement('button');
    editBtn.className = 'btn-icon peer-edit-btn';
    editBtn.title = tr('js.edit_name', 'Edit name');
    editBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>';
    editBtn.addEventListener('click', function(e) {
      e.stopPropagation();
      editingSelfPseudo = true;
      updatePeerList();
    });
    nameWrap.appendChild(editBtn);
    peerMain.appendChild(nameWrap);
    appendPeerUuid(peerMain, actualPeerId);
    div.appendChild(peerMain);
    appendCopyPeerButton(div, actualPeerId, label || 'You');
    appendDeviceInfoButton(div, peer && peer.id, true);
    appendPeerVideoButtons(div, peer && peer.id, true);
    list.appendChild(div);
  };

  addItem('self', displayPseudoForSelf(), true, isTalking || freeHandMode, true, peer && peer.id, pseudoColorForSelf());
  connections.forEach((conn, id) => addItem(
    id,
    conn.pseudo || shortId(id),
    false,
    conn.talking || false,
    false,
    id,
    conn.pseudoColor || null
  ));

  // Invite nudge — shown when no other peers are in the room yet
  if (connections.size === 0 && !IS_TINY_EMBED) {
    var nudge = document.createElement('div');
    nudge.className = 'room-invite-nudge';
    var nudgeText = document.createElement('span');
    nudgeText.className = 'room-invite-nudge-text';
    nudgeText.textContent = tr('js.share_your_invite_link_to_invite_others', 'Share your invite link to invite others');
    nudge.appendChild(nudgeText);

    // Built on click, not at render: the link now carries the camera's state,
    // and starting a camera does not re-render the roster.
    var inviteUrl = function() { return roomInviteUrl(roomDisplayCode() || roomCode); };
    if (navigator.share && IS_NATIVE_MOBILE) {
      var shareBtn = document.createElement('button');
      shareBtn.className = 'btn btn-secondary btn-sm';
      shareBtn.textContent = tr('js.share_invite', 'Share invite');
      shareBtn.addEventListener('click', function() {
        shareInviteLink(inviteUrl());
      });
      nudge.appendChild(shareBtn);
    } else {
      var nudgeBtn = document.createElement('button');
      nudgeBtn.className = 'btn btn-secondary btn-sm';
      nudgeBtn.textContent = tr('js.copy_invite_link', 'Copy invite link');
      nudgeBtn.addEventListener('click', function() {
        var url = inviteUrl();
        if (url) copyTextToClipboard(url, tr('js.invite_link_copied', 'Invite link copied!'));
      });
      nudge.appendChild(nudgeBtn);
    }
    list.appendChild(nudge);
  }

  appendMicPermissionHint(list);

  // Notify the parent iframe of the current peer list
  if (_isIframe && inRoom) {
    let peers = [{
      id: peer ? peer.id : 'self',
      pseudo: displayPseudoForSelf(),
      pseudoColor: pseudoColorForSelf(),
      self: true,
      talking: isTalking || freeHandMode
    }];
    connections.forEach(function(conn, id) {
      peers.push({
        id: id,
        pseudo: conn.pseudo || shortId(id),
        pseudoColor: conn.pseudoColor || null,
        self: false,
        talking: conn.talking || false
      });
    });
    iframeEmit({ type: 'peers', peers: peers });
  }

  if (window._updateTinyPeersToggle) window._updateTinyPeersToggle();
  // Who is in the room is what a mention is matched against, and it just
  // changed.
  invalidateChatMentions();
  // The rows a peek points at were just thrown away and rebuilt, so anything on
  // screen is pointing at a detached element until this runs.
  layoutChatPeeks();
  updateRoomSizeWarning();
  // Single wiring point for the stage: every video/screen state change already
  // refreshes the roster, so hanging the stage off the same tick keeps the two
  // from ever drifting. updateVideoStage() never calls back into this, and it
  // reconciles rather than rebuilds, so the frequent calls are cheap.
  updateVideoStage();
  // The keyed camera is level-triggered off the same tick: what this client
  // offers, and which peer is sent which track, is recomputed from live state
  // here rather than hooked onto every path that can change it.
  try { refreshKeyedSend(); } catch (e) {
    devLog('[Video] keyed send refresh failed: ' + (e && e.message ? e.message : String(e)), 'warn');
  }
}

// Voxal audio is a full WebRTC mesh, so connections grow ~O(n²) and a single
// speaker uploads one stream per listener. Warn as a room gets large: a soft
// notice at ROOM_SOFT_WARN_PEERS, a stronger one at ROOM_HARD_WARN_PEERS. These
// are advisory only — joining is never blocked.
var ROOM_SOFT_WARN_PEERS = 8;
var ROOM_HARD_WARN_PEERS = 12;

function updateRoomSizeWarning() {
  var el = document.getElementById('room-size-warning');
  if (!el) return;
  // Count what the user actually sees in the roster (self + others).
  var count = document.querySelectorAll('#peers-list .peer-item').length;
  if (IS_TINY_EMBED || !inRoom || count < ROOM_SOFT_WARN_PEERS) {
    el.classList.add('hidden');
    el.classList.remove('hard');
    return;
  }
  if (count >= ROOM_HARD_WARN_PEERS) {
    el.textContent = '⚠ ' + count + ' people connected. Voxal is peer-to-peer — at this size audio may break up or drop. Consider splitting into smaller rooms.';
    el.classList.add('hard');
  } else {
    el.textContent = '⚠ ' + count + ' people connected. Audio may start to degrade beyond ' + ROOM_HARD_WARN_PEERS + ' on a peer-to-peer mesh.';
    el.classList.remove('hard');
  }
  el.classList.remove('hidden');
}

function updateTinyCompactStatus() {
  if (!IS_TINY_EMBED) return;
  var statusEl = $('tiny-compact-status');
  if (!statusEl) return;
  var speaker = '';
  // DOM .talking class is set synchronously and is the authoritative source
  var talkingChip = document.querySelector('#peers-list .peer-item-compact.talking:not(.peer-self)');
  if (talkingChip) {
    var labelEl = talkingChip.querySelector('.peer-compact-label');
    speaker = labelEl ? labelEl.textContent.trim() : '';
  }
  // Fallback: check connection map
  if (!speaker) {
    connections.forEach(function(conn, id) {
      if (!speaker && conn.talking) {
        speaker = conn.pseudo || shortId(id);
      }
    });
  }
  if (speaker) {
    clearTimeout(statusEl._hideTimer);
    statusEl._hideTimer = null;
    statusEl.textContent = speaker + ' is speaking';
  } else {
    clearTimeout(statusEl._hideTimer);
    statusEl._hideTimer = setTimeout(function() {
      statusEl.textContent = '';
    }, 1500);
  }
}

// Both talking setters deliberately avoid a full updatePeerList() — they run on
// every press/release. The video tile is toggled the same targeted way, so the
// speaking ring costs one classList call rather than a roster rebuild.
function setStageTileTalking(tileKey, active) {
  const tile = document.querySelector('#video-stage [data-key="' + cssEscapeAttr(tileKey) + '"]');
  if (tile) tile.classList.toggle('talking', active);
}

function updatePeerTalking(peerId, active) {
  const conn = connections.get(peerId);
  if (conn) conn.talking = active;
  const el = document.getElementById('peer-item-' + peerId);
  if (el) el.classList.toggle('talking', active);
  setStageTileTalking('camera:' + peerId, active);
  // Speaking order is what decides who holds a grid slot once the room outgrows
  // the stage, so it is recorded here rather than on the next roster tick.
  noteStageSpeaker(peerId, active);
  updateTinyCompactStatus();
}

function updateSelfTalking(active) {
  const el = document.getElementById('peer-item-self');
  if (el) el.classList.toggle('talking', active);
  setStageTileTalking('camera:self', active);
  noteStageSpeaker((peer && peer.id) || 'self', active);
}

// --- Audio helpers -----------------------------------------------------------

// RNNoise AudioWorklet state (shared across mic acquisitions)
let _rnnoiseCtx = null;       // AudioContext for the RNNoise pipeline
let _rnnoiseNode = null;      // AudioWorkletNode
let _rnnoiseReady = false;    // true once WASM is loaded
let _rnnoiseInitPromise = null;

async function initRNNoise() {
  if (_rnnoiseReady) return true;
  if (_rnnoiseInitPromise) return _rnnoiseInitPromise;

  _rnnoiseInitPromise = (async () => {
    try {
      // AudioWorklet requires a running AudioContext at 48kHz (RNNoise native rate)
      _rnnoiseCtx = new AudioContext({ sampleRate: 48000 });

      // Register the worklet processor
      await _rnnoiseCtx.audioWorklet.addModule('assets/rnnoise-processor.js');

      // Fetch the raw WASM bytes rather than a pre-compiled WebAssembly.Module:
      // structured-cloning a compiled Module across a MessagePort into an
      // AudioWorkletGlobalScope is not reliably supported everywhere (notably
      // WebKitGTK) — the postMessage below doesn't throw, but the worklet never
      // receives it, so initRNNoise() always hits its timeout. A transferable
      // ArrayBuffer has none of that risk, and WebAssembly.instantiate() can
      // compile it directly inside the worklet.
      const wasmBytes = await fetch('assets/rnnoise.wasm').then((r) => r.arrayBuffer());

      // Create the worklet node
      // channelCount/-Mode pinned explicitly: the default 'max' mode would let a
      // stereo microphone through as two channels, and the worklet only ever
      // reads input[0] — the right channel would be dropped silently. 'explicit'
      // downmixes to mono first, so nothing is lost.
      _rnnoiseNode = new AudioWorkletNode(_rnnoiseCtx, 'rnnoise-processor', {
        numberOfInputs: 1, numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers'
      });

      // Send compiled WASM module to the worklet thread
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('RNNoise init timeout')), 5000);
        _rnnoiseNode.port.onmessage = (e) => {
          if (e.data.type === 'ready') { clearTimeout(timeout); resolve(); }
          else if (e.data.type === 'error') { clearTimeout(timeout); reject(new Error(e.data.message)); }
        };
        _rnnoiseNode.port.postMessage({ type: 'wasm-bytes', bytes: wasmBytes }, [wasmBytes]);
      });

      _rnnoiseReady = true;
      devLog('[RNNoise] ✓ initialized');
      return true;
    } catch (err) {
      devLog('[RNNoise] ✗ init failed: ' + err.message);
      _rnnoiseCtx = null;
      _rnnoiseNode = null;
      _rnnoiseInitPromise = null;
      return false;
    }
  })();
  return _rnnoiseInitPromise;
}

function applyRNNoise(stream) {
  if (!_rnnoiseCtx || !_rnnoiseNode || !_rnnoiseReady) return stream;

  // Resume context if suspended (browser autoplay policy)
  if (_rnnoiseCtx.state === 'suspended') _rnnoiseCtx.resume();

  const source = _rnnoiseCtx.createMediaStreamSource(stream);
  // Defaults to 2 channels, which would upmix the worklet's mono output back to
  // stereo for no benefit — opusSdpTransform forces stereo=0 downstream anyway.
  const dest = _rnnoiseCtx.createMediaStreamDestination({ channelCount: 1 });
  dest.channelCount = 1;

  source.connect(_rnnoiseNode);
  _rnnoiseNode.connect(dest);

  // Read back by stopMicStreamFully() — the graph shares one _rnnoiseNode, so a
  // stream discarded without that teardown leaves its source summed into the
  // node and its raw mic track running.
  dest.stream._rnnoiseSource = source;
  dest.stream._rnnoiseDest = dest;
  dest.stream._rnnoiseOriginal = stream;

  return dest.stream;
}

// Release a stream returned by getMicStream(), whichever path produced it.
//
// A raw stream is just its tracks. An RNNoise stream is the DESTINATION of a
// three-node graph whose source is a *separate* getUserMedia stream, so stopping
// only the tracks you can see leaves the real microphone running (indicator lit,
// device held) and leaves the source permanently summed into the shared worklet
// node — two mic acquisitions would otherwise mix into one RNNoise instance.
function stopMicStreamFully(s) {
  if (!s) return;
  if (s._rnnoiseSource) {
    try { s._rnnoiseSource.disconnect(); } catch (_) {}
  }
  if (s._rnnoiseDest && _rnnoiseNode) {
    // One-argument form: a bare _rnnoiseNode.disconnect() would sever every
    // other consumer of the shared node.
    try { _rnnoiseNode.disconnect(s._rnnoiseDest); } catch (_) {}
  }
  if (s._rnnoiseOriginal) {
    s._rnnoiseOriginal.getTracks().forEach(function(t) { t.stop(); });
  }
  s.getTracks().forEach(function(t) { t.stop(); });
  s._rnnoiseSource = null;
  s._rnnoiseDest = null;
  s._rnnoiseOriginal = null;
}

// --- Camera background effects ------------------------------------------------
//
// The video counterpart to applyRNNoise() above, and it obeys the same
// contract: the stream we hand back is a *processed* stream that wraps the real
// capture, and it carries the original on itself so teardown can find it. The
// whole pipeline lives in video-effects.js, which index.html loads before this
// file; everything here is the glue.
//
// With the effect off nothing is constructed and localVideoStream stays the raw
// getUserMedia stream, so a user who never turns this on pays nothing for it —
// not a canvas, not a fetch, not a frame of work.

// The key itself is declared in video-effects.js and nowhere else — see the
// note in CLAUDE.md. Mirror the reference rather than the literal so the two
// can never drift, and tolerate the script being absent.
var VIDEO_BACKGROUND_STORAGE_KEY =
  (typeof VideoEffects === 'undefined') ? null : VideoEffects.STORAGE_KEY;
var VIDEO_BLUR_STRENGTH_KEY =
  (typeof VideoEffects === 'undefined') ? null : VideoEffects.STRENGTH_KEY;
var VIDEO_EDGE_SHARPNESS_KEY =
  (typeof VideoEffects === 'undefined') ? null : VideoEffects.SHARPNESS_KEY;
var VIDEO_DETECTION_QUALITY_KEY =
  (typeof VideoEffects === 'undefined') ? null : VideoEffects.QUALITY_KEY;
var VIDEO_LIGHT_ADAPT_KEY =
  (typeof VideoEffects === 'undefined') ? null : VideoEffects.LIGHT_ADAPT_KEY;
var VIDEO_FULLHD_KEY =
  (typeof VideoEffects === 'undefined') ? null : (VideoEffects.FULLHD_KEY || null);
var VIDEO_REFERENCE_KEY =
  (typeof VideoEffects === 'undefined') ? null : VideoEffects.REFERENCE_KEY;
// "Let others draw my scene" — and the capability token a receiver advertises
// for it. Both live in video-effects.js; null here means this build cannot key
// at all, which every reader below treats as "never".
var VIDEO_SUBJECT_ONLY_KEY =
  (typeof VideoEffects === 'undefined') ? null : (VideoEffects.SUBJECT_ONLY_KEY || null);
var KEYED_VIDEO_CAP =
  (typeof VideoEffects === 'undefined' || !VideoEffects.KEYED_CAP) ? null : VideoEffects.KEYED_CAP;
// Whether this build reads a keyed frame's tilt strip. Advertised next to the
// keyed capability, never without it: a sender draws the strip only when EVERY
// peer it could key has this, because a receiver without it would show the
// strip's black and white cells across the top of the picture.
var KEYED_TILT_CAP = 'keyed-tilt-1';
// Whether this build takes part in keying through the relay: as a receiver it
// subscribes to a sender's second, keyed relay track and cuts it out; as a host
// it relays the keyed-track reference an offer carries (an older host sanitises
// that field away, so nothing is keyed through it). Never advertised without
// KEYED_VIDEO_CAP. See *Keyed camera through the relay* in docs/video-routing.md.
var KEYED_SFU_CAP = 'keyed-sfu-1';

function videoBackgroundMode() {
  return (typeof VideoEffects === 'undefined') ? 'off' : VideoEffects.readMode();
}

function videoEffectsAvailable() {
  return typeof VideoEffects !== 'undefined' && VideoEffects.isSupported();
}

// Wrap a freshly acquired camera stream if a background is selected. Falls back
// to the raw stream on any failure — a background effect is a nicety, and it
// must never be the reason a camera fails to share.
async function maybeApplyVideoEffects(rawStream) {
  var mode = videoBackgroundMode();
  if (mode === 'off' || !videoEffectsAvailable()) return rawStream;
  try {
    return await VideoEffects.wrap(rawStream, mode);
  } catch (e) {
    if (VideoEffects.isAbort(e)) {
      devLog('[Video] Background effect download cancelled', 'info');
      VideoEffects.writeMode('off');
      syncVideoBackgroundControls();
      return rawStream;
    }
    devLog('[Video] Background effect failed to start: ' + (e && e.message ? e.message : String(e)), 'warn');
    showCopyToast(tr('js.background_effect_unavailable_sharing_withou', 'Background effect unavailable — sharing without it'));
    return rawStream;
  }
}

// The real capture behind a stream, whether or not it is wrapped. Anything that
// wants the camera itself — to stop it, to disable it, to read its settings —
// must go through here rather than assuming localVideoStream is the device.
function rawCameraStream(stream) {
  return (stream && stream._effectsOriginal) || stream;
}

function getNoiseSuppressionMode() {
  var stored = localStorage.getItem(NOISE_SUPPRESSION_KEY);
  if (stored) return stored;
  // RNNoise's real-time 48kHz AudioWorklet underruns on phones/tablets — in
  // native WebViews and mobile browsers alike — and crackles the outgoing
  // audio. The OS voice-processing (echoCancellation) handles suppression
  // cleanly there, so default mobile to 'browser'.
  return IS_MOBILE_DEVICE ? 'browser' : 'rnnoise';
}

function syncNoiseSuppressionControls() {
  var mode = getNoiseSuppressionMode();
  document.querySelectorAll('input[name="noise-suppression-mode"]').forEach(function(input) {
    input.checked = (input.value === mode);
  });
  applyNoiseSuppressionRecommendation();
}

// The "(Recommended)" badge lives on RNNoise (best quality) in the static HTML,
// which is right for desktop. On mobile (native or browser) RNNoise sizzles, so
// move the badge to the Standard (system) option instead. Idempotent.
function applyNoiseSuppressionRecommendation() {
  var recommended = IS_MOBILE_DEVICE ? 'browser' : 'rnnoise';
  document.querySelectorAll('input[name="noise-suppression-mode"]').forEach(function(input) {
    var title = input.closest('.noise-card') && input.closest('.noise-card').querySelector('.noise-card-title');
    if (!title) return;
    var wantBadge = (input.value === recommended);
    var hasBadge = !!title.querySelector('em');
    if (wantBadge === hasBadge) return;
    var base = title.textContent.replace(/\s*\(Recommended\)\s*$/, '').trim();
    if (wantBadge) {
      title.textContent = base + ' ';
      var em = document.createElement('em');
      em.textContent = tr('ui.recommended', '(Recommended)');
      title.appendChild(em);
    } else {
      title.textContent = base;
    }
  });
}

function selectedMicDeviceId() {
  return localStorage.getItem(MIC_DEVICE_KEY) || '';
}

function selectedCameraDeviceId() {
  return localStorage.getItem(CAMERA_DEVICE_KEY) || '';
}

function selectedSpeakerDeviceId() {
  return localStorage.getItem(SPEAKER_DEVICE_KEY) || '';
}

function selectedMicConstraints() {
  var micDeviceId = selectedMicDeviceId();
  return micDeviceId ? { deviceId: { exact: micDeviceId } } : {};
}

// Capture was previously uncapped, so a 1080p/60 camera was encoded once per
// peer. `ideal`/`max` only — never `exact`: KNOWLEDGE/learning.md records that
// forcing fixed dimensions renders a split frame on Desk View / virtual cameras,
// so the OS must stay free to pick its native profile and merely be asked to
// stay at or below 720p30.
var CAMERA_CAPTURE_CAP = {
  width:     { ideal: 1280, max: 1280 },
  height:    { ideal: 720,  max: 720  },
  frameRate: { ideal: 30,   max: 30   }
};

// A phone pays for capture twice — battery to encode, and data to send one
// encode per peer — so it captures smaller. Same `ideal`/`max` rule as above.
var CAMERA_CAPTURE_CAP_MOBILE = {
  width:     { ideal: 640, max: 640 },
  height:    { ideal: 360, max: 360 },
  frameRate: { ideal: 24,  max: 24  }
};

// Full HD is opt-in (Settings → Video) and desktop only. Same `ideal`/`max`
// rule as the others: the OS stays free to pick its native profile.
var CAMERA_CAPTURE_CAP_FHD = {
  width:     { ideal: 1920, max: 1920 },
  height:    { ideal: 1080, max: 1080 },
  frameRate: { ideal: 30,   max: 30   }
};

function fullHDVideo() {
  return !IS_MOBILE_DEVICE && typeof VideoEffects !== 'undefined' &&
    typeof VideoEffects.readFullHD === 'function' && VideoEffects.readFullHD();
}

function cameraCaptureCap() {
  if (IS_MOBILE_DEVICE) return CAMERA_CAPTURE_CAP_MOBILE;
  return fullHDVideo() ? CAMERA_CAPTURE_CAP_FHD : CAMERA_CAPTURE_CAP;
}

// A new capture size is a new capture: switch the camera off and on again, the
// way a user would. Not replaceTrack — the effect canvas is sized once from the
// camera (see Processor.initGL), so the pipeline has to be rebuilt anyway.
var _fullHDRestarting = false;
async function onFullHDChanged() {
  if (_fullHDRestarting || !localVideoActive) return;
  _fullHDRestarting = true;
  try {
    stopVideoShare();
    await startVideoShare();
  } finally {
    _fullHDRestarting = false;
  }
}

// Avatar mode flipped (here or in the preferences window): a running camera
// restarts the way Full HD does, so it comes back in the new mode; a running
// Settings preview follows too.
async function onAvatarModeChanged() {
  if (_avatarToggle) _avatarToggle.sync();
  if (_cameraPreviewStream) {
    try { await startCameraPreview(); } catch (e) { stopCameraPreview(); }
  }
  if (!localVideoActive || _fullHDRestarting) return;
  _fullHDRestarting = true;
  try {
    stopVideoShare();
    await startVideoShare();
  } finally {
    _fullHDRestarting = false;
  }
}
var _avatarToggle = null;

// Which way the phone's camera is pointing. Session state, never persisted —
// like the audio route, every call starts on the front camera.
var _cameraFacing = 'user';

function selectedCameraConstraints() {
  var cameraId = selectedCameraDeviceId();
  var base;
  if (IS_MOBILE_DEVICE) {
    // A phone's device list is not stable enough for a pinned deviceId to mean
    // anything across sessions, and the flip button is expressed as a facing
    // mode — so on mobile the facing mode wins over any stored camera id.
    base = { facingMode: _cameraFacing };
  } else {
    base = cameraId ? { deviceId: { exact: cameraId } } : { facingMode: 'user' };
  }
  return Object.assign({}, base, cameraCaptureCap());
}

function readStoredDeviceLabels() {
  try {
    var raw = localStorage.getItem(DEVICE_LABELS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (_) {
    return {};
  }
}

function writeStoredDeviceLabels(map) {
  try { localStorage.setItem(DEVICE_LABELS_KEY, JSON.stringify(map || {})); } catch (_) {}
}

function setDeviceSelectOptions(select, devices, selectedId, prefix, labelMap) {
  if (!select) return;
  var html = '<option value="">System default</option>';
  devices.forEach(function(d, idx) {
    var label = d.label || (labelMap && labelMap[d.deviceId]) || (prefix + ' ' + (idx + 1));
    html += '<option value="' + d.deviceId + '">' +
      label.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') +
      '</option>';
  });
  select.innerHTML = html;
  var hasSelected = selectedId && devices.some(function(d) { return d.deviceId === selectedId; });
  select.value = hasSelected ? selectedId : '';
}

async function refreshMediaDeviceSelectors() {
  var micSelect = document.getElementById('select-mic-device');
  var camSelect = document.getElementById('select-camera-device');
  var speakerSelect = document.getElementById('select-speaker-device');
  if (!micSelect && !camSelect && !speakerSelect) return;

  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
    if (micSelect) micSelect.innerHTML = '<option value="">Unavailable in this browser</option>';
    if (camSelect) camSelect.innerHTML = '<option value="">Unavailable in this browser</option>';
    if (speakerSelect) speakerSelect.innerHTML = '<option value="">Unavailable in this browser</option>';
    return;
  }

  try {
    var devices = await navigator.mediaDevices.enumerateDevices();
    var mics = devices.filter(function(d) { return d.kind === 'audioinput'; });
    var cams = devices.filter(function(d) { return d.kind === 'videoinput'; });
    var speakers = devices.filter(function(d) { return d.kind === 'audiooutput'; });
    var labelMap = readStoredDeviceLabels();
    devices.forEach(function(d) {
      if (d.deviceId && d.label) labelMap[d.deviceId] = d.label;
    });
    writeStoredDeviceLabels(labelMap);
    setDeviceSelectOptions(micSelect, mics, selectedMicDeviceId(), 'Microphone', labelMap);
    setDeviceSelectOptions(camSelect, cams, selectedCameraDeviceId(), 'Camera', labelMap);
    setDeviceSelectOptions(speakerSelect, speakers, selectedSpeakerDeviceId(), 'Speaker', labelMap);
  } catch (e) {
    console.warn('[Media devices] enumerate failed:', e.message);
  }
}

// --- Microphone permission persistence hint ----------------------------------
//
// A web page CANNOT persist a getUserMedia grant: the browser owns it, keyed by
// origin, and there is no API to extend or restore it. All we can usefully do is
// name the exact control that makes it stick — "check your browser settings" is
// what the user already tried.
//
// iOS is the sharp case and the one this was reported on. WebKit scopes the
// grant to the DOCUMENT, so a reload always re-prompts regardless of what was
// chosen; the per-site Website Settings toggle is the only thing that survives.

// Last-resort signal only — see micPermissionState() for the real ones. A grant
// the browser already remembered resolves in milliseconds; one that needed a
// human to find and tap "Allow" cannot. Threshold set deliberately high:
// nagging someone whose browser IS remembering is the bad failure.
const MIC_PROMPT_MIN_MS = 800;

// Will the next getUserMedia() put a prompt on screen, or be granted silently?
//
// Two signals, best first:
//
//  1. navigator.permissions.query({name:'microphone'}) — exact, but Chromium
//     only. WebKit and Firefox both reject the descriptor, and WebKit is where
//     this actually matters.
//
//  2. Device LABELS. enumerateDevices() only exposes a label when the document
//     holds a capture permission, so an unlabelled microphone means no grant yet
//     and therefore a prompt. This works on Safari — and on iOS the labels go
//     back to empty after every reload, exactly mirroring the document-scoped
//     grant that causes the re-prompting in the first place.
//
// Returns 'granted' | 'prompt' | 'denied' | 'unknown'. Never throws: this runs
// on the critical path of acquiring the mic and must not be able to break it.
async function micPermissionState() {
  try {
    var status = await navigator.permissions.query({ name: 'microphone' });
    if (status && status.state) return status.state;
  } catch (_) { /* not supported here — fall through to the label probe */ }
  try {
    var devices = await navigator.mediaDevices.enumerateDevices();
    var mics = devices.filter(function(d) { return d.kind === 'audioinput'; });
    // No microphone at all says nothing about permission.
    if (!mics.length) return 'unknown';
    return mics.some(function(d) { return !!d.label; }) ? 'granted' : 'prompt';
  } catch (_) {}
  return 'unknown';
}

function micPermissionHint() {
  // Native builds hold an OS-level permission that already persists. Pointing
  // at browser settings there would be advice about a browser not in use.
  if (!IS_PLAIN_WEB) return null;

  var ua = navigator.userAgent || '';
  // The Mac+touch test catches iPadOS Safari, whose default UA claims macOS.
  var isIOS = /iPad|iPhone|iPod/.test(ua) ||
    (/Mac/.test(navigator.platform || '') && (navigator.maxTouchPoints || 0) > 1);

  // Every browser on iOS is WebKit underneath, so they all behave like Safari
  // and all expose the same control. Check this before the Safari branch.
  if (isIOS) {
    return {
      platform: 'ios',
      html: 'Tap <strong>aA</strong> in the address bar → <strong>Website Settings</strong> → ' +
            '<strong>Microphone</strong> → <strong>Allow</strong>.',
    };
  }
  if (/Firefox\//.test(ua)) {
    return {
      platform: 'firefox',
      html: 'Tick <strong>Remember this decision</strong> in the permission prompt.',
    };
  }
  // Chromium browsers put "Safari" in their UA too, so desktop Safari can only
  // be identified by the ABSENCE of the Chromium markers.
  if (/Safari\//.test(ua) && !/Chrome|Chromium|Edg\//.test(ua)) {
    return {
      platform: 'safari',
      html: 'Safari menu → <strong>Settings for This Website…</strong> → ' +
            '<strong>Microphone</strong> → <strong>Allow</strong>.',
    };
  }
  if (/Chrome|Chromium|Edg\//.test(ua)) {
    if (/Android/.test(ua)) {
      return {
        platform: 'chromium-android',
        html: 'Tap the icon left of the address bar → <strong>Permissions</strong> → ' +
              '<strong>Microphone</strong> → <strong>Allow</strong>.',
      };
    }
    return {
      platform: 'chromium',
      html: 'Choose <strong>Allow on every visit</strong> in the prompt, or click the icon left ' +
            'of the address bar → <strong>Microphone</strong> → <strong>Allow</strong>.',
    };
  }
  return {
    platform: 'unknown',
    html: 'Look for a “remember” or “always allow” option in your browser’s microphone prompt, ' +
          'or in its site settings for this page.',
  };
}

function micPromptCount() {
  return parseInt(localStorage.getItem(MIC_PROMPT_COUNT_KEY), 10) || 0;
}

// Was the microphone actually REQUESTED during this page load, or was it already
// granted when we asked? That is the difference between "your browser keeps
// forgetting" and "your browser is doing its job", and it gates the hint
// entirely: someone whose grant is now remembered must not be told how to make
// it stick, however many times they were prompted in the past.
//
// Per page load on purpose — it is exactly the question the user asked, and on
// iOS the answer legitimately changes between one reload and the next.
var _micPromptedThisSession = false;

function shouldShowMicPermissionHint() {
  if (!micPermissionHint()) return false;
  if (IS_TINY_EMBED) return false; // nowhere to put it, and not the embedder's problem
  if (localStorage.getItem(MIC_HINT_DISMISSED_KEY)) return false;
  // Granted without asking — there is nothing to fix, so say nothing. This is
  // what stops the hint outliving the setting change that solved it.
  if (!_micPromptedThisSession) return false;
  // One prompt is just a first visit working as designed. Two separate ones mean
  // the browser is not keeping the grant, which is the only case worth a word.
  return micPromptCount() >= 2;
}

// Called after every successful acquisition, with how long it took and what the
// permission state was BEFORE the call. Only a real prompt counts — a silent
// re-grant means the browser is doing its job and there is nothing to advise.
function noteMicAcquisition(elapsedMs, stateBefore) {
  if (!IS_PLAIN_WEB) return;

  var prompted;
  if (stateBefore === 'granted')     prompted = false; // no prompt was possible
  else if (stateBefore === 'prompt') prompted = true;  // it had to ask
  else prompted = elapsedMs >= MIC_PROMPT_MIN_MS;      // 'unknown' → guess from timing

  if (!prompted) return;
  _micPromptedThisSession = true;
  localStorage.setItem(MIC_PROMPT_COUNT_KEY, String(micPromptCount() + 1));
  renderMicPermissionHint();
}

// Appended to the peer list, next to the invite nudge — the room's existing home
// for a line of advice. It started life in the PTT column, where it pushed the
// talk button out of place; the peer list has room and is already where
// transient guidance lives.
function appendMicPermissionHint(list) {
  if (!shouldShowMicPermissionHint()) return;

  var row = document.createElement('div');
  row.id = 'mic-hint-banner';
  row.className = 'room-invite-nudge mic-hint-row';
  row.setAttribute('role', 'status');

  var text = document.createElement('span');
  text.className = 'room-invite-nudge-text mic-hint-text';
  // Every string in micPermissionHint() is a literal authored above — no user
  // input is interpolated, so the markup is safe to assign.
  text.innerHTML = '<span class="mic-hint-lead">💡always allow microphone:</span> ' +
                   micPermissionHint().html;
  row.appendChild(text);

  var close = document.createElement('button');
  close.id = 'btn-dismiss-mic-hint';
  close.className = 'btn-icon mic-hint-close';
  close.textContent = '✕';
  close.title = tr('ui.dismiss', 'Dismiss');
  close.setAttribute('aria-label', tr('ui.dismiss', 'Dismiss'));
  close.addEventListener('click', dismissMicPermissionHint);
  row.appendChild(close);

  list.appendChild(row);
}

// The hint is rebuilt as part of the peer list, so refreshing it means
// re-rendering that list rather than toggling a static element.
function renderMicPermissionHint() {
  if (inRoom) updatePeerList();
}

// The ✕ on the hint and the Advanced toggle are the same preference, so both go
// through here rather than each writing the key themselves.
function micHintEnabled() { return !localStorage.getItem(MIC_HINT_DISMISSED_KEY); }

function setMicHintEnabled(on) {
  if (on) localStorage.removeItem(MIC_HINT_DISMISSED_KEY);
  else localStorage.setItem(MIC_HINT_DISMISSED_KEY, '1');
  syncMicHintToggle();
  renderMicPermissionHint();
}

function syncMicHintToggle() {
  // No hint for this platform means no preference worth offering — a native
  // build's OS permission persists, so there is nothing to advise about.
  var applicable = !!micPermissionHint();
  var row  = document.getElementById('mic-hint-toggle-row');
  var note = document.getElementById('mic-hint-toggle-note');
  if (row)  row.classList.toggle('hidden', !applicable);
  if (note) note.classList.toggle('hidden', !applicable);

  var btn = document.getElementById('toggle-mic-hint-modal');
  if (!btn) return;
  var on = micHintEnabled();
  btn.setAttribute('aria-checked', String(on));
  btn.classList.toggle('active', on);
  btn.textContent = on ? 'ON' : 'OFF';
}

function dismissMicPermissionHint() {
  setMicHintEnabled(false);
}

async function getMicStream() {
  // Normalise legacy webkit prefix (some older iOS/Android WebViews)
  const getUserMedia = (
    navigator.mediaDevices && navigator.mediaDevices.getUserMedia
      ? navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      : (navigator.webkitGetUserMedia || navigator.mozGetUserMedia || navigator.msGetUserMedia)
          ? function(c) {
              return new Promise(function(res, rej) {
                (navigator.webkitGetUserMedia || navigator.mozGetUserMedia || navigator.msGetUserMedia)
                  .call(navigator, c, res, rej);
              });
            }
          : null
  );
  if (!getUserMedia) throw new Error('Microphone access is not available in this environment.');

  const mode = getNoiseSuppressionMode();
  const useBrowserNS = (mode === 'browser');
  const useRNNoise = (mode === 'rnnoise');
  var audioConstraints = {
    channelCount: 1,
    sampleRate: useRNNoise ? 48000 : 16000,
    echoCancellation: true,
    noiseSuppression: useBrowserNS,
    autoGainControl: true
  };
  Object.assign(audioConstraints, selectedMicConstraints());

  // Has to be sampled BEFORE the call — afterwards the state is 'granted' either
  // way and the distinction is gone.
  const stateBefore = await micPermissionState();
  const askedAt = Date.now();
  const rawStream = await getUserMedia({
    audio: audioConstraints,
    video: false,
  });
  noteMicAcquisition(Date.now() - askedAt, stateBefore);

  if (useRNNoise) {
    const ok = await initRNNoise();
    if (ok) return applyRNNoise(rawStream);
    // Fallback to raw stream if RNNoise fails
    devLog('[RNNoise] Falling back to raw stream');
  }

  return rawStream;
}

function attachAudio(peerId, remoteStream) {
  let el = document.getElementById('audio-' + peerId);
  if (!el) { el = new Audio(); el.id = 'audio-' + peerId; el.autoplay = true; document.body.appendChild(el); }
  el.srcObject = remoteStream;
  applySpeakerSink(el);
}

function detachAudio(peerId) { const el = document.getElementById('audio-' + peerId); if (el) el.remove(); }

async function applySpeakerSink(el) {
  if (!el || typeof el.setSinkId !== 'function') return;
  var sinkId = selectedSpeakerDeviceId();
  try {
    await el.setSinkId(sinkId || 'default');
  } catch (e) {
    console.warn('[Audio output] setSinkId failed:', e.message);
  }
}

function applySpeakerSinkToAllAudio() {
  document.querySelectorAll('audio[id^="audio-"]').forEach(function(el) {
    applySpeakerSink(el);
  });
}

// --- Audio output routing: loudspeaker vs earpiece (mobile) ------------------
//
// `setSinkId` above cannot do this: it is unimplemented on Android (browser and
// WebView alike — a platform limitation, not a Chrome gap) and WebKit never
// shipped it, so on mobile it is not an option at all. The two mechanisms that
// do work are probed once per page load:
//
//   'native'           — the Capacitor `AudioRoute` plugin (iOS AVAudioSession /
//                        Android AudioManager). Only present in a store build.
//   'web-audiosession' — `navigator.audioSession` (WebKit). Setting the type to
//                        'play-and-record' declares the page a call, which is
//                        what moves output to the receiver; 'auto' hands routing
//                        back to the platform and lands on the loudspeaker.
//   null               — no way to switch (Android web, desktop). The button
//                        stays hidden rather than offering a control that cannot
//                        work.
const AUDIO_ROUTE_SPEAKER  = 'speaker';
const AUDIO_ROUTE_EARPIECE = 'earpiece';

// Session state, deliberately never persisted: every room starts on the speaker.
var _audioRoute = AUDIO_ROUTE_SPEAKER;
var _audioRouteBackend;              // undefined = unprobed, null = unsupported
var _audioRouteProbe = null;

function nativeAudioRoutePlugin() {
  var plugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.AudioRoute;
  return (plugin && typeof plugin.setRoute === 'function') ? plugin : null;
}

function webAudioSessionSupported() {
  try {
    return !!(navigator.audioSession && 'type' in navigator.audioSession);
  } catch (_) {
    return false;
  }
}

function normalizeAudioRoute(route) {
  return route === AUDIO_ROUTE_EARPIECE ? AUDIO_ROUTE_EARPIECE : AUDIO_ROUTE_SPEAKER;
}

function probeAudioRouteBackend() {
  if (_audioRouteBackend !== undefined) return Promise.resolve(_audioRouteBackend);
  if (_audioRouteProbe) return _audioRouteProbe;
  _audioRouteProbe = (async function() {
    // Capgo ships this JS over the air, so a native binary older than the bundle
    // exposes `Capacitor.Plugins` without these methods. Only the method actually
    // answering proves the native side is there — a presence check would not.
    var plugin = IS_NATIVE_MOBILE ? nativeAudioRoutePlugin() : null;
    if (plugin) {
      try {
        await plugin.getRoute();
        _audioRouteBackend = 'native';
        return _audioRouteBackend;
      } catch (e) {
        console.warn('[Audio route] native plugin unavailable:', e && e.message);
      }
    }
    // Desktop Safari also exposes navigator.audioSession, where an "Earpiece"
    // button would be nonsense — gate on the device, not just the API.
    _audioRouteBackend = (IS_MOBILE_DEVICE && webAudioSessionSupported()) ? 'web-audiosession' : null;
    return _audioRouteBackend;
  })();
  return _audioRouteProbe;
}

async function applyAudioRouteToBackend(route) {
  var backend = await probeAudioRouteBackend();
  if (!backend) return false;
  if (backend === 'native') {
    var plugin = nativeAudioRoutePlugin();
    if (!plugin) return false;
    await plugin.setRoute({ route: route });
    return true;
  }
  navigator.audioSession.type = (route === AUDIO_ROUTE_EARPIECE) ? 'play-and-record' : 'auto';
  return true;
}

// Only commits `_audioRoute` once the platform actually accepted the switch, so a
// rejected call leaves the button telling the truth about where the audio is.
async function setAudioRoute(route) {
  var next = normalizeAudioRoute(route);
  try {
    if (!(await applyAudioRouteToBackend(next))) return false;
  } catch (e) {
    console.warn('[Audio route] failed to switch to ' + next + ':', e && e.message);
    updateAudioRouteUI();
    return false;
  }
  _audioRoute = next;
  updateAudioRouteUI();
  return true;
}

function toggleAudioRoute() {
  return setAudioRoute(_audioRoute === AUDIO_ROUTE_EARPIECE ? AUDIO_ROUTE_SPEAKER : AUDIO_ROUTE_EARPIECE);
}

function updateAudioRouteUI() {
  var btn = document.getElementById('btn-audio-route');
  if (!btn) return;
  btn.classList.toggle('hidden', !_audioRouteBackend);
  if (!_audioRouteBackend) return;
  var onEarpiece = _audioRoute === AUDIO_ROUTE_EARPIECE;
  btn.classList.toggle('active', onEarpiece);
  btn.setAttribute('aria-pressed', String(onEarpiece));
  // The label names where the audio *is*; the title names what a tap would do.
  btn.title = onEarpiece ? tr('js.switch_to_speaker', 'Switch to speaker') : tr('ui.switch_to_earpiece', 'Switch to earpiece');
  var label = btn.querySelector('.audio-route-label');
  if (label) label.textContent = onEarpiece ? tr('js.earpiece', 'Earpiece') : tr('ui.speaker', 'Speaker');
  var speakerIcon = btn.querySelector('.audio-route-icon-speaker');
  if (speakerIcon) speakerIcon.classList.toggle('hidden', onEarpiece);
  var earpieceIcon = btn.querySelector('.audio-route-icon-earpiece');
  if (earpieceIcon) earpieceIcon.classList.toggle('hidden', !onEarpiece);
}

// Every room starts on the loudspeaker. Call this from the two real join paths
// only — NOT from the host-migration `publishRoomActive(true)` sites, which fire
// mid-call and would yank a user back to the speaker because the host died.
async function initAudioRouteForRoom() {
  _audioRoute = AUDIO_ROUTE_SPEAKER;
  updateAudioRouteUI();
  var backend = await probeAudioRouteBackend();
  updateAudioRouteUI();
  if (!backend) return;
  await setAudioRoute(AUDIO_ROUTE_SPEAKER);
}

// WebKit reconfigures its audio session around getUserMedia, so acquiring or
// swapping the microphone can silently reset the output route. Re-assert
// whatever the user chose rather than letting the platform quietly win.
function reassertAudioRoute() {
  if (!_audioRouteBackend) return;
  Promise.resolve(applyAudioRouteToBackend(_audioRoute)).catch(function(e) {
    console.warn('[Audio route] re-assert failed:', e && e.message);
  });
}

// Hand the device back to the loudspeaker on the way out, so the next sound the
// user plays in any app isn't stuck on the receiver.
function resetAudioRouteOnLeave() {
  var wasEarpiece = _audioRoute === AUDIO_ROUTE_EARPIECE;
  _audioRoute = AUDIO_ROUTE_SPEAKER;
  updateAudioRouteUI();
  if (!wasEarpiece) return;
  Promise.resolve(applyAudioRouteToBackend(AUDIO_ROUTE_SPEAKER)).catch(function(e) {
    console.warn('[Audio route] failed to restore the speaker on leave:', e && e.message);
  });
}

var _modalSettingsSidebarInit = false;
function initModalSettingsSidebar() {
  var sidebar = document.getElementById('modal-settings-sidebar');
  var scrollRoot = document.querySelector('#modal-settings .modal-settings-scrollable');
  if (!sidebar || !scrollRoot) return;

  var buttons = Array.from(sidebar.querySelectorAll('.prefs-nav-btn[data-target]'));
  if (!buttons.length) return;

  var cards = Array.from(scrollRoot.querySelectorAll('.settings-card[id]'));
  var advancedDetails = document.getElementById('turn-details');
  var mq = window.matchMedia('(min-width: 861px)');
  var activeId = buttons[0].dataset.target || (cards[0] && cards[0].id) || '';
  var lastAccordionExpandedId = activeId;
  var wasSidebarVisible = mq.matches;

  function setActive(id) {
    buttons.forEach(function(btn) {
      var on = btn.dataset.target === id;
      btn.classList.toggle('active', on);
      // Narrow: the menu is a horizontal strip, so keep the active chip in view.
      if (on && !mq.matches) {
        sidebar.scrollLeft = btn.offsetLeft - (sidebar.clientWidth - btn.offsetWidth) / 2;
      }
    });
  }

  // Narrow only: bring a section to the top of the scroller. Runs a frame late
  // because opening one card collapses the others and moves everything.
  function scrollToCard(id) {
    var card = document.getElementById(id);
    if (!card) return;
    requestAnimationFrame(function() {
      var top = scrollRoot.scrollTop
        + card.getBoundingClientRect().top - scrollRoot.getBoundingClientRect().top
        - parseFloat(getComputedStyle(scrollRoot).paddingTop || '0');
      var calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      scrollRoot.scrollTo({ top: Math.max(0, top), behavior: calm ? 'auto' : 'smooth' });
    });
  }

  function getCardToggle(card) {
    return card.querySelector(':scope > .settings-card-toggle');
  }

  function ensureCardToggle(card) {
    var toggle = getCardToggle(card);
    if (toggle) return toggle;
    var title = card.querySelector(':scope > .settings-group-title');
    if (!title) return null;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'settings-card-toggle';
    var ico = title.querySelector('.prefs-ico');
    if (ico) btn.appendChild(ico.cloneNode(true));
    btn.appendChild(document.createTextNode(title.textContent.trim()));
    btn.setAttribute('aria-expanded', 'false');
    title.replaceWith(btn);
    return btn;
  }

  function setCardCollapsed(card, collapsed) {
    card.classList.toggle('is-collapsed', !!collapsed);
    var toggle = getCardToggle(card);
    if (toggle) toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }

  function collapseNonAdvancedCards(exceptId) {
    cards.forEach(function(card) {
      if (card.id === 'settings-advanced') return;
      setCardCollapsed(card, card.id !== exceptId);
    });
    if (exceptId) lastAccordionExpandedId = exceptId;
  }

  function bindAccordionIfNeeded() {
    if (sidebar.dataset.accordionBound === '1') return;
    cards.forEach(function(card) {
      if (card.id === 'settings-advanced') return;
      var toggle = ensureCardToggle(card);
      if (!toggle) return;
      toggle.addEventListener('click', function() {
        var isOpen = !card.classList.contains('is-collapsed');
        if (isOpen) {
          setCardCollapsed(card, true);
          activeId = '';
          setActive(activeId);
          return;
        }
        activeId = card.id;
        setActive(activeId);
        collapseNonAdvancedCards(activeId);
        if (advancedDetails) advancedDetails.open = false;
      });
    });
    if (advancedDetails) {
      advancedDetails.addEventListener('toggle', function() {
        if (mq.matches) return;
        if (!advancedDetails.open) return;
        activeId = 'settings-advanced';
        lastAccordionExpandedId = activeId;
        setActive(activeId);
        collapseNonAdvancedCards('');
      });
    }
    sidebar.dataset.accordionBound = '1';
  }

  function applyVisibility() {
    document.body.classList.toggle('modal-sidebar-visible', mq.matches);
    if (!mq.matches) {
      bindAccordionIfNeeded();
      cards.forEach(function(card) {
        card.classList.remove('hidden-by-sidebar');
        if (card.id !== 'settings-advanced') ensureCardToggle(card);
      });
      if (activeId === 'settings-advanced') {
        collapseNonAdvancedCards('');
        if (advancedDetails) advancedDetails.open = true;
        lastAccordionExpandedId = activeId;
      } else {
        collapseNonAdvancedCards(activeId);
        if (advancedDetails) advancedDetails.open = false;
      }
      wasSidebarVisible = false;
      return;
    }

    if (!wasSidebarVisible) {
      if (lastAccordionExpandedId) {
        activeId = lastAccordionExpandedId;
      } else {
        var expanded = cards.find(function(card) {
          return card.id !== 'settings-advanced' && !card.classList.contains('is-collapsed');
        });
        if (expanded) activeId = expanded.id;
        else if (advancedDetails && advancedDetails.open) activeId = 'settings-advanced';
      }
    }

    cards.forEach(function(card) {
      setCardCollapsed(card, false);
      card.classList.toggle('hidden-by-sidebar', card.id !== activeId);
    });
    setActive(activeId);
    if (advancedDetails && activeId !== 'settings-advanced') advancedDetails.open = false;
    wasSidebarVisible = true;
  }

  if (!_modalSettingsSidebarInit) {
    buttons.forEach(function(btn) {
      btn.addEventListener('click', function() {
        var targetId = btn.dataset.target;
        if (!targetId) return;
        activeId = targetId;
        setActive(activeId);
        if (mq.matches) {
          cards.forEach(function(card) {
            setCardCollapsed(card, false);
            card.classList.toggle('hidden-by-sidebar', card.id !== activeId);
          });
          if (advancedDetails) advancedDetails.open = (activeId === 'settings-advanced');
        } else {
          if (activeId === 'settings-advanced') {
            if (advancedDetails) advancedDetails.open = true;
            collapseNonAdvancedCards('');
          } else {
            collapseNonAdvancedCards(activeId);
            if (advancedDetails) advancedDetails.open = false;
          }
          scrollToCard(activeId);
        }
      });
    });

    if (mq.addEventListener) mq.addEventListener('change', applyVisibility);
    else if (mq.addListener) mq.addListener(applyVisibility);
    _modalSettingsSidebarInit = true;
  }

  applyVisibility();
}

var _micTestStream = null;
var _micTestCtx = null;
var _micTestAnalyser = null;
var _micTestRaf = null;
var _micTestRecorder = null;
var _micTestChunks = [];
var _micTestPlaybackUrl = '';
var _cameraPreviewStream = null;

function clearMicTestPlayback() {
  var audio = document.getElementById('mic-test-playback');
  if (!audio) return;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  audio.classList.add('hidden');
  if (_micTestPlaybackUrl) {
    URL.revokeObjectURL(_micTestPlaybackUrl);
    _micTestPlaybackUrl = '';
  }
}

function renderMicTestPlayback(blob) {
  clearMicTestPlayback();
  if (!blob || !blob.size) return;
  var audio = document.getElementById('mic-test-playback');
  if (!audio) return;
  _micTestPlaybackUrl = URL.createObjectURL(blob);
  audio.src = _micTestPlaybackUrl;
  audio.classList.remove('hidden');
  audio.play().catch(function() {});
}

async function stopMicTest(options) {
  options = options || {};
  var replay = !!options.replay;
  if (_micTestRaf) {
    cancelAnimationFrame(_micTestRaf);
    _micTestRaf = null;
  }
  var recorder = _micTestRecorder;
  var chunks = _micTestChunks;
  var recordedBlob = null;
  if (recorder && recorder.state !== 'inactive') {
    recordedBlob = await new Promise(function(resolve) {
      recorder.onstop = function() {
        resolve(chunks.length ? new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }) : null);
      };
      recorder.stop();
    });
  } else if (chunks.length) {
    recordedBlob = new Blob(chunks, { type: 'audio/webm' });
  }
  _micTestRecorder = null;
  _micTestChunks = [];
  if (_micTestCtx) {
    _micTestCtx.close().catch(function() {});
    _micTestCtx = null;
  }
  _micTestAnalyser = null;
  if (_micTestStream) {
    _micTestStream.getTracks().forEach(function(t) { t.stop(); });
    _micTestStream = null;
  }
  var fill = document.getElementById('mic-test-level-fill');
  if (fill) {
    fill.style.width = '0%';
    var meter = fill.closest('.media-level');
    if (meter) meter.classList.add('hidden');
  }
  var btn = document.getElementById('btn-test-mic');
  if (btn) btn.textContent = tr('ui.test', 'Test');
  if (replay) renderMicTestPlayback(recordedBlob);
  else clearMicTestPlayback();
}

async function startMicTest() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
  await stopMicTest();
  clearMicTestPlayback();
  var constraints = { audio: Object.assign({ echoCancellation: true }, selectedMicConstraints()), video: false };
  _micTestStream = await navigator.mediaDevices.getUserMedia(constraints);
  _micTestCtx = new (window.AudioContext || window.webkitAudioContext)();
  var source = _micTestCtx.createMediaStreamSource(_micTestStream);
  _micTestAnalyser = _micTestCtx.createAnalyser();
  _micTestAnalyser.fftSize = 1024;
  source.connect(_micTestAnalyser);
  if (typeof window.MediaRecorder === 'function') {
    try {
      _micTestRecorder = new MediaRecorder(_micTestStream);
      _micTestChunks = [];
      _micTestRecorder.ondataavailable = function(ev) {
        if (ev.data && ev.data.size > 0) _micTestChunks.push(ev.data);
      };
      _micTestRecorder.start();
    } catch (e) {
      _micTestRecorder = null;
      _micTestChunks = [];
      console.warn('[Mic test] recorder unavailable:', e.message);
    }
  }

  var btn = document.getElementById('btn-test-mic');
  if (btn) btn.textContent = tr('js.stop_replay', 'Stop & Replay');
  var fill = document.getElementById('mic-test-level-fill');
  if (fill) {
    var meter = fill.closest('.media-level');
    if (meter) meter.classList.remove('hidden');
  }
  var data = new Uint8Array(_micTestAnalyser.fftSize);
  var tick = function() {
    if (!_micTestAnalyser) return;
    _micTestAnalyser.getByteTimeDomainData(data);
    var sum = 0;
    for (var i = 0; i < data.length; i++) {
      var centered = (data[i] - 128) / 128;
      sum += centered * centered;
    }
    var rms = Math.sqrt(sum / data.length);
    var percent = Math.max(0, Math.min(100, Math.round(rms * 220)));
    if (fill) fill.style.width = percent + '%';
    _micTestRaf = requestAnimationFrame(tick);
  };
  tick();
}

async function toggleMicTest() {
  if (_micTestStream) await stopMicTest({ replay: true });
  else {
    await stopEchoTest();  // the two tests share the mic and the playback element
    try { await startMicTest(); }
    catch (e) { showCopyToast(tr('js.microphone_test_failed', 'Microphone test failed')); console.warn('[Mic test]', e.message); }
  }
}

// --- Network echo test -------------------------------------------------------
//
// The mic test above records the RAW microphone, so it proves capture works and
// nothing else. This one sends the audio out over the real network and records
// what comes BACK: mic -> Opus -> NAT -> TURN relay -> decode. That round trip is
// what a remote listener actually hears, so replaying it answers "what do I
// sound like to other people?" without needing a second person.
//
// Both PeerConnections are forced to `relay`, so ICE cannot shortcut through
// host candidates and quietly test nothing. That also makes the test a genuine
// probe of the relay path anonymous rooms fall back to.

const ECHO_MAX_RECORD_MS = 15000;
const ECHO_RELAY_TIMEOUT_MS = 8000;
// RMS below this in the returned audio means nothing audible came back.
const ECHO_MIN_RMS = 0.005;

var _echo = null; // { pcs, stream, recorder, chunks, ctx, analyser, raf, audioEl, … }

// --- Network-test bridge (desktop preferences window) -------------------------
//
// On Tauri, settings are a SEPARATE WebviewWindow loading settings.html, and the
// main window's settings modal is unreachable — so "Test over network" simply
// did not exist on desktop. settings.html cannot run the test itself: it has no
// module system, so fetchIceServers(), opusSdpTransform() and the RNNoise
// capture path would all have to be duplicated by hand (~400 lines plus a WASM
// worklet), and the duplicated copies are exactly how settings.html's constants
// drifted from main.js before.
//
// Instead the preferences window asks THIS window to run the real thing, over
// the localStorage + `storage` event channel already used to sync settings
// between the two. Request in, state out; one implementation.
const ECHO_BRIDGE_REQUEST_KEY = 'echo-test-request'; // {action:'start'|'stop', at}
const ECHO_BRIDGE_STATE_KEY   = 'echo-test-state';   // {running, text, kind, at}

// Only desktop has a second window to talk to; everywhere else this would be
// writes nobody reads.
function echoBridgeActive() { return !!window.__TAURI__; }

// --- Network-usage bridge (desktop preferences window) ------------------------
//
// Same shape and same reason as the echo bridge above: settings.html has no
// access to `connections` or any RTCPeerConnection, so it cannot measure
// anything. This window samples (see _collectBandwidthSample) and publishes; the
// preferences window subscribes and renders.
//
// Publishing is gated on an explicit request so a closed panel costs nothing —
// but SAMPLING is not, so the history is already 10 minutes deep when the panel
// opens rather than starting from empty.
const NETWORK_USAGE_REQUEST_KEY = 'net-usage-request'; // {watching:boolean, at}
const NETWORK_USAGE_STATE_KEY   = 'net-usage-state';   // {inRoom, current, history, at}

var _networkUsageWatchers = false;

function setNetworkUsageWatching(on) {
  _networkUsageWatchers = !!on;
  if (_networkUsageWatchers) publishNetworkUsage();
}

function publishNetworkUsage() {
  if (!_networkUsageWatchers || !echoBridgeActive()) return;
  try {
    // `at` keeps consecutive writes distinct — an identical value fires no
    // storage event at all, and two quiet ticks in a row are identical.
    localStorage.setItem(NETWORK_USAGE_STATE_KEY, JSON.stringify(networkUsageSnapshot()));
  } catch (_) {}
}

function publishEchoBridgeState(text, kind) {
  if (!echoBridgeActive()) return;
  try {
    localStorage.setItem(ECHO_BRIDGE_STATE_KEY, JSON.stringify({
      running: echoTestRunning(),
      text: text || '',
      kind: kind || '',
      at: Date.now(),
    }));
  } catch (_) {}
}

function echoStatus(text, kind) {
  publishEchoBridgeState(text, kind);
  var el = document.getElementById('echo-test-status');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'echo-test-status' + (kind ? ' ac-' + kind : '');
  el.classList.toggle('hidden', !text);
}

function echoTestRunning() { return !!_echo; }

function countRelayServers(iceServers) {
  return (iceServers || []).filter(function(s) {
    var urls = s && s.urls;
    if (Array.isArray(urls)) return urls.some(function(u) { return /^turns?:/.test(u); });
    return typeof urls === 'string' && /^turns?:/.test(urls);
  }).length;
}

// "No relay" has several very different causes, and telling them apart is the
// difference between "change a setting" and "the relay is gone". The STUN/TURN
// error code from `onicecandidateerror` is what distinguishes them:
//   401/403 — the relay answered and REJECTED us: credentials dead or revoked.
//   701     — could not even establish the connection: server down or blocked.
//   nothing — packets vanished with no reply, which is what a UDP block looks like.
function diagnoseRelayFailure(relayServerCount, iceErrors, usingDefaultRelay) {
  if (!relayServerCount) {
    return 'No relay server is configured. Set Fallback relay to Automatic or Custom in Settings → Advanced.';
  }
  var errors = iceErrors || [];
  var codes = errors.map(function(e) { return e.code; });
  var plural = relayServerCount === 1 ? '1 relay server' : relayServerCount + ' relay servers';

  // If we fell through to the built-in relay because our own credential endpoint
  // failed, that is the actual fault and the actual fix — say that first.
  if (usingDefaultRelay && _anonTurnError) {
    return 'Could not reach the TURN credential service (' + _anonTurnError + '), so the ' +
      'app fell back to the retired public relay. If you self-host, check that ' +
      '/api/ice-servers is deployed and CF_TURN_TOKEN_ID / CF_TURN_TOKEN_SECRET are set.';
  }
  // The built-in fallback is Open Relay's shared `openrelayproject` credentials,
  // which metered.ca has RETIRED in favour of per-account API keys. That is a
  // known-dead default, so say so outright instead of blaming the network.
  if (usingDefaultRelay) {
    return 'The built-in public relay no longer works — its shared credentials have been ' +
      'retired. Add free metered.ca credentials (20 GB/month) or your own relay under ' +
      'Settings → Advanced.';
  }
  if (codes.indexOf(401) !== -1 || codes.indexOf(403) !== -1) {
    return 'Tried ' + plural + '; the relay rejected our credentials (error ' +
      (codes.indexOf(401) !== -1 ? '401' : '403') + '). Check the username and password ' +
      'under Settings → Advanced → Fallback relay.';
  }
  if (codes.indexOf(701) !== -1) {
    return 'Tried ' + plural + '; could not connect to the relay (error 701). It may be ' +
      'down, or your network blocks it. A relay on TCP/443 or TLS usually gets through.';
  }
  if (errors.length) {
    var first = errors[0];
    return 'Tried ' + plural + '; the relay returned error ' + first.code +
      (first.text ? ' (' + first.text + ')' : '') + '.';
  }
  return 'Tried ' + plural + ' with no reply at all — UDP is most likely blocked on ' +
    'this network. A relay reachable over TCP/443 or TLS is needed.';
}

// True when the relays in play are the built-in (retired) public ones rather
// than anything the user or their org configured.
function usingDefaultFallbackRelay(iceServers) {
  var configured = (iceServers || []).filter(function(s) {
    var u = s && s.urls;
    return typeof u === 'string' && /^turns?:/.test(u);
  }).map(function(s) { return s.urls; });
  if (!configured.length) return false;
  var defaults = DEFAULT_FALLBACK_TURN.map(function(s) { return s.urls; });
  return configured.every(function(u) { return defaults.indexOf(u) !== -1; });
}

// Verdict for the loopback. Shares the peer check's concealment thresholds — the
// same measurement means the same thing — but not its wording, since here the
// listener is you. The playback branch is skipped: it is meaningless on a sink
// we muted ourselves.
function summarizeEchoTest(report, rms) {
  if (!report || !report.ok) {
    return { status: 'error', headline: 'No audio came back',
             detail: 'The loopback connected but no audio was received.' };
  }
  if (typeof rms === 'number' && rms < ECHO_MIN_RMS) {
    return { status: 'silent', headline: 'Nothing was heard',
             detail: 'The round trip worked but carried silence — check your microphone and speak during the test.' };
  }
  var conceal = report.samples > 0 ? report.concealed / report.samples : 0;
  var pct = (conceal * 100).toFixed(1);
  if (conceal < AUDIO_CHECK_CONCEAL_GOOD) {
    return { status: 'good', headline: 'You would sound clear',
             detail: 'Only ' + pct + '% of audio needed filling in.', concealPercent: conceal * 100 };
  }
  if (conceal < AUDIO_CHECK_CONCEAL_POOR) {
    return { status: 'choppy', headline: 'You would sound choppy',
             detail: pct + '% of audio had to be filled in across ' + report.concealmentEvents + ' dropout(s).',
             concealPercent: conceal * 100 };
  }
  return { status: 'bad', headline: 'You would sound badly broken',
           detail: pct + '% of audio had to be filled in across ' + report.concealmentEvents + ' dropout(s).',
           concealPercent: conceal * 100 };
}

// Which ICE path the loopback actually took, so the verdict can say whether this
// really exercised the relay.
async function echoSelectedIceType(pc) {
  try {
    var reports = await pc.getStats();
    var pairs = {}, locals = {}, chosen = null;
    reports.forEach(function(r) {
      if (r.type === 'candidate-pair' && r.nominated) {
        pairs[r.id] = r;
        if (!chosen || r.state === 'succeeded') chosen = r.id;
      }
      if (r.type === 'local-candidate') locals[r.id] = r;
    });
    var pair = chosen ? pairs[chosen] : null;
    var cand = pair ? locals[pair.localCandidateId] : null;
    return cand ? cand.candidateType : null;
  } catch (_) { return null; }
}

async function startEchoTest(options) {
  options = options || {};
  if (_echo) return;
  if (inRoom) {
    // applyRNNoise shares one AudioContext + worklet node, so a second mic
    // source would mix into the live call. Use the per-peer audio check instead.
    echoStatus('Leave the room first — use the “Can they hear me?” check while in a call.', 'error');
    return;
  }
  await stopMicTest();
  clearMicTestPlayback();
  echoStatus('Connecting…');

  var iceServers = await fetchIceServers();
  // 'relay' in production; tests drive the same code path with 'all' because CI
  // has no TURN server.
  var policy = options.iceTransportPolicy || 'relay';
  var cfg = { iceServers: iceServers, iceTransportPolicy: policy };
  var sender = new RTCPeerConnection(cfg);
  var receiver = new RTCPeerConnection(cfg);

  _echo = { sender: sender, receiver: receiver, chunks: [], relayCandidates: 0,
            relayServers: countRelayServers(iceServers),
            usingDefaultRelay: usingDefaultFallbackRelay(iceServers), iceErrors: [] };
  var echo = _echo;
  // Re-announce now that _echo exists: the 'Connecting…' above was published
  // with running:false, which would leave the remote button labelled "Test over
  // network" while a test was in fact starting.
  publishEchoBridgeState('Connecting…');

  // The STUN/TURN error code is the only thing that says WHY no relay appeared;
  // without it "no relay reachable" is unactionable. Chromium-only, so guard.
  var noteIceError = function(e) {
    if (!e || typeof e.errorCode !== 'number') return;
    var already = echo.iceErrors.some(function(x) { return x.code === e.errorCode && x.url === e.url; });
    if (!already) echo.iceErrors.push({ url: e.url, code: e.errorCode, text: e.errorText || '' });
  };
  sender.onicecandidateerror = noteIceError;
  receiver.onicecandidateerror = noteIceError;

  sender.onicecandidate = function(e) {
    if (!e.candidate) return;
    if (e.candidate.candidate.indexOf('typ relay') !== -1) echo.relayCandidates++;
    receiver.addIceCandidate(e.candidate).catch(function() {});
  };
  receiver.onicecandidate = function(e) {
    if (e.candidate) sender.addIceCandidate(e.candidate).catch(function() {});
  };

  var returned = new Promise(function(resolve) { receiver.ontrack = function(e) { resolve(e.streams[0]); }; });

  try {
    echo.stream = await getMicStream();
    echo.stream.getAudioTracks().forEach(function(t) { sender.addTrack(t, echo.stream); });

    var offer = await sender.createOffer();
    offer.sdp = opusSdpTransform(offer.sdp);
    await sender.setLocalDescription(offer);
    await receiver.setRemoteDescription(offer);
    var answer = await receiver.createAnswer();
    answer.sdp = opusSdpTransform(answer.sdp);
    await receiver.setLocalDescription(answer);
    await sender.setRemoteDescription(answer);
  } catch (err) {
    await stopEchoTest();
    echoStatus('Could not start the test: ' + err.message, 'error');
    return;
  }

  // `ontrack` fires on NEGOTIATION, not on media flow — it resolves even when
  // ICE never connects and not one packet is ever exchanged. So the stream alone
  // proves nothing; wait until packets actually arrive. That also covers the
  // relay-only-with-no-relay case, which gathers zero candidates and sits in
  // 'new' forever without ever firing 'failed'.
  var stream = await Promise.race([
    returned,
    new Promise(function(resolve) { setTimeout(function() { resolve(null); }, ECHO_RELAY_TIMEOUT_MS); })
  ]);
  if (_echo !== echo) return; // cancelled while connecting

  var flowing = false;
  if (stream) {
    var deadline = Date.now() + ECHO_RELAY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      var probe = await sampleInboundFromPeerConnections([receiver], null);
      if (_echo !== echo) return;
      if (probe && probe.packets > 0) { flowing = true; break; }
      await new Promise(function(r) { setTimeout(r, 250); });
    }
  }

  if (!flowing) {
    var noRelay = policy === 'relay' && echo.relayCandidates === 0;
    var diagnosis = noRelay
      ? diagnoseRelayFailure(echo.relayServers, echo.iceErrors, echo.usingDefaultRelay) : '';
    await stopEchoTest();
    echoStatus(noRelay
      ? 'No TURN relay reachable — audio never left the device. ' + diagnosis +
        ' Peers behind strict firewalls cannot reach you either.'
      : 'The test connected but no audio came back.', 'error');
    return;
  }

  // A muted sink still drives decoding (so inbound-rtp fills) without feeding
  // the speakers back into the mic. It does zero totalAudioEnergy, though, so
  // loudness is measured from an AnalyserNode below instead.
  var audioEl = new Audio();
  audioEl.srcObject = stream;
  audioEl.muted = true;
  audioEl.autoplay = true;
  echo.audioEl = audioEl;

  echo.ctx = new (window.AudioContext || window.webkitAudioContext)();
  var source = echo.ctx.createMediaStreamSource(stream);
  echo.analyser = echo.ctx.createAnalyser();
  echo.analyser.fftSize = 1024;
  source.connect(echo.analyser); // analyser only — never to destination, or it howls
  echo.peakRms = 0;

  echo.before = await sampleInboundFromPeerConnections([receiver], null);

  if (typeof window.MediaRecorder === 'function') {
    try {
      echo.recorder = new MediaRecorder(stream);
      echo.recorder.ondataavailable = function(ev) { if (ev.data && ev.data.size) echo.chunks.push(ev.data); };
      echo.recorder.start();
    } catch (e) {
      echo.recorder = null;
      console.warn('[Echo test] recorder unavailable:', e.message);
    }
  }

  echoStatus('Speak now — recording…');
  var btn = document.getElementById('btn-test-echo');
  if (btn) btn.textContent = tr('js.stop_replay', 'Stop & Replay');
  var meter = document.getElementById('echo-test-level-fill');
  if (meter && meter.closest('.media-level')) meter.closest('.media-level').classList.remove('hidden');

  var data = new Uint8Array(echo.analyser.fftSize);
  var tick = function() {
    if (_echo !== echo || !echo.analyser) return;
    echo.analyser.getByteTimeDomainData(data);
    var sum = 0;
    for (var i = 0; i < data.length; i++) {
      var centered = (data[i] - 128) / 128;
      sum += centered * centered;
    }
    var rms = Math.sqrt(sum / data.length);
    if (rms > echo.peakRms) echo.peakRms = rms;
    if (meter) meter.style.width = Math.max(0, Math.min(100, Math.round(rms * 220))) + '%';
    echo.raf = requestAnimationFrame(tick);
  };
  tick();

  echo.autoStop = setTimeout(function() { if (_echo === echo) stopEchoTest({ replay: true }); }, ECHO_MAX_RECORD_MS);
}

async function stopEchoTest(options) {
  options = options || {};
  var echo = _echo;
  if (!echo) return;
  _echo = null;

  if (echo.autoStop) clearTimeout(echo.autoStop);
  if (echo.raf) cancelAnimationFrame(echo.raf);

  var blob = null;
  if (echo.recorder && echo.recorder.state !== 'inactive') {
    blob = await new Promise(function(resolve) {
      echo.recorder.onstop = function() {
        resolve(echo.chunks.length ? new Blob(echo.chunks, { type: echo.recorder.mimeType || 'audio/webm' }) : null);
      };
      echo.recorder.stop();
    });
  }

  var verdict = null;
  if (options.replay) {
    var after = await sampleInboundFromPeerConnections([echo.receiver], null);
    var report = buildAudioCheckReport(echo.before, after);
    verdict = summarizeEchoTest(report, echo.peakRms);
    verdict.iceType = await echoSelectedIceType(echo.receiver);
    echo.report = report;
  }

  try { echo.sender.close(); } catch (_) {}
  try { echo.receiver.close(); } catch (_) {}
  stopMicStreamFully(echo.stream);   // came from getMicStream(), so may be RNNoise-wrapped
  if (echo.ctx) echo.ctx.close().catch(function() {});
  if (echo.audioEl) { echo.audioEl.srcObject = null; }

  var btn = document.getElementById('btn-test-echo');
  if (btn) btn.textContent = tr('ui.test_over_network', 'Test over network');
  var meter = document.getElementById('echo-test-level-fill');
  if (meter) {
    meter.style.width = '0%';
    if (meter.closest('.media-level')) meter.closest('.media-level').classList.add('hidden');
  }

  if (options.replay) {
    if (verdict && verdict.iceType === 'relay') {
      _relayVerifiedAt = Date.now();
      if (typeof updateTurnBadge === 'function') updateTurnBadge();
    }
    renderEchoVerdict(verdict, echo.report);
    if (blob) renderMicTestPlayback(blob);
  } else {
    echoStatus('');
  }
}

function renderEchoVerdict(verdict, report) {
  if (!verdict) { echoStatus(''); return; }
  var suffix = '';
  if (verdict.iceType === 'relay') suffix = ' · via TURN relay';
  else if (verdict.iceType) suffix = ' · direct (' + verdict.iceType + '), not relayed';
  if (report && report.ok && report.jitterBufferMs != null) suffix += ' · ' + report.jitterBufferMs + ' ms buffer';
  echoStatus(verdict.headline + ' — ' + verdict.detail + suffix, verdict.status);
}

async function toggleEchoTest() {
  if (_echo) await stopEchoTest({ replay: true });
  else {
    try { await startEchoTest(); }
    catch (e) {
      await stopEchoTest();
      echoStatus('Network test failed: ' + e.message, 'error');
      console.warn('[Echo test]', e.message);
    }
  }
}

var _cameraPreviewAvatar = null;

function stopCameraPreview() {
  if (_cameraPreviewAvatar) { _cameraPreviewAvatar.stop(); _cameraPreviewAvatar = null; }
  if (_cameraPreviewStream) {
    stopStreamTracks(_cameraPreviewStream);
    _cameraPreviewStream = null;
  }
  var video = document.getElementById('camera-preview-video');
  if (video) {
    video.srcObject = null;
    video.classList.add('hidden');
  }
  var btn = document.getElementById('btn-preview-camera');
  if (btn) btn.textContent = tr('ui.preview', 'Preview');
}

async function startCameraPreview() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
  stopCameraPreview();
  var rawPreview = await navigator.mediaDevices.getUserMedia({
    video: selectedCameraConstraints(),
    audio: false
  });
  // In avatar mode the preview is your avatar: the one place to see it on your
  // own, outside a call.
  if (avatarModeEnabled() && typeof FaceAvatar !== 'undefined' && FaceAvatar.isSupported()) {
    _cameraPreviewAvatar = FaceAvatar.startSelfView(rawPreview, avatarSelfViewOpts({ seed: (peer && peer.id) || 'preview' }));
    _cameraPreviewAvatar.ready.catch(function() {}); // the caption says so
    _cameraPreviewStream = _cameraPreviewAvatar.stream;
    _cameraPreviewStream._effectsOriginal = rawPreview;
  } else {
    // Show the preview through the chosen background, so the picker in Settings
    // means something outside a call. Not while sharing, though: there is one
    // pipeline, and stealing it would blank the call's outgoing video.
    _cameraPreviewStream = localVideoActive ? rawPreview : await maybeApplyVideoEffects(rawPreview);
  }
  var video = document.getElementById('camera-preview-video');
  if (video) {
    video.srcObject = _cameraPreviewStream;
    video.classList.remove('hidden');
    video.play().catch(function() {});
  }
  var btn = document.getElementById('btn-preview-camera');
  if (btn) btn.textContent = tr('js.stop_preview', 'Stop Preview');
}

async function toggleCameraPreview() {
  if (_cameraPreviewStream) stopCameraPreview();
  else {
    try { await startCameraPreview(); }
    catch (e) { showCopyToast(cameraAccessHint(e)); console.warn('[Camera preview]', e.message); }
  }
}

async function testSpeakerOutput() {
  var statusEl = document.getElementById('speaker-test-status');
  if (statusEl) statusEl.textContent = tr('js.playing', 'Playing…');
  var ctx = new (window.AudioContext || window.webkitAudioContext)();
  var dest = ctx.createMediaStreamDestination();
  var tone = new Audio();
  tone.autoplay = true;
  tone.srcObject = dest.stream;
  tone.volume = 0.9;
  if (typeof tone.setSinkId === 'function') {
    try {
      var sink = selectedSpeakerDeviceId();
      await tone.setSinkId(sink || 'default');
    } catch (e) {
      if (statusEl) statusEl.textContent = tr('js.output_routing_unavailable', 'Output routing unavailable');
      console.warn('[Speaker test]', e.message);
    }
  }
  var now = ctx.currentTime;
  var notes = [523.25, 659.25, 783.99, 659.25, 698.46, 880];
  notes.forEach(function(freq, idx) {
    var start = now + (idx * 0.13);
    var end = start + 0.12;
    var osc = ctx.createOscillator();
    var gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, start);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.12, start + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, end);
    osc.connect(gain);
    gain.connect(dest);
    osc.start(start);
    osc.stop(end);
  });
  setTimeout(function() {
    tone.pause();
    tone.srcObject = null;
    ctx.close().catch(function() {});
    if (statusEl) statusEl.textContent = '';
  }, 1300);
}

// --- PTT & hands-free ---------------------------------------------------------

function broadcastTalkingState(active) {
  if (!inRoom || !peer) return;
  const msg = { type: 'talking', peerId: peer.id, active };
  if (isHost) {
    connections.forEach(function(c) { if (c.data) c.data.send(msg); });
  } else {
    const hc = connections.get(roomCode);
    if (hc && hc.data) hc.data.send(msg);
  }
}

// True when the MediaConnection this peer opened to us is already carrying our
// current mic track, because `handleIncomingCall` answered it with a live
// `stream`. That connection is full duplex, so opening a second one would make
// us upload the same mic twice to the same peer — the speaker's uplink is the
// mesh's real ceiling, so that alone can chop the audio the peer hears.
function peerAlreadyReceivesOurAudio(conn) {
  var mc = conn && conn.media;
  var pc = mc && !mc.closed ? mc.peerConnection : null;
  if (!pc || typeof pc.getSenders !== 'function') return false;
  var track = stream && stream.getAudioTracks ? stream.getAudioTracks()[0] : null;
  if (!track || track.readyState !== 'live') return false;
  return pc.getSenders().some(function(sender) { return sender.track === track; });
}

function connectOutgoingAudioToPeers() {
  if (!inRoom || !peer || !stream) return;
  connections.forEach(function(conn, peerId) {
    if (!peerId || peerId === peer.id) return;
    if (conn && conn.audioMediaOut && !conn.audioMediaOut.closed) return;
    if (peerAlreadyReceivesOurAudio(conn)) { applyAudioTuning(conn); return; }
    var call = peer.call(peerId, stream, audioCallOptions());
    if (!call) return;
    call.on('stream', function(remote) {
      attachAudio(peerId, remote);
      applyAudioTuningToPeer(peerId);
    });
    call.on('close', function() {
      var current = connections.get(peerId);
      if (current && current.audioMediaOut === call) {
        current.audioMediaOut = null;
      }
    });
    call.on('error', function(err) { console.warn('[audio-call]', err); });
    var current = connections.get(peerId) || conn;
    connections.set(peerId, Object.assign({}, current, { audioMediaOut: call }));
  });
}

// Swap the microphone track on every live link WITHOUT renegotiating.
//
// A peer can be fed by two MediaConnections — `conn.media` (the call we
// answered, which is full duplex when we had a mic to answer with) and
// `conn.audioMediaOut` (the call we opened) — so both have to be walked, the
// same pair `_collectPeerStats` samples. `replaceTrack` is the right primitive
// here: tearing the calls down and re-running connectOutgoingAudioToPeers()
// would drop audio for the length of a renegotiation and re-open the glare
// window where two peers call each other simultaneously and neither has
// answered yet.
//
// Returns the number of senders actually swapped, so the caller can tell a
// genuine no-op from a silent failure.
async function replaceOutgoingAudioTrack(track) {
  var pcs = [];
  connections.forEach(function(conn) {
    [conn && conn.media, conn && conn.audioMediaOut].forEach(function(mc) {
      if (mc && !mc.closed && mc.peerConnection) pcs.push(mc.peerConnection);
    });
  });

  var swapped = 0;
  for (var i = 0; i < pcs.length; i++) {
    var pc = pcs[i];
    if (typeof pc.getSenders !== 'function') continue;
    var senders = pc.getSenders().filter(function(s) {
      return s.track ? s.track.kind === 'audio' : false;
    });
    for (var j = 0; j < senders.length; j++) {
      if (typeof senders[j].replaceTrack !== 'function') continue;
      try {
        await senders[j].replaceTrack(track);
        swapped++;
      } catch (e) {
        console.warn('[mic-swap] replaceTrack failed:', e.message);
      }
    }
  }
  return swapped;
}

// Re-acquire the microphone with the CURRENT settings and hand it to the live
// call. Without this, `getNoiseSuppressionMode()` and the selected mic device
// are only ever read inside getMicStream(), which runs once per room join — so
// changing either mid-call appeared to do nothing until the next session.
//
// Serialised through `_micAcquirePromise`, the same guard the join-time and
// first-press acquisitions share, so a settings change landing during an
// in-flight acquisition cannot leave the room with two live capture tracks.
// That case needs no swap anyway: the acquisition already in flight has not
// called getMicStream() yet, or is about to read the value we just stored.
var _micReacquirePromise = null;
function reacquireMicForRoom() {
  if (!inRoom || !stream) return Promise.resolve(false);
  if (_micAcquirePromise) return Promise.resolve(false);
  if (_micReacquirePromise) return _micReacquirePromise;

  var previous = stream;
  // PTT gates the mic with `enabled`, not by removing the track, so the new
  // track has to inherit that state or a swap mid-press would mute the speaker
  // (or, worse, unmute a released one).
  var wasEnabled = !!(audioTrack && audioTrack.enabled);

  _micReacquirePromise = (async function() {
    var fresh = await getMicStream();
    // Re-checked after the await: the user may have left the room while the
    // device was starting up.
    if (!inRoom || stream !== previous) {
      stopMicStreamFully(fresh);
      return false;
    }
    var freshTrack = fresh.getAudioTracks()[0];
    if (!freshTrack) {
      stopMicStreamFully(fresh);
      return false;
    }
    freshTrack.enabled = wasEnabled;

    stream = fresh;
    audioTrack = freshTrack;
    var swapped = await replaceOutgoingAudioTrack(freshTrack);
    // No sender to swap means no outgoing audio was wired up yet (a peer joined
    // while we had no mic, say) — fall back to opening the calls normally.
    if (!swapped) connectOutgoingAudioToPeers();
    // Best-effort watchdog only. The swap has already succeeded by this point,
    // so it must not be able to fail it — throwing here would land in the catch
    // below and report a working microphone as broken.
    try { watchMicTrackEnded(fresh); } catch (e) { console.warn('[mic-swap] watchdog:', e.message); }

    stopMicStreamFully(previous);
    devLog('[mic-swap] re-acquired (' + getNoiseSuppressionMode() + '), ' + swapped + ' sender(s) swapped');
    return true;
  })().then(function(ok) {
    _micReacquirePromise = null;
    if (ok && inRoom) reassertAudioRoute();
    return ok;
  }).catch(function(err) {
    _micReacquirePromise = null;
    // The old stream is still live and still wired up — a failed re-acquire
    // must never leave the call mute, so keep using it and just report.
    console.warn('[mic-swap] failed, keeping the previous microphone:', err.message);
    showCopyToast(tr('js.could_not_switch_microphone_keeping_the_curr', 'Could not switch microphone — keeping the current one'));
    return false;
  });

  return _micReacquirePromise;
}

// A capture track can die under us without the call ending — most often when
// something else on the machine grabs the device and reconfigures it. Left
// unhandled the room stays "connected" while transmitting nothing, which reads
// to the user as a dead call. Re-acquiring turns that into a blip.
function watchMicTrackEnded(s) {
  var t = s && s._rnnoiseOriginal
    ? s._rnnoiseOriginal.getAudioTracks()[0]
    : (s && s.getAudioTracks ? s.getAudioTracks()[0] : null);
  if (!t) return;
  t.addEventListener('ended', function() {
    if (!inRoom || stream !== s) return;
    devLog('[mic-swap] capture track ended unexpectedly — re-acquiring');
    reacquireMicForRoom();
  }, { once: true });
}

// The tiny embed shows the mic spinner on the self chip rather than in the PTT
// column, which it does not render.
function setTinyMicAcquiring(on) {
  if (!IS_TINY_EMBED) return;
  var selfChip = document.getElementById('peer-item-self');
  if (selfChip) selfChip.classList.toggle('acquiring-mic', !!on);
}

// The ONE place the room's microphone is acquired — both the first PTT press and
// the join-time auto-acquire go through here. They must share
// `_micAcquirePromise`: a press landing while a join-time acquisition is still
// in flight would otherwise start a second getUserMedia and leave the room with
// two live capture tracks.
//
// `reason` is 'press' when the user is waiting on the mic and 'join' when we
// went and got it on their behalf. It only governs how failure is reported: a
// press that fails owes the user an explanation, while a background acquisition
// that fails simply falls back to acquiring on the next press.
//
// A press arriving mid-flight is still honoured — setTalking() has already set
// `_pendingTalkingStart`, and the completion below reads it whichever path
// started the acquisition.
function acquireMicForRoom(reason) {
  if (_micAcquirePromise) return _micAcquirePromise;

  $('ptt-status').textContent = tr('js.u25cf_requesting_microphone', '\u25cf Requesting microphone…');
  if (reason === 'press') setTinyMicAcquiring(true);

  _micAcquirePromise = (async function() {
    var micStream = await getMicStream();
    if (!inRoom || stream) {
      stopMicStreamFully(micStream);
      return false;
    }
    stream = micStream;
    audioTrack = stream.getAudioTracks()[0];
    // Hands-free can be switched on while the device is still starting — the
    // ?video=1 join does exactly that. setFreeHand() had no track to enable, so
    // landing on `false` here would leave the mic muted under a "Live" readout.
    if (audioTrack) audioTrack.enabled = freeHandMode;
    connectOutgoingAudioToPeers();
    try { watchMicTrackEnded(stream); } catch (e) { console.warn('[mic-swap] watchdog:', e.message); }
    return true;
  })().then(function(ok) {
    _micAcquirePromise = null;
    setTinyMicAcquiring(false);
    // Cleared unconditionally: a press released before the mic arrived would
    // otherwise leave "Requesting microphone…" on screen for good.
    $('ptt-status').textContent = '';
    if (ok && inRoom) reassertAudioRoute();
    if (!ok || !_pendingTalkingStart || !inRoom || freeHandMode) return false;
    applyTalkingState(true);
    return true;
  }).catch(function(err) {
    _micAcquirePromise = null;
    var wanted = _pendingTalkingStart;
    _pendingTalkingStart = false;
    setTinyMicAcquiring(false);
    $('ptt-status').textContent = '';
    // Nobody asked for this one, so nobody gets an error dialog about it; the
    // next press will try again and report properly if it fails too.
    if (!wanted) {
      console.warn('[auto-mic] Failed to acquire mic: ' + err.message);
      return false;
    }
    if (isMicDeniedError(err)) {
      showMicDeniedError(function() { setTalking(true); });
    } else {
      showError(err.message);
    }
    return false;
  });

  return _micAcquirePromise;
}

// Should we go and get the microphone as soon as we are in the room?
//
// Full-size Voxal always does: the user opened the app themselves, so a prompt
// is expected, and holding the track means the first press transmits from its
// first syllable instead of losing a word to device start-up.
//
// A tiny embed deliberately does not — an iframe the user never interacted with
// throwing a permission prompt at them is hostile, so it waits for the first
// press. But that trade only buys something while a prompt is actually
// possible. Once the browser holds a persisted grant ("Allow on every visit",
// or iOS's per-site Website Settings toggle), getUserMedia() resolves silently
// and staying lazy costs the start of the first press for nothing. So ask what
// the next call would do, and acquire eagerly when nothing would be shown.
//
// Only a definite 'granted' qualifies: 'unknown' (no Permissions API and no
// labelled device to probe) must stay lazy, because guessing wrong there
// produces exactly the unprompted prompt this is avoiding.
async function shouldAcquireMicOnJoin() {
  if (!IS_TINY_EMBED) return true;
  return (await micPermissionState()) === 'granted';
}

// Called from both join paths (create and join). Fire-and-forget: nothing in the
// room waits on the microphone.
function autoAcquireMicOnJoin() {
  if (stream || _micAcquirePromise) return;
  shouldAcquireMicOnJoin().then(function(eager) {
    // Re-checked after the await: the user may have left, or pressed the talk
    // button and started the acquisition themselves, while we were probing.
    if (!eager || !inRoom || stream || _micAcquirePromise) return;
    acquireMicForRoom('join');
  });
}

// ?video=1 — enter the room with the camera already sharing and the mic open,
// so an invite link behaves like a video-conference link rather than a
// push-to-talk one. Called from both join paths, right after the mic.
//
// One-shot per page load: it is consumed on the first join, so leaving and
// re-joining from the same page is an ordinary join. Otherwise the parameter
// would keep switching the camera back on for a user who turned it off.
var _autoVideoJoinPending = AUTO_VIDEO_JOIN;

function autoStartVideoOnJoin() {
  if (!_autoVideoJoinPending) return;
  _autoVideoJoinPending = false;
  if (!inRoom || localVideoActive) return;

  // The room's Camera / Screen controls may be switched off (a stored
  // preference). Turn them on for this session only — a URL parameter must not
  // rewrite what the user chose in Settings, so VIDEO_MODE_KEY is left alone.
  if (!videoModeEnabled) {
    videoModeEnabled = true;
    updateVideoStage();
    updateVideoModeUI();
  }

  // Hands-free first, not as a side effect of startVideoShare(): if the camera
  // is denied the user still lands in a room with an open microphone, which is
  // the half of "conference behaviour" that does not need a permission.
  if (!freeHandMode) setFreeHand(true);
  // A tiny embed deliberately skips the join-time mic acquire (an iframe the
  // user never touched must not throw a prompt at them). ?video=1 is an
  // explicit opt-in that is about to prompt for the camera anyway, so without
  // this the embed would sit in hands-free mode with no microphone at all.
  if (!stream && !_micAcquirePromise) acquireMicForRoom('join');

  // Fire and forget, like the mic: a camera that will not start must not take
  // the join down with it. startVideoShare() already toasts a denied camera.
  var started = startVideoShare();
  if (started && typeof started.catch === 'function') {
    started.catch(function(e) {
      devLog('[Video] Auto-start failed: ' + (e && e.message ? e.message : String(e)), 'warn');
    });
  }
}

function setTalking(active) {
  if (!inRoom || freeHandMode) return;
  _pendingTalkingStart = !!active;
  if (!active) {
    if (!audioTrack) {
      isTalking = false;
      $('ptt-btn').classList.remove('active');
      $('ptt-status').textContent = '';
      updateSelfTalking(false);
      iframeEmit({ type: 'talking', active: false });
      releaseAudioFocus();
      nativePTTStop();
      return;
    }
    applyTalkingState(false);
    return;
  }
  if (audioTrack) {
    applyTalkingState(true);
    return;
  }
  // Already in flight (a join-time acquire, or an earlier press) — that promise
  // reads `_pendingTalkingStart` when it settles, so this press is not lost.
  if (_micAcquirePromise) {
    setTinyMicAcquiring(true);
    return;
  }
  acquireMicForRoom('press');
}

function applyTalkingState(active) {
  if (!audioTrack || active === isTalking) return;
  isTalking = active;
  playBlip(active);
  if (active) hapticLight();
  // Notify the iOS PTT framework → updates Dynamic Island transmit indicator
  if (active) nativePTTStart(); else nativePTTStop();
  audioTrack.enabled = active;
  $('ptt-btn').classList.toggle('active', active);
  $('ptt-status').textContent = active ? '\u25cf Transmitting\u2026' : '';
  updateSelfTalking(active);
  broadcastTalkingState(active);
  iframeEmit({ type: 'talking', active: active });
  // Request/release audio focus on Android
  if (active) requestAudioFocus(); else releaseAudioFocus();
}

function setFreeHand(active) {
  freeHandMode = active;
  playBlip(active);
  if (audioTrack) audioTrack.enabled = active;

  const btn = $('btn-freehand');
  btn.setAttribute('aria-pressed', String(active));
  btn.classList.toggle('active', active);
  $('ptt-btn').classList.toggle('freehand', active);
  if (!active) $('ptt-btn').classList.remove('active');

  if (active) {
    refreshPttHint();
    $('ptt-status').textContent = tr('js.u25cf_live', '\u25cf Live');
  } else {
    refreshPttHint();
    $('ptt-status').textContent = '';
  }

  updateSelfTalking(active);
  broadcastTalkingState(active);
  // Request/release audio focus on Android
  if (active) requestAudioFocus(); else releaseAudioFocus();
}

// --- Connection helpers ------------------------------------------------------

function removePeer(peerId) {
  const conn = connections.get(peerId);
  if (!conn) return;
  noteLogPeerGone(peerId);
  if (conn.data) conn.data.close();
  if (conn.media) conn.media.close();
  if (conn.audioMediaOut) conn.audioMediaOut.close();
  // Close any SFU subscribe session for this peer's video/screen so a leaving
  // peer doesn't leak an open Cloudflare downlink RTCPeerConnection.
  if (conn.videoTopology && conn.videoTopology.mode === 'sfu') sfuUnsubscribeTrack('video', peerId);
  if (conn.screenTopology && conn.screenTopology.mode === 'sfu') sfuUnsubscribeTrack('screen', peerId);
  connections.delete(peerId);
  forgetKeyedPeer(peerId);
  detachAudio(peerId);
  updatePeerList();
}

function shouldRetainPeerWithoutMedia(peerId) {
  return knownPeerIds.has(peerId);
}

function clearPeerMedia(peerId) {
  const conn = connections.get(peerId);
  if (!conn) return;
  if (conn.data || shouldRetainPeerWithoutMedia(peerId)) {
    connections.set(peerId, Object.assign({}, conn, { media: null, talking: false }));
  } else {
    connections.delete(peerId);
  }
  detachAudio(peerId);
  updatePeerList();
}

function isCurrentPeerDataConnection(peerId, dataConn) {
  // Reject stale close events fired synchronously during leaveRoom() → removePeer():
  // PeerJS emits 'close' synchronously via EventEmitter when data.close() is called,
  // so the handler runs while inRoom is already false but connections is still populated.
  if (!inRoom) return false;
  const conn = connections.get(peerId);
  return !!conn && conn.data === dataConn;
}

function shouldAcceptJoinerDataConnection(joinerId) {
  if (isHost) {
    return true;
  }
  if (!inRoom || !peer) {
    return false;
  }
  if (connectingToHostId) {
    return false;
  }
  var hostConn = connections.get(roomCode);
  if (hostConn && hostConn.data && hostConn.data.open) {
    return false;
  }
  var electedHostId = preferredSuccessorCandidates(roomCode)[0] || null;
  var accepted = joinerId !== roomCode && electedHostId === peer.id;
  return accepted;
}

// --- Video / screen sharing helpers ------------------------------------------

// Video is on by default. An absent key means "never chosen", not "off" — only an
// explicit 'false' disables it, so shipping the feature doesn't require a migration.
function readVideoModeEnabled() {
  try {
    return localStorage.getItem(VIDEO_MODE_KEY) !== 'false';
  } catch (_) {
    return true;
  }
}

// --- Video stage --------------------------------------------------------------
//
// The room is a voice UI first: an audio-only room must render exactly as it did
// before this feature existed. So the stage is additive — `body.video-stage` is
// set only while at least one camera or screen is genuinely live, and the CSS
// grid that moves the roster and the PTT column into a right-hand rail hangs off
// that class. Everything else (roster markup, PTT, controls) is untouched.

// Pure: the ordered list of tiles the stage should be showing, derived from the
// same connection state the roster reads. Kept free of DOM so it can be unit
// tested directly (main.js is a flat classic script — see KNOWLEDGE/learning.md).
function videoStageTiles() {
  var tiles = [];
  if (!videoModeEnabled) return tiles;

  var selfId = (peer && peer.id) || 'self';

  // Screen shares come first: they are the focus candidates.
  connections.forEach(function(conn, peerId) {
    if (!conn || !conn.screenActive) return;
    tiles.push({
      key: 'screen:' + peerId,
      peerId: peerId,
      kind: 'screen',
      self: false,
      label: (conn.pseudo || shortId(peerId)) + ' — screen',
      color: conn.pseudoColor || null,
      stream: conn.remoteScreenStream || null,
      talking: false,
      iceType: (conn.webrtcStats && conn.webrtcStats.iceType) || null,
      topology: (conn.screenTopology && conn.screenTopology.mode) || 'p2p',
      trackState: remoteTrackState(peerId, 'screen')
    });
  });
  if (localScreenActive) {
    tiles.push({
      key: 'screen:self',
      peerId: selfId,
      kind: 'screen',
      self: true,
      label: tr('js.your_screen', 'Your screen'),
      color: null,
      stream: localScreenStream,
      talking: false,
      iceType: null,
      topology: (_localVideoTopology.screen && _localVideoTopology.screen.mode) || 'p2p'
    });
  }

  // Then remote cameras. What a tile shows is not always the stream that
  // arrived: a peer keying its camera for us is drawn through our own cut-out
  // (displayVideoStreamFor), and conn.remoteVideoStream stays the raw stream.
  connections.forEach(function(conn, peerId) {
    if (!conn || !(conn.videoActive || _avatarReceivers.has(peerId))) return;
    tiles.push({
      key: 'camera:' + peerId,
      peerId: peerId,
      kind: 'camera',
      self: false,
      label: conn.pseudo || shortId(peerId),
      color: conn.pseudoColor || null,
      stream: displayVideoStreamFor(peerId, conn),
      talking: !!conn.talking,
      iceType: (conn.webrtcStats && conn.webrtcStats.iceType) || null,
      topology: (conn.videoTopology && conn.videoTopology.mode) || 'p2p',
      trackState: remoteTrackState(peerId, 'video')
    });
  });

  // Self camera last, so your own face doesn't push everyone else around.
  if (localVideoActive) {
    tiles.push({
      key: SELF_CAMERA_TILE_KEY,
      peerId: selfId,
      kind: 'camera',
      self: true,
      label: displayPseudoForSelf(),
      color: null,
      stream: selfCameraStream(),
      talking: isTalking || freeHandMode,
      iceType: null,
      topology: (_localVideoTopology.video && _localVideoTopology.video.mode) || 'p2p'
    });
  }
  return tiles;
}

// The tiles actually rendered: everything live, minus the ones the viewer chose
// not to watch from the roster. A hide is released as soon as its source goes
// away, so a peer who turns their camera off and on again comes back visible
// rather than staying silently hidden behind an icon nobody remembers pressing.
function visibleVideoStageTiles() {
  var all = videoStageTiles();
  if (!_hiddenStageKeys.size) return all;
  var live = {};
  all.forEach(function(t) { live[t.key] = true; });
  _hiddenStageKeys.forEach(function(key) {
    if (!live[key]) _hiddenStageKeys.delete(key);
  });
  return all.filter(function(t) { return !_hiddenStageKeys.has(t.key); });
}

// Your own camera is a self-view, not content: it takes a small draggable badge
// floating over the stage instead of a tile in the grid. The one case where it
// IS the content is when nobody else has a camera on — there is then nothing for
// it to be small beside, so it takes the stage like any other tile. An explicit
// pin means "show me this big" and outranks minimising either way.
// Returns '' when the self-view should stay a normal tile (or does not exist).
function selfBadgeTileKey(tiles, focusKey) {
  var selfKey = '';
  var others = 0;
  for (var i = 0; i < tiles.length; i++) {
    if (tiles[i].kind !== 'camera') continue;
    if (tiles[i].self) selfKey = tiles[i].key; else others++;
  }
  if (!selfKey || !others || selfKey === focusKey) return '';
  return selfKey;
}

// Which tile fills the focus area: an explicit pin wins, otherwise the first
// screen share (someone sharing a screen is nearly always the thing to look at).
// Returns '' when nothing should be focused, i.e. a plain grid of cameras.
function videoStageFocusKey(tiles) {
  if (_stagePinnedKey) {
    for (var i = 0; i < tiles.length; i++) {
      if (tiles[i].key === _stagePinnedKey) return _stagePinnedKey;
    }
    _stagePinnedKey = null;   // pinned tile is gone; fall through
  }
  for (var j = 0; j < tiles.length; j++) {
    if (tiles[j].kind === 'screen') return tiles[j].key;
  }
  return '';
}

// --- How a picture is fitted to its tile --------------------------------------
//
// A camera FILLS its tile and is cropped to fit. That is what every video call
// does, and on a phone held sideways it is the difference between a face and a
// face between two black bars — the screen's shape is never the camera's.
//
// But filling is only right while the crop is one you can afford, and the two
// crops are not the same thing — which is why there are two limits and not one.
//
// A tile NARROWER than the picture crops the SIDES, and a face sits in the
// middle of a frame: that is what every phone video call does to a landscape
// camera held up to a portrait screen, and it is allowed generously.
//
// A tile WIDER than the picture crops the TOP AND BOTTOM — and off an upright
// frame that is somebody's head. So it is barely allowed at all: past a little,
// the whole picture is shown with bars beside it instead.
//
// A shared SCREEN is never cropped, at any shape: the corner cut off is the
// line of code being discussed.
var STAGE_FIT_CROP_SIDES = 4;     // the tile is narrower than the picture
var STAGE_FIT_CROP_ENDS = 1.4;    // the tile is wider: this one cuts heads off

// Pure. `kind` is the tile's own, and both ratios are width ÷ height.
function stageVideoFit(videoAspect, boxAspect, kind) {
  if (kind === 'screen') return 'contain';
  if (!(videoAspect > 0) || !(boxAspect > 0)) return 'cover';
  var mismatch = Math.max(videoAspect / boxAspect, boxAspect / videoAspect);
  var limit = boxAspect < videoAspect ? STAGE_FIT_CROP_SIDES : STAGE_FIT_CROP_ENDS;
  return mismatch > limit ? 'contain' : 'cover';
}

// Measured, per tile, on every layout pass — a tile's shape changes with the
// window, the tile count and the panel beside it, and the picture's own shape is
// only known once the stream has produced a frame (hence the `loadedmetadata`
// hook below). The stylesheet's `object-fit` is the answer until then.
function applyStageVideoFit() {
  var stage = document.getElementById('video-stage');
  if (!stage) return;
  var vids = stage.querySelectorAll('.video-tile video');
  for (var i = 0; i < vids.length; i++) {
    var vid = vids[i];
    var tile = vid.parentElement;
    if (!tile) continue;
    var box = tile.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    var fit = stageVideoFit(
      vid.videoWidth / vid.videoHeight,
      box.width / box.height,
      tile.classList.contains('video-tile-screen') ? 'screen' : 'camera');
    if (vid.style.objectFit !== fit) vid.style.objectFit = fit;
    if (tile.dataset.peerId && !tile.classList.contains('video-tile-screen')) {
      syncKeyedStageShape(tile.dataset.peerId, box.width / box.height);
    }
  }
}

// A peer drawn through our own cut-out has no edge of its own: the scene is
// ours to draw, so where the tile is a different shape from the picture the
// canvas takes the TILE's shape and the scene fills it, instead of the picture
// being shown whole between black bars (or cropped through the head). The
// shape is measured from the picture's own aspect (never the video element's,
// which follows the canvas), and debounced: each change reallocates buffers.
var KEYED_STAGE_SHAPE_MS = 250;
var _keyedStageShape = new Map();   // peerId -> { want, timer }

function keyedStageShapeFor(handle, boxAspect) {
  var pa = handle.pictureAspect ? handle.pictureAspect() : 0;
  if (!(pa > 0) || !(boxAspect > 0)) return 0;
  if (boxAspect > pa * 1.03) return boxAspect;
  if (boxAspect < pa && stageVideoFit(pa, boxAspect, 'camera') === 'contain') return boxAspect;
  return 0;
}

function syncKeyedStageShape(peerId, boxAspect) {
  var entry = _keyedReceivers.get(peerId);
  if (!entry || entry.state !== 'ready' || !keyedHandleAlive(entry.handle) || !entry.handle.setStageAspect) return;
  var want = keyedStageShapeFor(entry.handle, boxAspect);
  var st = _keyedStageShape.get(peerId);
  // A new handle starts on the picture's own shape, whatever was asked of the last.
  if (!st || st.handle !== entry.handle) {
    if (st) clearTimeout(st.timer);
    st = { want: 0, timer: 0, handle: entry.handle };
    _keyedStageShape.set(peerId, st);
  }
  if (st.want === want) return;
  st.want = want;
  clearTimeout(st.timer);
  st.timer = setTimeout(function() {
    st.timer = 0;
    var e = _keyedReceivers.get(peerId);
    if (!e || !keyedHandleAlive(e.handle)) return;
    try { e.handle.setStageAspect(st.want); } catch (err) { /* handle went away */ }
  }, KEYED_STAGE_SHAPE_MS);
}

function _buildVideoTile(tile) {
  var el = document.createElement('div');
  el.className = 'video-tile video-tile-' + tile.kind + (tile.self ? ' video-tile-self' : '');
  el.dataset.key = tile.key;
  if (tile.peerId) el.dataset.peerId = tile.peerId;

  var vid = document.createElement('video');
  vid.autoplay = true;
  vid.playsInline = true;
  vid.setAttribute('playsinline', '');
  // Every tile is muted: audio travels on its own MediaConnection and is already
  // being played by the audio pipeline. Unmuting here would double every voice.
  vid.muted = true;
  // The intrinsic size arrives with the first frame, not with the element, and
  // it is half of what decides whether this picture fills its tile or is shown
  // whole. A camera that switches orientation mid-call fires this again.
  vid.addEventListener('loadedmetadata', applyStageVideoFit);
  vid.addEventListener('resize', applyStageVideoFit);
  el.appendChild(vid);

  var placeholder = document.createElement('div');
  placeholder.className = 'video-tile-placeholder hidden';
  el.appendChild(placeholder);

  // Front/back flip belongs to this camera, not to the room, so it rides on the
  // tile. renderVideoStage() MOVES the same element between the grid and the
  // minimized badge, so this one button serves both.
  if (tile.self && tile.kind === 'camera') {
    var flip = document.createElement('button');
    flip.type = 'button';
    flip.className = 'video-tile-flip';
    flip.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 19H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"/><path d="M13 5h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-5"/><polyline points="15 3 13 5 15 7"/><polyline points="9 17 11 19 9 21"/></svg>';
    // Every tile has a click-to-pin handler, and the badge has a drag — neither
    // should fire because the flip button was pressed.
    flip.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      flipCamera();
    });
    flip.addEventListener('pointerdown', function(e) { e.stopPropagation(); });
    el.appendChild(flip);

    // Your background belongs to your camera, so the control sits on your own
    // picture rather than in the room's control row — icon only, next to the
    // flip, and it rides along when renderVideoStage() moves the tile into the
    // minimized badge.
    var bg = document.createElement('button');
    bg.type = 'button';
    bg.className = 'video-tile-bg';
    bg.setAttribute('aria-haspopup', 'true');
    bg.setAttribute('aria-controls', 'video-bg-popover');
    bg.setAttribute('aria-expanded', 'false');
    bg.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.2"/><path d="M5.5 20a6.5 6.5 0 0 1 13 0"/><path d="M3 4.5h3"/><path d="M18 4.5h3"/><path d="M3 9.5h1.5"/><path d="M19.5 9.5H21"/><path d="M3 14.5h1"/><path d="M20 14.5h1"/></svg>';
    bg.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      toggleVideoBackgroundPopover(bg);
    });
    bg.addEventListener('pointerdown', function(e) { e.stopPropagation(); });
    el.appendChild(bg);

    // Dragging your own picture turns the scene behind you (computers).
    wireBackgroundOrbit(el);
  }

  var bar = document.createElement('div');
  bar.className = 'video-tile-bar';
  var mic = document.createElement('span');
  mic.className = 'video-tile-mic';
  var name = document.createElement('span');
  name.className = 'video-tile-name';
  var badges = document.createElement('span');
  badges.className = 'video-tile-badges';
  var topology = document.createElement('span');
  topology.className = 'video-tile-topology hidden';
  topology.title = tr('js.relayed_through_a_media_server_cloudflare_vo', 'Relayed through a media server (Cloudflare) — voice always stays direct');
  var ice = document.createElement('span');
  ice.className = 'video-tile-ice';
  badges.appendChild(topology);
  badges.appendChild(ice);
  bar.appendChild(mic);
  bar.appendChild(name);
  bar.appendChild(badges);
  el.appendChild(bar);

  el.addEventListener('click', function() {
    // On the phone stage a tap on the video means "show me the picture" — the
    // stage's own handler owns it. Pinning reshapes the whole stage and is far
    // too big a thing to hang off the same gesture, so there it is a long
    // press (see _stagePinPressDown). The self-view badge is not "the video":
    // it is a control you deliberately reach for, and it keeps its tap.
    if (stageChromeToggles() && !el.closest('#video-stage-self')) return;
    toggleStagePin(tile.key);
  });
  return el;
}

// What your own camera tile shows: the published picture, unless the
// segmentation diagnostic's Engines tab is splitting it by engine — a picture
// for this screen only, never sent (VideoEffects.selfView). Mirrored like the
// tile, so the split can put its labels the right way round.
function selfCameraStream() {
  if (!localVideoStream || !keyedApi('selfView')) return localVideoStream;
  return VideoEffects.selfView(localVideoStream, _cameraFacing === 'user');
}

// Reconcile one existing tile in place. Reassigning `srcObject` restarts
// playback and visibly flashes the tile, and updateVideoStage() runs on every
// roster tick — so the stream is only ever assigned when it actually changed.
function _syncVideoTile(el, tile) {
  var vid = el.querySelector('video');
  var placeholder = el.querySelector('.video-tile-placeholder');
  if (vid && vid.srcObject !== tile.stream) vid.srcObject = tile.stream || null;

  // Mirroring is right for a front camera and wrong for a rear one — you expect
  // your own face flipped, but not the scene behind the phone.
  if (tile.self && tile.kind === 'camera') {
    el.dataset.facing = _cameraFacing;
    var flip = el.querySelector('.video-tile-flip');
    if (flip) {
      flip.classList.toggle('available', !!_cameraFlipSupported);
      flip.title = _cameraFacing === 'user'
        ? tr('js.switch_to_the_rear_camera', 'Switch to the rear camera') : tr('js.switch_to_the_front_camera', 'Switch to the front camera');
      flip.setAttribute('aria-label', flip.title);
    }
    var bg = el.querySelector('.video-tile-bg');
    if (bg) {
      var mode = videoBackgroundMode();
      // An avatar has no picture to put a background behind.
      bg.classList.toggle('available', videoEffectsAvailable() && !avatarSending());
      bg.classList.toggle('is-on', mode !== 'off');
      bg.title = mode === 'off' ? tr('js.change_your_background', 'Change your background') : tr('js.background_on', 'Background: on');
      bg.setAttribute('aria-label', bg.title);
    }
  }

  var hasStream = !!tile.stream;
  if (vid) vid.classList.toggle('hidden', !hasStream);
  if (placeholder) {
    placeholder.classList.toggle('hidden', hasStream);
    // A peer whose camera is on but whose stream has not arrived (or briefly
    // dropped) keeps its slot, rather than making the whole grid reflow.
    var initial = (tile.label || '?').trim().charAt(0).toUpperCase();
    if (placeholder.textContent !== initial) placeholder.textContent = initial;
  }

  el.classList.toggle('talking', !!tile.talking);
  el.classList.toggle('video-tile-pinned', _stagePinnedKey === tile.key);

  var name = el.querySelector('.video-tile-name');
  if (name) {
    if (name.textContent !== tile.label) name.textContent = tile.label;
    name.style.color = tile.color || '';
  }
  _setDotIceClass(el.querySelector('.video-tile-ice'), tile.iceType);

  // Distinct from the ICE dot above on purpose: "direct vs relayed ICE path"
  // and "P2P vs SFU topology" are orthogonal questions (see
  // docs/video-routing.md). Only ever shown for video/screen — audio has no
  // topology choice and never renders this badge anywhere.
  var topologyBadge = el.querySelector('.video-tile-topology');
  if (topologyBadge) {
    var isSfu = tile.topology === 'sfu';
    topologyBadge.classList.toggle('hidden', !isSfu);
    if (isSfu) {
      // A failed subscription leaves a black tile. Saying "Relayed" over it
      // claims media is flowing when it isn't, which is exactly how the earlier
      // bugs in this feature stayed invisible.
      var broken = tile.trackState === 'failed';
      var label = broken ? '⚠ Relay failed' : tile.trackState === 'reconnecting' ? '☁ Reconnecting…' : '☁ Relayed';
      if (topologyBadge.textContent !== label) topologyBadge.textContent = label;
      topologyBadge.classList.toggle('failed', broken);
      topologyBadge.title = broken
        ? 'Could not receive this video through the relay — see the dev log for the reason'
        : 'Relayed through a media server (Cloudflare) — voice always stays direct';
    }
  }
}

function toggleStagePin(key) {
  _stagePinnedKey = (_stagePinnedKey === key) ? null : key;
  updateVideoStage();
}

// Reconcile by key: create what is new, remove what is gone, move tiles between
// the focus slot, the self-view badge and the grid, and leave everything else
// alone. Moving a tile between containers keeps the same element, so the video
// never has its srcObject reassigned and never flashes.
function renderVideoStage(tiles, focusKey, badgeKey) {
  var focusEl  = document.getElementById('video-stage-focus');
  var gridEl   = document.getElementById('video-stage-grid');
  var badgeEl  = document.getElementById('video-stage-self');
  var ribbonEl = document.getElementById('video-stage-ribbon');
  var ribbonWrap = document.getElementById('video-stage-ribbon-wrap');
  if (!focusEl || !gridEl) return;
  var containers = [focusEl, gridEl];
  if (ribbonEl) containers.push(ribbonEl);
  if (badgeEl) containers.push(badgeEl);

  var seen = {};
  tiles.forEach(function(t) { seen[t.key] = true; });

  // Drop tiles that no longer belong, releasing their stream reference.
  containers.forEach(function(container) {
    Array.prototype.slice.call(container.children).forEach(function(child) {
      if (seen[child.dataset.key]) return;
      var v = child.querySelector('video');
      if (v) v.srcObject = null;
      child.remove();
    });
  });

  var existing = {};
  containers.forEach(function(container) {
    Array.prototype.slice.call(container.children).forEach(function(child) {
      existing[child.dataset.key] = child;
    });
  });

  // Everything that is neither focused nor minimized into the self-view badge
  // competes for a grid slot; the rest go to the ribbon. With a focus tile the
  // grid IS already a scrolling filmstrip, so there is no second overflow strip
  // to build — the split only applies to a plain grid of faces.
  var contenders = tiles.filter(function(t) {
    return t.key !== focusKey && !(badgeEl && t.key === badgeKey);
  });
  var split;
  if (focusKey) {
    split = { gridKeys: contenders.map(function(t) { return t.key; }), ribbonKeys: [] };
    _stageGridKeys = split.gridKeys.slice();
    _stageRibbonKeys = [];
  } else {
    var box = stageGridBox(gridEl);
    split = partitionStageTiles(contenders, stageGridCapacity(
      contenders.length, box.width, box.height,
      document.body.classList.contains('video-stage-immersive')
    ));
  }
  var inRibbon = {};
  split.ribbonKeys.forEach(function(key) { inRibbon[key] = true; });

  tiles.forEach(function(tile) {
    var el = existing[tile.key] || _buildVideoTile(tile);
    var target = gridEl;
    if (tile.key === focusKey) target = focusEl;
    else if (badgeEl && tile.key === badgeKey) target = badgeEl;
    else if (ribbonEl && inRibbon[tile.key]) target = ribbonEl;
    if (el.parentNode !== target) target.appendChild(el);
    el.classList.toggle('video-tile-mini', target === ribbonEl);
    _syncVideoTile(el, tile);
  });

  // Keep each container's order matching the order we decided on.
  var order = split.gridKeys.concat(split.ribbonKeys);
  order.forEach(function(key) {
    var container = inRibbon[key] ? ribbonEl : gridEl;
    if (!container) return;
    var el = container.querySelector('[data-key="' + cssEscapeAttr(key) + '"]');
    if (el) container.appendChild(el);
  });

  focusEl.classList.toggle('hidden', !focusKey);
  if (badgeEl) badgeEl.classList.toggle('hidden', !badgeKey);
  // Toggled BEFORE the grid is measured: the ribbon is a flex sibling, so its
  // presence is part of the box the column count is chosen against.
  if (ribbonWrap) ribbonWrap.classList.toggle('hidden', !split.ribbonKeys.length);
  layoutVideoStageGrid(gridEl, focusKey ? 0 : split.gridKeys.length);
  updateStageRibbonOverflow();
  // After the layout, not before: both are placed from measured boxes, and the
  // badge was `hidden` — so unmeasurable — until two lines ago. The grid's own
  // pass calls the badge too, but it is skipped entirely while a tile is pinned.
  applySelfBadgePlacement();
  applyStageVideoFit();
}

// The space the grid has to work with, in content-box terms and independent of
// whether a ribbon happens to be showing right now — the ribbon's own reserve is
// added back, so stageGridCapacity() can subtract it exactly once and the two
// can never chase each other across ticks.
function stageGridBox(gridEl) {
  var rect = gridEl.getBoundingClientRect();
  if (!rect.width || !rect.height) return { width: 0, height: 0 };
  var style = window.getComputedStyle(gridEl);
  var width = rect.width - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
  var height = rect.height - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0);
  var wrap = document.getElementById('video-stage-ribbon-wrap');
  if (wrap && !wrap.classList.contains('hidden')) height += STAGE_RIBBON_RESERVE;
  return { width: Math.max(0, width), height: Math.max(0, height) };
}

// How many ribbon tiles are scrolled out of sight. The ribbon is the overflow of
// an overflow, so it has to say what it is still hiding — and be scrollable to
// reach it.
function updateStageRibbonOverflow() {
  var ribbon = document.getElementById('video-stage-ribbon');
  var more = document.getElementById('video-stage-ribbon-more');
  if (!ribbon || !more) return;
  var viewLeft = ribbon.scrollLeft;
  var viewRight = viewLeft + ribbon.clientWidth;
  var hidden = 0;
  for (var i = 0; i < ribbon.children.length; i++) {
    var el = ribbon.children[i];
    var left = el.offsetLeft;
    var right = left + el.offsetWidth;
    // A tile only counts as reachable when it is fully in view — half a face at
    // the edge is what the indicator is there to tell you about.
    if (right > viewRight + 1 || left < viewLeft - 1) hidden++;
  }
  more.classList.toggle('hidden', hidden <= 0);
  if (hidden > 0) {
    var label = '+' + hidden;
    if (more.textContent !== label) more.textContent = label;
    more.title = hidden + ' more participant' + (hidden === 1 ? '' : 's') + ' — scroll the strip to see them';
  }
}

// --- How the stage is divided up ---------------------------------------------
//
// Three rules, in priority order, and they are the whole of the layout policy:
//
//   1. Show as much of the video as the measured box allows. Pure CSS can size
//      columns but knows nothing about the leftover *height*, which is why an
//      `auto-fit` grid leaves half the stage empty.
//   2. Among arrangements that are within STAGE_AREA_TOLERANCE of the best,
//      prefer the one whose splits are balanced — as close to as many vertical
//      cuts as horizontal ones (|cols - rows| smallest).
//   3. Still tied? Take the extra COLUMN. A vertical split reads better in a
//      conference: faces end up side by side rather than stacked, and the exact
//      tie is the common case (two tiles on a 16:9 stage come out the same size
//      either way).
//
// Everything is recomputed from scratch on every roster change and every
// resize, so the arrangement always matches the current participant count.
//
// Rule 1 needs a metric, and the obvious one — the largest 16:9 rectangle a cell
// can hold — describes a *letterboxed* tile, which is not what is on screen: a
// tile fills its cell and the video is `object-fit: cover`, so a mismatched cell
// crops the frame rather than shrinking it. What the viewer loses is the cropped
// part, and the two directions do NOT cost the same:
//
//   * a cell WIDER than the frame crops top and bottom — foreheads and chins,
//     the part you are looking at. Charged in full (`frame / cell`).
//   * a cell NARROWER than the frame crops left and right — mostly background,
//     and the subject renders BIGGER because the cell is taller. Charged at the
//     square root, i.e. discounted.
//
// That asymmetry is also why a phone ends up with 2×2 rather than four
// full-width letterbox strips, and it is what makes rule 3 fall out naturally
// rather than being bolted on.
var STAGE_TILE_ASPECT = 16 / 9;
// Within 20% is "about the same" — the metric above is a heuristic (both
// arrangements fill the box; only the crop differs), so anything this close is
// decided on shape instead.
var STAGE_AREA_TOLERANCE = 0.8;

// The arrangement itself for `count` tiles in a `width` × `height` box:
// `{ cols, rows, cellW, cellH, tileW, tileH, score }`. `cellW`/`cellH` are the
// tile as laid out; `tileW`/`tileH` are the uncropped `aspect` rectangle inside
// it, kept because "is this still big enough to be worth a slot" is a question
// about the frame, not the cell.
function bestGridLayout(count, width, height, aspect) {
  var fallback = { cols: 1, rows: Math.max(1, count), cellW: 0, cellH: 0, tileW: 0, tileH: 0, score: 0 };
  if (count <= 0 || !(width > 0) || !(height > 0)) return fallback;
  var ratio = aspect > 0 ? aspect : STAGE_TILE_ASPECT;

  var candidates = [];
  var bestScore = 0;
  for (var cols = 1; cols <= count; cols++) {
    var rows = Math.ceil(count / cols);
    // Skip arrangements with a column that would stand entirely empty — 3×2 for
    // four tiles is never better than the 2×2 it degenerates into.
    if ((cols - 1) * rows >= count) continue;
    var cellW = width / cols;
    var cellH = height / rows;
    var cellAspect = cellW / cellH;
    var kept = cellAspect >= ratio
      ? ratio / cellAspect                      // vertical crop: charged in full
      : Math.sqrt(cellAspect / ratio);          // horizontal crop: discounted
    var score = cellW * cellH * kept;
    if (score > bestScore) bestScore = score;
    var tileW = Math.min(cellW, cellH * ratio);
    candidates.push({
      cols: cols, rows: rows, cellW: cellW, cellH: cellH,
      tileW: tileW, tileH: tileW / ratio, score: score
    });
  }
  if (!candidates.length) return fallback;

  var best = null;
  candidates.forEach(function(c) {
    if (c.score < bestScore * STAGE_AREA_TOLERANCE) return;  // rule 1
    if (!best) { best = c; return; }
    var balance = Math.abs(c.cols - c.rows);
    var bestBalance = Math.abs(best.cols - best.rows);
    if (balance < bestBalance) { best = c; return; }         // rule 2
    if (balance === bestBalance && c.cols > best.cols) best = c;  // rule 3
  });
  return best || candidates[0];
}

function bestGridColumns(count, width, height, aspect) {
  return bestGridLayout(count, width, height, aspect).cols;
}

// --- Who gets a grid slot -----------------------------------------------------
//
// Past a point another tile makes every tile worse, so the grid takes a bounded
// number of participants and the rest are minimized into the ribbon along the
// bottom. A phone is a hard 4 — a fifth face on a 390px screen is a thumbnail
// either way, and 2×2 is the last arrangement that still reads. Every surface is
// additionally bounded by measurement, so a short stage cannot "fit" nine tiles
// 40px tall.
var STAGE_MAX_GRID_TILES_IMMERSIVE = 4;
var STAGE_MAX_GRID_TILES_DESKTOP = 12;
var STAGE_MIN_TILE_W = 160;
var STAGE_MIN_TILE_H = 90;
// Height the ribbon takes off the grid when it is shown. Kept in step with
// `--stage-ribbon-tile-h` in styles.css. A constant rather than a measurement on
// purpose: the ribbon's presence depends on the capacity that depends on the
// available height, so measuring the live ribbon would let the two oscillate.
var STAGE_RIBBON_RESERVE = 84;

function stageGridCapacity(count, width, height, immersive) {
  var max = immersive ? STAGE_MAX_GRID_TILES_IMMERSIVE : STAGE_MAX_GRID_TILES_DESKTOP;
  var cap = Math.min(count, max);
  if (cap <= 1) return cap;
  // Nothing to measure yet (first layout, or the stage is hidden): trust the cap
  // rather than committing to a wrong one — the next tick measures for real.
  if (!(width > 0) || !(height > 0)) return cap;
  while (cap > 1) {
    // A ribbon appears as soon as the grid cannot hold everyone, and it takes
    // its height off the grid.
    var usable = cap < count ? Math.max(0, height - STAGE_RIBBON_RESERVE) : height;
    var layout = bestGridLayout(cap, width, usable, STAGE_TILE_ASPECT);
    // The cell is what ends up on screen, so the floor is measured against it.
    if (layout.cellW >= STAGE_MIN_TILE_W && layout.cellH >= STAGE_MIN_TILE_H) break;
    cap--;
  }
  return cap;
}

// A screen share always outranks a camera (it is nearly always the thing to look
// at), then it is whoever spoke most recently — the order the user asked for and
// the only ordering in a voice-first app that tracks who matters right now.
function stageTileRank(tile) {
  if (!tile) return 0;
  if (tile.kind === 'screen') return Infinity;
  return _speakerRecency.get(tile.peerId) || 0;
}

// Split the tiles the grid would otherwise hold into the grid itself and the
// overflow ribbon.
//
// Membership is by rank, but it is STICKY: a tile already in the grid keeps its
// slot until someone the grid does not hold out-ranks it. A grid that re-sorts
// itself on every press would be unreadable, so only the displacement actually
// moves anyone, and the survivors keep their relative order.
function partitionStageTiles(tiles, capacity) {
  var gridKeys = [];
  var ribbonKeys = [];
  var i;
  if (capacity >= tiles.length) {
    for (i = 0; i < tiles.length; i++) gridKeys.push(tiles[i].key);
    _stageGridKeys = gridKeys.slice();
    _stageRibbonKeys = ribbonKeys;
    return { gridKeys: gridKeys, ribbonKeys: ribbonKeys };
  }

  var byRank = tiles.map(function(t, index) {
    return { key: t.key, rank: stageTileRank(t), index: index };
  }).sort(function(a, b) {
    if (b.rank !== a.rank) return b.rank > a.rank ? 1 : -1;
    return a.index - b.index;   // never-spoken peers keep their natural order
  });

  var promoted = {};
  for (i = 0; i < capacity && i < byRank.length; i++) promoted[byRank[i].key] = true;

  // Incumbents first, in the order they already occupy, then the newcomers that
  // displaced someone — so a promotion fills the freed slot instead of reshuffling.
  var taken = {};
  for (i = 0; i < _stageGridKeys.length && gridKeys.length < capacity; i++) {
    var key = _stageGridKeys[i];
    if (!promoted[key] || taken[key]) continue;
    taken[key] = true;
    gridKeys.push(key);
  }
  for (i = 0; i < byRank.length && gridKeys.length < capacity; i++) {
    if (!promoted[byRank[i].key] || taken[byRank[i].key]) continue;
    taken[byRank[i].key] = true;
    gridKeys.push(byRank[i].key);
  }
  // The ribbon is plain rank order: most recent speaker nearest the grid.
  for (i = 0; i < byRank.length; i++) {
    if (!taken[byRank[i].key]) ribbonKeys.push(byRank[i].key);
  }

  _stageGridKeys = gridKeys.slice();
  _stageRibbonKeys = ribbonKeys.slice();
  return { gridKeys: gridKeys, ribbonKeys: ribbonKeys };
}

// Stamp the speaking order. Cheap enough to run on every press: one Map write,
// and a stage re-render ONLY when the talker is currently minimized — i.e. when
// there is genuinely something to promote.
function noteStageSpeaker(peerId, active) {
  if (!peerId || !active) return;
  _speakerSeq++;
  _speakerRecency.set(peerId, _speakerSeq);
  if (!_stageRibbonKeys.length) return;
  if (_stageRibbonKeys.indexOf('camera:' + peerId) === -1) return;
  updateVideoStage();
}

// In immersive mode the stage is edge-to-edge and the header/roster panels
// OVERLAY it, so neither costs the tiles any height. What does is the control
// stack at the bottom, which is always on screen — without an inset it buries
// the bottom tile's name bar. The inset is measured rather than a constant,
// because that stack changes height with content (a wrapped name, an absent
// Screen button). The stage background stays full-bleed, so the video still
// reaches the physical edges.
//
// Nothing above the tiles insets them either. The room header lies ON the
// picture, exactly as the dock does, and comes and goes with the chrome — so if
// it reserved height the video would reflow every time you tapped it away. What
// IS measured from it is `--stage-inset-top`, which places the self-view badge's
// top corners clear of the header while the header is on screen.

// `--stage-safe-top` resolved to pixels (it is a calc() of env(), which only a
// laid-out element can turn into a number).
function stageSafeTopPx() {
  var probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;' +
    'top:0;left:0;width:0;height:var(--stage-safe-top, 0px)';
  document.body.appendChild(probe);
  var h = probe.getBoundingClientRect().height;
  probe.remove();
  return Math.round(h) || 0;
}

function applyImmersiveStageInsets(gridEl) {
  if (!gridEl) return;
  var stage = document.getElementById('video-stage');
  var ribbonWrap = document.getElementById('video-stage-ribbon-wrap');
  var ribbonOpen = !!ribbonWrap && !ribbonWrap.classList.contains('hidden');
  document.documentElement.style.setProperty(
    '--stage-ribbon-height', ribbonOpen ? STAGE_RIBBON_RESERVE + 'px' : '0px');
  if (!document.body.classList.contains('video-stage-immersive')) {
    gridEl.style.removeProperty('padding-top');
    gridEl.style.removeProperty('padding-bottom');
    if (ribbonWrap) ribbonWrap.style.removeProperty('padding-bottom');
    document.documentElement.style.removeProperty('--stage-inset-top');
    document.documentElement.style.removeProperty('--stage-inset-bottom');
    document.documentElement.style.removeProperty('--ptt-drop');
    applySelfBadgePlacement();
    return;
  }
  if (!stage) return;
  var stageBox = stage.getBoundingClientRect();
  if (!stageBox.height) return;

  var bar = document.querySelector('.room-bottom-bar');
  var barBox = bar ? bar.getBoundingClientRect() : null;

  // The header is gone with the chrome; while it is up it lies on the picture.
  // It is a band across the top in both orientations — upright a fixed one on
  // the stage, sideways the landscape room's own header row above it — so what
  // it costs the picture is always measured downwards from the stage's top.
  var header = document.querySelector('#screen-room .room-header');
  var headerBox = header ? header.getBoundingClientRect() : null;
  var chromeUp = !stageChromeHidden();
  // Upright, the header slides in from `translateY(-100%)`, and this runs the
  // moment the chrome returns — mid-slide its rect still sits above the screen
  // and would measure 0, leaving the self tile's buttons under it. A fixed
  // header's layout height ignores the transform; the landscape one is in flow.
  var headerBottom = !headerBox ? 0
    : getComputedStyle(header).position === 'fixed' ? header.offsetHeight
    : headerBox.bottom;
  // Header away: the picture runs to the top of the screen, so what is left to
  // clear is the status bar / Dynamic Island (`--stage-safe-top`).
  var insetTop = (headerBox && chromeUp)
    ? Math.max(0, Math.round(headerBottom - stageBox.top))
    : stageSafeTopPx();
  // …and the control stack costs it the band it stands in at the bottom, in
  // both orientations: sideways the talk button leaves the landscape room's
  // talk column and takes the centre line, because the picture is the whole
  // window and that is where the thumb goes.
  var insetBottom = (barBox && barBox.height)
    ? Math.max(0, Math.round(stageBox.bottom - barBox.top))
    : 0;

  // Zero, always: the tiles run full-bleed UNDER the header for the same reason
  // they run full-bleed under the dock, and a padding that came and went with
  // the chrome would reflow the whole stage on every tap.
  gridEl.style.paddingTop = '0px';
  // The tiles run full-bleed UNDER the dock. It is a translucent panel lying on
  // the picture, not a bar the video has to stop above — which is the whole
  // reason a tap can put it away and reveal what was behind it.
  //
  // The ribbon is the exception, and keeps the clearance it always had: a row
  // of faces behind the talk button is not a picture with a panel on it, it is
  // three people you cannot see.
  gridEl.style.paddingBottom = '0px';
  if (ribbonWrap) ribbonWrap.style.paddingBottom = ribbonOpen ? insetBottom + 'px' : '';
  // Published on the root, not the stage, because two things outside the stage
  // need them: the self-view badge (edge-anchored, would otherwise park on the
  // control stack) and the panel scrim (must stop clear of the talk button).
  var root = document.documentElement.style;
  root.setProperty('--stage-inset-top', insetTop + 'px');
  root.setProperty('--stage-inset-bottom', insetBottom + 'px');
  // With the chrome away the mic is the only thing left in the bar, so it
  // drops onto the bar's bottom edge and gives the picture back the band the
  // status line and the control row were holding.
  root.setProperty('--ptt-drop', (chromeUp ? 0 : pttDropDistance(bar)) + 'px');
  // The slots beside the mic are measured from that same control stack, and a
  // badge parked in one has to be handed back to an edge the moment the stack
  // stops having room for it (a phone turned on its side).
  applySelfBadgePlacement();
}

// The talk button's vertical `translate` right now — mid-transition too, so it
// always matches what getBoundingClientRect() reports.
function pttTranslateY(ptt) {
  var t = (window.getComputedStyle(ptt).translate || '').split(' ');
  return t.length > 1 ? (parseFloat(t[1]) || 0) : 0;
}

// The mic's bottom where the layout put it (no translate, no press scale —
// the scale is about the centre, so the centre plus half the box is exact).
function pttLayoutBottom(ptt) {
  var p = ptt.getBoundingClientRect();
  return p.top + p.height / 2 - pttTranslateY(ptt) + ptt.offsetHeight / 2;
}

// How far the mic travels to sit on the bar's bottom edge. The bar is already
// inset from the screen's edge (safe area included), so this never reaches
// under a home indicator.
function pttDropDistance(bar) {
  var ptt = document.getElementById('ptt-btn');
  if (!bar || !ptt || !ptt.offsetHeight) return 0;
  return Math.max(0, Math.round(bar.getBoundingClientRect().bottom - pttLayoutBottom(ptt)));
}

function layoutVideoStageGrid(gridEl, count) {
  if (!gridEl) return;
  if (count <= 0) { _clearGridPlacement(gridEl); return; }
  applyImmersiveStageInsets(gridEl);
  var rect = gridEl.getBoundingClientRect();
  // Before first layout (or while hidden) there is nothing to measure — leave
  // the CSS fallback in place rather than committing to a wrong column count.
  if (!rect.width || !rect.height) { _clearGridPlacement(gridEl); return; }
  // The rect is the border box; the tiles only get the content box, so the
  // immersive insets above have to come off before choosing a column count.
  var style = window.getComputedStyle(gridEl);
  var innerW = rect.width - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
  var innerH = rect.height - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0);
  if (innerW <= 0 || innerH <= 0) { _clearGridPlacement(gridEl); return; }
  var layout = bestGridLayout(count, innerW, innerH, STAGE_TILE_ASPECT);

  // Twice the tracks, every tile spanning two of them: the gaps work out to
  // exactly the same widths as `repeat(cols, 1fr)`, but a last row that does not
  // fill can be offset by half a tile and end up CENTRED instead of jammed
  // against the left edge — which is what an unbalanced final row looks like.
  var cols = layout.cols;
  gridEl.style.gridTemplateColumns = 'repeat(' + (cols * 2) + ', minmax(0, 1fr))';
  var remainder = count % cols;
  var firstOfLastRow = cols * (layout.rows - 1);
  for (var i = 0; i < gridEl.children.length; i++) {
    var el = gridEl.children[i];
    el.style.gridColumn = (remainder && i === firstOfLastRow)
      ? (cols - remainder + 1) + ' / span 2'
      : 'span 2';
  }
}

function _clearGridPlacement(gridEl) {
  gridEl.style.removeProperty('grid-template-columns');
  for (var i = 0; i < gridEl.children.length; i++) {
    gridEl.children[i].style.removeProperty('grid-column');
  }
}

// Tile keys are built from peer ids (UUIDs) plus a fixed prefix, but a
// querySelector attribute value still has to survive quoting.
function cssEscapeAttr(value) {
  return String(value).replace(/["\\]/g, '\\$&');
}

// Which shape of stage applies here, if any:
//
//   'desktop'   — the tile grid with the voice UI railed right (wide web).
//   'immersive' — tiles fill the room edge to edge and the voice UI overlays
//                 them (phones: mobile web AND the Capacitor apps).
//   'none'      — no stage; the roster's camera icon keeps opening the floating
//                 viewer panel, and the room layout is untouched. This is the
//                 tiny embed, and any surface with neither platform class.
//
// `is-native` / `is-web` are set by the head inline script in index.html.
// `is-native` is Capacitor mobile only. The Tauri desktop app carries `is-web`
// (plus `is-desktop-app`) because it is a resizable desktop window that sizes
// itself to the configuration — see applyDesktopWindowShape(), which gives it
// the landscape shape this 'desktop' mode describes as soon as a camera is
// live. Below the breakpoint it reads 'immersive', exactly as narrow web does.
var VIDEO_STAGE_MIN_WIDTH = 861;

// A phone held sideways: touch device, and short enough for the landscape
// regime (same 600px as the stylesheet's landscape reflow). A big phone is
// 860-930px wide in that pose, so width alone read it as a desktop window.
var VIDEO_STAGE_PHONE_MAX_HEIGHT = 600;

function videoStageSidewaysPhone() {
  if (!IS_MOBILE_DEVICE) return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia('(max-height: ' + VIDEO_STAGE_PHONE_MAX_HEIGHT + 'px)').matches;
  }
  return window.innerHeight <= VIDEO_STAGE_PHONE_MAX_HEIGHT;
}

function videoStageWideEnough() {
  if (videoStageSidewaysPhone()) return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia('(min-width: ' + VIDEO_STAGE_MIN_WIDTH + 'px)').matches;
  }
  return window.innerWidth >= VIDEO_STAGE_MIN_WIDTH;
}

function videoStageMode() {
  if (IS_TINY_EMBED) return 'none';
  var root = document.documentElement.classList;
  // Native is immersive at any width — an iPad in portrait is ~768-1024px, and
  // the desktop grid is `html.is-web`-qualified so it can never match there.
  if (root.contains('is-native')) return 'immersive';
  if (!root.contains('is-web')) return 'none';
  return videoStageWideEnough() ? 'desktop' : 'immersive';
}

function videoStageAvailable() {
  return videoStageMode() !== 'none';
}

// Single entry point. Safe to call from anywhere video/screen state changes.
function updateVideoStage() {
  // Before anything can return early: the keyed receivers must follow the
  // room even where no stage is drawn, and the tiles below read what it decides.
  // An optional feature must never be what takes the stage down.
  try {
    reconcileKeyedReceivers();
    syncVideoViewerStream();
  } catch (e) {
    devLog('[Video] keyed receive reconcile failed: ' + (e && e.message ? e.message : String(e)), 'warn');
  }
  var stage = document.getElementById('video-stage');
  if (!stage) return;
  var mode = videoStageMode();
  var tiles = (inRoom && mode !== 'none') ? visibleVideoStageTiles() : [];
  var active = tiles.length > 0;

  document.body.classList.toggle('video-stage', active);
  // Both classes obey the same rule: set ONLY while a camera or screen is
  // genuinely live, so an audio-only room still renders byte-identically.
  document.body.classList.toggle('video-stage-immersive', active && mode === 'immersive');
  // The DESKTOP stage is the one regime with a room shape of its own (stage
  // left, rail right). Everything else — a voice room, and the phone stage,
  // which is the landscape room with a picture behind it — keeps the layout it
  // would have had anyway, and the stylesheet says so by excluding this class
  // rather than by excluding "has video at all".
  document.body.classList.toggle('video-stage-desktop', active && mode === 'desktop');
  applyRosterPanel();
  applyChatDock();
  // On the Mac a live stage is also a window size. The resize lands async, so
  // the mode above may still say 'immersive' for one tick — the resize event
  // brings us straight back here with the landscape width.
  applyDesktopWindowShape();
  stage.classList.toggle('hidden', !active);
  // The screen must not sleep while you are watching someone — and must be
  // allowed to again the moment the stage stands down.
  if (active) requestStageWakeLock(); else releaseStageWakeLock();
  if (active && mode === 'immersive') {
    initStagePanelHandles();
  } else {
    // Leaving immersive (or the stage entirely) must not strand a panel open
    // over a layout that no longer has anywhere to slide it back to.
    closeStagePanels();
    resetStageChrome();
  }
  if (!active) {
    renderVideoStage([], '', '');
    _stagePinnedKey = null;
    return;
  }
  var focusKey = videoStageFocusKey(tiles);
  stage.classList.toggle('has-focus', !!focusKey);
  renderVideoStage(tiles, focusKey, selfBadgeTileKey(tiles, focusKey));
}

// The column count is measured, so it has to be recomputed when the window
// changes size — including the first resize that crosses the stage breakpoint,
// where the stage goes from unmeasurable (hidden) to visible.
var _stageResizeRaf = null;
var _stageSettleTimers = [];
function scheduleStageRelayout() {
  if (_stageResizeRaf) return;
  _stageResizeRaf = requestAnimationFrame(function() {
    _stageResizeRaf = null;
    updateVideoStage();
  });
}
window.addEventListener('resize', scheduleStageRelayout);

// ── Viewport readout (dev mode) ────────────────────────────────────
// A home-screen PWA on iOS can lay out shorter than the screen, and the unit that
// is wrong (innerHeight, dvh, the safe-area inset) differs by iOS version. This
// prints all of them, plus a red bar pinned to `bottom: 0` — where the layout
// viewport ends — so a screenshot says which one comes up short. Tap to hide.
var _vpDebugEl = null;
var _vpDebugProbes = null;
function updateViewportDebug() {
  var roomEl = document.getElementById('screen-room');
  var on = isDevModeEnabled() && localStorage.getItem(VIEWPORT_READOUT_KEY) === 'true' &&
    !!roomEl && roomEl.classList.contains('active');
  if (!on) { if (_vpDebugEl) _vpDebugEl.style.display = 'none'; return; }
  if (!_vpDebugEl) {
    _vpDebugEl = document.createElement('pre');
    _vpDebugEl.style.cssText = 'position:fixed;left:6px;top:calc(var(--stage-safe-top,0px) + 64px);' +
      'z-index:99999;margin:0;padding:6px 8px;font:11px/1.35 ui-monospace,monospace;' +
      'color:#0f0;background:rgba(0,0,0,.78);border-radius:6px;white-space:pre';
    _vpDebugEl.addEventListener('click', function() { _vpDebugEl.style.display = 'none'; });
    var bar = document.createElement('div');
    bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;height:6px;z-index:99998;' +
      'background:red;pointer-events:none';
    document.body.appendChild(bar);
    _vpDebugProbes = ['100vh', '100dvh', '100svh', '100lvh', 'env(safe-area-inset-top)',
      'env(safe-area-inset-bottom)'].map(function(v) {
      var d = document.createElement('div');
      d.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;top:0;left:0;width:0;height:' + v;
      document.body.appendChild(d);
      return { v: v, el: d };
    });
    document.body.appendChild(_vpDebugEl);
  }
  _vpDebugEl.style.display = '';
  var vv = window.visualViewport;
  var room = document.getElementById('screen-room');
  var rr = room ? room.getBoundingClientRect() : { top: 0, bottom: 0 };
  var bb = document.body.getBoundingClientRect();
  var lines = [
    'inner   ' + innerWidth + 'x' + innerHeight,
    'outer   ' + outerWidth + 'x' + outerHeight,
    'screen  ' + screen.width + 'x' + screen.height + ' avail ' + screen.availHeight,
    'docEl   ' + document.documentElement.clientWidth + 'x' + document.documentElement.clientHeight,
    'visual  ' + (vv ? Math.round(vv.width) + 'x' + Math.round(vv.height) + ' top ' + Math.round(vv.offsetTop) : '-'),
    'body    ' + Math.round(bb.top) + '..' + Math.round(bb.bottom),
    'room    ' + Math.round(rr.top) + '..' + Math.round(rr.bottom)
  ].concat(_vpDebugProbes.map(function(p) {
    return (p.v + '        ').slice(0, 26) + Math.round(p.el.getBoundingClientRect().height);
  })).concat([
    'standalone ' + (navigator.standalone === true) + ' / ' +
      matchMedia('(display-mode: standalone)').matches,
    'dpr ' + devicePixelRatio
  ]);
  _vpDebugEl.textContent = lines.join('\n');
}
window.addEventListener('resize', updateViewportDebug);
setInterval(updateViewportDebug, 1000);
// A phone turned on its side does not settle in one frame: `resize` can fire
// while innerWidth/innerHeight, the media queries and the safe-area insets still
// describe the OLD orientation (iOS especially), so the one measurement above
// reads a layout that is about to change. Measure again once it has landed.
function onStageOrientationChange() {
  scheduleStageRelayout();
  _stageSettleTimers.forEach(clearTimeout);
  _stageSettleTimers = [150, 400].map(function(ms) {
    return setTimeout(scheduleStageRelayout, ms);
  });
}
window.addEventListener('orientationchange', onStageOrientationChange);
if (window.screen && screen.orientation && screen.orientation.addEventListener) {
  screen.orientation.addEventListener('change', onStageOrientationChange);
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', scheduleStageRelayout);
}

// The "+N still hidden" count is a property of the scroll position, not of the
// roster, so it is the one piece of stage state that updates without a render.
var _stageRibbonScrollRaf = null;
document.addEventListener('DOMContentLoaded', function() {
  var ribbon = document.getElementById('video-stage-ribbon');
  if (!ribbon) return;
  ribbon.addEventListener('scroll', function() {
    if (_stageRibbonScrollRaf) return;
    _stageRibbonScrollRaf = requestAnimationFrame(function() {
      _stageRibbonScrollRaf = null;
      updateStageRibbonOverflow();
    });
  }, { passive: true });
});

// --- Screen wake lock ---------------------------------------------------------
//
// Watching someone's camera is the one thing in this app that involves no touch
// input for minutes at a time, so without a wake lock the phone dims and locks
// mid-call. Held only while the stage is actually up, never for audio-only.
//
// The sentinel is released by the browser whenever the page is hidden, so it has
// to be re-acquired on the way back to the foreground — see the visibilitychange
// handler in the DOMContentLoaded bootstrap.

var _stageWakeLock = null;
var _stageWakeLockWanted = false;

function requestStageWakeLock() {
  _stageWakeLockWanted = true;
  // Chromium and Safari 16.4+; older WebKit simply has no equivalent.
  if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') return;
  if (_stageWakeLock) return;
  navigator.wakeLock.request('screen').then(function(sentinel) {
    if (!_stageWakeLockWanted) { try { sentinel.release(); } catch (e) { /* ignore */ } return; }
    _stageWakeLock = sentinel;
    sentinel.addEventListener('release', function() { _stageWakeLock = null; });
  }).catch(function(e) {
    // Denied (backgrounded tab, low battery, no permission). Not worth an error.
    devLog('[Video] Wake lock unavailable: ' + (e && e.message ? e.message : String(e)), 'warn');
  });
}

function releaseStageWakeLock() {
  _stageWakeLockWanted = false;
  if (!_stageWakeLock) return;
  var sentinel = _stageWakeLock;
  _stageWakeLock = null;
  try { sentinel.release(); } catch (e) { /* already gone */ }
}

// --- Immersive sliding panels -------------------------------------------------
//
// On a phone the video takes the screen, so the header and the participant list
// are off-screen while a camera is live and are pulled back OVER the tiles by a
// drag handle — top-centre for the header, right-centre for the roster. They
// overlay rather than reserve space, so revealing one never reflows the video.
//
// Deliberately NOT hidden this way: the talk button and the control row. This is
// a push-to-talk app, and putting the talk button behind a reveal gesture would
// hide the one control people reach for without looking.
//
// The panels keep the app's own surface colours — switching a camera on must not
// restyle the room, which is also what makes them legible over video without a
// video-only palette.

// `sign` is the direction of the GESTURE that opens the panel, not the direction
// of the transform that hides it — they are opposites, and conflating them is
// how the drag ends up refusing to open. The roster lives off the LEFT edge and
// is opened by pulling right (+x); the chat lives off the right and is opened by
// pulling left (-x). Each handle sits on the edge its panel comes from, so the
// gesture and the panel agree.
//
// The room header is NOT one of them any more. It used to be pulled down by a
// handle of its own, parked at `top: env(safe-area-inset-top)` — which on a PWA
// and in the Capacitor apps is under the system status bar, where the OS eats
// the gesture and the header (with Settings, the room code and Leave on it) can
// never be reached at all. It now simply comes and goes with the rest of the
// chrome: one tap on the video puts everything away, another brings it back.
// See the `stage-chrome-hidden` rules in styles.css.
var STAGE_PANELS = {
  roster: { cls: 'stage-roster-open', panel: '.room-peers-panel', handle: 'stage-handle-roster', axis: 'x', sign: 1 }
};

// The chat drags exactly like a stage panel, and on a phone it is one of the
// three things reachable from an edge — but it is deliberately NOT in
// STAGE_PANELS: those are closed wholesale by applyVideoStageMode() on every
// relayout that is not the immersive stage, which would slam the chat shut on
// desktop. It borrows the gesture and the mutual exclusion, nothing else.
var CHAT_DRAG_PANEL = {
  cls: 'chat-open', panel: '.room-chat-panel', handle: 'stage-handle-chat', axis: 'x', sign: -1
};

var DRAGGABLE_PANELS = ['roster', 'chat'];

function panelSpec(which) {
  return which === 'chat' ? CHAT_DRAG_PANEL : STAGE_PANELS[which];
}

function panelIsOpen(which) {
  if (which === 'chat') return chatPanelOpen();
  if (which === 'roster' && rosterModesOffered()) return !rosterHidden();
  return stagePanelOpen(which);
}

function setPanelOpen(which, open) {
  // Reaching for the handle is as deliberate as reaching for the collapse
  // icon, so it settles the drawer's default the same way.
  if (which === 'chat') toggleChatPanel(open, { remember: true });
  else if (which === 'roster' && rosterModesOffered()) setRosterHidden(!open);
  else setStagePanel(which, open);
}

// --- The participants rail on the desktop stage -------------------------------
//
// On the phone stage the roster is a drawer behind its edge handle. On the
// desktop stage it is the left rail, and it can be shown two ways, picked from
// the rail itself and remembered (ROSTER_MODE_KEY):
//
//   pinned  — a column of its own beside the picture (the stage grid's `rail`).
//   overlay — floating on the picture: the stage takes the full width under it.
//
// …and put away altogether (ROSTER_HIDDEN_KEY) from the rail's own button, then
// brought back from the left edge handle. The talk button is never put away
// with it: hidden, the rail's bottom bar stays on the picture, as in overlay.
// Published as `body.roster-overlay` / `body.roster-hidden`, only while the
// desktop stage is up, so no other layout ever sees them.

var ROSTER_MODES = ['pinned', 'overlay'];

function rosterModesOffered() {
  return !IS_TINY_EMBED && document.body.classList.contains('video-stage-desktop');
}

function readRosterMode() {
  try { return localStorage.getItem(ROSTER_MODE_KEY) === 'overlay' ? 'overlay' : 'pinned'; } catch (_) { return 'pinned'; }
}

function rosterHidden() {
  try { return localStorage.getItem(ROSTER_HIDDEN_KEY) === '1'; } catch (_) { return false; }
}

function applyRosterPanel() {
  var offered = rosterModesOffered();
  var hidden  = offered && rosterHidden();
  var body = document.body.classList;
  body.toggle('roster-hidden', hidden);
  body.toggle('roster-overlay', offered && !hidden && readRosterMode() === 'overlay');
  var mode = readRosterMode();
  ROSTER_MODES.forEach(function(m) {
    var b = document.getElementById('btn-roster-mode-' + m);
    if (b) b.setAttribute('aria-pressed', String(mode === m));
  });
  if (offered) {
    var handle = document.getElementById('stage-handle-roster');
    if (handle) handle.setAttribute('aria-expanded', String(!hidden));
  }
}

function setRosterMode(mode) {
  if (ROSTER_MODES.indexOf(mode) < 0) return;
  try {
    if (mode === 'pinned') localStorage.removeItem(ROSTER_MODE_KEY);
    else localStorage.setItem(ROSTER_MODE_KEY, mode);
  } catch (_) { /* private mode */ }
  rosterPanelChanged();
}

function setRosterHidden(hidden) {
  try {
    if (hidden) localStorage.setItem(ROSTER_HIDDEN_KEY, '1');
    else localStorage.removeItem(ROSTER_HIDDEN_KEY);
  } catch (_) { /* private mode */ }
  rosterPanelChanged();
  // Keyboard users land where the control they used went: on the handle that
  // brings the rail back, or on the rail's own hide button.
  var target = document.getElementById(hidden ? 'stage-handle-roster' : 'btn-roster-hide');
  if (target && document.activeElement && document.activeElement !== document.body) {
    try { target.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
  }
}

// The stage changes width under an overlay or a hidden rail, so the tiles are
// re-measured; the anchored chat bubbles point at names that moved or went.
function rosterPanelChanged() {
  applyRosterPanel();
  scheduleStageRelayout();
  layoutChatPeeks();
}

// A drag has to travel this fraction of the panel before release counts as a
// change of state; anything shorter snaps back, and a tap toggles.
var STAGE_PANEL_COMMIT = 0.4;
var STAGE_PANEL_DRAG_SLOP = 6;

function stagePanelOpen(which) {
  var spec = STAGE_PANELS[which];
  return !!spec && document.body.classList.contains(spec.cls);
}

function setStagePanel(which, open) {
  var spec = STAGE_PANELS[which];
  if (!spec) return;
  // The two panels are alternatives: opening one closes the other, so they can
  // never overlap each other on a screen this small.
  if (open) {
    Object.keys(STAGE_PANELS).forEach(function(other) {
      if (other !== which) document.body.classList.remove(STAGE_PANELS[other].cls);
    });
  }
  // The chat drawer occupies the same edge as the roster on a phone, so it is
  // an alternative to these too — even though it is not one of them (see
  // toggleChatPanel for why it cannot be).
  if (open) document.body.classList.remove('chat-open');
  document.body.classList.toggle(spec.cls, !!open);
  Object.keys(STAGE_PANELS).forEach(function(key) {
    var el = document.getElementById(STAGE_PANELS[key].handle);
    if (el) el.setAttribute('aria-expanded', String(panelIsOpen(key)));
  });
}

function closeStagePanels() {
  Object.keys(STAGE_PANELS).forEach(function(key) {
    document.body.classList.remove(STAGE_PANELS[key].cls);
    var el = document.getElementById(STAGE_PANELS[key].handle);
    // On the desktop stage the roster's handle reports the rail, which is not
    // a drawer and is not closed by this.
    if (el) el.setAttribute('aria-expanded', String(panelIsOpen(key)));
  });
}

function relayoutVideoStage() {
  var grid = document.getElementById('video-stage-grid');
  if (grid) layoutVideoStageGrid(grid, grid.children.length);
}

// One drag implementation for both handles; `axis`/`sign` are all that differ.
var _stagePanelDrag = null;

function _stagePanelPointerDown(which, e) {
  // Dragged only on the phone stage. Everywhere else the handle is a button,
  // and its click toggles (initStagePanelHandles()).
  if (!document.body.classList.contains('video-stage-immersive')) return;
  var spec = panelSpec(which);
  if (!spec || _stagePanelDrag || (e.button !== undefined && e.button !== 0)) return;
  var panel = document.querySelector('#screen-room ' + spec.panel);
  if (!panel) return;
  var box = panel.getBoundingClientRect();
  _stagePanelDrag = {
    which: which,
    spec: spec,
    pointerId: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    moved: false,
    wasOpen: panelIsOpen(which),
    size: spec.axis === 'y' ? box.height : box.width,
    panel: panel
  };
  // On the window, not the handle: a finger routinely leaves a 22px handle
  // mid-drag, and a lost pointerup would strand the panel under the cursor.
  window.addEventListener('pointermove', _onStagePanelPointerMove);
  window.addEventListener('pointerup', _onStagePanelPointerUp);
  window.addEventListener('pointercancel', _onStagePanelPointerUp);
  document.body.classList.add('stage-panel-dragging');
  e.preventDefault();
}

function _onStagePanelPointerMove(e) {
  var d = _stagePanelDrag;
  if (!d || (e.pointerId !== undefined && e.pointerId !== d.pointerId)) return;
  var delta = d.spec.axis === 'y' ? (e.clientY - d.startY) : (e.clientX - d.startX);
  if (!d.moved && Math.abs(delta) > STAGE_PANEL_DRAG_SLOP) d.moved = true;
  if (!d.moved) return;

  // `sign` points in the direction that OPENS the panel; progress runs 0
  // (closed) → 1 (open) whichever state the drag started from.
  var travel = delta * d.spec.sign;
  var progress = d.wasOpen ? 1 + (travel / d.size) : travel / d.size;
  d.progress = Math.max(0, Math.min(1, progress));
  var offset = (1 - d.progress) * d.size * -d.spec.sign;
  d.panel.style.transform = d.spec.axis === 'y'
    ? 'translateY(' + offset + 'px)'
    : 'translateX(' + offset + 'px)';
}

function _onStagePanelPointerUp(e) {
  var d = _stagePanelDrag;
  if (!d || (e && e.pointerId !== undefined && e.pointerId !== d.pointerId)) return;
  window.removeEventListener('pointermove', _onStagePanelPointerMove);
  window.removeEventListener('pointerup', _onStagePanelPointerUp);
  window.removeEventListener('pointercancel', _onStagePanelPointerUp);
  _stagePanelDrag = null;
  document.body.classList.remove('stage-panel-dragging');
  d.panel.style.removeProperty('transform');   // hand control back to the class

  // A tap is a toggle; a drag commits only once it has travelled far enough,
  // otherwise it snaps back to where it started.
  var open;
  if (!d.moved) open = !d.wasOpen;
  else if (d.wasOpen) open = d.progress > (1 - STAGE_PANEL_COMMIT);
  else open = d.progress > STAGE_PANEL_COMMIT;
  setPanelOpen(d.which, open);
}

// ── Tap the video to put the chrome away (phones) ─────────────────
//
// On the immersive stage the tiles run edge to edge and full-bleed UNDER the
// control dock, so every pixel of chrome costs a pixel of picture. A tap
// anywhere on the video puts the panel away and brings it back — the gesture
// every video player on a phone already has.
//
// The talk button NEVER goes. What hides is the slab behind it, the control
// row and the edge handles; the one rule this layout is built around is that
// the mic is always there to press, and nothing about it moves when the rest
// of the dock stands down.
//
// It starts visible rather than hidden: a control nobody has seen yet is a
// control nobody knows to tap for. One tap is all it costs to get the full
// picture, and the choice lasts as long as the stage does.
var STAGE_PIN_PRESS_MS   = 450;
var STAGE_PIN_PRESS_SLOP = 10;   // px of travel that makes it a drag, not a press

var _stageChromeHidden = false;
var _stagePinPress = null;
var _stagePinPressFired = false;   // swallow the click the press leaves behind

// The gesture belongs to the phone stage. On a desktop the voice UI is railed
// beside the video and costs it nothing, so there is nothing to put away — and
// a click there still pins, exactly as it always did.
function stageChromeToggles() {
  return document.body.classList.contains('video-stage-immersive');
}

function stageChromeHidden() {
  return _stageChromeHidden && stageChromeToggles();
}

function setStageChrome(hidden) {
  hidden = !!hidden && stageChromeToggles();
  if (hidden === _stageChromeHidden) return;
  _stageChromeHidden = hidden;
  document.body.classList.toggle('stage-chrome-hidden', hidden);
  // The dock just changed height, and the tile insets, the self-view badge and
  // both scrims are all measured from it.
  var grid = document.getElementById('video-stage-grid');
  if (grid) {
    applyImmersiveStageInsets(grid);
    layoutVideoStageGrid(grid, grid.children.length);
  }
}

function toggleStageChrome() { setStageChrome(!_stageChromeHidden); }

// Leaving the stage must not strand the chrome off: the next room would open
// with its controls already hidden and no video to explain why.
function resetStageChrome() {
  _stageChromeHidden = false;
  document.body.classList.remove('stage-chrome-hidden');
}

// A tap that is not on a control, and not on a panel that is already over the
// video (those are dismissed by their own scrim, which sits above this).
function _stageTapOnChrome(e) {
  return !!e.target.closest('button, a, input, textarea, select, label, [role="button"], #video-stage-self');
}

function _onStageTap(e) {
  if (!stageChromeToggles()) return;
  if (_stagePinPressFired) return;          // the long press already acted
  if (_stageTapOnChrome(e)) return;
  if (stagePanelOpen('roster') || chatPanelOpen()) return;
  toggleStageChrome();
}

function _stagePinPressDown(e) {
  if (!stageChromeToggles()) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (_stageTapOnChrome(e)) return;
  var tile = e.target.closest('.video-tile');
  if (!tile || !tile.dataset.key) return;
  _cancelStagePinPress();
  _stagePinPress = {
    pointerId: e.pointerId,
    x: e.clientX,
    y: e.clientY,
    key: tile.dataset.key,
    timer: setTimeout(function() {
      var p = _stagePinPress;
      _stagePinPress = null;
      if (!p) return;
      // The click this press leaves behind must not also toggle the chrome. It
      // may never arrive — the tile is re-laid-out under the finger, so the
      // click can land on an element the stage never sees — so the flag expires
      // on its own rather than eating the next real tap.
      _stagePinPressFired = true;
      setTimeout(function() { _stagePinPressFired = false; }, 700);
      // The only feedback a press without a menu can give. Absent on iOS
      // Safari, which is why it is guarded rather than relied on.
      if (typeof navigator.vibrate === 'function') {
        try { navigator.vibrate(10); } catch (err) { /* blocked by the page's settings */ }
      }
      toggleStagePin(p.key);
    }, STAGE_PIN_PRESS_MS)
  };
}

function _stagePinPressMove(e) {
  var p = _stagePinPress;
  if (!p || (e.pointerId !== undefined && e.pointerId !== p.pointerId)) return;
  if (Math.abs(e.clientX - p.x) <= STAGE_PIN_PRESS_SLOP &&
      Math.abs(e.clientY - p.y) <= STAGE_PIN_PRESS_SLOP) return;
  _cancelStagePinPress();   // the finger is dragging, not pressing
}

function _cancelStagePinPress() {
  if (!_stagePinPress) return;
  clearTimeout(_stagePinPress.timer);
  _stagePinPress = null;
}

function initStagePanelHandles() {
  DRAGGABLE_PANELS.forEach(function(which) {
    var el = document.getElementById(panelSpec(which).handle);
    if (!el || el._voxalHandleWired) return;
    el._voxalHandleWired = true;
    el.addEventListener('pointerdown', function(e) { _stagePanelPointerDown(which, e); });
    el.addEventListener('click', function() {
      if (document.body.classList.contains('video-stage-immersive')) return;   // the drag owns it
      setPanelOpen(which, !panelIsOpen(which));
    });
    // Keyboard parity: the handle is a real button, so Enter/Space must work.
    el.addEventListener('keydown', function(e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      setPanelOpen(which, !panelIsOpen(which));
    });
  });
  ROSTER_MODES.forEach(function(mode) {
    var b = document.getElementById('btn-roster-mode-' + mode);
    if (!b || b._voxalWired) return;
    b._voxalWired = true;
    b.addEventListener('click', function() { setRosterMode(mode); });
  });
  var hide = document.getElementById('btn-roster-hide');
  if (hide && !hide._voxalWired) {
    hide._voxalWired = true;
    hide.addEventListener('click', function() { setRosterHidden(true); });
  }
  var stage = document.getElementById('video-stage');
  if (stage && !stage._voxalTapWired) {
    stage._voxalTapWired = true;
    stage.addEventListener('click', _onStageTap);
    stage.addEventListener('pointerdown', _stagePinPressDown);
    stage.addEventListener('pointermove', _stagePinPressMove, { passive: true });
    stage.addEventListener('pointerup', _cancelStagePinPress);
    stage.addEventListener('pointercancel', _cancelStagePinPress);
    // The platform's own long-press menu (copy image, save video) would land on
    // top of the gesture that pins a tile.
    stage.addEventListener('contextmenu', function(e) {
      if (stageChromeToggles()) e.preventDefault();
    });
  }

  var scrim = document.getElementById('stage-panel-scrim');
  if (scrim && !scrim._voxalWired) {
    scrim._voxalWired = true;
    scrim.addEventListener('pointerdown', function() { closeStagePanels(); toggleChatPanel(false); });
  }
  // The bar covers a band at the bottom of the stage that is NOT part of
  // `#video-stage`, so a tap there is one the stage never sees. It hands it on.
  var bar = document.querySelector('#screen-room .room-bottom-bar');
  if (bar && !bar._voxalChromeWired) {
    bar._voxalChromeWired = true;
    // BOTH ways, now that there is no slab. While the controls sat on a
    // translucent plank the bar was a control surface, and a thumb that missed
    // a button had no business putting the whole panel away — so this only ever
    // brought the chrome back. The plank is gone: what is under that thumb is
    // the picture, exactly as it is an inch higher up, and it has to behave the
    // same way. Every actual control inside the bar is still left alone
    // (`_stageTapOnChrome`), so missing one is the only way to reach this.
    bar.addEventListener('click', function(e) {
      if (!stageChromeToggles()) return;
      if (_stagePinPressFired) return;
      if (_stageTapOnChrome(e)) return;
      if (stagePanelOpen('roster') || chatPanelOpen()) return;
      toggleStageChrome();
    });
  }
  if (bar && !bar._voxalDismissWired) {
    bar._voxalDismissWired = true;
    bar.addEventListener('pointerdown', function(e) {
      if (!document.body.classList.contains('video-stage-immersive')) return;
      // The self-view can be parked in the band beside the mic. It lives inside
      // the stage, which paints under this bar, so the press that should pick it
      // up lands here instead — hand it on rather than lose the gesture.
      if (selfBadgeAtPoint(e.clientX, e.clientY)) { _onSelfBadgePointerDown(e); return; }
      if (!stagePanelOpen('roster') && !chatPanelOpen()) return;
      if (e.target.closest('button, a, input, textarea, select, label, kbd, [role="button"]')) return;
      closeStagePanels();
      toggleChatPanel(false);
    });
  }
}

// --- The minimized self-view badge --------------------------------------------
//
// The badge is edge-anchored rather than free-floating: a self-view parked at an
// arbitrary offset drifts over someone's face the moment the window is resized.
// So a drag is a *pick an edge* gesture — the badge follows the pointer and, on
// release, glues itself to whichever border of the stage it was let go nearest,
// remembering how far ALONG that border it was dropped as a fraction. A fraction
// survives every size with nothing to recompute, and unlike the four fixed
// corners of the first version it lands where you actually put it, which is what
// made dropping a badge halfway down a side feel arbitrary.
//
// Pushed off the stage, it TUCKS instead: the badge slides under that border and
// leaves a sliver (SELF_BADGE_PEEK) showing. That is both how you put it away
// without switching your camera off and how you get it back — the sliver is a
// handle, and a tap on it brings the badge home to the edge it came from.

// The two slots either side of the mic are the one placement that is not an
// edge. On a phone held upright the talk button is a circle in the middle of a
// wide black band, and the space left and right of it is the only place a
// self-view can go without covering somebody's face — so it is offered as
// somewhere to park, exactly like an edge. There is no such space in landscape
// (the band is short and the button fills it), which is what selfBadgeBarSlots()
// tests.
var SELF_BADGE_SIDES = ['left', 'right', 'top', 'bottom'];
var SELF_BADGE_BAR_SLOTS = ['barl', 'barr'];
// What the four corners this used to store mean as edge placements. A corner IS
// a vertical edge at one end of its travel, so an upgrade moves nothing.
var SELF_BADGE_LEGACY = { tl: 'left:0', tr: 'right:0', bl: 'left:1', br: 'right:1' };
// The narrowest side band worth parking in. Below this the badge is either on
// top of the talk button or too small to be a self-view.
var SELF_BADGE_BAR_MIN_SIDE = 104;
var SELF_BADGE_BAR_MAX_WIDTH = 150;
var SELF_BADGE_BAR_GAP = 10;
var SELF_BADGE_EDGE_GAP = 12;    // the gap a pinned badge keeps off its border
var SELF_BADGE_PEEK = 26;        // how much of a tucked badge stays grabbable
var SELF_BADGE_TUCK_MIN = 20;    // overshoot past a border before a drop tucks
var _selfBadgePlacement = readSelfBadgePlacement();
var _selfBadgeDrag = null;
var _selfBadgeDragged = false;       // the pointer moved: this press is a drag
var _selfBadgeSwallowClick = false;  // ...and the click it ends with is not a pin

// A placement is `{slot}` for the band beside the mic, or `{side, pos, tucked}`
// for an edge. Stored as one short string so the key stays human-readable and a
// corner written by an older build still parses.
function parseSelfBadgePlacement(raw) {
  if (!raw) return null;
  if (SELF_BADGE_BAR_SLOTS.indexOf(raw) >= 0) return { slot: raw };
  if (SELF_BADGE_LEGACY[raw]) raw = SELF_BADGE_LEGACY[raw];
  var parts = String(raw).split(':');
  if (SELF_BADGE_SIDES.indexOf(parts[0]) < 0) return null;
  var pos = parseFloat(parts[1]);
  if (!isFinite(pos)) return null;
  return { side: parts[0], pos: Math.max(0, Math.min(1, pos)), tucked: parts[2] === 'tuck' };
}

function formatSelfBadgePlacement(p) {
  if (!p) return '';
  if (p.slot) return p.slot;
  return p.side + ':' + (Math.round(p.pos * 100) / 100) + (p.tucked ? ':tuck' : '');
}

function readSelfBadgePlacement() {
  var stored = null;
  try { stored = localStorage.getItem(SELF_VIDEO_CORNER_KEY); } catch (e) { /* private mode */ }
  return parseSelfBadgePlacement(stored) || { side: 'right', pos: 1, tucked: false };
}

function setSelfBadgePlacement(p) {
  if (!p) return;
  _selfBadgePlacement = p;
  try { localStorage.setItem(SELF_VIDEO_CORNER_KEY, formatSelfBadgePlacement(p)); } catch (e) { /* ignore */ }
  applySelfBadgePlacement();
}

// The coarse quadrant a placement sits in, published as `data-corner`. It is the
// CSS fallback used before the badge has ever been measured (and while it is
// hidden); the exact offsets are inline, and inline wins.
function selfBadgeCornerToken(p) {
  if (!p) return 'br';
  if (p.slot) return p.slot;
  if (p.side === 'left' || p.side === 'right') {
    return (p.pos < 0.5 ? 't' : 'b') + (p.side === 'left' ? 'l' : 'r');
  }
  return (p.side === 'top' ? 't' : 'b') + (p.pos < 0.5 ? 'l' : 'r');
}

// The stage's own no-go margins, as published by applyImmersiveStageInsets():
// the room header lying on the picture, the control stack at the bottom, and the
// ribbon of thumbnails while it is up. Only the immersive stage runs UNDER the
// chrome — on desktop the stage stops above it — so only there do the header and
// dock insets apply; the ribbon is inside the stage either way.
function stageBadgeInsets() {
  var css = getComputedStyle(document.documentElement);
  var px = function(name) { return parseFloat(css.getPropertyValue(name)) || 0; };
  var immersive = document.body.classList.contains('video-stage-immersive');
  return {
    left: 0,
    right: 0,
    top: immersive ? px('--stage-inset-top') : 0,
    bottom: (immersive ? px('--stage-inset-bottom') : 0) + px('--stage-ribbon-height')
  };
}

// The run the badge may slide along its edge: where the travel starts, and how
// long it is. One function so that reading a fraction off a drop and turning a
// fraction back into pixels are exact inverses of each other — anything else and
// a badge drifts a little every time it is picked up.
function _selfBadgeTravel(side, badge, stage, insets) {
  var i = insets || {};
  var vertical = (side === 'left' || side === 'right');
  var span = vertical
    ? (stage.height || 0) - (i.top || 0) - (i.bottom || 0) - (badge.height || 0)
    : (stage.width || 0) - (i.left || 0) - (i.right || 0) - (badge.width || 0);
  return {
    start: (vertical ? (i.top || 0) : (i.left || 0)) + SELF_BADGE_EDGE_GAP,
    travel: Math.max(0, span - SELF_BADGE_EDGE_GAP * 2)
  };
}

function _selfBadgeAlong(side, box, stage, insets) {
  var run = _selfBadgeTravel(side, box, stage, insets);
  if (!run.travel) return 0;
  var at = ((side === 'left' || side === 'right') ? box.top : box.left) - run.start;
  return Math.max(0, Math.min(1, at / run.travel));
}

// Pure: the placement a badge let go at `box` (stage-relative) belongs to.
//
// Three answers, in order. Pushed past a border by more than SELF_BADGE_TUCK_MIN
// it is tucked under that border — you meant to get it off the picture, so it
// goes, rather than springing back to the nearest corner. Let go in the band
// around the talk button (`bar`, when the layout has one — selfBadgeBarSlots) it
// parks beside the mic. Otherwise it pins to the nearest edge, keeping how far
// along that edge it was dropped: decided by the badge's CENTRE, so the snap
// lands where it looks like you let go rather than half a badge earlier.
function selfBadgePlacementFor(box, stage, bar, insets) {
  var w = box.width || 0, h = box.height || 0;
  var sw = stage.width || 0, sh = stage.height || 0;
  var over = {
    left: -box.left,
    right: (box.left + w) - sw,
    top: -box.top,
    bottom: (box.top + h) - sh
  };
  var tuck = null;
  SELF_BADGE_SIDES.forEach(function(side) {
    if (over[side] >= SELF_BADGE_TUCK_MIN && (!tuck || over[side] > over[tuck])) tuck = side;
  });
  if (tuck) return { side: tuck, pos: _selfBadgeAlong(tuck, box, stage, insets), tucked: true };

  var cx = box.left + w / 2;
  var cy = box.top + h / 2;
  if (bar && cy >= bar.top) return { slot: cx >= sw / 2 ? 'barr' : 'barl' };

  var dist = { left: cx, right: sw - cx, top: cy, bottom: sh - cy };
  var side = 'left';
  SELF_BADGE_SIDES.forEach(function(s) { if (dist[s] < dist[side]) side = s; });
  return { side: side, pos: _selfBadgeAlong(side, box, stage, insets), tucked: false };
}

// Pure: the stage-relative top-left a placement puts the badge at. A tucked
// badge is placed by the same fraction along the same edge — it comes back where
// it went in — with only SELF_BADGE_PEEK of it left on the stage.
function selfBadgeOffsets(p, badge, stage, insets) {
  var i = insets || {};
  var w = badge.width || 0, h = badge.height || 0;
  var sw = stage.width || 0, sh = stage.height || 0;
  var run = _selfBadgeTravel(p.side, badge, stage, insets);
  var along = run.start + run.travel * (p.pos || 0);
  var peek = Math.min(SELF_BADGE_PEEK, p.side === 'top' || p.side === 'bottom' ? h : w);
  if (p.side === 'left' || p.side === 'right') {
    return {
      left: Math.round(p.side === 'left'
        ? (p.tucked ? peek - w : (i.left || 0) + SELF_BADGE_EDGE_GAP)
        : (p.tucked ? sw - peek : sw - w - (i.right || 0) - SELF_BADGE_EDGE_GAP)),
      top: Math.round(along)
    };
  }
  return {
    left: Math.round(along),
    top: Math.round(p.side === 'top'
      ? (p.tucked ? peek - h : (i.top || 0) + SELF_BADGE_EDGE_GAP)
      : (p.tucked ? sh - peek : sh - h - (i.bottom || 0) - SELF_BADGE_EDGE_GAP))
  };
}

// The geometry of the band either side of the talk button, in the stage's own
// coordinates — or null where there is no band worth speaking of: any layout
// that is not the immersive phone stage, and a landscape one, where the button
// fills the strip it sits in.
function selfBadgeBarSlots() {
  if (!document.body.classList.contains('video-stage-immersive')) return null;
  var stage = document.getElementById('video-stage');
  var ptt   = document.getElementById('ptt-btn');
  var bar   = document.querySelector('#screen-room .room-bottom-bar');
  if (!stage || !ptt || !bar) return null;
  var s = stage.getBoundingClientRect();
  var p = ptt.getBoundingClientRect();
  var b = bar.getBoundingClientRect();
  if (!s.width || !s.height || !p.width || !b.height) return null;
  // The narrower of the two sides: the badge may be parked on either, so both
  // have to hold it.
  var side = Math.min(p.left - s.left, s.right - p.right) - SELF_BADGE_BAR_GAP;
  if (side < SELF_BADGE_BAR_MIN_SIDE) return null;
  // Where the mic is GOING, not where a running slide has it: it drops with
  // the chrome away (`--ptt-drop`), and the badge beside it has to follow.
  var drop = parseFloat(document.documentElement.style.getPropertyValue('--ptt-drop')) || 0;
  var micMiddle = pttLayoutBottom(ptt) - ptt.offsetHeight / 2 + drop;
  return {
    top: b.top - s.top,
    centre: s.bottom - micMiddle,   // stage bottom → the mic's middle
    width: Math.min(SELF_BADGE_BAR_MAX_WIDTH, side)
  };
}

// Where the badge is ACTUALLY drawn. A slot beside the mic exists only while the
// layout has room for it, so a phone turned on its side must hand a badge parked
// there back to an edge rather than leave it on the controls. The stored choice
// is untouched: turning back upright returns it to the mic.
function effectiveSelfBadgePlacement(slots) {
  var p = _selfBadgePlacement;
  if (!p.slot || slots) return p;
  return { side: p.slot === 'barl' ? 'left' : 'right', pos: 1, tucked: false };
}

// Publishes the placement: the quadrant CSS falls back on, the measurements the
// two bar slots are positioned from, and — for an edge — the exact offsets.
// Called from the stage's own layout pass, so it re-runs on every resize and
// every change to the control stack's height.
function applySelfBadgePlacement() {
  var badge = document.getElementById('video-stage-self');
  if (!badge) return;
  var slots = selfBadgeBarSlots();
  var p = effectiveSelfBadgePlacement(slots);
  badge.dataset.corner = selfBadgeCornerToken(p);
  // Parked beside the mic or tucked under the bottom edge, the badge lies under
  // the control bar, which forwards a press that lands on it (selfBadgeAtPoint).
  // Published so the bar can stop the browser scrolling that press away: the
  // touch starts on the BAR, so the bar's own `touch-action` is what decides.
  document.body.classList.toggle(
    'self-badge-on-bar',
    !badge.classList.contains('hidden') && !!(p.slot || p.tucked));
  var root = document.documentElement.style;
  if (slots) {
    root.setProperty('--stage-ptt-centre', Math.round(slots.centre) + 'px');
    root.setProperty('--stage-bar-slot', Math.round(slots.width) + 'px');
  } else {
    root.removeProperty('--stage-ptt-centre');
    root.removeProperty('--stage-bar-slot');
  }
  // A drag owns the badge — both its offsets and whether it looks tucked —
  // while a finger is down on it.
  if (_selfBadgeDrag) return;
  badge.classList.toggle('tucked', !p.slot && !!p.tucked);
  // The band is positioned by CSS, from the two variables just published.
  if (p.slot) { _clearSelfBadgeOffsets(badge); return; }
  var stage = document.getElementById('video-stage');
  if (!stage) return;
  var s = stage.getBoundingClientRect();
  var b = badge.getBoundingClientRect();
  // Hidden, or before first layout: nothing to measure, and the corner rule in
  // the stylesheet is holding it. The next pass places it exactly.
  if (!s.width || !s.height || !b.width || !b.height) return;
  var off = selfBadgeOffsets(
    p,
    { width: b.width, height: b.height },
    { width: s.width, height: s.height },
    stageBadgeInsets()
  );
  badge.style.left = off.left + 'px';
  badge.style.top = off.top + 'px';
  badge.style.right = 'auto';
  badge.style.bottom = 'auto';
}

function _clearSelfBadgeOffsets(badge) {
  badge.style.removeProperty('left');
  badge.style.removeProperty('top');
  badge.style.removeProperty('right');
  badge.style.removeProperty('bottom');
}

// A badge being dragged may be pushed off the stage — that is how it is tucked
// away — but never so far that there is nothing left to grab it by.
function _clampBadge(value, size, extent) {
  var peek = Math.min(SELF_BADGE_PEEK, size);
  if (!(extent > 0)) return 0;
  return Math.max(peek - size, Math.min(extent - peek, value));
}

var SELF_BADGE_DRAG_SLOP = 3;   // px of movement before a press counts as a drag

// Whether a point is on the self-view while it is somewhere something else wants
// the same press: parked beside the mic, or tucked under a border the controls
// also sit on.
function selfBadgeAtPoint(x, y) {
  var badge = document.getElementById('video-stage-self');
  if (!badge || badge.classList.contains('hidden')) return false;
  if (SELF_BADGE_BAR_SLOTS.indexOf(badge.dataset.corner) === -1 &&
      !badge.classList.contains('tucked')) return false;
  var b = badge.getBoundingClientRect();
  return x >= b.left && x <= b.right && y >= b.top && y <= b.bottom;
}

function _onSelfBadgePointerDown(e) {
  var badge = document.getElementById('video-stage-self');
  var stage = document.getElementById('video-stage');
  if (!badge || !stage || _selfBadgeDrag || (e.button !== undefined && e.button !== 0)) return;
  var b = badge.getBoundingClientRect();
  var s = stage.getBoundingClientRect();
  _selfBadgeDragged = false;
  _selfBadgeSwallowClick = false;
  _selfBadgeDrag = {
    pointerId: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    // Grab offset inside the badge, so it does not jump under the pointer.
    grabX: e.clientX - b.left,
    grabY: e.clientY - b.top,
    width: b.width,
    height: b.height,
    stage: { left: s.left, top: s.top, width: s.width, height: s.height },
    // Measured once, at the start of the drag: neither the band nor the chrome
    // can change shape while a finger is down on the badge.
    bar: selfBadgeBarSlots(),
    insets: stageBadgeInsets(),
    left: b.left - s.left,
    top: b.top - s.top
  };
  // Listen on the window, not the badge: the pointer routinely leaves a 200px
  // badge mid-drag, and a lost pointerup would leave it stuck to the cursor.
  window.addEventListener('pointermove', _onSelfBadgePointerMove);
  window.addEventListener('pointerup', _onSelfBadgePointerUp);
  window.addEventListener('pointercancel', _onSelfBadgePointerCancel);
  // And hold the page still for the length of the drag. `touch-action` decides
  // whether a touch scrolls, and it is read off the element the touch STARTED
  // on: the badge says `none`, but a press that arrives here from the control
  // bar (selfBadgeAtPoint) started on the bar, which does not — so without this
  // the room scrolls out from under the badge you are dragging. It has to be a
  // non-passive listener: a passive one may not call preventDefault().
  document.addEventListener('touchmove', _onSelfBadgeTouchMove, { passive: false });
  badge.classList.add('dragging');
  e.preventDefault();
}

function _onSelfBadgeTouchMove(e) {
  if (_selfBadgeDrag && e.cancelable) e.preventDefault();
}

// Everything that ends a drag, however it ended: the listeners, the pointer
// capture and the lifted look. Returns the badge, since every caller wants it.
function _stopSelfBadgeDrag(d) {
  _selfBadgeDrag = null;
  window.removeEventListener('pointermove', _onSelfBadgePointerMove);
  window.removeEventListener('pointerup', _onSelfBadgePointerUp);
  window.removeEventListener('pointercancel', _onSelfBadgePointerCancel);
  document.removeEventListener('touchmove', _onSelfBadgeTouchMove);
  var badge = document.getElementById('video-stage-self');
  if (!badge) return null;
  badge.classList.remove('dragging');
  try {
    if (badge.hasPointerCapture && badge.hasPointerCapture(d.pointerId)) {
      badge.releasePointerCapture(d.pointerId);
    }
  } catch (err) { /* already released with the pointer */ }
  return badge;
}

// The system took the gesture back — a second finger, an edge swipe, a call
// coming in. It never got to say where the badge goes, so the badge goes back
// where it was rather than landing wherever the drag had reached.
function _onSelfBadgePointerCancel(e) {
  var d = _selfBadgeDrag;
  if (!d || (e && e.pointerId !== undefined && e.pointerId !== d.pointerId)) return;
  if (!_stopSelfBadgeDrag(d)) return;
  // A cancelled drag is still not a pin: it moved.
  _selfBadgeSwallowClick = _selfBadgeDragged;
  applySelfBadgePlacement();
}

function _onSelfBadgePointerMove(e) {
  var d = _selfBadgeDrag;
  if (!d || (e.pointerId !== undefined && e.pointerId !== d.pointerId)) return;
  var badge = document.getElementById('video-stage-self');
  if (!badge) return;
  if (!_selfBadgeDragged &&
      (Math.abs(e.clientX - d.startX) > SELF_BADGE_DRAG_SLOP ||
       Math.abs(e.clientY - d.startY) > SELF_BADGE_DRAG_SLOP)) {
    _selfBadgeDragged = true;
    // Now that this is a drag and not a press, take the pointer with us: the
    // press otherwise keeps belonging to whatever it landed on — for a badge
    // parked in the bar, the bar — and the browser stays free to hand the
    // gesture to its own scroller. Not a moment earlier, though: a captured
    // pointer delivers its click to the capturing element, which would take the
    // click-to-pin away from the tile inside the badge.
    try { badge.setPointerCapture(d.pointerId); } catch (err) { /* pointer gone */ }
    // Picked up, a tucked badge is a picture again — otherwise it is dragged
    // around the stage as a faded sliver of itself.
    badge.classList.remove('tucked');
  }
  d.left = _clampBadge(e.clientX - d.stage.left - d.grabX, d.width, d.stage.width);
  d.top  = _clampBadge(e.clientY - d.stage.top  - d.grabY, d.height, d.stage.height);
  badge.style.left = d.left + 'px';
  badge.style.top = d.top + 'px';
  badge.style.right = 'auto';
  badge.style.bottom = 'auto';
}

function _onSelfBadgePointerUp(e) {
  var d = _selfBadgeDrag;
  if (!d || (e && e.pointerId !== undefined && e.pointerId !== d.pointerId)) return;
  if (!_stopSelfBadgeDrag(d)) return;
  if (_selfBadgeDragged) {
    _selfBadgeSwallowClick = true;
    // Straight from the dragged offsets to the settled ones, with nothing
    // cleared in between: apply() measures, which flushes layout, so a badge
    // handed back to the stylesheet first would visibly jump to a corner and
    // animate back from there.
    setSelfBadgePlacement(selfBadgePlacementFor(
      { left: d.left, top: d.top, width: d.width, height: d.height },
      { width: d.stage.width, height: d.stage.height },
      d.bar,
      d.insets
    ));
    return;
  }
  // A press that went nowhere on a TUCKED badge means "bring it back" — the
  // sliver is a handle, not a picture, so it is never a pin. Handled on the
  // release rather than on the click because a badge tucked under the control
  // stack never sees a click of its own: the bottom bar is over it and hands
  // the press on (selfBadgeAtPoint).
  if (_selfBadgePlacement.tucked) {
    _selfBadgeSwallowClick = true;
    setSelfBadgePlacement({
      side: _selfBadgePlacement.side, pos: _selfBadgePlacement.pos, tucked: false
    });
    return;
  }
  applySelfBadgePlacement();
}

function initSelfVideoBadge() {
  var badge = document.getElementById('video-stage-self');
  if (!badge || badge._voxalDragWired) return;
  badge._voxalDragWired = true;
  applySelfBadgePlacement();
  badge.addEventListener('pointerdown', _onSelfBadgePointerDown);
  // The tile inside the badge carries the click-to-pin handler every tile has,
  // and both a drag and an un-tuck end with a click. Swallow that one in the
  // capture phase, or moving the badge would also blow it up to the focus slot.
  // The flag is cleared on the next press, so a click the badge never sees
  // cannot leave the one after it swallowed.
  badge.addEventListener('click', function(e) {
    if (!_selfBadgeSwallowClick) return;
    _selfBadgeSwallowClick = false;
    e.preventDefault();
    e.stopPropagation();
  }, true);
}

// --- Watching a peer: the roster's camera / screen icons ----------------------
//
// Every participant with a live camera (or screen) keeps an icon on their roster
// row, and it is a control rather than a label. On your own row it is the camera
// itself — press to switch it on or off. On someone else's it decides whether
// *you* watch them: a purely local choice, nothing is signalled and their camera
// keeps running, because no participant gets to reach across the room and switch
// off somebody else's camera.

var VIDEO_ICON_PATHS = {
  camera: '<polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/>',
  'camera-off': '<path d="M16 16v1a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2m5.66 0H14a2 2 0 0 1 2 2v3.34l1 1L23 7v10"/><line x1="1" y1="1" x2="23" y2="23"/>',
  screen: '<rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>',
  'screen-off': '<rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/><line x1="1" y1="1" x2="23" y2="23"/>'
};

function peerVideoTileKey(peerId, kind) {
  return (kind === 'screen' ? 'screen:' : 'camera:') + peerId;
}

// Where the stage applies, "watching" means the peer has a tile on it; elsewhere
// (mobile, tiny embed, narrow web, Tauri's pop-out window) it means the floating
// viewer is open on them. Gated on videoStageAvailable() — which is a media
// query, not a count — rather than on whether the stage currently has any tiles:
// hiding the last one would otherwise flip the icon's meaning underneath the
// user and leave nothing that could un-hide it.
function peerVideoWatched(peerId, kind) {
  if (videoStageAvailable()) return !_hiddenStageKeys.has(peerVideoTileKey(peerId, kind));
  return kind === 'screen' ? _screenViewerPeerId === peerId : _videoViewerPeerId === peerId;
}

// Show or hide one tile, for this viewer only.
function toggleStageTileHidden(key) {
  if (_hiddenStageKeys.has(key)) _hiddenStageKeys.delete(key);
  else _hiddenStageKeys.add(key);
  updatePeerList();   // repaints the icon; the stage rides the same tick
}

function togglePeerVideoWatch(peerId, kind) {
  if (!peerId) return;
  if (videoStageAvailable()) {
    toggleStageTileHidden(peerVideoTileKey(peerId, kind));
    return;
  }
  if (kind === 'screen') {
    if (_screenViewerPeerId === peerId) closeScreenViewer(); else openScreenViewer(peerId);
  } else if (_videoViewerPeerId === peerId) {
    closeVideoViewer();
  } else {
    openVideoViewer(peerId);
  }
}

function _videoIconButton(kind, on, title, onClick) {
  var btn = document.createElement('button');
  btn.className = 'btn-icon peer-cam-btn' + (on ? '' : ' peer-cam-btn-off');
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.setAttribute('aria-pressed', String(!!on));
  btn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    VIDEO_ICON_PATHS[on ? kind : kind + '-off'] + '</svg>';
  btn.addEventListener('click', function(e) {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  return btn;
}

function appendPeerVideoButtons(parent, peerId, isSelf) {
  if (!parent || !videoModeEnabled) return;

  if (isSelf) {
    // Your own icon shows or hides your *self-view*, nothing more. Whether the
    // camera transmits at all belongs to the footer Camera button and stays
    // there — two controls for one stream is how you end up switching off a
    // camera you only meant to stop looking at. So the icon is offered only
    // where a self-view exists to hide: a live camera, on the stage surface.
    if (IS_TINY_EMBED || !localVideoActive || !videoStageAvailable()) return;
    var selfShown = !_hiddenStageKeys.has(SELF_CAMERA_TILE_KEY);
    parent.appendChild(_videoIconButton(
      'camera',
      selfShown,
      selfShown ? tr('js.hide_your_self_view', 'Hide your self-view') : tr('js.show_your_self_view', 'Show your self-view'),
      function() { toggleStageTileHidden(SELF_CAMERA_TILE_KEY); }
    ));
    return;
  }

  var conn = peerId ? connections.get(peerId) : null;
  if (!conn) return;
  var who = conn.pseudo || shortId(peerId);
  if (conn.videoActive) {
    var seesCamera = peerVideoWatched(peerId, 'camera');
    parent.appendChild(_videoIconButton(
      'camera',
      seesCamera,
      (seesCamera ? 'Hide ' : 'Show ') + who + "'s camera",
      function() { togglePeerVideoWatch(peerId, 'camera'); }
    ));
  }
  if (conn.screenActive) {
    var seesScreen = peerVideoWatched(peerId, 'screen');
    parent.appendChild(_videoIconButton(
      'screen',
      seesScreen,
      (seesScreen ? 'Hide ' : 'Show ') + who + "'s screen",
      function() { togglePeerVideoWatch(peerId, 'screen'); }
    ));
  }
}

function updateVideoModeUI() {
  // Video mode toggle in settings — a normal room capability, no longer dev-gated.
  var settingRow = document.getElementById('video-mode-setting');
  if (settingRow) {
    settingRow.classList.remove('hidden');
    var toggleBtn = document.getElementById('btn-video-mode');
    if (toggleBtn) {
      toggleBtn.classList.toggle('active', videoModeEnabled);
      toggleBtn.textContent = videoModeEnabled ? 'ON' : 'OFF';
      // role="switch" → aria-checked, not aria-pressed.
      toggleBtn.setAttribute('aria-checked', String(videoModeEnabled));
    }
  }
  // Share camera button in room controls (visible when video mode is active)
  var shareBtn = document.getElementById('btn-share-camera');
  if (shareBtn) {
    shareBtn.classList.toggle('hidden', !videoModeEnabled);
    shareBtn.classList.toggle('active', localVideoActive);
    shareBtn.setAttribute('aria-pressed', String(localVideoActive));
  }
  // Note there is no flip button here: front/back belongs to the self-view
  // tile (see _buildVideoTile), not to the room's control row.
  // The background control is not here: it rides on the self-view tile, beside
  // the flip button, because it belongs to your camera rather than to the room
  // (see _buildVideoTile). Close its popover when the camera goes away.
  if (!localVideoActive) closeVideoBackgroundPopover();
  // Share screen button (visible when video mode is active, hidden on mobile)
  var screenBtn = document.getElementById('btn-share-screen');
  if (screenBtn) {
    var canShareScreen = videoModeEnabled && !IS_NATIVE_MOBILE && !!navigator.mediaDevices && !!navigator.mediaDevices.getDisplayMedia;
    screenBtn.classList.toggle('hidden', !canShareScreen);
    screenBtn.classList.toggle('active', localScreenActive);
    screenBtn.setAttribute('aria-pressed', String(localScreenActive));
  }
  if (inRoom) updatePeerList();
}

function cameraAccessHint(err) {
  var name = String((err && err.name) || '');
  var message = String((err && err.message) || '');
  var policyBlocked = /permissions policy|camera is not allowed in this document/i.test(message) || name === 'SecurityError';
  if (policyBlocked && _isIframe) {
    return tr('js.camera_is_blocked_in_this_iframe_add_allow_c', 'Camera is blocked in this iframe — add allow="camera" to the <iframe>.');
  }
  if (policyBlocked || name === 'NotAllowedError') {
    return tr('js.camera_access_was_blocked_by_the_browser', 'Camera access was blocked by the browser.');
  }
  return tr('js.camera_access_failed', 'Camera access failed');
}

function toggleVideoMode() {
  videoModeEnabled = !videoModeEnabled;
  localStorage.setItem(VIDEO_MODE_KEY, String(videoModeEnabled));
  // Notify peers if we're host in a room
  if (isHost && inRoom) {
    connections.forEach(function(c) {
      if (c.data) c.data.send({ type: 'video-mode', enabled: videoModeEnabled });
    });
  }
  if (!videoModeEnabled) {
    stopVideoShare();
    stopScreenShare();
  }
  updateVideoStage();
  updateVideoModeUI();
}

// --- Video/screen media routing (P2P mesh or Cloudflare SFU) -----------------
//
// startVideoShare()/startScreenShare() capture locally (unchanged below), then
// decide ONCE per share action how this client's track reaches the room:
//   p2p — the original full-mesh MediaConnection code, unchanged, one call per
//         peer (p2pPublishVideo/p2pPublishScreen)
//   sfu — ONE upload session to Cloudflare's Realtime SFU (sfuPublishVideo/
//         sfuPublishScreen); every other peer independently subscribes to it
//         (sfuSubscribeVideo/sfuSubscribeScreen) rather than being "called"
// This never applies to audio — selectVideoTopology() and everything below is
// invisible to the voice/PTT path. See docs/video-routing.md.

// Cached SFU-availability hint: null = unknown (optimistic — let the first mint
// attempt decide), true/false = the last mint outcome, expires after
// SFU_AVAILABILITY_TTL_MS so a temporary Cloudflare/network hiccup doesn't
// permanently pin the room to P2P.
function sfuAvailabilityHint() {
  if (_sfuAvailability === null) return true;
  if (Date.now() - _sfuAvailabilityCheckedAt > SFU_AVAILABILITY_TTL_MS) return true;
  return _sfuAvailability;
}
function noteSfuAvailability(available) {
  _sfuAvailability = available;
  _sfuAvailabilityCheckedAt = Date.now();
}

function decideVideoTopology(kind) {
  return selectVideoTopology(kind, {
    preference: videoRoutingPreference(),
    participantCount: connections.size + 1,
    meshHealthy: true,
    sfuConfigured: sfuAvailabilityHint()
  });
}

function _trackRegistryKey(participantId, kind) { return participantId + ':' + kind; }

// The subscription's health, for the tile. A relayed tile that is black because
// its subscription failed must not look identical to one that is working — that
// was the whole failure mode of the first two rounds of this feature.
function remoteTrackState(participantId, kind) {
  var track = _videoTrackRegistry.get(_trackRegistryKey(participantId, kind));
  return track ? track.state : null;
}

function _setTrackState(participantId, kind, patch) {
  var key = _trackRegistryKey(participantId, kind);
  var track = _videoTrackRegistry.get(key) || {
    callId: roomCode, participantId: participantId, kind: kind, state: 'unpublished', topology: 'p2p'
  };
  Object.assign(track, patch);
  _videoTrackRegistry.set(key, track);
  return track;
}

async function startVideoShare() {
  if (localVideoActive) return;
  var rawStream;
  try {
    rawStream = await navigator.mediaDevices.getUserMedia({
      video: selectedCameraConstraints(),
      audio: false
    });
  } catch (e) {
    devLog('[Video] Camera share failed: ' + (e && e.message ? e.message : String(e)), 'warn');
    showCopyToast(cameraAccessHint(e));
    return;
  }
  // Avatar mode: no video goes out at all, only face frames — and never video
  // as a fallback (see startAvatarSend).
  if (avatarModeEnabled()) {
    var avatarStream = startAvatarSend(rawStream);
    if (!avatarStream) {
      rawStream.getTracks().forEach(function(t) { t.stop(); });
      showCopyToast(tr('js.avatar_unavailable_camera_off', 'Your avatar could not start, so your camera stays off.'));
      return;
    }
    localVideoStream = avatarStream;
    localVideoActive = true;
    updateVideoModeUI();
    devLog('[Avatar] camera on as an avatar: face frames, no video');
    return;
  }
  // Wrap before publishing, so peers only ever see the composited track and
  // nobody catches a frame of the unprocessed room.
  localVideoStream = await maybeApplyVideoEffects(rawStream);
  localVideoActive = true;
  // Turning a camera on says nothing about whether you want the room to hear
  // you: this is a push-to-talk app, and switching the mic live on somebody's
  // behalf is the one thing it must never do by itself.
  await publishLocalTrack('video', localVideoStream);
  updateVideoModeUI();
  syncBackgroundTilt();
  // Fire and forget: the flip button appears a tick later if there is a second
  // camera. Nothing waits on it, so a slow enumerateDevices never delays video.
  cameraFlipAvailable().then(function(supported) {
    if (supported === _cameraFlipSupported) return;
    _cameraFlipSupported = supported;
    updateVideoModeUI();
  });
}

function stopVideoShare() {
  if (!localVideoActive && !localVideoStream) return;
  stopAvatarSend();
  // Synchronous, keyed camera or not: the calls close first, so no sender is
  // left on a track that stopStreamTracks() is about to end, and nothing here
  // needs a replaceTrack to wait for.
  unpublishLocalTrack('video'); // closes the outgoing mesh calls or the SFU session
  if (localVideoStream) {
    stopStreamTracks(localVideoStream);
    localVideoStream = null;
  }
  if (peer && inRoom) {
    var msg = { type: 'video-stop', peerId: peer.id };
    if (isHost) {
      connections.forEach(function(c) { if (c.data) c.data.send(msg); });
    } else {
      var hc = connections.get(roomCode);
      if (hc && hc.data) hc.data.send(msg);
    }
  }
  keyedSendStopped();
  localVideoActive = false;
  updateVideoModeUI();
  syncBackgroundTilt();
}

// --- Front/back camera flip (mobile) ------------------------------------------
//
// Shaped after reacquireMicForRoom(), which solved exactly this problem for the
// microphone. The rules it learned apply verbatim here:
//
//   * acquire the new stream FIRST and keep the old one on any failure — a flip
//     that leaves the call with a dead camera is far worse than one that does
//     nothing;
//   * swap with sender.replaceTrack(), never a teardown + re-publish. Republishing
//     renegotiates, drops every viewer's tile, and re-opens the glare window;
//   * say NOTHING on the wire. `conn.videoActive` is signaling state meaning
//     "this peer is sharing" — a flip is not a stop, and re-announcing would make
//     every peer tear the tile down and rebuild it.

var _cameraFlipInFlight = false;
// Probed after the camera starts (a device count is only trustworthy once the
// page holds a capture grant), then cached for the session.
var _cameraFlipSupported = false;

function localVideoSenders() {
  return localVideoSenderTargets().map(function(t) { return t.sender; });
}

// Every live video sender, each with the peer it sends to — null for the relay,
// which is one publish for everybody. Not every peer is sent the same track any
// more (see the keyed camera below), so a swap has to know whose sender it is.
function localVideoSenderTargets() {
  var out = [];
  function collect(pc, peerId) {
    if (!pc || typeof pc.getSenders !== 'function') return;
    pc.getSenders().forEach(function(sender) {
      if (sender.track && sender.track.kind === 'video') out.push({ sender: sender, peerId: peerId });
    });
  }
  connections.forEach(function(conn, peerId) {
    videoPeerConnections(conn).forEach(function(pc) { collect(pc, peerId); });
  });
  // The relay path publishes through its own peer connection, not the mesh.
  var sfu = _sfuPublishSessions.video;
  if (sfu && sfu.pc) collect(sfu.pc, null);
  return out;
}

async function flipCamera() {
  if (!localVideoActive || _cameraFlipInFlight) return;
  if (avatarSending()) return; // prototype: the avatar keeps the camera it started on
  _cameraFlipInFlight = true;
  var previousFacing = _cameraFacing;
  var oldStream = localVideoStream;
  try {
    _cameraFacing = (_cameraFacing === 'user') ? 'environment' : 'user';
    var newStream;
    try {
      newStream = await navigator.mediaDevices.getUserMedia({
        video: selectedCameraConstraints(),
        audio: false
      });
    } catch (e) {
      // Keep the old camera wired up, exactly as reacquireMicForRoom does.
      _cameraFacing = previousFacing;
      devLog('[Video] Camera flip failed: ' + (e && e.message ? e.message : String(e)), 'warn');
      showCopyToast(tr('js.could_not_switch_camera', 'Could not switch camera'));
      return;
    }

    var newTrack = newStream.getVideoTracks()[0];
    if (!newTrack) {
      _cameraFacing = previousFacing;
      stopStreamTracks(newStream);
      showCopyToast(tr('js.could_not_switch_camera', 'Could not switch camera'));
      return;
    }

    // A flip that lands while backgrounded must not silently un-pause capture.
    if (_localCameraSuspended) { try { newTrack.enabled = false; } catch (e) { /* ignore */ } }

    // With a background effect running, the thing we publish is the canvas, not
    // the camera — so repointing the effect at the new camera swaps nothing on
    // the wire at all. No replaceTrack, no re-tune, no glare window.
    if (localVideoStream && localVideoStream._effectsProcessor) {
      var previousRaw = localVideoStream._effectsOriginal;
      await VideoEffects.setSource(newStream);
      localVideoStream._effectsOriginal = newStream;
      if (previousRaw && previousRaw !== newStream) stopStreamTracks(previousRaw);
      syncBackgroundTilt();   // the other camera looks the opposite way
      updateVideoModeUI();
      updatePeerList();
      return;
    }

    localVideoStream = newStream;
    await swapLocalVideoTrack(newTrack);

    if (oldStream) stopStreamTracks(oldStream);
    updateVideoModeUI();
    updatePeerList();   // refreshes the stage, which re-reads localVideoStream
  } finally {
    _cameraFlipInFlight = false;
  }
}

// --- Background effect: the picker --------------------------------------------
//
// One chip row, rendered by VideoEffects.renderPicker() into two places: the
// room's popover and the settings card. The markup and the preset list live in
// video-effects.js so settings.html can render the identical row without a
// third hand-written copy of it.

var _videoBgPickers = [];
var _videoBgStrength = null;
var _videoBgSharpness = null;
var _videoBgQuality = null;
var _videoBgLight = null;
var _videoFullHD = null;
var _videoBgReference = null;
var _videoBgSubjectOnly = null;
var _videoBgPreview = null;

// --- Drop an image to set the background (computers) --------------------------
//
// Dropping an image file on the window in a room with video mode on stores it
// as the custom background (the same downscale-and-store path as the picker's
// "+" chip) and selects it. Tauri's own file-drop handler is off for the main
// window (`dragDropEnabled: false`), which is what lets the page see the drop.

var _bgDropDepth = 0;

function bgDropAllowed(e) {
  if (IS_MOBILE_DEVICE || !inRoom || !readVideoModeEnabled() || !keyedApi('setCustomImage')) return false;
  var dt = e.dataTransfer;
  if (!dt) return false;
  var types = dt.types ? Array.prototype.slice.call(dt.types) : [];
  return types.indexOf('Files') >= 0;
}

function setBgDropHint(on) {
  var el = document.getElementById('bg-drop-hint');
  if (!el && on) {
    el = document.createElement('div');
    el.id = 'bg-drop-hint';
    el.className = 'bg-drop-hint';
    el.textContent = tr('js.drop_an_image_to_use_it_as_your_background', 'Drop an image to use it as your background');
    document.body.appendChild(el);
  }
  if (el) el.classList.toggle('show', !!on);
}

function initBackgroundDrop() {
  if (IS_MOBILE_DEVICE) return;
  document.addEventListener('dragenter', function(e) {
    if (!bgDropAllowed(e)) return;
    e.preventDefault();
    if (++_bgDropDepth === 1) setBgDropHint(true);
  });
  document.addEventListener('dragover', function(e) {
    if (!bgDropAllowed(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  document.addEventListener('dragleave', function(e) {
    if (_bgDropDepth && --_bgDropDepth === 0) setBgDropHint(false);
  });
  document.addEventListener('drop', function(e) {
    var allowed = bgDropAllowed(e);
    _bgDropDepth = 0;
    setBgDropHint(false);
    if (!allowed) return;
    e.preventDefault();
    var files = Array.prototype.slice.call(e.dataTransfer.files || []);
    var file = files.filter(function(f) { return /^image\//.test(f.type); })[0];
    if (!file) { showCopyToast(tr('js.that_is_not_an_image', 'That is not an image')); return; }
    VideoEffects.setCustomImage(file).then(function() {
      return Promise.all(_videoBgPickers.map(function(p) {
        return p.refreshCustom ? p.refreshCustom() : null;
      }));
    }).then(function() {
      return applyVideoBackground('custom');
    }).catch(function() { showCopyToast(tr('js.could_not_use_that_image', 'Could not use that image')); });
  });
}
initBackgroundDrop();

// --- Background tilt (phones) -----------------------------------------------------
//
// An animated scene turns with the phone (DeviceTilt -> VideoEffects.setTilt),
// and, for peers drawing the scene themselves, the same turn rides in the keyed
// frame's tilt strip. Level-triggered: syncBackgroundTilt() works out whether
// the sensor is wanted from live state, so every place that changes the camera
// or the background just calls it, and a slow timer catches the rest.

// A scene turns; a custom image slides over the frame (parallax). Both follow
// the phone's sensor or the computer's drag. Only a scene is ever keyed.
function backgroundMovable() {
  var m = String(videoBackgroundMode());
  return m.indexOf('preset:') === 0 || m === 'custom';
}

var _videoBgTilt = null;
var _tiltGestureArmed = false;
var _tiltTimer = null;

function backgroundTiltWanted() {
  if (!IS_MOBILE_DEVICE || typeof DeviceTilt === 'undefined' || !DeviceTilt.supported()) return false;
  if (!keyedApi('readBackgroundTilt') || !VideoEffects.readBackgroundTilt()) return false;
  if (!localVideoActive || !localVideoStream || !localVideoStream._effectsProcessor) return false;
  return backgroundMovable();
}

// iOS shows its motion prompt only from a user gesture, and the one that chose
// the scene is long gone by the time the camera is up. So the first tap while
// the sensor is wanted but silent asks (the picker and the toggle are taps too).
function armTiltGesture() {
  if (_tiltGestureArmed || typeof DeviceTilt === 'undefined' || !DeviceTilt.needsPermission()) return;
  _tiltGestureArmed = true;
  var onTap = function() {
    if (!backgroundTiltWanted() || DeviceTilt.ready()) return;
    document.removeEventListener('click', onTap, true);
    _tiltGestureArmed = false;
    DeviceTilt.requestPermission().then(function() { syncBackgroundTilt(); }, function() { /* denied: no tilt */ });
  };
  document.addEventListener('click', onTap, true);
}

// --- Background orbit (a drag on your own picture) ------------------------------
//
// A scene also turns by dragging your own picture (VideoEffects.attachOrbit):
// the same { yaw, pitch, roll } the phone's sensor publishes, through the same
// setTilt() — so every local pipeline, and the keyed frame's tilt strip for the
// people who draw your scene, take it unchanged. A computer has only that; a
// phone has both, and the drag is added to the sensor's turn
// (applyBackgroundTurn()). Not the self-view badge: a drag there moves the
// badge.
//
// The strip is part of the frame's format, so the offer's `tilt` flag follows
// whether a turn has ever been made, not whether the picture is turned right
// now — a recentre must not be a new epoch for every receiver.

var _backgroundOrbit = null;
var _backgroundOrbitEl = null;
var _backgroundOrbitEngaged = false;
// The two turns, each { yaw, pitch, roll } or null: the phone's sensor and the hand.
var _sensorTurn = null;
var _orbitTurn = null;

function backgroundOrbitWanted() {
  if (!keyedApi('attachOrbit')) return false;
  if (!localVideoActive || !localVideoStream || !localVideoStream._effectsProcessor) return false;
  return backgroundMovable();
}

// What the scene is turned by: the sensor's turn and the drag's, added, never
// further than the sensor itself would go.
function applyBackgroundTurn() {
  if (!keyedApi('setTilt')) return;
  var s = _sensorTurn, o = _orbitTurn;
  if (!s && !o) { VideoEffects.setTilt(null); return; }
  var lim = (typeof DeviceTilt !== 'undefined' && DeviceTilt.LIMIT) || { yaw: 0.49, pitch: 0.25, roll: 0.13 };
  var clamp = function(v, m) { return Math.max(-m, Math.min(m, v)); };
  VideoEffects.setTilt({
    yaw: clamp((s ? s.yaw : 0) + (o ? o.yaw : 0), lim.yaw),
    pitch: clamp((s ? s.pitch : 0) + (o ? o.pitch : 0), lim.pitch),
    roll: clamp((s ? s.roll : 0) + (o ? o.roll : 0), lim.roll)
  });
}

function onBackgroundOrbit(v) {
  if (!backgroundOrbitWanted()) v = null;
  _orbitTurn = v;
  applyBackgroundTurn();
  if (v && !_backgroundOrbitEngaged) {
    _backgroundOrbitEngaged = true;
    if (String(videoBackgroundMode()).indexOf('preset:') === 0) refreshKeyedSend();
  }
}

function wireBackgroundOrbit(el) {
  if (!keyedApi('attachOrbit')) return;
  if (_backgroundOrbit) {
    // A rebuilt tile starts straight; so must the scene it controls.
    var stale = _backgroundOrbit.moved();
    _backgroundOrbit.destroy();
    _backgroundOrbit = null;
    if (_backgroundOrbitEl) _backgroundOrbitEl.classList.remove('orbit-touch');
    if (stale) { _orbitTurn = null; applyBackgroundTurn(); }
  }
  _backgroundOrbitEl = el;
  _backgroundOrbit = VideoEffects.attachOrbit(el, {
    enabled: function() { return backgroundOrbitWanted() && !el.closest('#video-stage-self'); },
    // The self-view is shown mirrored; the published frame is not. A drag must
    // follow the hand on what is on screen.
    mirrored: function() {
      var v = el.querySelector('video');
      try { return new DOMMatrixReadOnly(getComputedStyle(v).transform).a < 0; } catch (e) { return false; }
    },
    // A finger turns it on a phone (a tap still toggles the room's chrome: a
    // drag's click is swallowed).
    touch: IS_MOBILE_DEVICE,
    onChange: onBackgroundOrbit,
    ignore: 'button, a'
  });
  syncBackgroundOrbit();
}

// The line in the background popover that says how to turn the scene.
function backgroundOrbitHintText() {
  if (!IS_MOBILE_DEVICE) return 'Drag your own picture to look around the scene · double-click to recentre.';
  var sensor = typeof DeviceTilt !== 'undefined' && DeviceTilt.ready();
  return (sensor ? tr('js.turn_your_phone_or_drag_your_own_picture_to', 'Turn your phone, or drag your own picture, to look around the scene')
                 : tr('js.drag_your_own_picture_to_look_around_the_sce', 'Drag your own picture to look around the scene')) + tr('js.double_tap_to_recentre', ' · double-tap to recentre.');
}

function syncBackgroundOrbit() {
  var wanted = backgroundOrbitWanted();
  var hint = document.getElementById('video-bg-orbit-hint');
  if (hint) {
    hint.classList.toggle('hidden', !wanted);
    var text = backgroundOrbitHintText();
    if (wanted && hint.textContent !== text) hint.textContent = text;
  }
  // The finger's drag is ours, not the browser's pan, only while it turns
  // something.
  if (_backgroundOrbitEl) {
    _backgroundOrbitEl.classList.toggle('orbit-touch',
      IS_MOBILE_DEVICE && wanted && !_backgroundOrbitEl.closest('#video-stage-self'));
  }
  if (wanted) return;
  // No scene, or no camera: hand the picture back, straight.
  if (_backgroundOrbit) _backgroundOrbit.reset(false);
  if (_orbitTurn) { _orbitTurn = null; applyBackgroundTurn(); }
  if (_backgroundOrbitEngaged) {
    _backgroundOrbitEngaged = false;
    refreshKeyedSend();
  }
}

// Something is turning the scene: a phone's sensor that is flowing, or a hand.
function backgroundTiltFlowing() {
  return (typeof DeviceTilt !== 'undefined' && DeviceTilt.ready()) || _backgroundOrbitEngaged;
}

function syncBackgroundTilt() {
  // The drag has its own level, on every device; a computer has no sensor.
  syncBackgroundOrbit();
  if (!IS_MOBILE_DEVICE) return;
  if (typeof DeviceTilt === 'undefined' || !keyedApi('setTilt')) return;
  if (backgroundTiltWanted()) {
    DeviceTilt.setFacing(_cameraFacing);
    DeviceTilt.start({
      onChange: function(v) { _sensorTurn = v; applyBackgroundTurn(); },
      // Ready flips the offer's `tilt` flag (and the hint's words).
      onState: function() { refreshKeyedSend(); syncBackgroundOrbit(); }
    });
    if (!DeviceTilt.ready()) armTiltGesture();
    if (!_tiltTimer) _tiltTimer = setInterval(syncBackgroundTilt, 2000);
  } else {
    var was = DeviceTilt.ready();
    DeviceTilt.stop();
    _sensorTurn = null;
    applyBackgroundTurn();
    if (_tiltTimer) { clearInterval(_tiltTimer); _tiltTimer = null; }
    if (was) refreshKeyedSend();
  }
}

// The popover's copy of Scene light: a scene is the only background it lights.
function syncVideoBackgroundLight() {
  var row = document.getElementById('video-bg-light');
  if (row) row.classList.toggle('hidden', !backgroundMovable());
}

function syncVideoBackgroundControls() {
  var mode = videoBackgroundMode();
  _videoBgPickers.forEach(function(p) { try { p.sync(mode); } catch (e) { /* ignore */ } });
  [_videoBgStrength, _videoBgSharpness, _videoBgQuality, _videoBgLight,
   _videoBgReference, _videoBgSubjectOnly, _videoBgTilt, _videoBgPreview].forEach(function(c) {
    if (c) { try { c.sync(); } catch (e) { /* ignore */ } }
  });
  syncVideoBackgroundLight();
  syncBackgroundTilt();
  renderVideoBackgroundReference();
  renderKeyedStatus();
  // The room control lives on the self-view tile; refreshing the stage is what
  // re-reads its state.
  if (inRoom) updatePeerList();
}

function closeVideoBackgroundPopover() {
  var pop = document.getElementById('video-bg-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  pop.classList.add('hidden');
  document.querySelectorAll('.video-tile-bg[aria-expanded="true"]').forEach(function(b) {
    b.setAttribute('aria-expanded', 'false');
  });
  _videoBgAnchor = null;
}

// The popover is a child of #screen-room, not of the tile: renderVideoStage()
// moves the self-view tile between the grid and the minimized badge, and the
// badge is far too small to contain a picker. So it is positioned by hand
// against whichever button opened it, and clamped into the viewport.
var _videoBgAnchor = null;

function positionVideoBackgroundPopover() {
  var pop = document.getElementById('video-bg-popover');
  if (!pop || !_videoBgAnchor || pop.classList.contains('hidden')) return;
  if (!_videoBgAnchor.isConnected) { closeVideoBackgroundPopover(); return; }

  var a = _videoBgAnchor.getBoundingClientRect();
  var box = pop.getBoundingClientRect();
  var margin = 8;

  // Prefer below the button; flip above when there is no room, which is the
  // usual case for a badge parked in a bottom corner.
  var top = a.bottom + margin;
  if (top + box.height > window.innerHeight - margin) {
    top = Math.max(margin, a.top - box.height - margin);
  }
  var left = a.left + a.width / 2 - box.width / 2;
  left = Math.max(margin, Math.min(left, window.innerWidth - box.width - margin));

  pop.style.top = Math.round(top) + 'px';
  pop.style.left = Math.round(left) + 'px';
}

function toggleVideoBackgroundPopover(anchor) {
  var pop = document.getElementById('video-bg-popover');
  if (!pop) return;
  var opening = pop.classList.contains('hidden') || anchor !== _videoBgAnchor;
  if (!opening) { closeVideoBackgroundPopover(); return; }

  _videoBgAnchor = anchor || _videoBgAnchor;
  pop.classList.remove('hidden');
  if (anchor) anchor.setAttribute('aria-expanded', 'true');
  syncVideoBackgroundControls();
  renderVideoBackgroundProgress();
  positionVideoBackgroundPopover();
  var first = pop.querySelector('.bg-chip[aria-checked="true"]') || pop.querySelector('.bg-chip');
  if (first) first.focus();
}

// --- First run: 12 MB, and a way out -----------------------------------------
//
// The segmentation runtime is not bundled (see docs/video-effects.md), so the
// first time anybody turns an effect on it has to be downloaded. On a phone
// tether that is not instant, and a picker that sits there looking broken is
// worse than a slow one — so say what is happening, how far along it is, and
// offer to stop.

var _videoBgLoad = null;   // last progress event, or null when nothing is loading

function renderVideoBackgroundProgress() {
  var row = document.getElementById('video-bg-progress');
  if (!row) return;
  var active = !!_videoBgLoad && _videoBgLoad.phase !== 'ready' &&
               _videoBgLoad.phase !== 'cancelled' && _videoBgLoad.phase !== 'failed';
  row.classList.toggle('hidden', !active);
  if (!active) { positionVideoBackgroundPopover(); return; }

  var pct = Math.round((_videoBgLoad.ratio || 0) * 100);
  var text = row.querySelector('.video-bg-progress-text');
  var fill = row.querySelector('.video-bg-progress-fill');
  if (text) {
    // Name the size up front: this is a one-off download, and a user who does
    // not want to spend it on the connection they are on should be able to tell
    // before it finishes rather than after.
    text.textContent = _videoBgLoad.phase === 'cache'
      ? tr('js.preparing_background_effects', 'Preparing background effects…')
      : tr('js.downloading_background_effects', 'Downloading background effects (about 12 MB) — {pct}%', { pct: pct });
  }
  if (fill) fill.style.width = pct + '%';
  positionVideoBackgroundPopover();
}

// --- Fixed camera: the empty-room reference -----------------------------------
//
// Settings → Video → Fixed camera, on unless switched off. The popover offers to
// photograph the room without you in it; video-effects.js then checks the
// cut-out's edge against that picture. The guided capture lives here, not
// there: walking out of the picture is a UI concern — the pipeline only needs
// to be told when the room is empty.
//
// The guide (#video-ref-guide) takes the whole window and prints large, because
// the person reading it is walking away from the screen. It goes:
//   leave     — "step out of the picture", a countdown, a beep on 3, 2 and 1
//   capturing — the pipeline averaging its frames (well under a second)
//   done      — a flash and a shutter click, then "come back, but do not move
//               the camera": a moved camera is a reference of another room
//   failed    — still in the picture, or no picture to be had; try again
// The flash comes only AFTER the capture: the screen lights the room, and a
// white frame during the capture would be learnt as the room's colour.

var VIDEO_REF_COUNTDOWN_S = 5;   // a var, not a const: the E2E suite shortens it
var VIDEO_REF_BEEP_FROM = 3;     // the last three seconds beep; the first are to start moving
var _videoRefCountdown = 0;      // seconds left, 0 when no countdown is running
var _videoRefTimer = null;
var _videoRefLastState = null;
var _videoRefRun = 0;            // bumped per capture, so a late result never lands on a newer one

// Functions, not constants: read at call time so the chosen language applies.
function videoRefText() { return {
  none: tr('js.fixed_camera_capture_the_room', 'Fixed camera: capture the room without you in it to sharpen the cut-out.'),
  capturing: tr('js.capturing_the_empty_room', 'Capturing the empty room…'),
  ready: tr('js.using_your_empty_room_picture_keep_the_camer', 'Using your empty-room picture. Keep the camera where it is.'),
  stale: tr('js.the_room_no_longer_matches', 'The room no longer matches — the camera moved or the light changed. Capture it again.')
}; }

function videoRefGuide() { return {
  leave: {
    title: tr('js.step_out_of_the_picture', 'Step out of the picture'),
    text: tr('js.move_out_of_view', 'Move out of the camera’s view and wait for the click. Leave the camera and the computer exactly where they are.')
  },
  capturing: {
    title: tr('js.hold_on_capturing_the_room', 'Hold on — capturing the room…'),
    text: tr('js.stay_out_of_the_picture_for_one_more_moment', 'Stay out of the picture for one more moment.')
  },
  done: {
    title: tr('js.done_you_can_come_back', 'Done — you can come back'),
    text: tr('js.dont_move_the_camera', 'Don’t move the camera or the computer: the effect is matched to this exact view. If it moves, capture the room again from the background menu.')
  },
  present: {
    title: tr('js.you_were_still_in_the_picture', 'You were still in the picture'),
    text: tr('js.step_fully_out_of_the_camera_s_view_before_t', 'Step fully out of the camera’s view before the countdown ends, then try again.')
  },
  failed: {
    title: tr('js.could_not_capture_the_room', 'Could not capture the room'),
    text: tr('js.the_camera_stopped_sending_pictures_check_it', 'The camera stopped sending pictures. Check it is still on, then try again.')
  }
}; }

// --- the guide's sounds --------------------------------------------------------
// Synthesised on the shared context, like every other cue in the app: no files.

// One countdown beep. The last one is a fifth higher, so "1" is heard as the
// end of the count without looking.
function playCountdownBeep(last) {
  const ctx = _audioCtx;
  if (ctx.state === 'suspended') ctx.resume();
  const osc  = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.connect(gain);
  gain.connect(ctx.destination);
  const t   = ctx.currentTime;
  const dur = last ? 0.32 : 0.16;
  osc.frequency.setValueAtTime(last ? 1318.51 : 880, t);
  gain.gain.setValueAtTime(0, t);
  gain.gain.linearRampToValueAtTime(0.22, t + 0.008);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.start(t);
  osc.stop(t + dur);
}

// A camera shutter: two short bursts of band-passed noise — the blades opening
// and closing — over a low thump of the mirror.
function playShutterClick() {
  const ctx = _audioCtx;
  if (ctx.state === 'suspended') ctx.resume();
  const t0 = ctx.currentTime;
  const len = Math.floor(ctx.sampleRate * 0.06);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  [[0, 0.5, 3200], [0.075, 0.35, 2400]].forEach(function(b) {
    const src  = ctx.createBufferSource();
    const band = ctx.createBiquadFilter();
    const gain = ctx.createGain();
    src.buffer = buf;
    band.type = 'bandpass';
    band.frequency.value = b[2];
    band.Q.value = 0.9;
    src.connect(band);
    band.connect(gain);
    gain.connect(ctx.destination);
    const t = t0 + b[0];
    gain.gain.setValueAtTime(b[1], t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
    src.start(t);
    src.stop(t + 0.06);
  });
  const osc  = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(140, t0);
  osc.frequency.exponentialRampToValueAtTime(60, t0 + 0.08);
  osc.connect(gain);
  gain.connect(ctx.destination);
  gain.gain.setValueAtTime(0.25, t0);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.09);
  osc.start(t0);
  osc.stop(t0 + 0.1);
}

// --- the guide -----------------------------------------------------------------

function videoRefGuidePhase() {
  var g = document.getElementById('video-ref-guide');
  return (g && !g.classList.contains('hidden')) ? (g.dataset.phase || '') : '';
}

// phase: 'leave' | 'capturing' | 'done' | 'failed'. `kind` picks the copy
// where one phase has several (failed: 'present' or 'failed').
function showVideoRefGuide(phase, kind) {
  var g = document.getElementById('video-ref-guide');
  if (!g) return;
  var guide = videoRefGuide();
  var copy = guide[kind || phase] || guide.failed;
  g.dataset.phase = phase;
  g.classList.remove('hidden');

  var title = document.getElementById('video-ref-guide-title');
  var text = document.getElementById('video-ref-guide-text');
  if (title) title.textContent = copy.title;
  if (text) text.textContent = copy.text;
  renderVideoRefGuideCount();

  // The live picture, so the user can see themselves leave it. The same
  // stream the self-view shows, mirrored the same way.
  var preview = document.getElementById('video-ref-guide-preview');
  if (preview) {
    if (preview.srcObject !== localVideoStream) preview.srcObject = localVideoStream || null;
    preview.dataset.facing = _cameraFacing;
    if (localVideoStream) { var p = preview.play(); if (p && p.catch) p.catch(function() {}); }
  }

  var retry = document.getElementById('btn-video-ref-retry');
  var ok = document.getElementById('btn-video-ref-ok');
  var cancel = document.getElementById('btn-video-ref-cancel');
  if (retry) retry.classList.toggle('hidden', phase !== 'failed');
  if (ok) ok.classList.toggle('hidden', phase !== 'done');
  if (cancel) {
    cancel.classList.toggle('hidden', phase === 'capturing' || phase === 'done');
    cancel.textContent = phase === 'failed' ? tr('ui.close', 'Close') : tr('ui.cancel', 'Cancel');
  }
  // Focus follows the one thing to do next, so Enter answers it. While the
  // user is leaving, the dialog itself holds focus, not Cancel: Space is
  // push-to-talk, and on a focused button it would also be a click.
  var focus = phase === 'done' ? ok : phase === 'failed' ? retry : g;
  try { focus.focus(); } catch (e) { /* ignore */ }
}

function renderVideoRefGuideCount() {
  var g = document.getElementById('video-ref-guide');
  var el = g && g.querySelector('.video-ref-guide-count');
  if (!el) return;
  var n = (g.dataset.phase === 'leave' && _videoRefCountdown > 0) ? String(_videoRefCountdown) : '';
  if (el.textContent === n) return;
  el.textContent = n;
  // Restart the "pop" on every new number.
  el.classList.remove('tick');
  void el.offsetWidth;
  if (n) el.classList.add('tick');
}

function hideVideoRefGuide() {
  var g = document.getElementById('video-ref-guide');
  if (!g || g.classList.contains('hidden')) return;
  g.classList.add('hidden');
  g.classList.remove('flash');
  g.dataset.phase = '';
  var preview = document.getElementById('video-ref-guide-preview');
  if (preview) preview.srcObject = null;
}

// The "photo taken" moment: a white flash over the window and the click.
function flashVideoRefGuide() {
  var g = document.getElementById('video-ref-guide');
  if (!g) return;
  g.classList.remove('flash');
  void g.offsetWidth;
  g.classList.add('flash');
  try { playShutterClick(); } catch (e) { /* no audio is not a failed capture */ }
}

function cancelVideoReferenceCapture() {
  _videoRefRun++;
  stopVideoReferenceCountdown();
  hideVideoRefGuide();
  renderVideoBackgroundReference();
}

function renderVideoBackgroundReference() {
  var row = document.getElementById('video-bg-reference');
  if (!row || typeof VideoEffects === 'undefined') return;
  var st = VideoEffects.referenceState();
  var show = st !== 'off' && st !== 'inactive';
  row.classList.toggle('hidden', !show);
  if (show) {
    var text = row.querySelector('.video-bg-reference-text');
    var capture = document.getElementById('btn-video-bg-capture');
    var forget = document.getElementById('btn-video-bg-forget');
    var busy = _videoRefCountdown > 0 || st === 'capturing';
    if (text) {
      text.textContent = _videoRefCountdown > 0
        ? 'Step out of the picture — capturing in ' + _videoRefCountdown + '…'
        : (videoRefText()[st] || '');
    }
    if (capture) {
      capture.disabled = busy;
      capture.textContent = (st === 'none' || busy) ? tr('ui.capture_empty_room', 'Capture empty room') : tr('js.capture_again', 'Capture again');
    }
    if (forget) forget.classList.toggle('hidden', st === 'none' || busy);
  }
  positionVideoBackgroundPopover();
}

function stopVideoReferenceCountdown() {
  if (_videoRefTimer) clearInterval(_videoRefTimer);
  _videoRefTimer = null;
  _videoRefCountdown = 0;
}

function startVideoReferenceCapture() {
  if (typeof VideoEffects === 'undefined' || _videoRefTimer) return;
  if (VideoEffects.referenceState() === 'capturing') return;
  var run = ++_videoRefRun;
  // The popover would sit on top of the picture the user is about to leave.
  closeVideoBackgroundPopover();
  // Started by a click, so this is the moment a suspended context may resume —
  // the beeps come later, from a timer, where iOS would refuse it.
  try { if (_audioCtx.state === 'suspended') _audioCtx.resume(); } catch (e) { /* ignore */ }

  var beep = function() {
    if (_videoRefCountdown > 0 && _videoRefCountdown <= VIDEO_REF_BEEP_FROM) {
      try { playCountdownBeep(_videoRefCountdown === 1); } catch (e) { /* ignore */ }
    }
  };
  var capture = function() {
    stopVideoReferenceCountdown();
    showVideoRefGuide('capturing');
    renderVideoBackgroundReference();
    VideoEffects.captureReference().then(function(res) {
      if (run !== _videoRefRun) return;   // cancelled, or a newer capture
      renderVideoBackgroundReference();
      if (res.ok) {
        showVideoRefGuide('done');
        flashVideoRefGuide();
      } else if (res.reason === 'off') {
        hideVideoRefGuide();
      } else {
        showVideoRefGuide('failed', res.reason === 'present' ? 'present' : 'failed');
        try { playBlip(false); } catch (e) { /* ignore */ }
      }
    });
  };

  _videoRefCountdown = VIDEO_REF_COUNTDOWN_S;
  if (_videoRefCountdown <= 0) { capture(); return; }
  showVideoRefGuide('leave');
  renderVideoBackgroundReference();
  beep();
  _videoRefTimer = setInterval(function() {
    _videoRefCountdown--;
    if (_videoRefCountdown > 0) {
      renderVideoRefGuideCount();
      renderVideoBackgroundReference();
      beep();
      return;
    }
    capture();
  }, 1000);
}

function onVideoReferenceState(st) {
  // Losing the camera, or the setting, ends a capture that has nothing left
  // to capture — and the guide that was waiting on it.
  if (st === 'off' || st === 'inactive') {
    var phase = videoRefGuidePhase();
    if (_videoRefTimer || phase === 'leave' || phase === 'capturing') cancelVideoReferenceCapture();
  }
  // Said once, on the way from working to set aside — the popover is usually
  // closed by then, and the picture just got slightly worse for no visible
  // reason.
  if (st === 'stale' && _videoRefLastState === 'ready') {
    showCopyToast(tr('js.fixed_camera_the_room_changed_capture_it_aga', 'Fixed camera: the room changed — capture it again from the background menu'));
  }
  _videoRefLastState = st;
  renderVideoBackgroundReference();
}

function cancelVideoBackgroundLoad() {
  if (typeof VideoEffects === 'undefined') return;
  VideoEffects.cancelLoad();
}

function initVideoBackgroundUI() {
  if (typeof VideoEffects === 'undefined') return;

  _videoBgPickers = [];
  ['video-bg-picker', 'settings-bg-picker'].forEach(function(id) {
    var host = document.getElementById(id);
    if (!host) return;
    var picker = VideoEffects.renderPicker(host, {
      // Adding a scene of your own (a 360° photo, a 3D model) belongs in
      // Settings; the room's popover only picks among them.
      addScene: id === 'settings-bg-picker',
      onPick: function(mode) {
        // Choosing is the whole point of the popover, so get it out of the way
        // of the preview the choice was made for. onPick only fires on an
        // actual selection — the "+" chip opens a file dialog first and only
        // reaches here once an image has been picked.
        closeVideoBackgroundPopover();
        applyVideoBackground(mode);
      },
      onError: function(msg) { showCopyToast(msg); }
    });
    if (picker) _videoBgPickers.push(picker);
  });

  // The chosen scene on its own, drawn here with no camera behind it. It redraws
  // whenever the mode is written (VideoEffects.writeMode tells it), and only
  // while it is on screen.
  if (keyedApi('renderScenePreview')) {
    _videoBgPreview = VideoEffects.renderScenePreview(document.getElementById('settings-bg-preview'), {
      // A scene picked in the full window: applied like one from the picker.
      onPick: function(mode) { applyVideoBackground(mode); },
      // What the cost line says about the call in progress: this window owns
      // the bandwidth samples (_collectBandwidthSample, every few seconds).
      live: function() {
        if (!inRoom || !localVideoStream || !_bandwidthCurrent) return null;
        return { sendingBps: _bandwidthCurrent.out.camera };
      }
    });
  }

  // Scene light (Settings → Video, under the preview). The control stores it;
  // the camera pipeline reads it on every redraw (VideoEffects.sceneLight()),
  // so nothing here applies it, and a change in the preferences window arrives
  // through the `storage` event video-effects.js listens to itself.
  if (keyedApi('renderSceneLight')) {
    VideoEffects.renderSceneLight(document.getElementById('settings-scene-light'), { id: 'select-scene-light' });
    // Same preference, picked without leaving the room. Every view re-syncs
    // from writeSceneLight(), so the two selects never disagree.
    VideoEffects.renderSceneLight(document.getElementById('video-bg-scene-light'),
      { id: 'select-scene-light-pop', compact: true });
  }

  // Blur strength (Settings → Video, under the picker). Unlike the mode, this
  // never crosses the off↔on boundary, so it is a uniform change inside a pass
  // that is already running: no replaceTrack, no renegotiation, nothing
  // announced.
  _videoBgStrength = VideoEffects.renderStrength(
    document.getElementById('settings-blur-strength'));

  // The three detection controls beneath it. Same rule as the strength: each
  // one is uniforms or a timer inside a pipeline that is already running, so
  // changing any of them mid-call swaps no track and announces nothing.
  _videoBgSharpness = VideoEffects.renderSharpness(
    document.getElementById('settings-edge-sharpness'));
  _videoBgQuality = VideoEffects.renderQuality(
    document.getElementById('settings-detection-quality'));
  // Settings → Advanced → Segmentation debug. Applied to the running camera by
  // video-effects.js itself.
  if (keyedApi('renderDebugOptions')) {
    VideoEffects.renderDebugOptions(document.getElementById('seg-debug-body'));
  }
  _videoBgLight = VideoEffects.renderLightAdapt(
    document.getElementById('settings-light-adapt'),
    { id: 'btn-light-adapt', label: tr('ui.adapt_to_low_light', 'Adapt to low light'),
      title: 'Brighten the detector\'s copy of the picture in a dim room' });
  // Full HD: desktop only, so the row stays hidden everywhere else. A change
  // is a new capture (onFullHDChanged), not a uniform.
  if (!IS_MOBILE_DEVICE && keyedApi('renderFullHD')) {
    _videoFullHD = VideoEffects.renderFullHD(
      document.getElementById('settings-fullhd'),
      { id: 'btn-fullhd', label: tr('ui.full_hd_video', 'Full HD video'),
        title: 'Capture, draw and send your camera at 1080p' });
    var fhdCard = document.getElementById('settings-fullhd-card');
    if (fhdCard) fhdCard.classList.remove('hidden');
    VideoEffects.onFullHDChange(onFullHDChanged);
  }
  // Avatar camera: wherever a face can be tracked here.
  if (typeof FaceAvatar !== 'undefined' && FaceAvatar.isSupported()) {
    _avatarToggle = FaceAvatar.renderModeToggle(
      document.getElementById('settings-avatar'),
      { id: 'btn-avatar-mode', label: tr('ui.avatar_camera', 'Avatar camera'),
        title: 'Send a cartoon head that follows your face instead of your picture' });
    FaceAvatar.renderStyleToggle(
      document.getElementById('settings-avatar-style'),
      { id: 'btn-avatar-style', label: tr('ui.avatars_3d', '3D avatars') });
    FaceAvatar.renderHandsToggle(
      document.getElementById('settings-avatar-hands'),
      { id: 'btn-avatar-hands', label: tr('ui.avatar_hands', 'Show my hands') });
    FaceAvatar.renderTongueToggle(
      document.getElementById('settings-avatar-tongue'),
      { id: 'btn-avatar-tongue', label: tr('ui.avatar_tongue', 'Show my tongue') });
    var avatarCard = document.getElementById('settings-avatar-card');
    if (avatarCard) avatarCard.classList.remove('hidden');
    FaceAvatar.onModeChange(onAvatarModeChanged);
  }
  _videoBgReference = VideoEffects.renderReference(
    document.getElementById('settings-bg-reference'),
    { id: 'btn-bg-reference', label: tr('ui.fixed_camera', 'Fixed camera'),
      title: tr('js.compare_the_cut_out_with_a_picture_of_the_em', 'Compare the cut-out with a picture of the empty room') });
  // "Let others draw my scene". Unlike the controls above it is not a uniform:
  // it decides which track each peer is sent, which only this file can do, so
  // the switch stores it (setSubjectOnly) and the hook below does the rest.
  if (keyedApi('renderSubjectOnly')) {
    _videoBgSubjectOnly = VideoEffects.renderSubjectOnly(
      document.getElementById('settings-subject-only'),
      { id: 'btn-subject-only', label: tr('ui.let_others_draw_my_scene', 'Let others draw my scene'),
        title: tr('js.with_an_animated_scene_the_people_you_call_d', 'With an animated scene, the people you call draw it on their own device') });
  }
  if (keyedApi('onSubjectOnlyChange')) VideoEffects.onSubjectOnlyChange(onSubjectOnlyChanged);
  // "Move the background with my phone": phones only, so the card stays hidden
  // everywhere else.
  if (IS_MOBILE_DEVICE && typeof DeviceTilt !== 'undefined' && DeviceTilt.supported() &&
      keyedApi('renderBackgroundTilt')) {
    _videoBgTilt = VideoEffects.renderBackgroundTilt(
      document.getElementById('settings-bg-tilt'),
      { id: 'btn-bg-tilt', label: tr('ui.move_the_background_with_my_phone', 'Move the background with my phone'),
        title: tr('js.the_background_moves_as_you_tilt_or_turn_the', 'The background moves as you tilt or turn the phone') });
    var tiltCard = document.getElementById('settings-bg-tilt-card');
    if (tiltCard) tiltCard.classList.remove('hidden');
    if (keyedApi('onBackgroundTiltChange')) VideoEffects.onBackgroundTiltChange(function() { syncBackgroundTilt(); });
  }
  // The published pipeline's keyed state (scene, look, why it is withheld)
  // changed: that is a new offer. The settings preview never has one.
  if (keyedApi('onKeyedState')) {
    VideoEffects.onKeyedState(function(stream) {
      if (stream && stream === localVideoStream) refreshKeyedSend();
    });
  }
  // The local pipeline is struggling: drawing other people's scenes is the
  // first thing to give up, before its own segmentation rate.
  if (keyedApi('onPressure')) VideoEffects.onPressure(shedKeyedReceiverForPressure);
  // The diagnostic's split view came or went: the self tile follows.
  if (keyedApi('onSelfViewChange')) VideoEffects.onSelfViewChange(function() { updateVideoStage(); });

  var captureBtn = document.getElementById('btn-video-bg-capture');
  if (captureBtn) {
    captureBtn.addEventListener('click', function(ev) {
      ev.stopPropagation();
      startVideoReferenceCapture();
    });
  }
  var forgetBtn = document.getElementById('btn-video-bg-forget');
  if (forgetBtn) {
    forgetBtn.addEventListener('click', function(ev) {
      ev.stopPropagation();
      VideoEffects.clearReference();
    });
  }
  var guide = document.getElementById('video-ref-guide');
  if (guide) {
    guide.addEventListener('click', function(ev) { ev.stopPropagation(); });
    guide.addEventListener('animationend', function(ev) {
      if (ev.animationName === 'video-ref-flash') guide.classList.remove('flash');
    });
  }
  var refRetry = document.getElementById('btn-video-ref-retry');
  if (refRetry) refRetry.addEventListener('click', function() { startVideoReferenceCapture(); });
  var refOk = document.getElementById('btn-video-ref-ok');
  if (refOk) refOk.addEventListener('click', hideVideoRefGuide);
  var refCancel = document.getElementById('btn-video-ref-cancel');
  if (refCancel) refCancel.addEventListener('click', cancelVideoReferenceCapture);
  VideoEffects.onReferenceState(onVideoReferenceState);

  var pop = document.getElementById('video-bg-popover');
  if (pop) pop.addEventListener('click', function(ev) { ev.stopPropagation(); });
  document.addEventListener('click', closeVideoBackgroundPopover);
  document.addEventListener('keydown', function(ev) {
    if (ev.key !== 'Escape') return;
    var phase = videoRefGuidePhase();
    if (phase && phase !== 'capturing') cancelVideoReferenceCapture();
    closeVideoBackgroundPopover();
  });
  // An anchored popover has to follow its anchor, and the self-view badge moves
  // with the layout.
  window.addEventListener('resize', positionVideoBackgroundPopover);
  window.addEventListener('scroll', positionVideoBackgroundPopover, true);

  var cancelBtn = document.getElementById('btn-video-bg-cancel');
  if (cancelBtn) {
    cancelBtn.addEventListener('click', function(ev) {
      ev.stopPropagation();
      cancelVideoBackgroundLoad();
    });
  }

  VideoEffects.onLoadProgress(function(e) {
    var done = e.phase === 'ready' || e.phase === 'cancelled' || e.phase === 'failed';
    _videoBgLoad = done ? null : e;
    renderVideoBackgroundProgress();
  });

  // A device that cannot sustain the effect gets dropped back to a plain
  // camera rather than a slideshow. VideoEffects has already stepped the
  // segmentation rate down as far as it goes by the time this fires.
  VideoEffects.onOverload(function(why) {
    devLog('[Video] Background effect disabled: ' + why, 'warn');
    showCopyToast(tr('js.background_effect_turned_off_this_device_can', 'Background effect turned off — this device can\'t keep up'));
    applyVideoBackground('off');
  });

  syncVideoBackgroundControls();
}

// --- Background effect: switching it live -------------------------------------
//
// Same rules as flipCamera() above, for the same reasons: acquire before you
// swap, keep the working stream on any failure, and say NOTHING on the wire —
// changing your background is not a start and not a stop, and re-announcing
// would make every peer tear the tile down and rebuild it.
//
// The one thing worth spelling out is what does *not* happen here. Once the
// camera is wrapped, the published track is the canvas, and the canvas does not
// change when the background does. So blur → image → other image is a texture
// swap inside the shader: no replaceTrack, no renegotiation, no tile flicker.
// Only crossing the off↔on boundary swaps a track.

var _videoBackgroundInFlight = false;

async function applyVideoBackground(mode) {
  if (typeof VideoEffects === 'undefined') return;
  mode = VideoEffects.normalizeMode(mode);
  VideoEffects.writeMode(mode);
  syncVideoBackgroundControls();
  // An avatar camera has no picture to put a background behind; the choice is
  // saved for the next time the camera goes out as video.
  if (avatarSending()) return;

  // Not sharing. The preference is all that needs to change, unless the
  // settings preview happens to be running the pipeline — then keep it in step
  // so the chips show what they claim to.
  if (!localVideoActive || !localVideoStream) {
    if (_cameraPreviewStream) {
      if (_cameraPreviewStream._effectsProcessor && mode !== 'off') await VideoEffects.setMode(mode);
      else await startCameraPreview().catch(function() { /* the preview is not load-bearing */ });
    }
    return;
  }
  if (_videoBackgroundInFlight) return;
  _videoBackgroundInFlight = true;

  try {
    var wrapped = !!localVideoStream._effectsProcessor;

    // Already running: just repoint the shader.
    if (wrapped && mode !== 'off') {
      await VideoEffects.setMode(mode);
      return;
    }

    // Turning it off: publish the camera again, then tear the pipeline down.
    if (wrapped && mode === 'off') {
      var raw = localVideoStream._effectsOriginal;
      var rawTrack = raw && raw.getVideoTracks()[0];
      if (!rawTrack) return;
      var processed = localVideoStream;
      localVideoStream = raw;
      // Every sender moves to the camera — a peer on the keyed track included,
      // since there is no offer without the pipeline — and one a failed swap
      // left on the keyed track is closed, all BEFORE stop() ends that track.
      await swapLocalVideoTrack(rawTrack);
      processed._effectsOriginal = null;   // the camera lives on in localVideoStream
      VideoEffects.stop(processed);
      try { processed.getTracks().forEach(function(t) { t.stop(); }); } catch (e) { /* ignore */ }
      updateVideoModeUI();
      updatePeerList();
      return;
    }

    // Turning it on over a live camera.
    if (!wrapped && mode !== 'off') {
      if (!videoEffectsAvailable()) { showCopyToast(tr('js.background_effects_are_not_available_here', 'Background effects are not available here')); return; }
      var source = localVideoStream;
      var next;
      try {
        next = await VideoEffects.wrap(source, mode);
      } catch (e) {
        // Keep the plain camera wired up, exactly as flipCamera does on failure.
        VideoEffects.writeMode('off');
        syncVideoBackgroundControls();
        if (VideoEffects.isAbort(e)) {
          // The user pressed Cancel. That is an answer, not an error.
          devLog('[Video] Background effect download cancelled', 'info');
          return;
        }
        devLog('[Video] Background effect failed: ' + (e && e.message ? e.message : String(e)), 'warn');
        showCopyToast(tr('js.background_effect_unavailable_on_this_device', 'Background effect unavailable on this device'));
        return;
      }
      var nextTrack = next.getVideoTracks()[0];
      if (!nextTrack) { VideoEffects.stop(next); return; }
      if (_localCameraSuspended) { try { nextTrack.enabled = false; } catch (e) { /* ignore */ } }
      localVideoStream = next;
      await swapLocalVideoTrack(nextTrack);
      updateVideoModeUI();
      updatePeerList();
    }
  } finally {
    _videoBackgroundInFlight = false;
    syncVideoBackgroundControls();
  }
}

// Point every live sender — mesh and relay alike — at a new local video track,
// then re-tune. A replaced track carries none of the old one's encoder
// parameters, which is why the tuning pass is not optional.
//
// Per sender, evaluated after the caller has updated localVideoStream: a mesh
// peer that is ready for the keyed picture keeps it (keyedFor), everyone else —
// and the relay, always — gets `track`. Every sender is still replaced, so
// with the keyed camera off this is exactly the swap it always was. It runs on
// the one sender queue, so it can never interleave with a keyed reconcile.
function swapLocalVideoTrack(track) {
  return queueVideoSenderMutation(function() { return swapLocalVideoTrackNow(track); });
}

async function swapLocalVideoTrackNow(track) {
  var offer = currentOffer();
  var keyed = offer ? localKeyedTrack() : null;
  var failed = [];
  var swaps = localVideoSenderTargets().map(function(t) {
    var next = track;
    if (keyed && t.peerId && t.sender === meshVideoSender(t.peerId) && keyedFor(t.peerId, offer)) next = keyed;
    return Promise.resolve().then(function() { return t.sender.replaceTrack(next); }).catch(function(e) {
      devLog('[Video] replaceTrack failed on background change: ' +
             (e && e.message ? e.message : String(e)), 'warn');
      failed.push(t);
    });
  });
  await Promise.all(swaps);
  // A sender a failed swap left on the keyed track would be stranded on a track
  // that is about to end (the caller is usually on its way to stopping the
  // pipeline): close that call rather than freeze that peer's picture.
  failed.forEach(function(t) {
    if (t.peerId && isKeyedVideoTrack(t.sender.track)) closeOutgoingCameraCall(t.peerId);
  });
  connections.forEach(function(conn) {
    videoPeerConnections(conn).forEach(function(pc) { tuneVideoSenders(pc, 'video'); });
  });
  if (_sfuPublishSessions.video && _sfuPublishSessions.video.pc) {
    tuneVideoSenders(_sfuPublishSessions.video.pc, 'video');
  }
  // Our keyed relay track is never one of the targets above (it carries the
  // keyed picture whatever the background): it only follows a new keyed track.
  if (_keyedSfu) {
    var kt = localKeyedTrack();
    if (kt && _keyedSfu.track !== kt) moveKeyedSfuTrack(kt);
  }
  applyKeyedDemand();
}

// Release a camera or screen stream completely. The unwrap matters for the same
// reason stopMicStreamFully()'s does: with a background effect on, the stream
// being stopped is a *canvas capture*, and stopping its track leaves the real
// camera running with the indicator light on and the render loop spinning.
function stopStreamTracks(stream) {
  if (!stream) return;
  var raw = stream._effectsOriginal;
  if (stream._effectsProcessor && typeof VideoEffects !== 'undefined') {
    // stop() ends the keyed track with the pipeline. Camera stop closes its
    // calls first, so this finds nothing — but a sender still on that track
    // would freeze on it, and there is no time here to swap it: close it.
    closeCameraCallsOnKeyedTrack();
    try { VideoEffects.stop(stream); } catch (e) { /* ignore */ }
  }
  if (raw) {
    try { raw.getTracks().forEach(function(t) { t.stop(); }); } catch (e) { /* ignore */ }
  }
  try { stream.getTracks().forEach(function(t) { t.stop(); }); } catch (e) { /* ignore */ }
  stream._effectsOriginal = null;
  stream._effectsProcessor = null;
}

// Backgrounding the app should stop burning battery on an encode nobody can
// see. `enabled = false` — not `track.stop()` — is the right lever: it needs no
// renegotiation, is instantly reversible, and leaves `conn.videoActive` alone,
// so nobody's tile disappears and no `video-stop` goes on the wire. It is the
// same mechanism PTT already uses to gate the microphone.
var _localCameraSuspended = false;

function setLocalCameraSuspended(suspended) {
  suspended = !!suspended;
  if (suspended === _localCameraSuspended) return;
  _localCameraSuspended = suspended;
  if (!localVideoStream) return;
  // With an effect on, the tracks on localVideoStream belong to a canvas.
  // Disabling only those would leave the real camera capturing and the render
  // loop spinning — exactly the battery drain this function exists to avoid.
  if (localVideoStream._effectsProcessor && typeof VideoEffects !== 'undefined') {
    try { VideoEffects.setPaused(suspended); } catch (e) { /* ignore */ }
  }
  var raw = rawCameraStream(localVideoStream);
  [raw, localVideoStream].forEach(function(s) {
    if (!s) return;
    try {
      s.getVideoTracks().forEach(function(t) { t.enabled = !suspended; });
    } catch (e) { /* track already ended */ }
  });
  // The keyed picture is a third output of the same pipeline, and the peers on
  // it must go dark with everyone else rather than keep a frozen frame.
  var keyed = localKeyedTrack();
  if (keyed) { try { keyed.enabled = !suspended; } catch (e) { /* ended */ } }
}

// Only worth offering where there is more than one camera to flip between, and
// only on a phone — a laptop's second camera is not a "flip".
async function cameraFlipAvailable() {
  if (!IS_MOBILE_DEVICE) return false;
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return false;
  try {
    var devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter(function(d) { return d.kind === 'videoinput'; }).length > 1;
  } catch (e) {
    return false;
  }
}

// --- Screen sharing (dev mode) -----------------------------------------------

async function startScreenShare() {
  if (localScreenActive) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    showCopyToast(tr('js.screen_sharing_not_supported', 'Screen sharing not supported'));
    return;
  }
  try {
    localScreenStream = await navigator.mediaDevices.getDisplayMedia({
      video: { cursor: 'always' },
      audio: false
    });
  } catch (e) {
    showCopyToast(tr('js.screen_share_cancelled', 'Screen share cancelled'));
    return;
  }
  localScreenActive = true;
  // Auto-activate hands-free when sharing screen
  if (!freeHandMode) setFreeHand(true);
  // Stop sharing when browser's native "Stop sharing" is clicked
  localScreenStream.getVideoTracks()[0].addEventListener('ended', function() {
    stopScreenShare();
  });
  await publishLocalTrack('screen', localScreenStream);
  updateVideoModeUI();
}

function stopScreenShare() {
  if (!localScreenActive && !localScreenStream) return;
  unpublishLocalTrack('screen'); // closes the outgoing mesh calls or the SFU session
  if (localScreenStream) {
    localScreenStream.getTracks().forEach(function(t) { t.stop(); });
    localScreenStream = null;
  }
  if (peer && inRoom) {
    var msg = { type: 'screen-stop', peerId: peer.id };
    if (isHost) {
      connections.forEach(function(c) { if (c.data) c.data.send(msg); });
    } else {
      var hc = connections.get(roomCode);
      if (hc && hc.data) hc.data.send(msg);
    }
  }
  localScreenActive = false;
  updateVideoModeUI();
}

// Decide topology once for this share action, publish accordingly, then
// announce it over the existing video-offer/screen-offer signaling (extended
// with an optional `topology`/`providerRef` so other peers know whether to
// expect an incoming MediaConnection (p2p) or to subscribe via the SFU.
async function publishLocalTrack(kind, stream) {
  var topology = decideVideoTopology(kind);
  _localVideoTopology[kind] = topology;
  devLog('[SFU] publish ' + kind + ' -> ' + topology.mode + ' (' + topology.reason + ')');

  var providerRef = null;
  if (topology.mode === 'sfu') {
    try {
      providerRef = await (kind === 'video' ? sfuPublishVideo(stream) : sfuPublishScreen(stream));
    } catch (e) {
      // SFU publish failed (not configured, network, etc) — fall back to the
      // always-available P2P mesh rather than leaving the room with no video
      // at all. Never silently escalate the OTHER direction (p2p -> sfu).
      devLog('[SFU] publish ' + kind + ' failed, falling back to P2P: ' + (e && e.message ? e.message : e), 'warn');
      noteSfuAvailability(false);
      topology = { mode: 'p2p', reason: VIDEO_TOPOLOGY_REASON.SFU_UNAVAILABLE };
      _localVideoTopology[kind] = topology;
    }
  }
  if (topology.mode === 'p2p') {
    connections.forEach(function(c, peerId) {
      if (kind === 'video') p2pPublishVideo(peerId, c, stream);
      else p2pPublishScreen(peerId, c, stream);
    });
  }

  announceLocalTrackTopology(kind, topology, providerRef);
}

// Stop publishing this kind over whichever topology is currently carrying it.
// Both branches matter: `stopVideoShare`/`stopScreenShare` and topology
// migration share this one teardown, so a migration cannot leave the losing
// path running (which is exactly what P2P -> SFU used to do).
function unpublishLocalTrack(kind) {
  var topology = _localVideoTopology[kind];
  _localVideoTopology[kind] = null;
  // Our keyed relay track goes with the camera's relay publish (or is not there).
  if (kind === 'video') unpublishKeyedSfu();
  if (topology && topology.mode === 'sfu') {
    if (kind === 'video') sfuUnpublishVideo(); else sfuUnpublishScreen();
    return;
  }
  connections.forEach(function(c, peerId) {
    if (kind === 'video') p2pUnpublishVideo(peerId, c);
    else p2pUnpublishScreen(peerId, c);
  });
}

// Re-run the topology decision for whatever this client is currently
// publishing, e.g. after the routing preference changes or the roster size
// changes. Only re-publishes when the decision actually changed (never tears
// down a perfectly good SFU or P2P session just because it was re-evaluated
// and reached the same answer). Never touches audio.
// An SFU publish is awaited while `_localVideoTopology[kind]` still holds the
// OLD mode, so a second reconcile landing mid-flight would see a stale "current"
// and publish the same track twice. One migration per kind at a time.
var _topologyReconcileInFlight = { video: false, screen: false };

function reconcileVideoTopology() {
  ['video', 'screen'].forEach(function(kind) {
    var active = kind === 'video' ? localVideoActive : localScreenActive;
    var stream = kind === 'video' ? localVideoStream : localScreenStream;
    if (!active || !stream) return;
    if (kind === 'video' && avatarSending()) return;
    if (_topologyReconcileInFlight[kind]) return;
    var next = decideVideoTopology(kind);
    var current = _localVideoTopology[kind];
    if (current && current.mode === next.mode) return; // same decision, nothing to do
    devLog('[SFU] reconcile ' + kind + ': ' + (current ? current.mode : '(none)') + ' -> ' + next.mode + ' (' + next.reason + ')');
    unpublishLocalTrack(kind);
    if (next.mode === 'p2p') {
      connections.forEach(function(c, peerId) {
        if (kind === 'video') p2pPublishVideo(peerId, c, stream);
        else p2pPublishScreen(peerId, c, stream);
      });
      _localVideoTopology[kind] = next;
      announceLocalTrackTopology(kind, next);
    } else {
      _topologyReconcileInFlight[kind] = true;
      (kind === 'video' ? sfuPublishVideo(stream) : sfuPublishScreen(stream)).then(function(providerRef) {
        _localVideoTopology[kind] = next;
        announceLocalTrackTopology(kind, next, providerRef);
      }).catch(function(e) {
        devLog('[SFU] reconcile ' + kind + ' publish failed, staying on P2P: ' + (e && e.message ? e.message : e), 'warn');
        noteSfuAvailability(false);
        connections.forEach(function(c, peerId) {
          if (kind === 'video') p2pPublishVideo(peerId, c, stream);
          else p2pPublishScreen(peerId, c, stream);
        });
        _localVideoTopology[kind] = { mode: 'p2p', reason: VIDEO_TOPOLOGY_REASON.SFU_UNAVAILABLE };
        announceLocalTrackTopology(kind, _localVideoTopology[kind]);
      }).then(function() {
        _topologyReconcileInFlight[kind] = false;
      });
    }
  });
}

// The roster is what makes the topology decision go stale: `decideVideoTopology`
// reads `connections.size + 1`, so a join or leave can change the answer for
// someone who is ALREADY sharing. Before this existed, only new joiners ever got
// the SFU and existing publishers stayed on the mesh for the life of the call.
//
// Debounced, because a burst of joins (or a join immediately followed by a drop)
// should settle before anything is torn down — migrating interrupts video
// briefly, so flapping on it is worse than reacting a second later. Memoized on
// the count so the many updatePeerList() calls that are about talking state or
// video icons cost nothing.
var ROSTER_RECONCILE_DEBOUNCE_MS = 1500;
var _lastReconciledParticipantCount = null;
var _rosterReconcileTimer = null;

function reconcileVideoTopologyForRoster() {
  if (!inRoom) return;
  var count = connections.size + 1;
  if (count === _lastReconciledParticipantCount) return;
  _lastReconciledParticipantCount = count;
  if (_rosterReconcileTimer) clearTimeout(_rosterReconcileTimer);
  _rosterReconcileTimer = setTimeout(function() {
    _rosterReconcileTimer = null;
    if (!inRoom) return;
    reconcileVideoTopology();
  }, ROSTER_RECONCILE_DEBOUNCE_MS);
}

function resetRosterReconcileState() {
  if (_rosterReconcileTimer) clearTimeout(_rosterReconcileTimer);
  _rosterReconcileTimer = null;
  _lastReconciledParticipantCount = null;
  _topologyReconcileInFlight.video = false;
  _topologyReconcileInFlight.screen = false;
}

function announceLocalTrackTopology(kind, topology, providerRef) {
  if (!peer || !inRoom) return;
  var msg = {
    type: kind === 'video' ? 'video-offer' : 'screen-offer',
    peerId: peer.id,
    topology: topology.mode,
    providerRef: providerRef || undefined
  };
  if (isHost) {
    connections.forEach(function(c) { if (c.data) c.data.send(msg); });
  } else {
    var hc = connections.get(roomCode);
    if (hc && hc.data) hc.data.send(msg);
  }
  // Every publish path ends here, AFTER it has set _localVideoTopology — the
  // one moment the keyed offer can tell mesh from relay.
  if (kind === 'video') refreshKeyedSend();
}

// Per-peer full-mesh publish — unchanged behavior, extracted verbatim from the
// original startVideoShare()/startScreenShare() loops so P2P has zero
// regression from this refactor. A new call always starts on `stream` (the
// composite): only reconcileKeyedSenders() ever moves one to the keyed track,
// and only once that receiver has acked this very call.
function p2pPublishVideo(peerId, c, stream) {
  if (!peer || peerId === peer.id) return;
  if (avatarSending()) return; // an avatar camera publishes no video, to anybody
  var videoCall = peer.call(peerId, stream, videoCallOptions('video'));
  if (!videoCall) return;
  tuneVideoCall(videoCall, 'camera');
  videoCall.on('stream', function(remote) {
    // Only use this stream if we don't already have one from an incoming call
    var existing = connections.get(peerId);
    if (!existing || !existing.remoteVideoStream || !existing.remoteVideoStream.active) {
      attachRemoteVideo(peerId, remote);
    }
  });
  videoCall.on('close', function() {
    // Only clean up outgoing ref; remote status is driven by video-stop messages.
    // Re-read the entry: the host copy-replaces it on every message it
    // receives, so the `c` captured here goes stale within seconds, and a
    // closed call left on the live entry would look like one still sending.
    var live = connections.get(peerId);
    if (live && live.videoMediaOut === videoCall) live.videoMediaOut = null;
    if (c.videoMediaOut === videoCall) c.videoMediaOut = null;
    if (_keyedDemand > 0) scheduleKeyedReconcile();
  });
  c.videoMediaOut = videoCall;
}

function p2pPublishScreen(peerId, c, stream) {
  if (!peer || peerId === peer.id) return;
  var screenCall = peer.call(peerId, stream, videoCallOptions('screen'));
  if (!screenCall) return;
  tuneVideoCall(screenCall, 'screen');
  screenCall.on('stream', function(remote) {
    var existing = connections.get(peerId);
    if (!existing || !existing.remoteScreenStream || !existing.remoteScreenStream.active) {
      attachRemoteScreen(peerId, remote);
    }
  });
  screenCall.on('close', function() {
    if (c.screenMediaOut === screenCall) c.screenMediaOut = null;
  });
  c.screenMediaOut = screenCall;
}

// The inverse of p2pPublishVideo/p2pPublishScreen: stop sending this kind to one
// peer over the mesh. Needed by topology migration — reconciling P2P -> SFU used
// to leave these MediaConnections running, so the publisher uploaded N direct
// streams *and* one to Cloudflare, which is strictly worse than not migrating.
function p2pUnpublishVideo(peerId, c) {
  if (!c || !c.videoMediaOut) return;
  try { c.videoMediaOut.close(); } catch (_) {}
  c.videoMediaOut = null;
}

function p2pUnpublishScreen(peerId, c) {
  if (!c || !c.screenMediaOut) return;
  try { c.screenMediaOut.close(); } catch (_) {}
  c.screenMediaOut = null;
}

// --- Keyed camera: the people you call draw your scene ------------------------
//
// With an animated scene picked and "Let others draw my scene" on, a mesh peer
// that can do it is sent a picture of you over flat key green, and draws the
// same scene behind you on its own device: far fewer bits for the same picture
// (see docs/video-effects.md). The pixels, on both ends, are video-effects.js's.
// This is the part only this file can do — which peer is sent which track, and
// the handshake that decides it. It never applies to the relay, to a screen,
// or to blur or your own image: those always send the plain composite.
//
// The rules, each pinned by a test (unit-video-keyed-wiring.spec.js):
//
//   * Nobody is ever shown a keyed frame raw. A call moves to the keyed track
//     only after its receiver has acked THAT call (the MediaConnection's
//     connectionId, which PeerJS gives both ends), THAT offer epoch and THAT
//     scene, and every new call starts on the composite. A receiver lets go of
//     its cut-out only on positive evidence that the frames stopped being keyed.
//   * It is level-triggered. The offer is recomputed from live state on every
//     roster tick, acks are repeated every 10 s and forgotten after 25 s, and
//     hello carries the offer to every new host — so a message dropped in a
//     migration heals instead of leaving the room stuck.
//   * With the setting off nothing changes for anyone: no keyed track is
//     allocated, no sender is touched, nothing extra goes on the wire.

var KEYED_ACK_TTL_MS = 25000;        // a sender forgets an ack this old…
var KEYED_ACK_REFRESH_MS = 10000;    // …so a ready receiver repeats it this often
var KEYED_OFFER_MIN_GAP_MS = 1000;   // between two non-null offers we send
var KEYED_OFFER_RATE_PER_S = 2;      // what a host relays per source (null exempt)
var KEYED_SEND_TICK_MS = 5000;       // re-check acks for expiry while any exist
var KEYED_SFU_CALL = 'sfu';          // the `call` an ack names when the camera comes through the relay
var KEYED_SFU_LINGER_MS = 15000;     // our keyed relay track outlives the last receiver that wanted it
var KEYED_SFU_RETRY_MS = 30000;      // after a keyed relay publish or pull that failed
var KEYED_SFU_PULL_TIMEOUT_MS = 10000; // a relay pull with no frame by then has failed

var _keyedEpoch = 0;          // bumped when the offer appears or the keyed track changes
var _keyedEpochTrack = null;  // the keyed track the current epoch was issued for
var _keyedEpochTilt = false;  // whether the current epoch's frames carry the tilt strip
var _keyedOfferLive = false;  // whether the last computed offer was non-null
var _keyedSentOffer = null;   // the offer this client last put on the wire
var _keyedSentAt = 0;         // …and when, if it was non-null
var _keyedSendTimer = null;   // a throttled offer waiting for its slot
var _keyedSendQueued = false; // an offer waiting behind the sender queue
var _keyedSendTick = null;    // ack expiry, while there is anything to expire
var _keyedAcks = new Map();   // receiver peerId -> { ok, call, epoch, scene, at }
var _keyedDemand = 0;         // senders on the keyed track, as last told to VideoEffects
var _keyedDemandStream = null;
var _keyedOfferRate = new Map(); // host only: source peerId -> recent offer times
var _keyedSfu = null;           // our keyed relay track: { pc, ref, track }
var _keyedSfuPending = null;    // …its publish, while in flight
var _keyedSfuSeq = 0;           // bumped by every unpublish, so a late publish lands nowhere
var _keyedSfuWantedAt = 0;      // the last time a relay receiver had a live ok:true for it
var _keyedSfuRetryAt = 0;       // no new publish before this, after one failed
var _keyedSfuSwitches = new Map(); // receiver: sender peerId -> the relay pull in flight
var _keyedSfuPullHold = new Map(); // receiver: sender peerId -> no keyed pull before this

function keyedApi(name) {
  return typeof VideoEffects !== 'undefined' && !!VideoEffects &&
    typeof VideoEffects[name] === 'function';
}

// What this device can do for others, advertised in hello and peer-list. A
// capability, never a preference: receiving costs nothing until somebody keys,
// so it does not depend on this user's own setting — which phones, the devices
// that most need the saving, cannot even reach.
function localCaps() {
  if (IS_TINY_EMBED || !KEYED_VIDEO_CAP || !keyedApi('canKeyIn')) return [];
  try { return VideoEffects.canKeyIn() ? [KEYED_VIDEO_CAP, KEYED_TILT_CAP, KEYED_SFU_CAP] : []; } catch (e) { return []; }
}

// Wire input. At most 16 short strings, or null when it is not a list at all —
// which a peer-list reader takes as "not said" rather than "none".
function sanitizeCaps(raw) {
  if (!Array.isArray(raw)) return null;
  var out = [];
  for (var i = 0; i < raw.length && out.length < 16; i++) {
    var s = raw[i];
    if (typeof s === 'string' && s.length > 0 && s.length <= 32 && out.indexOf(s) === -1) out.push(s);
  }
  return out;
}

function peerSupports(peerId, cap) {
  if (!cap || !peerId) return false;
  var c = connections.get(peerId);
  return !!(c && Array.isArray(c.caps) && c.caps.indexOf(cap) !== -1);
}

// Between two peers neither of which is the host, every keyed message goes
// through the host — and an older one drops them, so it could relay neither an
// offer nor the "stop" a receiver may need to say. Fail closed.
function keyedRelayCapable(peerId) {
  return isHost || peerId === roomCode || peerSupports(roomCode, KEYED_VIDEO_CAP);
}

// The same question when the camera goes through the SFU: the offer then names
// the sender's keyed relay track, and a host without KEYED_SFU_CAP sanitises
// that reference away — the receiver could never subscribe to it. Fail closed.
function keyedSfuRelayCapable(peerId) {
  return isHost || peerId === roomCode || peerSupports(roomCode, KEYED_SFU_CAP);
}

// A peer we could key through the relay: it can cut out, it can pull a second
// relay track, and every message between us survives the host.
function peerKeyableOverRelay(peerId) {
  return peerSupports(peerId, KEYED_VIDEO_CAP) && peerSupports(peerId, KEYED_SFU_CAP) &&
    keyedRelayCapable(peerId) && keyedSfuRelayCapable(peerId);
}

// Whether OUR camera currently goes through the SFU.
function localVideoViaRelay() {
  var t = _localVideoTopology.video;
  return !!(t && t.mode === 'sfu');
}

// Whether a sender's camera reaches us through the SFU.
function remoteVideoViaRelay(conn) {
  return !!(conn && conn.videoTopology && conn.videoTopology.mode === 'sfu');
}

function keyedClamp(v, lo, hi, fallback) {
  v = Number(v);
  if (!isFinite(v)) return fallback;
  v = v < lo ? lo : v > hi ? hi : v;
  return Math.round(v * 1000) / 1000;
}

function keyedSceneId(raw) {
  if (raw == null || typeof VideoScenes === 'undefined' || typeof VideoScenes.resolveId !== 'function') return null;
  try { return VideoScenes.resolveId(String(raw).slice(0, 64)) || null; } catch (e) { return null; }
}

// An offer as it may cross the wire. Sanitised by the host AND by every
// receiver, because the host may be older, newer or hostile. A scene this build
// does not know reads as no scene (the offer stands; nothing is keyed for it),
// and the look is rebuilt field by field, each number clamped to its range.
function sanitizeKeyedOffer(raw) {
  if (!raw || typeof raw !== 'object') return null;
  var epoch = raw.epoch;
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) return null;
  var look = (raw.look && typeof raw.look === 'object') ? raw.look : {};
  var tint = (Array.isArray(look.tint) && look.tint.length === 3) ? look.tint : [1, 1, 1];
  var size = null;
  if (Array.isArray(raw.size) && raw.size.length === 2) {
    var w = Math.round(Number(raw.size[0])), h = Math.round(Number(raw.size[1]));
    if (isFinite(w) && isFinite(h)) {
      size = [Math.min(4096, Math.max(16, w)), Math.min(4096, Math.max(16, h))];
    }
  }
  var out = {
    epoch: epoch,
    scene: keyedSceneId(raw.scene),
    look: {
      tint: [keyedClamp(tint[0], 0.5, 2, 1), keyedClamp(tint[1], 0.5, 2, 1), keyedClamp(tint[2], 0.5, 2, 1)],
      exposure: keyedClamp(look.exposure, 0.1, 2, 1),
      dirX: keyedClamp(look.dirX, -1, 1, 0.35),
      dirY: keyedClamp(look.dirY, -1, 1, 0.5),
      hard: keyedClamp(look.hard, 0, 1, 0.45),
      side: Number(look.side) < 0 ? -1 : 1
    },
    edgeE: keyedClamp(raw.edgeE, -1, 0, 0),
    size: size,
    tilt: raw.tilt === true
  };
  // Through the relay only: which relay track carries the keyed picture. Absent
  // (never null) otherwise, so a mesh offer is exactly what it always was.
  var ref = sanitizeKeyedRef(raw.ref);
  if (ref) out.ref = ref;
  return out;
}

// An opaque SFU track reference ({sessionId, trackName}), as it may cross the
// wire inside an offer. Two short strings, or nothing.
function sanitizeKeyedRef(raw) {
  if (!raw || typeof raw !== 'object') return null;
  var ok = function(v) { return typeof v === 'string' && v.length > 0 && v.length <= 128; };
  if (!ok(raw.sessionId) || !ok(raw.trackName)) return null;
  return { sessionId: raw.sessionId, trackName: raw.trackName };
}

function sameSfuRef(a, b) {
  if (!a || !b) return !a && !b;
  return a.sessionId === b.sessionId && a.trackName === b.trackName;
}

// `ok` is true only when it is literally true: a truthy string is a no.
function sanitizeKeyedAck(msg) {
  return {
    ok: msg.ok === true,
    call: (typeof msg.call === 'string' && msg.call.length > 0 && msg.call.length <= 64) ? msg.call : null,
    epoch: (typeof msg.epoch === 'number' && Number.isSafeInteger(msg.epoch)) ? msg.epoch : null,
    scene: keyedSceneId(msg.scene),
    at: Date.now()
  };
}

// Sanitised offers are built in a fixed key order, so this is a deep compare.
function sameKeyedOffer(a, b) {
  if (!a || !b) return !a && !b;
  return JSON.stringify(a) === JSON.stringify(b);
}

// --- Keyed camera: sending -----------------------------------------------------

function keyedSubjectOnlyOn() {
  if (!keyedApi('readSubjectOnly')) return false;
  try { return !!VideoEffects.readSubjectOnly(); } catch (e) { return false; }
}

// The published pipeline's keyed track, WITHOUT creating it: keyedState() is
// null until the keyed output exists, and keyedTrack() would allocate one.
function localKeyedTrack() {
  var s = localVideoStream;
  if (!s || !s._effectsProcessor || !keyedApi('keyedState') || !keyedApi('keyedTrack')) return null;
  try { return VideoEffects.keyedState(s) ? (VideoEffects.keyedTrack(s) || null) : null; } catch (e) { return null; }
}

function isKeyedVideoTrack(track) {
  if (!track || !keyedApi('isKeyedTrack')) return false;
  try { return !!VideoEffects.isKeyedTrack(track); } catch (e) { return false; }
}

function anyPeerSupportsKeyed() {
  if (!KEYED_VIDEO_CAP) return false;
  var self = peer && peer.id;
  var found = false;
  connections.forEach(function(c, id) {
    if (!found && id !== self && peerSupports(id, KEYED_VIDEO_CAP)) found = true;
  });
  return found;
}

function anyPeerKeyableOverRelay() {
  if (!KEYED_VIDEO_CAP) return false;
  var self = peer && peer.id;
  var found = false;
  connections.forEach(function(c, id) {
    if (!found && id !== self && peerKeyableOverRelay(id)) found = true;
  });
  return found;
}

// The live offer: what this client would key right now. Computed from live
// state every time and never cached — a cached one is how a stale offer
// outlives a move to the relay. Non-null only while ALL of these hold: the
// setting is on, the camera is shared through a running pipeline, it goes over
// the mesh, and somebody here can receive it. The keyed track is asked for only
// once everything else holds, because asking creates it.
// Whether the keyed frames may carry the tilt strip: the phone's sensor is
// flowing and every peer that could be keyed reads it. One that cannot (an
// older build) takes the strip away from everybody — the keyed track is one
// picture for all of them.
function keyedTiltOk() {
  if (!KEYED_TILT_CAP || !backgroundTiltFlowing()) return false;
  var self = peer && peer.id, ok = true;
  connections.forEach(function(c, id) {
    if (id !== self && peerSupports(id, KEYED_VIDEO_CAP) && !peerSupports(id, KEYED_TILT_CAP)) ok = false;
  });
  return ok;
}

function currentOffer() {
  var s = localVideoStream;
  var t = _localVideoTopology.video;
  var relay = !!(t && t.mode === 'sfu');
  var track = null, state = null;
  if (keyedSubjectOnlyOn() && localVideoActive && s && s._effectsProcessor && t &&
      (relay ? anyPeerKeyableOverRelay() : t.mode === 'p2p' && anyPeerSupportsKeyed()) &&
      keyedApi('keyedTrack') && keyedApi('keyedState')) {
    try { track = VideoEffects.keyedTrack(s) || null; } catch (e) { track = null; }
    // Through the relay the keyed track is ONE picture for every receiver, and
    // its frames change format the moment the strip is switched — before any
    // of them could have the new offer. So no strip there.
    if (track && keyedApi('setKeyedTilt')) {
      try { VideoEffects.setKeyedTilt(s, !relay && keyedTiltOk()); } catch (e) { /* ignore */ }
    }
    if (track) { try { state = VideoEffects.keyedState(s) || null; } catch (e) { state = null; } }
  }
  if (!track || !state) { _keyedOfferLive = false; return null; }
  // Made while the app is backgrounded: it starts as dark as the rest.
  if (_localCameraSuspended && track.enabled) { try { track.enabled = false; } catch (e) { /* ended */ } }
  // A new epoch whenever the offer appears, or the keyed track is a different
  // one: an ack names its epoch, so nothing acked before can key this.
  // The strip is part of the frame format, so turning it on or off is a new
  // epoch too: nobody acked before it can be on the keyed track for it.
  var tilt = state.tilt === true;
  if (!_keyedOfferLive || track !== _keyedEpochTrack || tilt !== _keyedEpochTilt) {
    _keyedEpoch++;
    _keyedEpochTrack = track;
    _keyedEpochTilt = tilt;
  }
  _keyedOfferLive = true;
  return sanitizeKeyedOffer({
    epoch: _keyedEpoch, scene: state.scene, look: state.look, edgeE: state.edgeE, size: state.size,
    tilt: tilt,
    // Through the relay: the keyed track to pull, once it is published.
    ref: relay && _keyedSfu ? _keyedSfu.ref : null
  });
}

// A call that can still carry anything. PeerJS leaves `open` false on an
// outgoing call until the answer lands — no receiver can have acked it yet.
function keyedCallOpen(mc) {
  if (!mc || mc.closed || mc.open === false) return false;
  var pc = mc.peerConnection;
  if (!pc) return false;
  return pc.connectionState !== 'closed' && pc.signalingState !== 'closed';
}

// The video sender of the call carrying our camera to this peer — the latest
// call only: an orphan left by an earlier re-call is never moved to keyed.
function meshVideoSender(peerId) {
  var conn = connections.get(peerId);
  var mc = conn && conn.videoMediaOut;
  if (!keyedCallOpen(mc) || typeof mc.peerConnection.getSenders !== 'function') return null;
  var senders = mc.peerConnection.getSenders() || [];
  for (var i = 0; i < senders.length; i++) {
    if (senders[i] && senders[i].track && senders[i].track.kind === 'video') return senders[i];
  }
  return null;
}

// Whether this peer is sent the keyed picture now. Every clause is live state,
// and the ack has to name the call we are on NOW, the offer epoch NOW and (when
// the offer has a scene) the scene NOW: an ack for anything earlier, or one
// older than 25 s, keys nothing.
function keyedFor(peerId, offer) {
  if (offer === undefined) offer = currentOffer();
  if (!offer || !peer || !peerId || peerId === peer.id) return false;
  if (!peerSupports(peerId, KEYED_VIDEO_CAP) || !keyedRelayCapable(peerId)) return false;
  var conn = connections.get(peerId);
  var mc = conn && conn.videoMediaOut;
  if (!keyedCallOpen(mc) || !mc.connectionId) return false;
  var ack = _keyedAcks.get(peerId);
  if (!ack || !ack.ok || Date.now() - ack.at > KEYED_ACK_TTL_MS) return false;
  if (ack.call !== String(mc.connectionId) || ack.epoch !== offer.epoch) return false;
  return offer.scene === null || ack.scene === offer.scene;
}

// ONE queue for every change to what our video senders carry: the background
// swaps, a flip's swap and the keyed reconcile all run through it, so none can
// interleave with another and leave a peer on a track a step it raced with has
// just ended.
var _videoSenderQueue = Promise.resolve();

function queueVideoSenderMutation(job) {
  var run = _videoSenderQueue.then(job);
  _videoSenderQueue = run.then(function() {}, function(e) {
    devLog('[Video] sender update failed: ' + (e && e.message ? e.message : String(e)), 'warn');
  });
  return run;
}

// What this peer's sender should carry, or null to leave it alone. There are
// only two moves: onto the keyed track when keyedFor() says so, and back to the
// composite when it no longer does. A sender on anything else is never touched
// — which is why, with the setting off, not one replaceTrack happens.
function keyedSenderTarget(peerId, sender, offer) {
  if (!localVideoActive || !localVideoStream || !sender) return null;
  if (keyedFor(peerId, offer)) {
    var kt = localKeyedTrack();
    return (kt && sender.track !== kt) ? kt : null;
  }
  if (isKeyedVideoTrack(sender.track)) return localVideoStream.getVideoTracks()[0] || null;
  return null;
}

function keyedSendersOutOfStep(offer) {
  if (!localVideoActive || !localVideoStream) return false;
  var out = false;
  connections.forEach(function(conn, peerId) {
    if (!out && keyedSenderTarget(peerId, meshVideoSender(peerId), offer)) out = true;
  });
  return out;
}

// Coalesced, and never dropped: a request while one waits or runs only marks it
// dirty, and the one running loops until a whole pass changes nothing.
var KEYED_RECONCILE_MAX_PASSES = 6;
var _keyedReconcileDirty = false;
var _keyedReconcileQueued = false;
var _keyedReconcileRun = Promise.resolve();

function scheduleKeyedReconcile() {
  _keyedReconcileDirty = true;
  if (_keyedReconcileQueued) return _keyedReconcileRun;
  _keyedReconcileQueued = true;
  _keyedReconcileRun = queueVideoSenderMutation(async function() {
    var passes = 0;
    try {
      while (_keyedReconcileDirty) {
        _keyedReconcileDirty = false;
        if (++passes > KEYED_RECONCILE_MAX_PASSES) {
          // Something keeps changing under it: come back in a moment, not spin.
          setTimeout(scheduleKeyedReconcile, 1000);
          break;
        }
        if (await reconcileKeyedSendersOnce()) _keyedReconcileDirty = true;
      }
    } finally {
      _keyedReconcileQueued = false;
    }
    renderKeyedStatus();
  });
  return _keyedReconcileRun;
}

async function reconcileKeyedSendersOnce() {
  if (!localVideoActive || !localVideoStream) { applyKeyedDemand(); return false; }
  var offer = currentOffer();
  var kt = offer ? localKeyedTrack() : null;
  var plan = [];
  var onKeyed = 0, toKeyed = 0;
  connections.forEach(function(conn, peerId) {
    var s = meshVideoSender(peerId);
    if (!s) return;
    if (kt && s.track === kt) onKeyed++;
    if (!keyedSenderTarget(peerId, s, offer)) return;
    plan.push(peerId);
    if (keyedFor(peerId, offer)) toKeyed++;
  });
  if (!plan.length) { applyKeyedDemand(); return false; }
  // The keyed pass must already be drawing when a sender moves onto its track,
  // or that peer's first frame would be whatever the idle canvas last held.
  if (toKeyed) setKeyedDemandTo(onKeyed + toKeyed);
  var changed = false;
  for (var i = 0; i < plan.length; i++) {
    var peerId = plan[i];
    // From live state, right before the swap: an earlier await may have moved
    // anything.
    var sender = meshVideoSender(peerId);
    var target = keyedSenderTarget(peerId, sender, currentOffer());
    if (!target) continue;
    var wasKeyed = isKeyedVideoTrack(sender.track);
    try {
      await sender.replaceTrack(target);
      changed = true;
    } catch (e) {
      devLog('[Video] keyed replaceTrack failed for ' + shortId(peerId) + ': ' +
             (e && e.message ? e.message : String(e)), 'warn');
      // It could not be moved OFF the keyed track: never leave it there.
      if (wasKeyed && isKeyedVideoTrack(sender.track)) closeOutgoingCameraCall(peerId);
      continue;
    }
    var c = connections.get(peerId);
    if (c && c.videoMediaOut && c.videoMediaOut.peerConnection) {
      tuneVideoSenders(c.videoMediaOut.peerConnection, 'video');
    }
    // And again after it: if the answer moved meanwhile, go round once more.
    var after = meshVideoSender(peerId);
    if (after && keyedSenderTarget(peerId, after, currentOffer())) _keyedReconcileDirty = true;
  }
  applyKeyedDemand();
  return changed;
}

// The pipeline draws its keyed pass only while some sender reads it.
function keyedSendersOnTrack() {
  var kt = localKeyedTrack();
  if (!kt) return 0;
  var n = 0;
  connections.forEach(function(conn, peerId) {
    var s = meshVideoSender(peerId);
    if (s && s.track === kt) n++;
  });
  // Our keyed relay track: one sender, however many receivers pull it.
  if (_keyedSfu && _keyedSfu.track === kt) n++;
  return n;
}

function setKeyedDemandTo(n) {
  var s = localVideoStream;
  if (n === _keyedDemand && s === _keyedDemandStream) return;
  var never = _keyedDemand === 0;
  _keyedDemand = n;
  _keyedDemandStream = s;
  // A pipeline nobody ever asked for a keyed frame is told nothing at all.
  if (!n && never) return;
  if (s && s._effectsProcessor && keyedApi('setKeyedDemand')) {
    try { VideoEffects.setKeyedDemand(s, n); } catch (e) { /* ignore */ }
  }
}

function applyKeyedDemand() {
  setKeyedDemandTo(keyedSendersOnTrack());
}

// The call carrying our camera to this peer could not be moved off the keyed
// track. Close it rather than let it freeze on a track that is about to end —
// and, while we still share over the mesh, call again: a new call starts on
// the composite like every other.
function closeOutgoingCameraCall(peerId) {
  var c = connections.get(peerId);
  if (!c || !c.videoMediaOut) return;
  var mc = c.videoMediaOut;
  c.videoMediaOut = null;
  try { mc.close(); } catch (_) {}
  var t = _localVideoTopology.video;
  if (localVideoActive && localVideoStream && t && t.mode === 'p2p' && peer && !peer.destroyed) {
    p2pPublishVideo(peerId, c, localVideoStream);
  }
}

// Synchronous last resort before the pipeline is stopped: anything still on
// its keyed track is closed, with no time to swap it.
function closeCameraCallsOnKeyedTrack() {
  unpublishKeyedSfu();
  connections.forEach(function(c, peerId) {
    var s = meshVideoSender(peerId);
    if (!s || !isKeyedVideoTrack(s.track)) return;
    var mc = c.videoMediaOut;
    c.videoMediaOut = null;
    try { mc.close(); } catch (_) {}
  });
}

// The one entry point on the sending side. Level-triggered and idempotent:
// recompute the offer, put it on the wire if it changed, and have the senders
// follow. Called from the tail of updatePeerList(), after every publish, and
// from the setting, the pipeline's state and every ack — cheap when nothing
// changed, and free with the setting off.
function refreshKeyedSend() {
  if (!inRoom && !_keyedSentOffer && !_keyedAcks.size) return;
  pruneKeyedAcks();
  var offer = currentOffer();
  // Senders first: a peer is moved back to the composite BEFORE it is told the
  // offer it was keyed for has changed or gone.
  if (keyedSendersOutOfStep(offer)) scheduleKeyedReconcile();
  else if (_keyedDemand > 0) applyKeyedDemand();
  if (syncKeyedSfuPublish(offer)) offer = currentOffer();
  if (!sameKeyedOffer(offer, _keyedSentOffer)) {
    // An offer appearing goes out at once — nobody can be keyed before the
    // receivers have it. Anything else waits behind the senders' queue.
    if (offer && !_keyedSentOffer) sendKeyedOffer(offer);
    else queueKeyedOfferSend();
  }
  armKeyedSendTick();
  renderKeyedStatus();
}

function queueKeyedOfferSend() {
  if (_keyedSendQueued) return;
  _keyedSendQueued = true;
  queueVideoSenderMutation(function() {
    _keyedSendQueued = false;
    flushKeyedOffer();
  });
}

function flushKeyedOffer() {
  var offer = currentOffer();
  if (sameKeyedOffer(offer, _keyedSentOffer)) return;
  // At most one non-null offer a second. A host relays two a second per source
  // and drops the rest — and the one dropped could be the last one.
  if (offer && _keyedSentOffer) {
    var wait = KEYED_OFFER_MIN_GAP_MS - (Date.now() - _keyedSentAt);
    if (wait > 0) {
      if (!_keyedSendTimer) {
        _keyedSendTimer = setTimeout(function() { _keyedSendTimer = null; refreshKeyedSend(); }, wait);
      }
      return;
    }
  }
  sendKeyedOffer(offer);
}

function sendKeyedOffer(offer) {
  if (_keyedSendTimer) { clearTimeout(_keyedSendTimer); _keyedSendTimer = null; }
  _keyedSentOffer = offer || null;
  if (offer) _keyedSentAt = Date.now();
  if (!peer || !inRoom) return;
  var msg = { type: 'video-keyed', peerId: peer.id, offer: offer || null };
  if (isHost) {
    connections.forEach(function(c) { if (c.data) sendDataIfOpen(c.data, msg); });
  } else {
    var hc = connections.get(roomCode);
    if (hc && hc.data) sendDataIfOpen(hc.data, msg);
  }
}

function pruneKeyedAcks() {
  if (!_keyedAcks.size) return;
  var now = Date.now();
  _keyedAcks.forEach(function(ack, id) {
    if (!connections.has(id) || now - ack.at > KEYED_ACK_TTL_MS) _keyedAcks.delete(id);
  });
}

// An ack expires even in a room where nothing else happens.
function armKeyedSendTick() {
  var want = _keyedAcks.size > 0 || _keyedDemand > 0 || !!_keyedSfu;
  if (want && !_keyedSendTick) {
    _keyedSendTick = setInterval(refreshKeyedSend, KEYED_SEND_TICK_MS);
  } else if (!want && _keyedSendTick) {
    clearInterval(_keyedSendTick);
    _keyedSendTick = null;
  }
}

// Camera stop. Synchronous on purpose (see stopVideoShare): every call is
// already closed, so nobody needs moving — only state to forget. And a new
// epoch, so no ack from this share can ever key the next one.
function keyedSendStopped() {
  unpublishKeyedSfu();
  _keyedSfuWantedAt = 0;
  _keyedAcks.clear();
  _keyedEpoch++;
  _keyedOfferLive = false;
  _keyedEpochTrack = null;
  _keyedDemand = 0;
  _keyedDemandStream = null;
  if (_keyedSentOffer) sendKeyedOffer(null);
  if (_keyedSendTimer) { clearTimeout(_keyedSendTimer); _keyedSendTimer = null; }
  armKeyedSendTick();
}

// --- Keyed camera: sending through the relay ------------------------------------
//
// Through the SFU every receiver pulls ONE published track, so the per-peer
// choice moves from our senders to their subscriptions: next to the composite
// we publish a second relay track carrying the keyed picture, and a receiver
// that is ready for it pulls that one instead (see the receiving side below).
// Nobody is moved onto it by us, so the ack that guards each mesh call against
// a raw green frame has only one job here: saying somebody wants the track.
//
//   * It is published only while some receiver's ok:true for KEYED_SFU_CALL is
//     live, and kept for KEYED_SFU_LINGER_MS after the last one, so a receiver
//     on its way back to the composite never loses the picture under it.
//   * The offer names it (`ref`) only once it is published; every receiver
//     that wants it pulls it itself.
//   * One picture for all, so the tilt strip is never drawn into it, and the
//     frames are the plain composite while keying is withheld — exactly as on
//     the mesh.

function keyedSfuWanted() {
  var now = Date.now();
  var want = false;
  _keyedAcks.forEach(function(ack, id) {
    if (!want && ack.ok && ack.call === KEYED_SFU_CALL && now - ack.at <= KEYED_ACK_TTL_MS &&
        connections.has(id) && peerKeyableOverRelay(id)) want = true;
  });
  return want;
}

// How many receivers say they draw our scene through the relay now.
function keyedSfuReceiverCount() {
  if (!_keyedSfu) return 0;
  var now = Date.now();
  var n = 0;
  _keyedAcks.forEach(function(ack, id) {
    if (ack.ok && ack.call === KEYED_SFU_CALL && now - ack.at <= KEYED_ACK_TTL_MS &&
        connections.has(id) && peerKeyableOverRelay(id)) n++;
  });
  return n;
}

// Level-triggered, from refreshKeyedSend(): publish, follow a new keyed track,
// or unpublish, from live state. True when it dropped the track (the offer
// changed under the caller).
function syncKeyedSfuPublish(offer) {
  var now = Date.now();
  var live = !!offer && localVideoViaRelay() && localVideoActive && !!localVideoStream;
  if (!live) {
    _keyedSfuWantedAt = 0;
    if (_keyedSfu || _keyedSfuPending) { unpublishKeyedSfu(); return true; }
    return false;
  }
  if (keyedSfuWanted()) _keyedSfuWantedAt = now;
  if (!_keyedSfuWantedAt || now - _keyedSfuWantedAt >= KEYED_SFU_LINGER_MS) {
    // Dropped: the offer stops naming it, and a receiver still on it goes back.
    if (_keyedSfu || _keyedSfuPending) { unpublishKeyedSfu(); return true; }
    return false;
  }
  var kt = localKeyedTrack();
  if (!kt) return false;
  if (_keyedSfu) {
    if (_keyedSfu.track !== kt) moveKeyedSfuTrack(kt);
    return false;
  }
  if (!_keyedSfuPending && now >= _keyedSfuRetryAt) publishKeyedSfu(kt);
  return false;
}

function publishKeyedSfu(kt) {
  var seq = ++_keyedSfuSeq;
  var pending = Promise.resolve().then(function() { return sfuPublishKeyedTrack(kt); });
  _keyedSfuPending = pending;
  pending.then(function(pub) {
    if (seq !== _keyedSfuSeq || _keyedSfuPending !== pending) {
      try { pub.pc.close(); } catch (_) {}
      return;
    }
    _keyedSfuPending = null;
    _keyedSfu = { pc: pub.pc, ref: pub.ref, track: kt };
    tuneVideoSenders(pub.pc, 'video');
    // The keyed pass must be drawing before anybody pulls the track.
    applyKeyedDemand();
    watchKeyedSfuPublish(_keyedSfu);
    devLog('[Video] keyed picture published to the relay as "' + pub.ref.trackName + '"');
    refreshKeyedSend();
  }, function(e) {
    if (seq !== _keyedSfuSeq || _keyedSfuPending !== pending) return;
    _keyedSfuPending = null;
    _keyedSfuRetryAt = Date.now() + KEYED_SFU_RETRY_MS;
    devLog('[Video] keyed relay publish failed: ' + (e && e.message ? e.message : String(e)), 'warn');
    renderKeyedStatus();
  });
}

// A relay leg that fails is not reconnected in place: dropping it takes the
// reference out of the offer, receivers go back to the composite, and the
// next refresh publishes a fresh one if anyone still wants it.
function watchKeyedSfuPublish(pub) {
  var pc = pub.pc;
  if (!pc || typeof pc.addEventListener !== 'function') return;
  pc.addEventListener('connectionstatechange', function() {
    if (_keyedSfu !== pub || pc.connectionState !== 'failed') return;
    devLog('[Video] keyed relay track failed; withdrawing it', 'warn');
    unpublishKeyedSfu();
    _keyedSfuRetryAt = Date.now() + 2000;
    refreshKeyedSend();
  });
}

// The pipeline was rebuilt (a background off and on): same relay track, new
// source. replaceTrack needs no renegotiation, and runs on the sender queue.
function moveKeyedSfuTrack(kt) {
  var pub = _keyedSfu;
  pub.track = kt;
  queueVideoSenderMutation(function() {
    if (_keyedSfu !== pub || !pub.pc || typeof pub.pc.getSenders !== 'function') return;
    var sender = (pub.pc.getSenders() || [])[0];
    if (!sender) return;
    return Promise.resolve(sender.replaceTrack(kt)).then(function() {
      tuneVideoSenders(pub.pc, 'video');
      applyKeyedDemand();
    }, function(e) {
      devLog('[Video] keyed relay replaceTrack failed: ' + (e && e.message ? e.message : String(e)), 'warn');
      if (_keyedSfu === pub) { unpublishKeyedSfu(); refreshKeyedSend(); }
    });
  });
}

// Synchronous, and safe to call at any time.
function unpublishKeyedSfu() {
  _keyedSfuSeq++;
  _keyedSfuPending = null;
  var pub = _keyedSfu;
  _keyedSfu = null;
  if (pub && pub.pc) { try { pub.pc.close(); } catch (_) {} }
}

// The transport: one more publish leg of its own, beside the composite's, so
// adding and dropping it never renegotiates the picture everybody else gets.
// Split out so the tests can stand in for Cloudflare.
async function sfuPublishKeyedTrack(track) {
  var minted = await sfuMintCapability('video', 'publish');
  var pc = new RTCPeerConnection();
  try {
    var tr = pc.addTransceiver(track, { direction: 'sendonly', streams: [new MediaStream([track])] });
    var offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    var trackName = sfuTrackNameFor(peer.id, 'video') + '-keyed';
    var result = await sfuNegotiate('video', 'publish', pc.localDescription.sdp, minted, [{
      location: 'local', mid: tr.mid, trackName: trackName
    }]);
    await pc.setRemoteDescription({ type: 'answer', sdp: _sdpOf(result.sessionDescription) });
    return { pc: pc, ref: { sessionId: result.sessionId, trackName: trackName } };
  } catch (e) {
    try { pc.close(); } catch (_) {}
    throw e;
  }
}

// --- Keyed camera: signalling --------------------------------------------------

// An ack reaching the sender: from the host, or straight from a joiner when we
// are the host. Recorded as it comes, ok:false included — keyedFor() decides.
function noteKeyedAck(sourceId, msg) {
  if (!sourceId || !peer || sourceId === peer.id || !connections.has(sourceId)) return;
  if (!msg || typeof msg !== 'object') return;
  _keyedAcks.set(sourceId, sanitizeKeyedAck(msg));
  refreshKeyedSend();
}

// A sender's offer reaching a receiver — relayed by the host, or the host's own.
// Never creates a connections entry.
function noteKeyedOffer(sourceId, raw) {
  if (!sourceId || !peer || sourceId === peer.id) return;
  var conn = connections.get(sourceId);
  if (!conn) return;
  conn.keyedOffer = sanitizeKeyedOffer(raw);
  scheduleStageRelayout();
}

function keyedOfferRateOk(sourceId) {
  var now = Date.now();
  var times = (_keyedOfferRate.get(sourceId) || []).filter(function(t) { return now - t < 1000; });
  var ok = times.length < KEYED_OFFER_RATE_PER_S;
  if (ok) times.push(now);
  _keyedOfferRate.set(sourceId, times);
  return ok;
}

// Host: a joiner's offer. Stored on its entry (the next peer-list carries it to
// late joiners) and relayed to everyone else, stamped with the connection it
// actually came in on — a peer can only ever speak for itself. Scene-change
// spam costs every receiver a compile, so non-null offers are rate-limited; a
// null one ("stop") always goes through.
function handleKeyedOfferAtHost(sourceId, raw) {
  var conn = connections.get(sourceId);
  if (!conn) return;
  var offer = sanitizeKeyedOffer(raw);
  if (offer && !keyedOfferRateOk(sourceId)) return;
  conn.keyedOffer = offer;
  connections.forEach(function(c, id) {
    if (id !== sourceId && c.data) sendDataIfOpen(c.data, { type: 'video-keyed', peerId: sourceId, offer: offer });
  });
  // The host receives too.
  scheduleStageRelayout();
}

// Host: an ack, from the receiver that sent it (sourceId) to `to` only. Ours to
// consume when `to` is us; relayed only to a connected peer other than its
// source; dropped otherwise.
function handleKeyedAckAtHost(sourceId, msg) {
  if (!msg || typeof msg !== 'object' || typeof msg.to !== 'string') return;
  if (peer && msg.to === peer.id) { noteKeyedAck(sourceId, msg); return; }
  if (msg.to === sourceId) return;
  var target = connections.get(msg.to);
  if (!target || !target.data) return;
  var ack = sanitizeKeyedAck(msg);
  sendDataIfOpen(target.data, {
    type: 'video-keyed-ready', peerId: sourceId, to: msg.to,
    ok: ack.ok, call: ack.call, epoch: ack.epoch, scene: ack.scene
  });
}

// --- Keyed camera: receiving ---------------------------------------------------
//
// A sender that keys for us sends a picture of itself over flat green; we cut
// it out and draw its scene ourselves (VideoEffects.keyIn). One entry per such
// sender, kept here and never on conn (those are copy-replaced all the time):
//
//   starting  keyIn() in flight. The tile shows the raw stream, which is the
//             composite: nothing has been acked for this call yet.
//   ready     the handle draws and the tile shows handle.stream — switched to
//             ONCE; a new call or a new offer is fed to the same handle, so the
//             tile never flashes. Our ok:true names the call, the epoch and the
//             scene the handle has compiled.
//   closing   we said ok:false. The tile keeps the handle until its frames are
//             seen UNkeyed (or the stream is gone). Never on a timeout: a lost
//             ok:false would otherwise end in a green tile.

var KEYED_RECEIVERS_MAX_DESKTOP = 3;
var KEYED_RECEIVERS_MAX_MOBILE = 1;
var KEYED_PLACEHOLDER_MS = 1500;    // keyed frames this recent and no cut-out: show no picture
var KEYED_CLOSING_TICK_MS = 500;
var KEYED_OK_FALSE_RESEND_MS = 2000;
var KEYED_RETRY_BACKOFF_MS = [30000, 120000];   // then never again this session
var KEYED_SHED_BACKOFF_MS = 60000;
var KEYED_RECEIVE_TICK_MS = 5000;

var _keyedReceivers = new Map();   // sender peerId -> entry
var _keyedProbes = new Map();      // sender peerId -> { probe, raw }
var _keyedFailures = new Map();    // sender peerId -> Map('scene|streamId' -> { count, until })
var _keyedTokenSeq = 0;
var _keyedReceiveTimer = null;
var _keyedReceiveTimerDue = 0;
var _keyedHostChangedAt = 0;       // when the last new host's first peer-list came in

function keyedHandleAlive(h) {
  if (!h) return false;
  try { return typeof h.alive === 'function' ? !!h.alive() : true; } catch (e) { return false; }
}

function keyedStamp(o, name) {
  try {
    var v = (o && typeof o[name] === 'function') ? Number(o[name]()) : 0;
    return isFinite(v) ? v : 0;
  } catch (e) { return 0; }
}

function keyedOfferLookKey(offer) {
  return offer ? JSON.stringify([offer.scene, offer.look, offer.edgeE, offer.size, offer.tilt === true]) : '';
}

// Each keyed sender costs a WebGL context and a full scene render. A phone has
// room for one — and none at all while it draws a scene for its own camera, or
// was asked to save battery.
function keyedReceiversMax() {
  if (!IS_MOBILE_DEVICE) return KEYED_RECEIVERS_MAX_DESKTOP;
  if (localVideoActive && localVideoStream && localVideoStream._effectsProcessor &&
      videoBackgroundMode().indexOf('preset:') === 0) return 0;
  if (keyedApi('readQuality')) {
    try { if (VideoEffects.readQuality() === 'battery') return 0; } catch (e) { /* ignore */ }
  }
  return KEYED_RECEIVERS_MAX_MOBILE;
}

// When several senders want a slot: the focused tile, then the grid, then the
// ribbon.
function keyedTilePriority(peerId) {
  var key = 'camera:' + peerId;
  if (_stagePinnedKey === key) return 0;
  return _stageRibbonKeys.indexOf(key) !== -1 ? 2 : 1;
}

// Failures are remembered per (scene, remote stream) — never per look, which
// changes every few seconds and would make a device that cannot do it retry
// forever with a fresh WebGL context each time.
function keyedFailureKey(scene, raw) {
  // A relay stream is a new MediaStream on every pull (the composite, the keyed
  // track, the composite again): it carries a key that outlives them.
  return String(scene || '') + '|' + String((raw && (raw._keyedKey || raw.id)) || '');
}

function keyedBlocked(peerId, scene, raw) {
  var map = _keyedFailures.get(peerId);
  var rec = map && map.get(keyedFailureKey(scene, raw));
  return !!(rec && rec.until > Date.now());
}

// holdMs: a pause that is not a failure (pressure). Otherwise a failure, backed
// off 30 s, then 2 min, then for the rest of the session.
function noteKeyedFailure(peerId, scene, raw, holdMs) {
  var map = _keyedFailures.get(peerId);
  if (!map) { map = new Map(); _keyedFailures.set(peerId, map); }
  var key = keyedFailureKey(scene, raw);
  var rec = map.get(key) || { count: 0, until: 0 };
  if (holdMs) {
    rec.until = Math.max(rec.until, Date.now() + holdMs);
  } else {
    rec.count++;
    rec.until = rec.count > KEYED_RETRY_BACKOFF_MS.length
      ? Infinity : Date.now() + KEYED_RETRY_BACKOFF_MS[rec.count - 1];
  }
  map.set(key, rec);
}

// Whether we want to draw this sender's scene (slots and a scene to start with
// are checked where a new handle is made).
function keyedReceiveEligible(peerId, conn) {
  if (!inRoom || !conn || !peer || peerId === peer.id) return false;
  if (!conn.videoActive || !conn.remoteVideoStream || !conn.keyedOffer) return false;
  if (!keyedRelayCapable(peerId)) return false;
  if (remoteVideoViaRelay(conn)) {
    // Through the relay we pull the keyed track ourselves: that needs a
    // subscription of our own to stand on, and a host that passes the
    // reference to it on.
    if (!KEYED_SFU_CAP || !keyedSfuRelayCapable(peerId)) return false;
    if (!conn.videoMedia || !conn.videoMedia._sfu) return false;
  } else if (!conn.videoMedia || !conn.videoMedia.connectionId) {
    // An ack names the call, so a stream without one cannot be keyed honestly.
    return false;
  }
  return !keyedBlocked(peerId, conn.keyedOffer.scene, conn.remoteVideoStream);
}

// The ack this entry can honestly give now, or null: the handle must have the
// offer's scene compiled (any scene, while the offer has none).
function keyedAckFor(entry, conn) {
  var offer = conn && conn.keyedOffer;
  var h = entry.handle;
  if (!offer || !h) return null;
  var scene;
  try { scene = h.scene() || null; } catch (e) { scene = null; }
  if (!scene || (offer.scene && offer.scene !== scene)) return null;
  // Through the relay there is no call of ours for the sender to move: the ack
  // only says "publish it, I will pull it".
  if (remoteVideoViaRelay(conn)) return { call: KEYED_SFU_CALL, epoch: offer.epoch, scene: scene };
  var mc = conn.videoMedia;
  if (!mc || !mc.connectionId) return null;
  return { call: String(mc.connectionId), epoch: offer.epoch, scene: scene };
}

function sameKeyedAck(a, b) {
  return !!(a && b && a.call === b.call && a.epoch === b.epoch && a.scene === b.scene);
}

// Receiver -> host -> sender, or straight to the sender when we are the host.
function sendKeyedAck(senderId, ok, ack) {
  if (!peer || !inRoom || !senderId) return false;
  var msg = {
    type: 'video-keyed-ready', peerId: peer.id, to: senderId, ok: !!ok,
    call: ack ? ack.call : null, epoch: ack ? ack.epoch : null, scene: ack ? ack.scene : null
  };
  var via = isHost ? connections.get(senderId) : connections.get(roomCode);
  return !!(via && sendDataIfOpen(via.data, msg));
}

// After a new host's first peer-list: whatever we last said went to a host
// that is gone, so say it again.
function resendKeyedAcks() {
  _keyedReceivers.forEach(function(entry, peerId) {
    if (entry.state === 'ready' && entry.ack) {
      if (sendKeyedAck(peerId, true, entry.ack)) entry.ackSentAt = Date.now();
    } else if (entry.state === 'closing') {
      sendKeyedAck(peerId, false, null);
      entry.okFalseAt = performance.now();
    }
  });
}

function destroyKeyedHandle(h) {
  if (!h) return;
  try { h.destroy(); } catch (e) { /* ignore */ }
}

function startKeyedReceiver(peerId, conn) {
  var token = ++_keyedTokenSeq;
  var offer = conn.keyedOffer;
  var raw = conn.remoteVideoStream;
  var entry = {
    token: token, handle: null, raw: raw, offer: offer, offerKey: keyedOfferLookKey(offer),
    state: 'starting', ack: null, ackSentAt: 0, closingSince: 0, okFalseAt: 0,
    gaveUp: null, shed: false, timer: null
  };
  _keyedReceivers.set(peerId, entry);
  var started;
  try {
    started = VideoEffects.keyIn(raw, offer, {
      onGiveUp: function(why) { onKeyedReceiverGaveUp(peerId, token, why); }
    });
  } catch (e) {
    started = Promise.reject(e);
  }
  Promise.resolve(started).then(function(handle) {
    // Dropped meanwhile (left, ineligible, a newer entry): this handle has no
    // home, and nobody keys at it.
    if (_keyedReceivers.get(peerId) !== entry || entry.gaveUp || !handle) {
      destroyKeyedHandle(handle);
      if (_keyedReceivers.get(peerId) === entry) _keyedReceivers.delete(peerId);
      scheduleStageRelayout();
      return;
    }
    entry.handle = handle;
    var c = connections.get(peerId);
    if (!c || !keyedReceiveEligible(peerId, c)) {
      // Never acked, so never keyed at: it can go at once.
      dropKeyedReceiver(peerId);
      scheduleStageRelayout();
      return;
    }
    // Catch up with what changed while it started, BEFORE saying ready.
    if (c.remoteVideoStream !== entry.raw) {
      try { handle.setSource(c.remoteVideoStream); } catch (e) { /* ignore */ }
      entry.raw = c.remoteVideoStream;
    }
    feedKeyedOffer(peerId, entry, c.keyedOffer);
    entry.state = 'ready';
    reconcileReadyKeyedReceiver(peerId, entry, c, true);
    scheduleStageRelayout();
  }, function(err) {
    devLog('[Video] could not draw ' + shortId(peerId) + '\'s scene: ' +
           (err && err.message ? err.message : String(err)), 'warn');
    noteKeyedFailure(peerId, offer && offer.scene, raw);
    if (_keyedReceivers.get(peerId) === entry) _keyedReceivers.delete(peerId);
    scheduleStageRelayout();
  });
}

// A handle that gave up (context lost, cannot keep up, a scene that will not
// compile) is never revived: it stands down, and the same scene on the same
// stream is not tried again until its backoff has passed.
function onKeyedReceiverGaveUp(peerId, token, why) {
  var entry = _keyedReceivers.get(peerId);
  if (!entry || entry.token !== token || entry.gaveUp) return;
  entry.gaveUp = why || 'gave-up';
  var scene;
  try { scene = entry.handle ? entry.handle.scene() : null; } catch (e) { scene = null; }
  noteKeyedFailure(peerId, scene || (entry.offer && entry.offer.scene), entry.raw);
  if (entry.state === 'ready') closeKeyedReceiver(peerId, entry, entry.gaveUp);
  scheduleStageRelayout();
}

// Hand the handle an offer that changed. An offer with no scene (the sender
// picked blur, or its scene is still compiling) is not handed over at all: the
// sender then sends its plain composite, which the handle passes through, and
// the handle keeps its scene compiled — so scene → blur → scene costs nobody a
// track swap, a tile flash or a recompile.
function feedKeyedOffer(peerId, entry, offer) {
  entry.offer = offer;
  if (!offer || !offer.scene) return;
  var key = keyedOfferLookKey(offer);
  if (key === entry.offerKey) return;
  entry.offerKey = key;
  applyKeyedOfferToHandle(peerId, entry, offer);
}

// A new scene, look or size. The handle keeps drawing the old scene until the
// new one has compiled; we ack again once it has (see keyedAckFor). A scene
// that will not compile can never be acked honestly, so it stands down.
function applyKeyedOfferToHandle(peerId, entry, offer) {
  var p;
  try { p = entry.handle.setOffer(offer); } catch (e) { p = Promise.reject(e); }
  Promise.resolve(p).then(function() {
    if (_keyedReceivers.get(peerId) === entry) scheduleStageRelayout();
  }, function() {
    if (_keyedReceivers.get(peerId) !== entry || entry.gaveUp) return;
    entry.gaveUp = 'scene';
    noteKeyedFailure(peerId, offer && offer.scene, entry.raw);
    if (entry.state === 'ready') closeKeyedReceiver(peerId, entry, 'scene');
    scheduleStageRelayout();
  });
}

function reconcileReadyKeyedReceiver(peerId, entry, conn, eligible) {
  var h = entry.handle;
  if (!keyedHandleAlive(h)) {
    if (!entry.gaveUp) {
      entry.gaveUp = 'dead';
      noteKeyedFailure(peerId, entry.offer && entry.offer.scene, entry.raw);
    }
    closeKeyedReceiver(peerId, entry, entry.gaveUp);
    return;
  }
  if (!eligible) { closeKeyedReceiver(peerId, entry, 'ineligible'); return; }
  if (conn.remoteVideoStream !== entry.raw) {
    // A new call from the same sender: same canvas (no tile flash), and an
    // ack for the new call — the old one keys nothing now.
    try { h.setSource(conn.remoteVideoStream); } catch (e) { /* ignore */ }
    entry.raw = conn.remoteVideoStream;
  }
  feedKeyedOffer(peerId, entry, conn.keyedOffer);
  // A tile the user hid keeps its slot, and stops drawing.
  try { h.setPaused(_hiddenStageKeys.has('camera:' + peerId)); } catch (e) { /* ignore */ }
  var want = keyedAckFor(entry, conn);
  if (want && (!sameKeyedAck(want, entry.ack) || Date.now() - entry.ackSentAt >= KEYED_ACK_REFRESH_MS)) {
    if (sendKeyedAck(peerId, true, want)) {
      entry.ack = want;
      entry.ackSentAt = Date.now();
    }
  }
  // Expect keyed frames only for what we acked — and not while the sender has
  // no scene, when it sends the plain composite on the keyed track.
  var acked = !!want && sameKeyedAck(want, entry.ack);
  var expect = acked && !!conn.keyedOffer.scene;
  if (remoteVideoViaRelay(conn)) {
    // Through the relay WE choose the track: the keyed one once we have acked
    // and the offer names it, and we stay on it through a scene's compile (the
    // ack lapses for that long; the frames do not change).
    var onKeyed = keyedSfuPulling(conn);
    var ref = conn.keyedOffer.ref || null;
    syncKeyedSfuPull(peerId, conn, ref && (acked || onKeyed) ? ref : null);
    expect = onKeyed && !!conn.keyedOffer.scene;
  }
  try { h.setExpectKeyed(expect); } catch (e) { /* ignore */ }
}

function closeKeyedReceiver(peerId, entry, why) {
  if (entry.state === 'closing') return;
  if (entry.state === 'starting') { dropKeyedReceiver(peerId); return; }
  entry.state = 'closing';
  entry.why = why || null;
  entry.closingSince = performance.now();
  try {
    if (entry.handle) {
      entry.handle.setExpectKeyed(false);
      // A hidden tile's handle was paused; closing needs it to keep looking at
      // the frames, since an unkeyed one is the only way out of this state.
      entry.handle.setPaused(false);
    }
  } catch (e) { /* ignore */ }
  sendKeyedAck(peerId, false, entry.ack);
  entry.okFalseAt = performance.now();
  entry.ack = null;
  // Through the relay the way out is ours: pull the composite back now.
  var c = connections.get(peerId);
  if (keyedSfuPulling(c)) syncKeyedSfuPull(peerId, c, null);
  // Its own timer: nothing else is guaranteed to re-run the reconcile in a
  // quiet room, and only the reconcile can finish closing.
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(function tick() {
    entry.timer = null;
    if (_keyedReceivers.get(peerId) !== entry || entry.state !== 'closing') return;
    scheduleStageRelayout();
    entry.timer = setTimeout(tick, KEYED_CLOSING_TICK_MS);
  }, KEYED_CLOSING_TICK_MS);
}

function reconcileClosingKeyedReceiver(peerId, entry, conn, eligible) {
  var raw = conn.remoteVideoStream;
  // The stream it was cutting out is gone — the share ended, or a new call came
  // in, which starts on the composite: nothing keyed can reach the tile now.
  // Through the relay that is also how closing ends: we pull the composite
  // again, and it replaces the keyed stream only once its frames flow.
  if (!raw || raw !== entry.raw || !conn.videoActive) { dropKeyedReceiver(peerId); return; }
  if (keyedSfuPulling(conn) &&
      !(keyedHandleAlive(entry.handle) && !entry.gaveUp && !entry.shed && eligible)) {
    syncKeyedSfuPull(peerId, conn, null);
    return;
  }
  var h = entry.handle;
  var alive = keyedHandleAlive(h);
  if (alive && !entry.gaveUp && !entry.shed && eligible) {
    // Wanted again (the offer came back): a live handle goes straight back to work.
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    entry.state = 'ready';
    entry.closingSince = 0;
    reconcileReadyKeyedReceiver(peerId, entry, conn, true);
    return;
  }
  var probe = _keyedProbes.get(peerId);
  var ev = alive ? h : (probe ? probe.probe : null);
  if (!ev) return;
  var lastUnkeyed = keyedStamp(ev, 'lastUnkeyedAt');
  var lastKeyed = keyedStamp(ev, 'lastKeyedAt');
  // Positive evidence: an unkeyed frame since we said stop, and no keyed one since.
  if (lastUnkeyed > entry.closingSince && lastKeyed < lastUnkeyed) { dropKeyedReceiver(peerId); return; }
  var now = performance.now();
  if (lastKeyed > entry.okFalseAt && now - entry.okFalseAt >= KEYED_OK_FALSE_RESEND_MS) {
    sendKeyedAck(peerId, false, null);
    entry.okFalseAt = now;
  }
}

function dropKeyedReceiver(peerId) {
  var entry = _keyedReceivers.get(peerId);
  if (!entry) return;
  _keyedReceivers.delete(peerId);
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  destroyKeyedHandle(entry.handle);
  entry.handle = null;
}

// A CPU-only probe of a stream we have no live cut-out for: the evidence that
// lets a dead handle finish closing, and what keeps a keyed frame that arrives
// without a cut-out off the screen (displayVideoStreamFor).
function syncKeyedProbe(peerId, conn) {
  var entry = _keyedReceivers.get(peerId);
  var raw = conn ? conn.remoteVideoStream : null;
  var want = !!raw && keyedApi('keyProbe') &&
    (!!conn.keyedOffer || !!(entry && entry.state === 'closing')) &&
    !(entry && keyedHandleAlive(entry.handle));
  var cur = _keyedProbes.get(peerId);
  if (!want) {
    if (cur) { try { cur.probe.destroy(); } catch (e) { /* ignore */ } _keyedProbes.delete(peerId); }
    return;
  }
  if (cur) {
    if (cur.raw !== raw) {
      try { cur.probe.setSource(raw); } catch (e) { /* ignore */ }
      cur.raw = raw;
    }
    return;
  }
  var probe;
  try { probe = VideoEffects.keyProbe(raw); } catch (e) { probe = null; }
  if (probe) _keyedProbes.set(peerId, { probe: probe, raw: raw });
}

function dropKeyedProbe(peerId) {
  var cur = _keyedProbes.get(peerId);
  if (!cur) return;
  try { cur.probe.destroy(); } catch (e) { /* ignore */ }
  _keyedProbes.delete(peerId);
}

// --- Keyed camera: receiving through the relay ----------------------------------
//
// A sender whose camera reaches us through the SFU publishes its keyed picture
// as a second relay track (see the sending side). Which of the two we pull is
// ours to choose, and every change is make-before-break: the new pull replaces
// conn.videoMedia / conn.remoteVideoStream only once its first frame is in, so
// the tile never goes dark, and the cut-out follows the new stream like a new
// mesh call (setSource). The registry keeps the COMPOSITE's reference — that is
// what peer-list and video-offer announce, and what a reconnect pulls again;
// the keyed pull is marked `_keyedRef` on its shim.
//
//   * The keyed track only once the cut-out is ready and acked, and the offer
//     names the track. Nothing keyed reaches a tile with nothing to cut it out.
//   * Back to the composite when the cut-out closes, or whenever nothing here
//     wants the keyed pull any more (the sweep in reconcileKeyedReceivers).
//   * A keyed pull that fails is held off for KEYED_SFU_RETRY_MS; a composite
//     one that fails falls back to an ordinary fresh subscription.

function keyedSfuPulling(conn) {
  return !!(conn && conn.videoMedia && conn.videoMedia._sfu && conn.videoMedia._keyedRef);
}

// `keyedRef`: the keyed track to be on, or null for the composite.
function syncKeyedSfuPull(peerId, conn, keyedRef) {
  var media = conn && conn.videoMedia;
  if (!media || !media._sfu || !remoteVideoViaRelay(conn)) return;
  var target = keyedRef || null;
  var pending = _keyedSfuSwitches.get(peerId);
  if (sameSfuRef(media._keyedRef || null, target)) {
    // Already there: a pull still in flight for something else is stale.
    if (pending) _keyedSfuSwitches.delete(peerId);
    return;
  }
  if (pending && sameSfuRef(pending.target, target)) return;
  if (target && (_keyedSfuPullHold.get(peerId) || 0) > Date.now()) {
    if (pending) _keyedSfuSwitches.delete(peerId);
    return;
  }
  var composite = _normalizeProviderRef(_rememberedProviderRef(peerId, 'video'));
  var ref = target || composite;
  if (!ref) return;
  var token = { target: target };
  _keyedSfuSwitches.set(peerId, token);
  devLog('[Video] ' + shortId(peerId) + ': pulling the ' + (target ? 'keyed' : 'composite') +
         ' relay track "' + ref.trackName + '"');
  Promise.resolve().then(function() {
    return sfuPullTrack('video', ref, KEYED_SFU_PULL_TIMEOUT_MS);
  }).then(function(got) {
    var c = connections.get(peerId);
    var old = c && c.videoMedia;
    var current = _keyedSfuSwitches.get(peerId) === token;
    if (current) _keyedSfuSwitches.delete(peerId);
    // Only onto the very subscription we set out to replace, for a share that
    // still comes through the relay.
    if (!current || !inRoom || !c || !c.videoActive || !remoteVideoViaRelay(c) || !old || !old._sfu) {
      try { got.pc.close(); } catch (_) {}
      scheduleStageRelayout();
      return;
    }
    got.stream._keyedKey = 'sfu:' + peerId + ':' + (composite ? composite.sessionId : '');
    var pc = got.pc;
    c.videoMedia = {
      _sfu: true, _keyedRef: target, peerConnection: pc,
      close: function() { try { pc.close(); } catch (_) {} }
    };
    try { old.close(); } catch (_) {}
    // A leg that drops is pulled again as the composite (sfuSubscribeTrack
    // sees this one dead); the cut-out asks for the keyed track again itself.
    _wireSfuReconnect(pc, 'video', peerId, 'subscribe', function() {
      return sfuSubscribeTrack('video', peerId, _rememberedProviderRef(peerId, 'video'));
    });
    attachRemoteVideo(peerId, got.stream);
  }, function(err) {
    if (_keyedSfuSwitches.get(peerId) !== token) return;
    _keyedSfuSwitches.delete(peerId);
    devLog('[Video] ' + shortId(peerId) + ': ' + (target ? 'keyed' : 'composite') + ' relay pull failed: ' +
           (err && err.message ? err.message : String(err)), 'warn');
    if (target) {
      _keyedSfuPullHold.set(peerId, Date.now() + KEYED_SFU_RETRY_MS);
    } else {
      // Off the keyed track at any cost: an ordinary subscription to the
      // composite, through the path every relayed camera uses.
      var c = connections.get(peerId);
      if (c && keyedSfuPulling(c) && composite) {
        detachRemoteVideoTransport(peerId);
        _rememberProviderRef(peerId, 'video', composite);
        sfuSubscribeVideo(peerId, composite);
      }
    }
    scheduleStageRelayout();
  });
}

// The transport for a pull: a subscribe leg of its own, resolved only once its
// first frame has arrived (a remote track is muted until RTP flows). Split out
// so the tests can stand in for Cloudflare.
async function sfuPullTrack(kind, ref, timeoutMs) {
  var minted = await sfuMintCapability(kind, 'subscribe');
  var pc = new RTCPeerConnection();
  var stream = new MediaStream();
  var timer = null;
  var flowing = new Promise(function(resolve, reject) {
    pc.addEventListener('track', function(ev) {
      var t = ev.track;
      if (!stream.getTracks().includes(t)) stream.addTrack(t);
      if (!t.muted) resolve();
      else t.addEventListener('unmute', function() { resolve(); }, { once: true });
    });
    timer = setTimeout(function() { reject(new Error('no frame within ' + timeoutMs + ' ms')); }, timeoutMs);
  });
  try {
    var pull = { location: 'remote', sessionId: ref.sessionId, trackName: ref.trackName };
    // The way back from a keyed pull is the composite, which may be layered.
    var simulcast = kind === 'video' ? sfuSimulcastPull(ref) : null;
    if (simulcast) pull.simulcast = simulcast;
    var result = await sfuNegotiate(kind, 'subscribe', null, minted, [pull]);
    var sdp = _sdpOf(result.sessionDescription);
    if (result.requiresImmediateRenegotiation && sdp) {
      await pc.setRemoteDescription({ type: 'offer', sdp: sdp });
      var answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await sfuRenegotiate(kind, 'subscribe', pc.localDescription.sdp, minted, result.sessionId);
    } else if (sdp) {
      await pc.setRemoteDescription({ type: 'answer', sdp: sdp });
    } else {
      throw Object.assign(new Error('SFU subscribe returned no session description'), { code: 'negotiate_failed' });
    }
    await flowing;
    return { pc: pc, stream: stream };
  } catch (e) {
    try { pc.close(); } catch (_) {}
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Nothing here wants a keyed pull any more (the cut-out was dropped, the slot
// lost, the room left): back to the composite.
function sweepKeyedSfuPulls() {
  connections.forEach(function(conn, peerId) {
    if (!keyedSfuPulling(conn)) return;
    var entry = _keyedReceivers.get(peerId);
    if (entry && (entry.state === 'ready' || entry.state === 'closing')) return;
    syncKeyedSfuPull(peerId, conn, null);
  });
}

// Run at the head of every updateVideoStage(), so it follows the room even
// where nothing is drawn. O(peers) and Map-only, and it never calls back into
// updatePeerList()/updateVideoStage(): what finishes later (a keyIn, a give-up,
// a closing timer) asks for one coalesced stage refresh instead.
function reconcileKeyedReceivers() {
  if (!inRoom) {
    if (_keyedReceivers.size || _keyedProbes.size) resetKeyedReceivers();
    if (_avatarReceivers.size) resetAvatarReceivers();
    return;
  }
  sweepKeyedSfuPulls();
  if (!_keyedReceivers.size && !_keyedProbes.size) {
    var anyOffer = false;
    connections.forEach(function(c) { if (!anyOffer && c && c.keyedOffer) anyOffer = true; });
    if (!anyOffer) return;
  }
  if (!localCaps().length) return;

  _keyedReceivers.forEach(function(entry, peerId) {
    if (!connections.has(peerId)) dropKeyedReceiver(peerId);
  });
  _keyedProbes.forEach(function(p, peerId) {
    if (!connections.has(peerId)) dropKeyedProbe(peerId);
  });

  var wanting = [];
  connections.forEach(function(conn, peerId) {
    var entry = _keyedReceivers.get(peerId);
    var eligible = keyedReceiveEligible(peerId, conn);
    if (!entry) {
      if (eligible && conn.keyedOffer.scene && !_hiddenStageKeys.has('camera:' + peerId)) wanting.push(peerId);
    } else if (entry.state === 'starting') {
      if (!eligible) dropKeyedReceiver(peerId);
    } else if (entry.state === 'ready') {
      reconcileReadyKeyedReceiver(peerId, entry, conn, eligible);
    } else {
      reconcileClosingKeyedReceiver(peerId, entry, conn, eligible);
    }
  });

  // New handles only into free slots, and slots are sticky: nothing that holds
  // one is ever evicted for somebody else.
  if (wanting.length && keyedApi('keyIn')) {
    var free = keyedReceiversMax() - _keyedReceivers.size;
    wanting.sort(function(a, b) { return keyedTilePriority(a) - keyedTilePriority(b); });
    wanting.slice(0, Math.max(0, free)).forEach(function(peerId) {
      startKeyedReceiver(peerId, connections.get(peerId));
    });
  }

  var placeholder = false, ready = false;
  connections.forEach(function(conn, peerId) {
    syncKeyedProbe(peerId, conn);
    var entry = _keyedReceivers.get(peerId);
    if (entry && entry.state === 'ready') ready = true;
    if (!(entry && keyedHandleAlive(entry.handle)) && keyedFrameSeenRecently(peerId)) placeholder = true;
  });
  // A placeholder has to give way within its 1.5 s, and acks have to be
  // repeated, in a room where nothing else re-runs this.
  armKeyedReceiveTick(placeholder ? KEYED_CLOSING_TICK_MS : ready ? KEYED_RECEIVE_TICK_MS : 0);
}

function armKeyedReceiveTick(delay) {
  if (!delay) return;
  var due = performance.now() + delay;
  if (_keyedReceiveTimer && _keyedReceiveTimerDue <= due) return;
  if (_keyedReceiveTimer) clearTimeout(_keyedReceiveTimer);
  _keyedReceiveTimerDue = due;
  _keyedReceiveTimer = setTimeout(function() {
    _keyedReceiveTimer = null;
    scheduleStageRelayout();
  }, delay);
}

function keyedFrameSeenRecently(peerId) {
  var last = 0;
  var entry = _keyedReceivers.get(peerId);
  if (entry && entry.handle) last = Math.max(last, keyedStamp(entry.handle, 'lastKeyedAt'));
  var probe = _keyedProbes.get(peerId);
  if (probe) last = Math.max(last, keyedStamp(probe.probe, 'lastKeyedAt'));
  return last > 0 && performance.now() - last < KEYED_PLACEHOLDER_MS;
}

// --- Avatar camera (PROTOTYPE; docs/avatar-camera.md) ------------------------
//
// With avatar mode on, turning the camera on publishes no video at all. The
// camera feeds FaceAvatar's tracker on this device, and what goes out is one
// 70-byte frame of blendshapes and head pose, ~24 times a second, on the data
// channel (`avatar-frame`, relayed by the host like any other message). Each
// receiver draws the head itself, on a 2D canvas whose captured stream is what
// that peer's camera tile shows (displayVideoStreamFor).
//
// None of the video signaling is involved: no `video-offer`, no MediaConnection,
// no SFU publish, and conn.videoActive is never set for an avatar — a receiver
// knows one by its frames alone, so late joiners and host migrations need
// nothing. A `video-stop` (sent by stopVideoShare as for any camera) or
// AVATAR_STALE_MS without a frame ends it.
//
// Opt-in while it is a prototype: localStorage['avatar-mode'] = '1', or
// ?avatar=1 for this page load only (a URL parameter never writes a Settings key).
var AVATAR_MODE_KEY = 'avatar-mode';
var AVATAR_STALE_MS = 3000;
var AVATAR_RELAY_MAX_PER_S = 32;
var AVATAR_FRAME_CHARS = 96;           // FaceAvatar.FRAME_B64_CHARS; the host relays without FaceAvatar
var AVATAR_HANDS_CHARS = [96, 188];    // one hand, two hands (FaceAvatar.encodeHands)
var _avatarModeFromUrl = (function() {
  // '3d' also picks the GNM head (FaceAvatar.readStyle()).
  try { return ['1', '3d'].indexOf(new URLSearchParams(location.search).get('avatar')) >= 0; } catch (_) { return false; }
})();
var _avatarSend = null;                // { tracker, renderer, startedAt }
var _avatarReceivers = new Map();      // peerId -> { renderer }
var _avatarRelayRate = new Map();      // host: sourceId -> { second, count }
var _avatarStaleTimer = null;

function avatarModeEnabled() {
  if (_avatarModeFromUrl) return true;
  if (typeof FaceAvatar !== 'undefined') return FaceAvatar.readMode();
  try { return localStorage.getItem(AVATAR_MODE_KEY) === '1'; } catch (_) { return false; }
}

function avatarSelfViewOpts(extra) {
  return Object.assign({
    loadingText: tr('js.avatar_loading', 'Loading your avatar…'),
    searchingText: tr('js.avatar_looking_for_your_face', 'Looking for your face…'),
    failedText: tr('js.avatar_unavailable', 'Avatar unavailable')
  }, extra || {});
}

function avatarSending() { return !!_avatarSend; }

// Sender. Returns the stream to use as localVideoStream at once — our own
// avatar, so the self tile shows what the room sees from the first instant
// ("Loading your avatar…" while the runtime and model arrive; drawn unmirrored
// with a mirrored caption, since the self tile's CSS mirrors it) — or null when
// this device cannot draw one at all. If tracking then fails to start, the
// camera is switched OFF (avatarTrackingFailed), never sent as video instead:
// someone who chose an avatar may well have chosen it not to show their face.
function startAvatarSend(rawStream) {
  if (typeof FaceAvatar === 'undefined' || !FaceAvatar.isSupported()) return null;
  var session = FaceAvatar.startSelfView(rawStream, avatarSelfViewOpts({
    seed: (peer && peer.id) || '',
    captionMirrored: true,
    onFrame: function(encoded, frame, hands) { sendAvatarFrame(encoded, hands); }
  }));
  if (!session.stream) { session.stop(); return null; }
  _avatarSend = session;
  session.ready.catch(function(e) { avatarTrackingFailed(session, e); });
  var out = session.stream;
  // stopStreamTracks() releases the real camera through this, as it does for
  // an effects pipeline.
  out._effectsOriginal = rawStream;
  return out;
}

function avatarTrackingFailed(session, err) {
  if (_avatarSend !== session) return; // stopped meanwhile: nothing to undo
  devLog('[Avatar] tracking unavailable, camera off: ' + (err && err.message ? err.message : err), 'warn');
  showCopyToast(tr('js.avatar_unavailable_camera_off', 'Your avatar could not start, so your camera stays off.'));
  stopVideoShare();
}

function stopAvatarSend() {
  var s = _avatarSend;
  if (!s) return;
  _avatarSend = null;
  s.stop();
}

function sendAvatarFrame(encoded, hands) {
  if (!peer || !inRoom) return;
  var msg = { type: 'avatar-frame', peerId: peer.id, f: encoded };
  if (hands) msg.h = hands;
  if (isHost) {
    connections.forEach(function(c) { if (c.data) sendDataIfOpen(c.data, msg); });
  } else {
    var hc = connections.get(roomCode);
    if (hc && hc.data) sendDataIfOpen(hc.data, msg);
  }
}

// What the avatar costs on the wire, for the console and the PR's numbers:
// payload only (the frame), and an estimate of what the data channel adds.
function avatarStats() {
  if (!_avatarSend) return null;
  var st = _avatarSend.tracker.stats();
  var secs = Math.max(0.001, (performance.now() - st.startedAt) / 1000);
  var fps = st.frames / secs;
  return {
    fps: Math.round(fps * 10) / 10,
    targetHz: st.hz,
    detectMs: Math.round(st.detectMs * 10) / 10,
    handsMs: Math.round((st.handsMs || 0) * 10) / 10,
    payloadKbps: Math.round(fps * (st.bytes + (st.handBytes || 0)) / Math.max(1, st.frames) * 8 / 100) / 10,
    // base64 + the JSON envelope ({type, peerId, f}) ≈ 170 bytes a frame; hands
    // are base64 too.
    wireKbpsApprox: Math.round(fps * (170 + (st.handBytes || 0) / Math.max(1, st.frames) * 4 / 3) * 8 / 100) / 10
  };
}

// Host: a joiner's frame. Relayed under the connection it came in on — a peer
// only ever speaks for itself — and rate-limited per source, since a frame
// costs every receiver a decode and a redraw.
function relayAvatarFrameAtHost(sourceId, f, h) {
  if (typeof f !== 'string' || f.length !== AVATAR_FRAME_CHARS) return;
  var sec = Math.floor(Date.now() / 1000);
  var r = _avatarRelayRate.get(sourceId);
  if (!r || r.second !== sec) { r = { second: sec, count: 0 }; _avatarRelayRate.set(sourceId, r); }
  if (++r.count > AVATAR_RELAY_MAX_PER_S) return;
  var msg = { type: 'avatar-frame', peerId: sourceId, f: f };
  if (typeof h === 'string' && AVATAR_HANDS_CHARS.indexOf(h.length) >= 0) msg.h = h;
  connections.forEach(function(c, id) {
    if (id !== sourceId && c.data) sendDataIfOpen(c.data, msg);
  });
  handleAvatarFrame(sourceId, f, msg.h); // the host watches too
}

// Receiver: the first frame from a peer creates its avatar; every later one
// moves it.
function handleAvatarFrame(peerId, f, h) {
  if (!peerId || (peer && peerId === peer.id) || typeof FaceAvatar === 'undefined') return;
  if (!connections.get(peerId)) return;
  var frame = FaceAvatar.decodeFrame(f, h);
  if (!frame) return;
  var entry = _avatarReceivers.get(peerId);
  if (entry) { entry.renderer.push(frame); return; }
  var renderer = FaceAvatar.createRenderer({ seed: peerId });
  if (!renderer.stream) { renderer.destroy(); return; }
  renderer.push(frame);
  _avatarReceivers.set(peerId, { renderer: renderer });
  armAvatarStaleCheck();
  scheduleStageRelayout();
  updatePeerList();
}

function dropAvatarReceiver(peerId) {
  var entry = _avatarReceivers.get(peerId);
  if (!entry) return;
  _avatarReceivers.delete(peerId);
  entry.renderer.destroy();
  var conn = connections.get(peerId);
  if (_videoViewerPeerId === peerId && !(conn && conn.remoteVideoStream)) closeVideoViewer();
  scheduleStageRelayout();
  updatePeerList();
}

function resetAvatarReceivers() {
  Array.from(_avatarReceivers.keys()).forEach(dropAvatarReceiver);
  if (_avatarStaleTimer) { clearInterval(_avatarStaleTimer); _avatarStaleTimer = null; }
}

function armAvatarStaleCheck() {
  if (_avatarStaleTimer) return;
  _avatarStaleTimer = setInterval(function() {
    var now = performance.now();
    _avatarReceivers.forEach(function(entry, peerId) {
      if (now - entry.renderer.lastAt() > AVATAR_STALE_MS || !connections.get(peerId)) dropAvatarReceiver(peerId);
    });
    if (!_avatarReceivers.size) { clearInterval(_avatarStaleTimer); _avatarStaleTimer = null; }
  }, 1000);
}

// What a remote camera tile (and the camera viewer) shows. A live cut-out once
// it is ready, and while it is closing; no picture at all while keyed frames
// are arriving with nothing to cut them out (a frame of green is the one thing
// never to show); otherwise the stream as it arrived.
function displayVideoStreamFor(peerId, conn) {
  // An avatar camera has no stream of its own: we draw it here.
  var avatar = _avatarReceivers.get(peerId);
  if (avatar) return avatar.renderer.stream;
  var raw = (conn && conn.remoteVideoStream) || null;
  var entry = _keyedReceivers.get(peerId);
  if (entry && (entry.state === 'ready' || entry.state === 'closing') && keyedHandleAlive(entry.handle) &&
      entry.handle.stream) {
    return entry.handle.stream;
  }
  if (keyedFrameSeenRecently(peerId)) return null;
  return raw;
}

// The fallback viewer follows the tile's choice as a cut-out comes and goes.
function syncVideoViewerStream() {
  if (!_videoViewerPeerId || IS_TAURI_DESKTOP) return;
  var panel = document.getElementById('video-viewer-panel');
  var vid = document.getElementById('video-viewer-element');
  if (!panel || !vid || panel.classList.contains('hidden')) return;
  var conn = connections.get(_videoViewerPeerId);
  if (!conn || !(conn.remoteVideoStream || _avatarReceivers.has(_videoViewerPeerId))) return;
  var s = displayVideoStreamFor(_videoViewerPeerId, conn);
  if (vid.srcObject !== s) vid.srcObject = s;
}

// The local pipeline is struggling. Other people's scenes give way first, the
// newest one, before the pipeline steps its own segmentation rate down.
function shedKeyedReceiverForPressure() {
  var newestId = null, newest = null;
  _keyedReceivers.forEach(function(entry, peerId) {
    if (entry.state === 'closing') return;
    if (!newest || entry.token > newest.token) { newest = entry; newestId = peerId; }
  });
  if (!newest) return false;
  newest.shed = true;
  noteKeyedFailure(newestId, newest.offer && newest.offer.scene, newest.raw, KEYED_SHED_BACKOFF_MS);
  closeKeyedReceiver(newestId, newest, 'pressure');
  scheduleStageRelayout();
  return true;
}

function resetKeyedReceivers() {
  _keyedSfuSwitches.clear();
  Array.from(_keyedReceivers.keys()).forEach(dropKeyedReceiver);
  Array.from(_keyedProbes.keys()).forEach(dropKeyedProbe);
  if (_keyedReceiveTimer) { clearTimeout(_keyedReceiveTimer); _keyedReceiveTimer = null; }
}

// A peer left: its cut-out, its probe and anything it acked go with it. Its
// failures stay — "never again this session" means the session.
function forgetKeyedPeer(peerId) {
  _keyedSfuSwitches.delete(peerId);
  _keyedSfuPullHold.delete(peerId);
  dropKeyedReceiver(peerId);
  dropKeyedProbe(peerId);
  _keyedAcks.delete(peerId);
  _keyedOfferRate.delete(peerId);
}

// Leaving the room.
function resetKeyedState() {
  unpublishKeyedSfu();
  _keyedSfuWantedAt = 0;
  _keyedSfuRetryAt = 0;
  _keyedSfuPullHold.clear();
  resetKeyedReceivers();
  resetAvatarReceivers();
  _avatarRelayRate.clear();
  _keyedFailures.clear();
  _keyedAcks.clear();
  _keyedOfferRate.clear();
  if (_keyedSendTimer) { clearTimeout(_keyedSendTimer); _keyedSendTimer = null; }
  _keyedSentOffer = null;
  _keyedSentAt = 0;
  _keyedEpoch++;
  _keyedOfferLive = false;
  _keyedEpochTrack = null;
  _keyedDemand = 0;
  _keyedDemandStream = null;
  _keyedHostChangedAt = 0;
  armKeyedSendTick();
}

// --- Keyed camera: what the user is told ---------------------------------------
//
// The switch alone says nothing about whether it is doing anything — and in a
// room of three on the default routing, or with blur picked, it is not. One
// pure function decides, and two lines say it: under the switch in Settings
// (every state, since that is where the switch is), and in the background
// popover on your own tile — only while it is in use, with what that means, so
// a call is not told about a feature that is not there.

var KEYED_STATUS_TEXT = {
  'not-sharing': 'Not in use: your camera is off',
  'no-scene': 'Not in use: pick an animated scene',
  'own-scene': 'Not in use: a scene you added is sent as your picture (nobody else has the file)',
  'relay': 'Not in use: video goes through the relay, and nobody here can draw the scene from it',
  'no-capable-peer': 'Not in use: nobody here can draw the scene',
  'paused': 'Paused for now: everyone gets your usual picture'
};

function keyedStatus() {
  if (!keyedSubjectOnlyOn()) return { state: 'off' };
  if (!localVideoActive || !localVideoStream) return { state: 'inactive', reason: 'not-sharing' };
  if (videoBackgroundMode().indexOf('preset:') !== 0 || !localVideoStream._effectsProcessor) {
    return { state: 'inactive', reason: 'no-scene' };
  }
  var own = typeof VideoScenes !== 'undefined' && VideoScenes.byId(videoBackgroundMode().slice(7));
  if (own && own.custom) return { state: 'inactive', reason: 'own-scene' };
  var relay = localVideoViaRelay();
  if (relay && !anyPeerKeyableOverRelay()) return { state: 'inactive', reason: 'relay' };
  var st = null;
  if (keyedApi('keyedState')) {
    try { st = VideoEffects.keyedState(localVideoStream); } catch (e) { st = null; }
  }
  // The pipeline is holding keying back (green clothing, a covered corner…).
  if (st && !st.scene && st.reason) return { state: 'inactive', reason: 'paused' };
  var self = peer && peer.id;
  if (relay) {
    // Everybody gets our camera from the relay; those who said they draw the
    // scene pull the keyed track instead.
    var everyone = 0;
    connections.forEach(function(c, peerId) { if (peerId !== self) everyone++; });
    return { state: 'active', peers: keyedSfuReceiverCount(), of: everyone };
  }
  var kt = localKeyedTrack();
  var of = 0, on = 0, capable = 0;
  connections.forEach(function(c, peerId) {
    if (peerId === self) return;
    if (peerSupports(peerId, KEYED_VIDEO_CAP) && keyedRelayCapable(peerId)) capable++;
    var s = meshVideoSender(peerId);
    if (!s) return;
    of++;
    if (kt && s.track === kt) on++;
  });
  if (!capable) return { state: 'inactive', reason: 'no-capable-peer' };
  return { state: 'active', peers: on, of: of };
}

function keyedStatusText(st) {
  if (!st || st.state === 'off') return '';
  if (st.state === 'active') {
    if (!st.peers) return 'Starting: waiting for the others’ devices';
    return 'In use for ' + st.peers + ' of ' + st.of + (st.of === 1 ? ' person' : ' people');
  }
  return KEYED_STATUS_TEXT[st.reason] || '';
}

var KEYED_IN_USE_TIP = 'Let others draw my scene is on: their Voxal draws the scene behind you on their own ' +
  'device, in your light and turning with your camera, so it stays sharp on their screen instead of ' +
  'being squeezed into the video. You send them only yourself, over a plain green background. ' +
  'Everyone else gets your usual picture. Settings → Video turns it off.';

// The popover's line: only while somebody is actually drawing the scene.
function keyedPopoverText(st) {
  if (!st || st.state !== 'active' || !st.peers) return '';
  if (st.peers >= st.of) {
    return st.of === 1 ? tr('js.the_other_person_draws_this_scene_on_their_o', 'The other person draws this scene on their own device.')
                       : tr('js.everyone_here_draws_this_scene_on_their_own', 'Everyone here draws this scene on their own device.');
  }
  return st.peers + ' of ' + st.of + ' people draw this scene on their own device; the others see your usual picture.';
}

function renderKeyedStatus() {
  var st = keyedStatus();
  var text = keyedStatusText(st);
  var line = document.getElementById('settings-subject-only-status');
  if (line) {
    line.classList.toggle('hidden', !text);
    if (line.textContent !== text) line.textContent = text;
  }
  var pop = document.getElementById('video-bg-subject-only');
  if (pop) {
    var says = keyedPopoverText(st);
    var shown = !pop.classList.contains('hidden');
    pop.classList.toggle('hidden', !says);
    var words = pop.querySelector('.video-bg-subject-only-text');
    if (!words) {
      pop.textContent = '';
      words = document.createElement('span');
      words.className = 'video-bg-subject-only-text';
      pop.appendChild(words);
      var info = document.createElement('button');
      info.type = 'button';
      info.className = 'video-bg-info';
      info.textContent = 'i';
      info.setAttribute('aria-label', tr('js.what_this_means', 'What this means'));
      // A tap shows it too: on a phone there is no hover, and an (i) does
      // nothing else.
      if (keyedApi('attachTip')) VideoEffects.attachTip(info, KEYED_IN_USE_TIP, { click: true });
      info.addEventListener('click', function(e) { e.stopPropagation(); });
      pop.appendChild(info);
    }
    if (words.textContent !== says) words.textContent = says;
    if (shown !== !!says) positionVideoBackgroundPopover();
  }
}

// The switch was flipped here (renderSubjectOnly → setSubjectOnly → this
// hook). Turning it off moves every keyed peer back to the composite first and
// only then withdraws the offer — refreshKeyedSend()'s order.
function onSubjectOnlyChanged() {
  if (_videoBgSubjectOnly) { try { _videoBgSubjectOnly.sync(); } catch (e) { /* ignore */ } }
  refreshKeyedSend();
  renderKeyedStatus();
}

// --- Cloudflare SFU router (video/screen only) --------------------------------
//
// Mints a scoped, short-lived capability from /api/sfu-session, then proxies
// SDP negotiation through /api/sfu-track — the Cloudflare Realtime app secret
// never reaches this client (see api/sfu-session.js, api/sfu-track.js). The
// client<->Cloudflare RTCPeerConnection here is a plain, independent leg: one
// per (participant, kind, role) — publish and subscribe never share a session,
// which sidesteps needing Cloudflare session renegotiation support that has
// not been verified against a live account (see docs/video-routing.md open
// questions). Never used for audio.

// Capability tokens are minted with a TTL (SFU_CAPABILITY_TTL, 300s by default)
// and are scoped to {roomCode, participantId, kind, action} — all four stable
// for the life of a share. Minting a fresh one per publish/subscribe/retry
// ignored the TTL entirely and turned /api/sfu-session's per-IP rate limit
// (30/min) into a live hazard: every peer-list broadcast re-subscribed every
// viewer to every publisher, and several test peers behind one NAT share one
// budget. The mints that lost the race were the newest subscriptions — i.e. a
// new joiner's camera, black for everyone else.
//
// Cached per kind:action, re-minted only when the room, the participant or the
// remaining lifetime says it must be.
var _sfuCapabilityCache = {};
var _sfuCapabilityInFlight = {};
var SFU_CAPABILITY_RENEW_MARGIN_MS = 30000;

function clearSfuCapabilityCache() {
  _sfuCapabilityCache = {};
  _sfuCapabilityInFlight = {};
}

function _cachedCapability(kind, action) {
  var entry = _sfuCapabilityCache[kind + ':' + action];
  if (!entry) return null;
  // A host migration changes roomCode, and the server checks the tuple — a
  // token minted for the old room would simply be rejected.
  if (entry.roomCode !== roomCode || entry.participantId !== (peer && peer.id)) return null;
  if (Date.now() > entry.expiresAt - SFU_CAPABILITY_RENEW_MARGIN_MS) return null;
  return entry.minted;
}

function sfuMintCapability(kind, action) {
  var cached = _cachedCapability(kind, action);
  if (cached) return Promise.resolve(cached);

  // Subscribes are fired concurrently (one per publisher, off a single
  // peer-list), so caching only the RESULT still lets a burst all miss the
  // cache and mint in parallel — straight into the rate limit. Cache the
  // in-flight promise so a burst collapses into one request.
  var key = kind + ':' + action;
  if (_sfuCapabilityInFlight[key]) return _sfuCapabilityInFlight[key];

  var pending = _sfuMintCapabilityNow(kind, action).then(function(minted) {
    delete _sfuCapabilityInFlight[key];
    return minted;
  }, function(err) {
    delete _sfuCapabilityInFlight[key];
    throw err;
  });
  _sfuCapabilityInFlight[key] = pending;
  return pending;
}

async function _sfuMintCapabilityNow(kind, action) {
  var res = await fetch(sfuSessionUrl(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomCode: roomCode, participantId: peer.id, kind: kind, action: action }),
    cache: 'no-store'
  });
  if (res.status === 503) {
    noteSfuAvailability(false);
    throw Object.assign(new Error('SFU not configured on this deployment'), { code: 'not_configured' });
  }
  if (res.status === 429) {
    // Temporary and retryable — emphatically NOT "no SFU here". Marking the SFU
    // unavailable would demote the whole room to P2P over a transient limit.
    var retryAfter = Number(res.headers && res.headers.get && res.headers.get('Retry-After')) || 0;
    throw Object.assign(
      new Error('SFU capability rate-limited (HTTP 429)' + (retryAfter ? ', retry after ' + retryAfter + 's' : '')),
      { code: 'rate_limited', retryAfterMs: (retryAfter || 5) * 1000 }
    );
  }
  if (!res.ok) throw Object.assign(new Error('SFU session mint failed: HTTP ' + res.status), { code: 'mint_failed' });
  noteSfuAvailability(true);

  var minted = await res.json(); // { capability, expires_at, sfu_app_id }
  var expiresAt = Date.parse(minted && minted.expires_at);
  if (expiresAt) {
    _sfuCapabilityCache[kind + ':' + action] = {
      minted: minted,
      expiresAt: expiresAt,
      roomCode: roomCode,
      participantId: peer && peer.id
    };
  }
  return minted;
}

// Reads the SDP out of whatever shape Cloudflare returned — it may be a bare
// string or a {type, sdp} description depending on the leg.
function _sdpOf(description) {
  if (!description) return '';
  return typeof description === 'string' ? description : (description.sdp || '');
}

// A stable, human-readable track name, unique per publisher per kind so a
// subscriber can name exactly what it wants and the Cloudflare dashboard is
// readable. Voxal's own peer id — no Cloudflare concept leaks outward.
function sfuTrackNameFor(participantId, kind) {
  return participantId + '-' + kind;
}

async function sfuNegotiate(kind, action, offerSdp, minted, tracks, sessionId) {
  var res = await fetch(sfuTrackUrl(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      capability: minted.capability,
      roomCode: roomCode,
      participantId: peer.id,
      kind: kind,
      action: action,
      offer: offerSdp || undefined,
      sessionId: sessionId || undefined,
      // The instruction that actually routes media. Without it Cloudflare
      // negotiates a session and forwards nothing — a black tile.
      tracks: tracks
    }),
    cache: 'no-store'
  });
  if (!res.ok) {
    var detail = await res.json().catch(function() { return {}; });
    throw Object.assign(
      new Error('SFU negotiate failed: HTTP ' + res.status + (detail.detail ? ' — ' + detail.detail : '')),
      { code: 'negotiate_failed' }
    );
  }
  return res.json(); // { sessionId, sessionDescription, requiresImmediateRenegotiation, tracks }
}

async function sfuRenegotiate(kind, action, answerSdp, minted, sessionId) {
  var res = await fetch(sfuRenegotiateEndpoint(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      capability: minted.capability,
      roomCode: roomCode,
      participantId: peer.id,
      kind: kind,
      action: action,
      answer: answerSdp,
      sessionId: sessionId
    }),
    cache: 'no-store'
  });
  if (!res.ok) {
    var detail = await res.json().catch(function() { return {}; });
    throw Object.assign(
      new Error('SFU renegotiate failed: HTTP ' + res.status + (detail.detail ? ' — ' + detail.detail : '')),
      { code: 'renegotiate_failed' }
    );
  }
  return res.json();
}

// --- Simulcast through the SFU (camera only) ---------------------------------
//
// A relayed camera is published as two or three layers of one source, each
// with a RID that sorts best-first in ASCII ('f' full, 'h' half, 'q' quarter):
// that is the order Cloudflare's `asciibetical` policy steps down through when
// a receiver's link cannot carry its preferred layer. A screen share stays one
// layer — a half-size screen is unreadable, and `maintain-resolution` already
// trades frames for bits. The keyed track (sfuPublishKeyedTrack) stays one
// layer too: a quarter-size key edge is not worth sending.
//
// Codec: whatever the engine picks first (VP8 in Chromium). The SFU forwards
// one encoding to everybody and cannot transcode, so it must be one every
// receiver decodes; per-receiver codec choice is a mesh-only thing.
var SFU_SIMULCAST_LAYERS = [
  { rid: 'f', scaleResolutionDownBy: 1, share: 1 },
  { rid: 'h', scaleResolutionDownBy: 2, share: 0.3 },
  { rid: 'q', scaleResolutionDownBy: 4, share: 0.12 }
];

// A phone encodes every layer itself, on battery: two layers there.
function sfuSimulcastLayers() {
  return IS_MOBILE_DEVICE ? SFU_SIMULCAST_LAYERS.slice(0, 2) : SFU_SIMULCAST_LAYERS.slice();
}

function sfuSimulcastEncodings() {
  return sfuSimulcastLayers().map(function(l) {
    return { rid: l.rid, scaleResolutionDownBy: l.scaleResolutionDownBy };
  });
}

// The RIDs a publish leg is actually sending, read back from the sender after
// the answer. [] when it sends a single encoding.
function sfuPublishedRids(transceivers) {
  var rids = [];
  (transceivers || []).forEach(function(tr) {
    var sender = tr && tr.sender;
    if (!sender || !sender.track || sender.track.kind !== 'video' || typeof sender.getParameters !== 'function') return;
    try {
      var enc = sender.getParameters().encodings || [];
      if (enc.length > 1) enc.forEach(function(e) { if (e && e.rid) rids.push(e.rid); });
    } catch (_) {}
  });
  return rids;
}

// The bitrate cap of one simulcast layer, as a share of the camera's cap.
function sfuLayerBitrate(rid, cap) {
  var layer = SFU_SIMULCAST_LAYERS.filter(function(l) { return l.rid === rid; })[0];
  return Math.round(cap * (layer ? layer.share : 1));
}

// Which layer a receiver asks the SFU for. A desktop asks for the best and
// lets the SFU step down; a phone starts one layer lower — its tile is a
// phone screen, and it is the device most likely on a metered link.
function sfuPreferredRid(rids) {
  var sorted = (rids || []).slice().sort();
  if (!sorted.length) return null;
  return (IS_MOBILE_DEVICE && sorted.length > 1) ? sorted[1] : sorted[0];
}

// The `simulcast` object of a remote pull, or null for a one-layer track (an
// older publisher, or a peer-list relayed by a host that dropped `rids`) —
// then the pull is made exactly as before.
function sfuSimulcastPull(ref) {
  var rids = ref && Array.isArray(ref.rids) ? ref.rids : [];
  if (rids.length < 2) return null;
  return { preferredRid: sfuPreferredRid(rids), priorityOrdering: 'asciibetical', ridNotAvailable: 'asciibetical' };
}

async function sfuPublishTrack(kind, stream) {
  var minted = await sfuMintCapability(kind, 'publish');
  var pc = new RTCPeerConnection(); // client<->Cloudflare edge leg — STUN/TURN need unverified per docs/video-routing.md
  var trackName = sfuTrackNameFor(peer.id, kind);

  // Keep the transceivers: Cloudflare needs each track's `mid` to know which
  // m-line carries which named track. A camera goes up as simulcast layers
  // (sfuSimulcastEncodings), so each receiver can be forwarded the one its
  // link and screen can take, instead of the sender lowering quality for all.
  var encodings = kind === 'video' ? sfuSimulcastEncodings() : null;
  var transceivers = stream.getTracks().map(function(t) {
    var init = { direction: 'sendonly', streams: [stream] };
    if (encodings && t.kind === 'video') init.sendEncodings = encodings;
    try { return pc.addTransceiver(t, init); } catch (_) {
      delete init.sendEncodings; // an engine without simulcast: one layer, as before
      return pc.addTransceiver(t, init);
    }
  });
  var offer = await pc.createOffer();
  await pc.setLocalDescription(offer);

  var tracks = transceivers.map(function(tr) {
    return { location: 'local', mid: tr.mid, trackName: trackName };
  });
  var result = await sfuNegotiate(kind, 'publish', pc.localDescription.sdp, minted, tracks);
  await pc.setRemoteDescription({ type: 'answer', sdp: _sdpOf(result.sessionDescription) });

  _sfuPublishSessions[kind] = { pc: pc, cfSessionId: result.sessionId, trackName: trackName };
  var providerRef = { sessionId: result.sessionId, trackName: trackName };
  // Name the layers only once the answer has accepted them: an SFU or engine
  // that declined simulcast leaves ONE encoding, and a subscriber asking for a
  // RID that is not there gets nothing.
  var rids = sfuPublishedRids(transceivers);
  if (rids.length > 1) providerRef.rids = rids;
  _setTrackState(peer.id, kind, { state: 'published', topology: 'sfu', _providerRef: providerRef });
  devLog('[SFU] published ' + kind + ' as "' + trackName + '" in session ' + result.sessionId);
  _wireSfuReconnect(pc, kind, peer.id, 'publish', function() { return sfuRenegotiatePublish(kind, stream); });
  return providerRef;
}

function sfuUnpublishTrack(kind) {
  var session = _sfuPublishSessions[kind];
  if (session && session.pc) { try { session.pc.close(); } catch (_) {} }
  _sfuPublishSessions[kind] = null;
  _setTrackState(peer.id, kind, { state: 'unpublished' });
}

async function sfuRenegotiatePublish(kind, stream) {
  sfuUnpublishTrack(kind);
  var providerRef = await sfuPublishTrack(kind, stream);
  // A republish mints a NEW Cloudflare session, so every subscriber's
  // {sessionId, trackName} is now stale — re-announce or they keep pulling a
  // track that no longer exists (a black tile that "reconnected successfully").
  var topology = _localVideoTopology[kind] || { mode: 'sfu', reason: VIDEO_TOPOLOGY_REASON.PREFERENCE_ALLOW_SFU };
  announceLocalTrackTopology(kind, topology, providerRef);
  return providerRef;
}

function sfuPublishVideo(stream) { return sfuPublishTrack('video', stream); }
function sfuPublishScreen(stream) { return sfuPublishTrack('screen', stream); }
function sfuUnpublishVideo() { return sfuUnpublishTrack('video'); }
function sfuUnpublishScreen() { return sfuUnpublishTrack('screen'); }

// Subscribing needs the publisher's Cloudflare {sessionId, trackName}, which
// arrives over Voxal's own signaling as `providerRef`. Without naming the
// remote track there is nothing for Cloudflare to forward — the session
// connects and the tile stays black, which is exactly how this failed before.
function _normalizeProviderRef(providerRef) {
  if (!providerRef || typeof providerRef !== 'object') return null;
  if (!providerRef.sessionId || !providerRef.trackName) return null;
  var ref = { sessionId: providerRef.sessionId, trackName: providerRef.trackName };
  // Simulcast layer names (sfuPublishTrack). Untrusted like every peer field:
  // a few short alphanumeric RIDs, or nothing.
  if (Array.isArray(providerRef.rids)) {
    var rids = providerRef.rids.filter(function(r) {
      return typeof r === 'string' && /^[A-Za-z0-9]{1,8}$/.test(r);
    }).slice(0, 4);
    if (rids.length > 1) ref.rids = rids;
  }
  return ref;
}

// A peer-list is broadcast on every join, leave, prune and rename, so one lands
// mid-negotiation routinely. Without this guard each broadcast opened a SECOND
// peer connection for the same track: the first was orphaned but still live,
// still holding a Cloudflare session and still pulling media, and every attempt
// burned another capability mint against the per-IP rate limit — which, with
// several participants behind one address, is how a room ends up rate-limited.
var _sfuSubscribeInFlight = {};

function sfuSubscribeTrack(kind, publisherPeerId, providerRef) {
  var key = _trackRegistryKey(publisherPeerId, kind);
  var ref = _normalizeProviderRef(providerRef || _rememberedProviderRef(publisherPeerId, kind));
  var pending = _sfuSubscribeInFlight[key];
  if (pending && ref && pending.ref &&
      pending.ref.sessionId === ref.sessionId && pending.ref.trackName === ref.trackName) {
    return pending.promise;
  }
  var promise = _sfuSubscribeTrackNow(kind, publisherPeerId, providerRef);
  var settle = function() {
    if (_sfuSubscribeInFlight[key] && _sfuSubscribeInFlight[key].promise === promise) {
      delete _sfuSubscribeInFlight[key];
    }
  };
  promise.then(settle, settle);
  _sfuSubscribeInFlight[key] = { ref: ref, promise: promise };
  return promise;
}

async function _sfuSubscribeTrackNow(kind, publisherPeerId, providerRef) {
  var conn = connections.get(publisherPeerId);
  if (!conn) {
    // The ref is remembered, but nothing here retries — say so rather than
    // vanishing, which is indistinguishable from a black tile with no cause.
    devLog('[SFU] subscribe ' + kind + ' from ' + shortId(publisherPeerId) +
      ' skipped: no connection entry for that peer yet', 'warn');
    return;
  }

  var ref = _normalizeProviderRef(providerRef || _rememberedProviderRef(publisherPeerId, kind));
  if (!ref) {
    // Bail loudly instead of negotiating a transceiver that can never receive.
    devLog('[SFU] subscribe ' + kind + ' from ' + shortId(publisherPeerId) +
      ' skipped: publisher sent no track reference', 'warn');
    return;
  }

  var existing = _rememberedProviderRef(publisherPeerId, kind);
  var media = kind === 'video' ? conn.videoMedia : conn.screenMedia;
  if (media && existing && existing.sessionId === ref.sessionId && existing.trackName === ref.trackName) {
    var livePc = media.peerConnection;
    var dead = livePc && (livePc.connectionState === 'failed' || livePc.connectionState === 'closed' ||
                          livePc.iceConnectionState === 'failed');
    if (livePc && !dead) return; // already subscribed to exactly this track
  }
  // Replacing a subscription: close the old peer connection instead of orphaning
  // it. Overwriting conn.videoMedia left the previous one alive, holding a
  // Cloudflare session and still attached to the tile.
  if (media) _teardownRemoteTrack(publisherPeerId, kind);

  var minted = await sfuMintCapability(kind, 'subscribe');
  var pc = new RTCPeerConnection();
  var remoteStream = new MediaStream();
  // What a keyed cut-out remembers its failures by: the same for every pull
  // of this share, the keyed one included (syncKeyedSfuPull).
  remoteStream._keyedKey = 'sfu:' + publisherPeerId + ':' + ref.sessionId;
  pc.addEventListener('track', function(ev) {
    (ev.streams[0] ? ev.streams[0].getTracks() : [ev.track]).forEach(function(t) {
      if (!remoteStream.getTracks().includes(t)) remoteStream.addTrack(t);
    });
    if (kind === 'video') attachRemoteVideo(publisherPeerId, remoteStream);
    else attachRemoteScreen(publisherPeerId, remoteStream);
  });

  // No local transceiver and no local offer here: for a remote pull Cloudflare
  // describes the track it will forward, so it generates the offer.
  var pull = { location: 'remote', sessionId: ref.sessionId, trackName: ref.trackName };
  var simulcast = kind === 'video' ? sfuSimulcastPull(ref) : null;
  if (simulcast) pull.simulcast = simulcast;
  var result = await sfuNegotiate(kind, 'subscribe', null, minted, [pull]);

  var sdp = _sdpOf(result.sessionDescription);
  if (result.requiresImmediateRenegotiation && sdp) {
    // Cloudflare offered; answer it and hand the answer back to close the loop.
    await pc.setRemoteDescription({ type: 'offer', sdp: sdp });
    var answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await sfuRenegotiate(kind, 'subscribe', pc.localDescription.sdp, minted, result.sessionId);
  } else if (sdp) {
    await pc.setRemoteDescription({ type: 'answer', sdp: sdp });
  } else {
    throw Object.assign(new Error('SFU subscribe returned no session description'), { code: 'negotiate_failed' });
  }

  // Re-resolve rather than reusing the `conn` captured before the awaits above:
  // the peer may have left mid-negotiation, in which case this subscription has
  // no owner and its peer connection would leak.
  var live = connections.get(publisherPeerId);
  if (!live) {
    try { pc.close(); } catch (_) {}
    devLog('[SFU] subscribe ' + kind + ' from ' + shortId(publisherPeerId) +
      ' completed after the peer left — dropping it', 'warn');
    return;
  }

  var shim = { _sfu: true, peerConnection: pc, close: function() { try { pc.close(); } catch (_) {} } };
  // A relay pull that landed while this one negotiated (a keyed switch) would
  // otherwise be orphaned here, still pulling.
  var prior = kind === 'video' ? live.videoMedia : live.screenMedia;
  if (prior && prior._sfu && prior !== shim) { try { prior.close(); } catch (_) {} }
  if (kind === 'video') live.videoMedia = shim; else live.screenMedia = shim;
  var topologyPatch = {}; topologyPatch[kind + 'Topology'] = { mode: 'sfu', reason: VIDEO_TOPOLOGY_REASON.PREFERENCE_ALLOW_SFU };
  Object.assign(live, topologyPatch);
  _setTrackState(publisherPeerId, kind, { state: 'subscribed', topology: 'sfu', _providerRef: ref, error: null });
  delete _sfuSubscribeRetries[_trackRegistryKey(publisherPeerId, kind)];
  devLog('[SFU] subscribed to ' + kind + ' "' + ref.trackName + '" from ' + shortId(publisherPeerId));
  _wireSfuReconnect(pc, kind, publisherPeerId, 'subscribe', function() {
    return sfuSubscribeTrack(kind, publisherPeerId, ref);
  });
}

// Publishers announce their {sessionId, trackName} over signaling; remember it
// per peer so a resubscribe (reconnect, topology reconcile) doesn't need the
// original message again.
function _rememberProviderRef(publisherPeerId, kind, providerRef) {
  var ref = _normalizeProviderRef(providerRef);
  if (!ref) return null;
  _setTrackState(publisherPeerId, kind, { _providerRef: ref });
  return ref;
}

function _rememberedProviderRef(publisherPeerId, kind) {
  var track = _videoTrackRegistry.get(_trackRegistryKey(publisherPeerId, kind));
  return track ? track._providerRef : null;
}

// A failed subscription used to be a dev-log line and nothing else, so a viewer
// saw a black tile still badged "☁ Relayed" — indistinguishable from a working
// one. Record the failure on the track state (which the tile renders) and, for
// the one failure that is genuinely transient, retry with backoff rather than
// leaving the tile black until the publisher happens to republish.
var SFU_SUBSCRIBE_MAX_RETRIES = 5;
var _sfuSubscribeRetries = {};

function _sfuSubscribeFailed(kind, publisherPeerId, providerRef, err) {
  var message = (err && err.message) ? err.message : String(err);
  devLog('[SFU] subscribe ' + kind + ' from ' + shortId(publisherPeerId) + ' failed: ' + message, 'warn');
  _setTrackState(publisherPeerId, kind, { state: 'failed', error: message });

  if (!err || err.code !== 'rate_limited') return;
  var key = _trackRegistryKey(publisherPeerId, kind);
  var attempts = (_sfuSubscribeRetries[key] || 0) + 1;
  if (attempts > SFU_SUBSCRIBE_MAX_RETRIES) {
    devLog('[SFU] subscribe ' + kind + ' from ' + shortId(publisherPeerId) + ' giving up after ' + (attempts - 1) + ' retries', 'warn');
    return;
  }
  _sfuSubscribeRetries[key] = attempts;
  // Honour the server's Retry-After, backing further off each attempt.
  var delay = (err.retryAfterMs || 5000) * attempts;
  devLog('[SFU] subscribe ' + kind + ' from ' + shortId(publisherPeerId) + ' retrying in ' + Math.round(delay / 1000) + 's');
  setTimeout(function() {
    if (!inRoom || !connections.get(publisherPeerId)) return;
    sfuSubscribeTrack(kind, publisherPeerId, providerRef).then(function() {
      delete _sfuSubscribeRetries[key];
    }).catch(function(e2) { _sfuSubscribeFailed(kind, publisherPeerId, providerRef, e2); });
  }, delay);
}

function sfuSubscribeVideo(publisherPeerId, providerRef) {
  return sfuSubscribeTrack('video', publisherPeerId, providerRef).catch(function(e) {
    _sfuSubscribeFailed('video', publisherPeerId, providerRef, e);
  });
}
function sfuSubscribeScreen(publisherPeerId, providerRef) {
  return sfuSubscribeTrack('screen', publisherPeerId, providerRef).catch(function(e) {
    _sfuSubscribeFailed('screen', publisherPeerId, providerRef, e);
  });
}

function sfuUnsubscribeTrack(kind, publisherPeerId) {
  var conn = connections.get(publisherPeerId);
  var media = conn && (kind === 'video' ? conn.videoMedia : conn.screenMedia);
  if (media && media.close) { try { media.close(); } catch (_) {} }
  _videoTrackRegistry.delete(_trackRegistryKey(publisherPeerId, kind));
}

// Drop whatever is currently carrying a remote track, whichever topology it is.
// `conn.videoMedia`/`screenMedia` holds a PeerJS MediaConnection on the mesh and
// the SFU subscription shim on the relay; both expose `.close()`, so one
// teardown covers a migration in either direction.
//
// Deliberately NOT detachRemoteVideo/detachRemoteScreen: those also clear
// `videoActive`/`screenActive`, and that flag means "this peer is sharing" —
// signaling state owned by video-offer/video-stop, not by whichever transport
// happens to be carrying the pixels. `videoStageTiles()` skips any peer whose
// `videoActive` is false, so clearing it here made the publisher vanish from the
// stage for the whole migration and never come back: nothing on the subscribe
// path sets it again. That is what made a peer joining an already-relayed room
// see nobody at all.
function _teardownRemoteTrack(publisherPeerId, kind) {
  _videoTrackRegistry.delete(_trackRegistryKey(publisherPeerId, kind));
  if (kind === 'video') detachRemoteVideoTransport(publisherPeerId);
  else detachRemoteScreenTransport(publisherPeerId);
}

/**
 * Viewer side of a video-offer/screen-offer.
 *
 * A re-announcement is not necessarily a fresh share: the publisher may have
 * MIGRATED this track between the mesh and the SFU mid-call, because the room
 * crossed the size threshold (see reconcileVideoTopologyForRoster). Whatever was
 * carrying it before has to be torn down first, or the viewer ends up holding
 * two live streams for one track and rendering whichever arrived last.
 *
 * Returns the normalized mode so the host can relay it. An absent or
 * unrecognized topology is always read as 'p2p' — the always-available path —
 * and never inferred as 'sfu'.
 */
function applyRemoteTrackTopology(publisherPeerId, kind, rawTopology, providerRef) {
  var mode = rawTopology === 'sfu' ? 'sfu' : 'p2p';
  var conn = connections.get(publisherPeerId);
  var prev = conn ? (kind === 'video' ? conn.videoTopology : conn.screenTopology) : null;
  var ref = _normalizeProviderRef(providerRef);
  var prevRef = _rememberedProviderRef(publisherPeerId, kind);

  // A republish re-announces the same track (sfuRenegotiatePublish does exactly
  // this), and churning a healthy subscription on that would drop video for no
  // reason. Only the {sessionId, trackName} actually changing means "resubscribe".
  //
  // For the SFU case "unchanged" also requires that a subscription actually
  // exists: the ref is remembered before the subscribe is attempted, so a failed
  // attempt (a rate-limited mint, say) would otherwise look identical to a
  // healthy one and never be retried — a permanently black tile.
  var media = conn && (kind === 'video' ? conn.videoMedia : conn.screenMedia);
  var unchanged = !!prev && prev.mode === mode && (
    mode === 'p2p' ||
    (!!media && !!ref && !!prevRef && ref.sessionId === prevRef.sessionId && ref.trackName === prevRef.trackName)
  );

  if (conn) {
    var next = { mode: mode, reason: VIDEO_TOPOLOGY_REASON.PREFERENCE_ALLOW_SFU };
    if (kind === 'video') conn.videoTopology = next; else conn.screenTopology = next;
  }
  if (unchanged) return mode;

  if (prev) {
    devLog('[SFU] remote ' + kind + ' from ' + shortId(publisherPeerId) + ': ' +
      prev.mode + ' -> ' + mode + ', dropping the old path');
    _teardownRemoteTrack(publisherPeerId, kind);
  }

  if (mode === 'sfu' && publisherPeerId !== (peer && peer.id)) {
    _rememberProviderRef(publisherPeerId, kind, providerRef);
    if (kind === 'video') sfuSubscribeVideo(publisherPeerId, providerRef);
    else sfuSubscribeScreen(publisherPeerId, providerRef);
  }
  // mode === 'p2p' needs no equivalent call: the publisher's MediaConnection
  // arrives on its own through the ordinary peer.on('call') path.
  return mode;
}

// --- SFU reconnection (video/screen only; never touches roomState/host migration) ---
//
// Confirmed pre-existing gap this does NOT fix: there is no ICE-restart or
// MediaConnection-failure recovery anywhere else in this codebase, for audio
// or P2P video/screen. This state machine is scoped exclusively to the new
// SFU RTCPeerConnections created above.
var SFU_RECONNECT_MAX_ATTEMPTS = 5;
var SFU_RECONNECT_BASE_DELAY_MS = 1500;

function _wireSfuReconnect(pc, kind, participantId, role, renegotiate) {
  if (!pc) return;
  var attempts = 0;
  var settled = false;
  pc.addEventListener('iceconnectionstatechange', function onChange() {
    var state = pc.iceConnectionState;
    if (state === 'connected' || state === 'completed') {
      attempts = 0;
      return;
    }
    if (state === 'disconnected') {
      _setTrackState(participantId, kind, { state: 'reconnecting' });
      devLog('[SFU] ' + role + ' ' + kind + ' for ' + shortId(participantId) + ' disconnected', 'warn');
      return;
    }
    if ((state === 'failed' || state === 'closed') && !settled) {
      if (attempts >= SFU_RECONNECT_MAX_ATTEMPTS) {
        settled = true;
        _setTrackState(participantId, kind, { state: 'error' });
        devLog('[SFU] ' + role + ' ' + kind + ' for ' + shortId(participantId) + ' reconnect exhausted after ' + attempts + ' attempts', 'warn');
        pc.removeEventListener('iceconnectionstatechange', onChange);
        // Feed the failure back so a persistently unhealthy SFU doesn't keep
        // getting recommended by the topology selector for future publishes.
        noteSfuAvailability(false);
        return;
      }
      attempts++;
      var delay = SFU_RECONNECT_BASE_DELAY_MS * attempts;
      devLog('[SFU] ' + role + ' ' + kind + ' for ' + shortId(participantId) + ' retrying in ' + delay + 'ms (attempt ' + attempts + '/' + SFU_RECONNECT_MAX_ATTEMPTS + ')', 'warn');
      setTimeout(function() {
        if (settled) return;
        renegotiate().catch(function(e) {
          devLog('[SFU] ' + role + ' ' + kind + ' reconnect attempt failed: ' + (e && e.message ? e.message : e), 'warn');
        });
      }, delay);
    }
  });
}

function handleIncomingScreenCall(call) {
  call.answer(new MediaStream(), videoAnswerOptions());
  call.on('stream', function(remote) {
    attachRemoteScreen(call.peer, remote);
    markPeerScreenActive(call.peer, true);
  });
  call.on('close', function() {
    var conn = connections.get(call.peer);
    if (conn && conn.screenMedia === call) {
      conn.screenMedia = null;
      conn.remoteScreenStream = null;
      conn.screenActive = false;
      if (_screenViewerPeerId === call.peer) closeScreenViewer();
      updatePeerList();
    }
  });
  call.on('error', function(err) { console.warn('[screen-call]', err); });
  var conn = connections.get(call.peer);
  if (conn) conn.screenMedia = call;
}

function attachRemoteScreen(peerId, remoteStream) {
  var conn = connections.get(peerId);
  if (conn) conn.remoteScreenStream = remoteStream;
  updatePeerList();
  if (_screenViewerPeerId === peerId) {
    openScreenViewer(peerId);
  }
}

function detachRemoteScreen(peerId) {
  detachRemoteScreenTransport(peerId);
  var conn = connections.get(peerId);
  if (conn) conn.screenActive = false;
  if (_screenViewerPeerId === peerId) closeScreenViewer();
  updatePeerList();
}

// Transport half of detachRemoteScreen: drop the stream and whatever is
// carrying it, but leave `screenActive` and the open viewer alone. Used when the
// share is still live and only its route is changing (mesh <-> SFU), so the
// viewer re-attaches on its own once the new subscription delivers a track.
function detachRemoteScreenTransport(peerId) {
  var conn = connections.get(peerId);
  if (!conn) return;
  if (conn.screenMedia) {
    try { conn.screenMedia.close(); } catch (_) {}
    conn.screenMedia = null;
  }
  conn.remoteScreenStream = null;
  updatePeerList();
}

function markPeerScreenActive(peerId, active) {
  var conn = connections.get(peerId);
  if (conn) conn.screenActive = active;
  if (!active && _screenViewerPeerId === peerId) closeScreenViewer();
  updatePeerList();
}

function handleIncomingVideoCall(call) {
  // Always answer with empty stream — we send our video via our own outgoing call
  call.answer(new MediaStream(), videoAnswerOptions());
  call.on('stream', function(remote) {
    attachRemoteVideo(call.peer, remote);
    markPeerVideoActive(call.peer, true);
  });
  call.on('close', function() {
    // Only detach if this call is still the active incoming connection
    var conn = connections.get(call.peer);
    if (conn && conn.videoMedia === call) {
      conn.videoMedia = null;
      conn.remoteVideoStream = null;
      conn.videoActive = false;
      if (_videoViewerPeerId === call.peer) closeVideoViewer();
      updatePeerList();
    }
  });
  call.on('error', function(err) { console.warn('[video-call]', err); });
  var conn = connections.get(call.peer);
  if (conn) conn.videoMedia = call;
}

function attachRemoteVideo(peerId, remoteStream) {
  var conn = connections.get(peerId);
  if (conn) conn.remoteVideoStream = remoteStream;
  updatePeerList();
  // Re-open viewer if it's already pointing at this peer (e.g. reconnect)
  if (_videoViewerPeerId === peerId) {
    openVideoViewer(peerId);
  }
}

function detachRemoteVideo(peerId) {
  dropAvatarReceiver(peerId);
  detachRemoteVideoTransport(peerId);
  var conn = connections.get(peerId);
  if (conn) conn.videoActive = false;
  if (_videoViewerPeerId === peerId) closeVideoViewer();
  updatePeerList();
}

// Transport half of detachRemoteVideo — see detachRemoteScreenTransport.
function detachRemoteVideoTransport(peerId) {
  var conn = connections.get(peerId);
  if (!conn) return;
  if (conn.videoMedia) {
    try { conn.videoMedia.close(); } catch (_) {}
    conn.videoMedia = null;
  }
  conn.remoteVideoStream = null;
  updatePeerList();
}

function markPeerVideoActive(peerId, active) {
  var conn = connections.get(peerId);
  if (conn) conn.videoActive = active;
  if (!active && _videoViewerPeerId === peerId) closeVideoViewer();
  updatePeerList();
}

function openVideoViewer(peerId) {
  var conn = connections.get(peerId);
  if (!conn || !(conn.remoteVideoStream || _avatarReceivers.has(peerId))) return;
  _videoViewerPeerId = peerId;
  _videoPopoutWindow = null;

  // On Tauri desktop, open directly in pop-out window (no integrated panel)
  if (IS_TAURI_DESKTOP) {
    popOutVideoViewer();
    return;
  }

  var panel = document.getElementById('video-viewer-panel');
  var vid   = document.getElementById('video-viewer-element');
  if (!panel || !vid) return;
  // What the tile would show: a keyed sender is drawn through our own cut-out.
  vid.srcObject = displayVideoStreamFor(peerId, conn);
  var title = document.getElementById('video-viewer-title');
  if (title) title.textContent = '📹 ' + (conn.pseudo || 'Camera');
  panel.classList.remove('hidden', 'pip-active');
  _videoFpsIntervalId = _stopFpsOverlay(_videoFpsIntervalId, 'video-viewer-fps');
  _videoFpsIntervalId = _startFpsOverlay('video-viewer-element', 'video-viewer-fps');
  if (!IS_NATIVE_MOBILE && /Mobi|Android/i.test(navigator.userAgent)) {
    if (panel.requestFullscreen) panel.requestFullscreen().catch(function() {});
  }
}

function openScreenViewer(peerId) {
  var conn = connections.get(peerId);
  if (!conn || !conn.remoteScreenStream) return;
  _screenViewerPeerId = peerId;
  _screenPopoutWindow = null;

  if (IS_TAURI_DESKTOP) {
    popOutScreenViewer();
    return;
  }

  var panel = document.getElementById('screen-viewer-panel');
  var vid   = document.getElementById('screen-viewer-element');
  if (!panel || !vid) return;
  vid.srcObject = conn.remoteScreenStream;
  var title = document.getElementById('screen-viewer-title');
  if (title) title.textContent = '🖥 ' + (conn.pseudo || 'Screen');
  panel.classList.remove('hidden', 'pip-active');
  _screenFpsIntervalId = _stopFpsOverlay(_screenFpsIntervalId, 'screen-viewer-fps');
  _screenFpsIntervalId = _startFpsOverlay('screen-viewer-element', 'screen-viewer-fps');
  if (!IS_NATIVE_MOBILE && /Mobi|Android/i.test(navigator.userAgent)) {
    if (panel.requestFullscreen) panel.requestFullscreen().catch(function() {});
  }
}

var _videoLoopbackPC = null;
var _videoPopoutUnlisten = null;

function popOutVideoViewer() {
  if (!_videoViewerPeerId) return;
  var conn = connections.get(_videoViewerPeerId);
  var stream = conn && conn.remoteVideoStream;
  if (!conn || !stream) return;

  // Web/mobile (non-Tauri): use Picture-in-Picture API
  if (!IS_TAURI_DESKTOP) {
    var vid = document.getElementById('video-viewer-element');
    if (vid) {
      if (document.pictureInPictureEnabled && vid.requestPictureInPicture) {
        vid.requestPictureInPicture().then(function() {
          var panel = document.getElementById('video-viewer-panel');
          if (panel) panel.classList.add('pip-active');
        }).catch(function(e) {
          console.warn('[video] PiP failed:', e.message);
          showCopyToast(tr('js.picture_in_picture_not_available', 'Picture-in-Picture not available'));
        });
      } else if (vid.webkitSetPresentationMode) {
        vid.webkitSetPresentationMode('picture-in-picture');
        let panel = document.getElementById('video-viewer-panel');
        if (panel) panel.classList.add('pip-active');
      } else {
        showCopyToast(tr('js.picture_in_picture_not_available', 'Picture-in-Picture not available'));
      }
    }
    return;
  }

  // Tauri: open a WebviewWindow and relay video via WebRTC loopback + Tauri events
  var tauriEvent = window.__TAURI__.event;
  var peerName = (conn.pseudo || 'Camera');

  // Register listener FIRST, then open window to avoid race
  tauriEvent.listen('video-popup-signal', async function(ev) {
    var msg = ev.payload;
    if (msg.type === 'ready') {
      // Re-resolved now, like the screen pop-out: by the time the window is up,
      // a keyed sender's cut-out may have become (or stopped being) the picture.
      // Nothing to show (keyed frames and no cut-out) means relaying nothing.
      var freshConn = connections.get(_videoViewerPeerId);
      var shown = freshConn ? displayVideoStreamFor(_videoViewerPeerId, freshConn) : null;
      if (!shown) return;
      _videoLoopbackPC = new RTCPeerConnection();
      shown.getTracks().forEach(function(t) { _videoLoopbackPC.addTrack(t, shown); });
      var offer = await _videoLoopbackPC.createOffer();
      await _videoLoopbackPC.setLocalDescription(offer);
      await new Promise(function(resolve) {
        if (_videoLoopbackPC.iceGatheringState === 'complete') return resolve();
        _videoLoopbackPC.onicecandidate = function(ev) { if (!ev.candidate) resolve(); };
      });
      tauriEvent.emit('video-main-signal', {
        type: 'offer',
        sdp: { type: _videoLoopbackPC.localDescription.type, sdp: _videoLoopbackPC.localDescription.sdp }
      });
    }
    if (msg.type === 'answer') {
      if (_videoLoopbackPC) {
        await _videoLoopbackPC.setRemoteDescription(new RTCSessionDescription(msg.sdp));
      }
    }
    if (msg.type === 'pop-in') {
      _cleanupLoopback();
      _videoViewerPeerId = null;
    }
  }).then(function(unlisten) {
    _videoPopoutUnlisten = unlisten;
    // Get video dimensions from the track
    var videoTrack = stream.getVideoTracks()[0];
    var settings = videoTrack ? videoTrack.getSettings() : {};
    var vw = settings.width || 640;
    var vh = settings.height || 480;
    // Cap to reasonable window size
    if (vw > 1280) { vh = Math.round(vh * 1280 / vw); vw = 1280; }
    // Open the popup AFTER listener is ready
    var WebviewWindow = window.__TAURI__.webviewWindow.WebviewWindow;
    var popWin = new WebviewWindow('video-popup', {
      url: 'video-popup.html',
      title: peerName,
      width: vw,
      height: vh,
      resizable: true,
      alwaysOnTop: true,
    });
    _videoPopoutWindow = popWin;
    popWin.once('tauri://destroyed', function() {
      _cleanupLoopback();
      _videoViewerPeerId = null;
    });
    popWin.once('tauri://error', function(e) {
      console.error('[video] Window creation error:', e);
      _cleanupLoopback();
    });
  }).catch(function(err) {
    console.error('[video] Failed to set up pop-out:', err);
  });

  var panel = document.getElementById('video-viewer-panel');
  if (panel) panel.classList.add('hidden');
}

function _cleanupLoopback() {
  if (_videoLoopbackPC) { _videoLoopbackPC.close(); _videoLoopbackPC = null; }
  if (_videoPopoutUnlisten) { _videoPopoutUnlisten(); _videoPopoutUnlisten = null; }
}

var _screenLoopbackPC = null;
var _screenPopoutUnlisten = null;

function popOutScreenViewer() {
  if (!_screenViewerPeerId) return;
  var conn = connections.get(_screenViewerPeerId);
  var stream = conn && conn.remoteScreenStream;
  if (!conn || !stream) return;

  // Web/mobile (non-Tauri): use Picture-in-Picture API
  if (!IS_TAURI_DESKTOP) {
    var vid = document.getElementById('screen-viewer-element');
    if (vid) {
      if (document.pictureInPictureEnabled && vid.requestPictureInPicture) {
        vid.requestPictureInPicture().then(function() {
          var panel = document.getElementById('screen-viewer-panel');
          if (panel) panel.classList.add('pip-active');
        }).catch(function(e) {
          showCopyToast(tr('js.picture_in_picture_not_available', 'Picture-in-Picture not available'));
        });
      } else {
        showCopyToast(tr('js.picture_in_picture_not_available', 'Picture-in-Picture not available'));
      }
    }
    return;
  }

  // Tauri: open a WebviewWindow for screen share
  var tauriEvent = window.__TAURI__.event;
  var peerName = (conn.pseudo || 'Screen') + ' — Screen';

  tauriEvent.listen('screen-popup-signal', async function(ev) {
    var msg = ev.payload;
    if (msg.type === 'ready') {
      var freshConn = connections.get(_screenViewerPeerId);
      var freshStream = freshConn && freshConn.remoteScreenStream;
      if (!freshStream || !freshStream.getVideoTracks().length) {
        console.warn('[screen] No video tracks in screen stream');
        return;
      }
      _screenLoopbackPC = new RTCPeerConnection();
      freshStream.getTracks().forEach(function(t) { _screenLoopbackPC.addTrack(t, freshStream); });
      var offer = await _screenLoopbackPC.createOffer();
      await _screenLoopbackPC.setLocalDescription(offer);
      await new Promise(function(resolve) {
        if (_screenLoopbackPC.iceGatheringState === 'complete') return resolve();
        _screenLoopbackPC.onicecandidate = function(ev) { if (!ev.candidate) resolve(); };
      });
      tauriEvent.emit('screen-main-signal', {
        type: 'offer',
        sdp: { type: _screenLoopbackPC.localDescription.type, sdp: _screenLoopbackPC.localDescription.sdp }
      });
    }
    if (msg.type === 'answer') {
      if (_screenLoopbackPC) {
        await _screenLoopbackPC.setRemoteDescription(new RTCSessionDescription(msg.sdp));
      }
    }
    if (msg.type === 'pop-in') {
      _cleanupScreenLoopback();
      _screenViewerPeerId = null;
    }
  }).then(function(unlisten) {
    _screenPopoutUnlisten = unlisten;
    var videoTrack = stream.getVideoTracks()[0];
    var settings = videoTrack ? videoTrack.getSettings() : {};
    var vw = settings.width || 1280;
    var vh = settings.height || 720;
    if (vw > 1920) { vh = Math.round(vh * 1920 / vw); vw = 1920; }
    var WebviewWindow = window.__TAURI__.webviewWindow.WebviewWindow;
    var popWin = new WebviewWindow('screen-popup', {
      url: 'screen-popup.html',
      title: peerName,
      width: vw,
      height: vh,
      resizable: true,
      alwaysOnTop: true,
    });
    _screenPopoutWindow = popWin;
    popWin.once('tauri://destroyed', function() {
      _cleanupScreenLoopback();
      _screenViewerPeerId = null;
    });
    popWin.once('tauri://error', function(e) {
      console.error('[screen] Window creation error:', e);
      _cleanupScreenLoopback();
    });
  }).catch(function(err) {
    console.error('[screen] Failed to set up pop-out:', err);
  });

  var panel = document.getElementById('screen-viewer-panel');
  if (panel) panel.classList.add('hidden');
}

function _cleanupScreenLoopback() {
  if (_screenLoopbackPC) { _screenLoopbackPC.close(); _screenLoopbackPC = null; }
  if (_screenPopoutUnlisten) { _screenPopoutUnlisten(); _screenPopoutUnlisten = null; }
}

// Called by the popup when user clicks "Pop In" or closes the popup
window._voxalVideoPopIn = function() {
  _videoPopoutWindow = null;
  window._voxalVideoStream = null;
  if (_videoViewerPeerId) {
    openVideoViewer(_videoViewerPeerId);
  }
};

function closeVideoViewer() {
  _videoFpsIntervalId = _stopFpsOverlay(_videoFpsIntervalId, 'video-viewer-fps');
  var panel = document.getElementById('video-viewer-panel');
  var vid   = document.getElementById('video-viewer-element');
  if (panel) { panel.classList.add('hidden'); panel.classList.remove('pip-active'); }
  if (vid) vid.srcObject = null;
  if (document.pictureInPictureElement) {
    document.exitPictureInPicture().catch(function() {});
  }
  if (_videoPopoutWindow && !_videoPopoutWindow.closed) {
    _videoPopoutWindow.close();
  }
  _videoPopoutWindow = null;
  window._voxalVideoStream = null;
  _cleanupLoopback();
  _videoViewerPeerId = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(function() {});
}

function closeScreenViewer() {
  _screenFpsIntervalId = _stopFpsOverlay(_screenFpsIntervalId, 'screen-viewer-fps');
  var panel = document.getElementById('screen-viewer-panel');
  var vid   = document.getElementById('screen-viewer-element');
  if (panel) { panel.classList.add('hidden'); panel.classList.remove('pip-active'); }
  if (vid) vid.srcObject = null;
  if (_screenPopoutWindow && !_screenPopoutWindow.closed) {
    _screenPopoutWindow.close();
  }
  _screenPopoutWindow = null;
  _cleanupScreenLoopback();
  _screenViewerPeerId = null;
}

function resetVideoState() {
  _videoFpsIntervalId  = _stopFpsOverlay(_videoFpsIntervalId, 'video-viewer-fps');
  _screenFpsIntervalId = _stopFpsOverlay(_screenFpsIntervalId, 'screen-viewer-fps');
  stopVideoShare();
  stopScreenShare();
  // Close any SFU subscriptions to other peers' video/screen — these are
  // independent RTCPeerConnections to Cloudflare, not PeerJS connections, so
  // leaving the room doesn't tear them down on its own.
  connections.forEach(function(c, peerId) {
    if (c.videoTopology && c.videoTopology.mode === 'sfu') sfuUnsubscribeTrack('video', peerId);
    if (c.screenTopology && c.screenTopology.mode === 'sfu') sfuUnsubscribeTrack('screen', peerId);
  });
  _videoTrackRegistry.clear();
  _sfuSubscribeInFlight = {};
  // Re-read rather than force: leaving a room must not overwrite the user's
  // (or the host's last) choice. The forced `true` here was prototype scaffolding.
  videoModeEnabled = readVideoModeEnabled();
  localVideoActive = false;
  localVideoStream = null;
  localScreenActive = false;
  localScreenStream = null;
  _videoViewerPeerId = null;
  _screenViewerPeerId = null;
  if (_videoPopoutWindow && !_videoPopoutWindow.closed) _videoPopoutWindow.close();
  _videoPopoutWindow = null;
  if (_screenPopoutWindow && !_screenPopoutWindow.closed) _screenPopoutWindow.close();
  _screenPopoutWindow = null;
  _stagePinnedKey = null;
  // Session state that belongs to the call, not to the user: every room starts
  // on the front camera with the screen free to sleep again.
  _cameraFacing = 'user';
  _cameraFlipSupported = false;
  _localCameraSuspended = false;
  syncBackgroundTilt();
  releaseStageWakeLock();
  closeStagePanels();
  // Choosing not to watch someone is scoped to the room you chose it in.
  _hiddenStageKeys.clear();
  // Grid membership and speaking order describe one call and nothing else.
  _stageGridKeys = [];
  _stageRibbonKeys = [];
  _speakerRecency.clear();
  _speakerSeq = 0;
  window._voxalVideoStream = null;
  connections.forEach(function(c) {
    c.videoMedia = null;
    c.videoMediaOut = null;
    c.remoteVideoStream = null;
    c.videoActive = false;
    c.screenMedia = null;
    c.screenMediaOut = null;
    c.remoteScreenStream = null;
    c.screenActive = false;
  });
  // Every cut-out we draw for others, and everything we said or were told
  // about keyed video, belongs to this call.
  resetKeyedState();
  closeVideoViewer();
  closeScreenViewer();
  updateVideoStage();
  updateVideoModeUI();
}

// --- End video / screen sharing helpers --------------------------------------

function leaveRoom() {
  var returnTinyRoomId = IS_TINY_EMBED ? (_invitePendingRoomId || roomDisplayCode() || roomCode || '') : '';
  var returnTinyPeerCount = IS_TINY_EMBED ? currentRoomPeerCount() : 0;
  saveRejoinSnapshot();
  saveChatLog();
  toggleChatPanel(false);
  resetVideoState();
  // If this host is the last participant in a published lobby, delete it from the API
  if (isHost && _publishSecret && connections.size === 0) {
    unpublishRoom();
  } else {
    clearPublishState();
  }
  inRoom = false; freeHandMode = false; isTalking = false;
  _pendingTalkingStart = false;
  // Restore the name to what it was before any room-forced rename.
  if (_preRenameMyPseudo !== null) {
    setMyPseudo(_preRenameMyPseudo, { silentAnnounce: true });
    _preRenameMyPseudo = null;
  }
  if (_preRenameAnonPseudo !== null && _anonymousProfile) {
    _anonymousProfile.pseudo = _preRenameAnonPseudo;
    _preRenameAnonPseudo = null;
  }
  connectingToHostId = null;
  ++_hostConnGeneration; // invalidate any pending retry timers
  _lastHostHeartbeatAt = 0;
  roomState = ROOM_STATE_IDLE;
  _migrationExcluded.clear();
  _migrationCandidateId = null;
  _lastAuthoritativePeerIds = null;
  _authoritativeSuccessorIds = [];
  stopMigrationSettle();
  stopStatsPolling();
  resetRosterReconcileState();
  resetBandwidthHistory();
  clearSfuCapabilityCache(); // tokens are scoped to {roomCode, participantId}
  _sfuSubscribeRetries = {};
  publishNetworkUsage();  // let an open preferences window show its empty state
  renderNetUsagePanel();  // …and the in-page modal, if it is the one open
  closeStatsPopover();
  closeDeviceInfoPopover();
  _hostDebugMode = false;
  _hostJitterMs = null;
  cancelAudioCheck();
  resetRemoteLogState();
  updateDebugConsentBanner();
  stopHostHeartbeat();
  stopHostHeartbeatMonitor();
  stopPeerHeartbeat();
  stopPeerHeartbeatSweep();
  knownPeerIds.clear();
  resetChatState();
  closeCommandPalette();   // every action in it is a room action
  releaseAudioFocus();
  nativePTTLeave();
  stopKeepAlive();
  publishRoomActive(false);
  localStorage.removeItem('active-room-code');
  if (activeChannel) { deleteSession(); activeChannel = null; }
  activeChannelRoomId = null;
  Array.from(connections.keys()).forEach(removePeer);
  stopMicStreamFully(stream);
  if (peer) peer.destroy();
  peer = null; stream = null; audioTrack = null;
  isHost = false; roomCode = '';
  document.querySelectorAll('audio[id^="audio-"]').forEach(function(el) { el.remove(); });
  resetAudioRouteOnLeave();
  iframeEmit({ type: 'left' });
  if (IS_TINY_EMBED && returnTinyRoomId) {
    showTinyInviteConnect(returnTinyRoomId, returnTinyPeerCount);
    return;
  }
  showScreen('home');
}

// --- Host migration ----------------------------------------------------------

var HOST_CONNECT_TIMEOUT    = 8000; // per-attempt timeout
var HOST_RETRY_DELAY        = 1500; // delay between retries
// Retries before giving up on the elected new host and re-electing. This budget
// must outlast how long the elected deputy can take to actually assume the host
// role after the old host vanishes — worst case the heartbeat timeout
// (HOST_HEARTBEAT_TIMEOUT_MS, ~7s) plus becomeHost(). Until the deputy is host
// it redirects/closes our connection, so too small a budget makes a survivor
// abandon the rightful deputy and self-promote → split-brain. ~8 × 1.5s ≈ 12s.
var HOST_MAX_RETRIES        = 8;    // retries before re-electing
var MIGRATION_SETTLE_MS     = 8000; // grace period for peers to reconnect to new host
var _migrationSettleTimer   = null;

function isMigrationSettling() {
  return !!_migrationSettleTimer;
}

function stopMigrationSettle() {
  if (_migrationSettleTimer) {
    clearTimeout(_migrationSettleTimer);
    _migrationSettleTimer = null;
  }
}

function startMigrationSettle() {
  stopMigrationSettle();
  _migrationSettleTimer = setTimeout(function() {
    _migrationSettleTimer = null;
    if (!inRoom || !isHost) return;
    // Grace period over — prune peers that never reconnected and re-broadcast clean list
    broadcastHostPeerLists();
  }, MIGRATION_SETTLE_MS);
}

// Ensure every peer we know about has at least a placeholder entry in connections
// so they stay visible in the peer list while reconnecting after host migration.
function ensurePlaceholdersForKnownPeers() {
  knownPeerIds.forEach(function(peerId) {
    if (!peerId || (peer && peer.id === peerId)) return;
    if (connections.has(peerId)) return;
    connections.set(peerId, { data: null, media: null, pseudo: shortId(peerId), pseudoColor: null, talking: false });
  });
}

function migrationPeerAlias(peerId) {
  if (!peerId) return '';
  if (peer && peer.id === peerId) return (myPseudo || '').trim();
  const conn = connections.get(peerId);
  return conn && conn.pseudo ? String(conn.pseudo).trim() : '';
}

function migrationAliasCounts() {
  const counts = new Map();

  function addAlias(alias) {
    if (!alias) return;
    counts.set(alias, (counts.get(alias) || 0) + 1);
  }

  addAlias((myPseudo || '').trim());
  connections.forEach(function(conn) {
    addAlias(conn && conn.pseudo ? String(conn.pseudo).trim() : '');
  });

  return counts;
}

function migrationPeerLabel(peerId) {
  if (!peerId) return 'none';
  const alias = migrationPeerAlias(peerId);
  if (!alias) return shortId(peerId) + ' [' + peerId + ']';
  const aliasCounts = migrationAliasCounts();
  if ((aliasCounts.get(alias) || 0) > 1) return alias + ' [' + peerId + ']';
  return alias;
}

function migrationCandidatesLabel(candidates) {
  if (!candidates || !candidates.length) return 'none';
  return candidates.map(migrationPeerLabel).join(', ');
}

function initiateHostMigration(failedOrOldHostId) {
  if (!inRoom) return;

  // Case A: starting migration from connected state
  if (roomState === ROOM_STATE_CONNECTED) {
    const oldHostId = failedOrOldHostId || roomCode;
    if (oldHostId !== roomCode) {
      return; // stale, not from current host
    }
    roomState = ROOM_STATE_MIGRATING;
    _migrationExcluded = new Set([oldHostId]);
    _migrationCandidateId = null;
    connectingToHostId = null;

    // Cleanup OLD HOST only — keep audio mesh and other peer state
    forgetPeer(oldHostId);
    const oldConn = connections.get(oldHostId);
    if (oldConn) {
      if (oldConn.data) { try { oldConn.data.close(); } catch (_) {} }
      if (oldConn.media) { try { oldConn.media.close(); } catch (_) {} }
      connections.delete(oldHostId);
      detachAudio(oldHostId);
    }
    playGoodbye();
    proceedWithHostElection();
    return;
  }

  // Case B: candidate failed during ongoing migration
  if (roomState === ROOM_STATE_MIGRATING) {
    if (failedOrOldHostId && failedOrOldHostId === _migrationCandidateId) {
      _migrationExcluded.add(failedOrOldHostId);
      _migrationCandidateId = null;
      console.warn('[migration] Candidate ' + migrationPeerLabel(failedOrOldHostId) + ' failed; re-electing.');
      proceedWithHostElection();
    }
    // else: stale event, ignore
    return;
  }
}

function proceedWithHostElection() {
  if (!inRoom || !peer) return;
  const candidates = preferredSuccessorCandidates(roomCode).filter(function(id) {
    return !_migrationExcluded.has(id);
  });
  const newHostId = candidates[0] || null;
  const nextDeputyId = newHostId ? preferredSuccessorCandidates(roomCode).filter(function(id) {
    return id !== newHostId && !_migrationExcluded.has(id);
  })[0] || null : null;

  console.warn(
    '[migration] Self ' + migrationPeerLabel(peer.id) +
    '. Candidates: ' + migrationCandidatesLabel(candidates) +
    '. Elected: ' + migrationPeerLabel(newHostId) +
    '. Next deputy: ' + migrationPeerLabel(nextDeputyId) + '.'
  );

  if (!newHostId) {
    console.warn('[migration] No host candidate remains, leaving room.');
    leaveRoom();
    return;
  }

  if (newHostId === peer.id) {
    becomeHost();
  } else {
    connectToNewHost(newHostId);
  }
  updatePeerList();
}

function becomeHost() {
  connectingToHostId = null;
  roomState = ROOM_STATE_CONNECTED;
  _migrationExcluded.clear();
  _migrationCandidateId = null;
  isHost = true;
  roomCode = peer.id;
  _lastHostHeartbeatAt = 0;
  stopPeerHeartbeat();
  stopHostHeartbeatMonitor();
  startPeerHeartbeatSweep();
  ensurePlaceholdersForKnownPeers();
  startMigrationSettle();
  startHostHeartbeat();
  publishRoomActive(true);
  localStorage.setItem('active-room-code', peer.id);
  console.log(
    '[migration] This peer became host: ' + migrationPeerLabel(peer.id) +
    '. Deputy is now ' + migrationPeerLabel(currentDeputyId() || null) + '.'
  );
  iframeEmit({ type: 'host-changed', roomCode: peer.id, isSelf: true });
  saveRejoinSnapshot();
  updateRoomHeader();
  updatePeerList();
  // Broadcast full authoritative state to existing peers.
  broadcastHostPeerLists();
  // peer.on('connection') is already wired in joinRoom() and will route here
  // since isHost is now true

  // If the room was published as a public lobby, update the API with our new peer ID.
  if (_publishedRoomId && _publishSecret) {
    // Original host flow: POST with secret updates voxal_room_code.
    publishRoom().catch(function(e) { console.warn('[migration] re-publish failed:', e.message); });
  } else if (_publishedRoomId) {
    // PATCH-claimed room (no secret) — register ourselves as the new host.
    tauriFetch(ANONYMOUS_ROOMS_BASE + '/by-code/' + encodeURIComponent(_publishedRoomId), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voxal_room_code: peer.id }),
    }).then(function(r) { return r.ok ? r.json() : null; })
      .then(function(data) {
        if (data && data.room_code) { _publishedRoomId = data.room_code; updateRoomHeader(); }
      })
      .catch(function(e) { console.warn('[migration] PATCH host failed:', e.message); });
  }
  if (activeChannel) {
    syncPresenceChannelSession();
  }
}

// --- Protocol version / skew detection ---------------------------------------

// The `hello` a joiner sends to a host (and re-sends to a new host on migration).
// It is authoritative for its sender, which is why the keyed-camera capability
// and the live offer ride in it: every new host learns both on each reconnect,
// whatever was lost on the way.
function helloMessage() {
  return {
    type: 'hello',
    pseudo: pseudoForPeer(),
    pseudoColor: pseudoColorForSelf(),
    protocolVersion: PROTOCOL_VERSION,
    appVersion: VOXAL_VERSION,
    caps: localCaps(),
    keyedOffer: currentOffer()
  };
}

var _sawNewerProtocol = false;
var _versionWarned = new Set(); // dedupe skew warnings (peer-list repeats often)

// Record a remote peer's advertised protocol/app version and warn on skew. A
// missing protocolVersion means a peer from before versioning (treated as 0).
// If anyone is on a NEWER protocol than us, we're the outdated one → hint once.
function noteRemoteVersion(label, remoteProtocol, remoteApp, peerId) {
  var remote = parseInt(remoteProtocol, 10);
  if (!isFinite(remote)) remote = 0;
  if (peerId) {
    var conn = connections.get(peerId);
    if (conn) connections.set(peerId, Object.assign({}, conn, { protocolVersion: remote, appVersion: remoteApp || null }));
  }
  if (remote !== PROTOCOL_VERSION) {
    var key = (peerId || label) + ':' + remote;
    if (!_versionWarned.has(key)) {
      _versionWarned.add(key);
      console.warn('[version] ' + (label || 'peer') + ' on protocol v' + remote +
        ' (app ' + (remoteApp || '?') + ') — local is protocol v' + PROTOCOL_VERSION + ' (app ' + VOXAL_VERSION + ')');
    }
  }
  if (remote > PROTOCOL_VERSION && !_sawNewerProtocol) {
    _sawNewerProtocol = true;
    maybeShowOutdatedHint();
  }
}

// One-time, non-blocking nudge when a peer is on a newer protocol. Desktop/mobile
// auto-update (Tauri updater / Capgo OTA) on next launch; this mainly helps web.
function maybeShowOutdatedHint() {
  try { showCopyToast(tr('js.a_newer_version_of_voxal_is_available_refres', 'A newer version of Voxal is available — refresh to update.')); } catch (_) {}
}

function buildHostPeerList(excludedPeerId) {
  // During the migration settle window, include all known peers so non-host peers
  // don't see a blank roster while reconnecting. After the settle, use only peers
  // with open data connections.
  var peerIds = (!isHost || isMigrationSettling()) ? Array.from(knownPeerIds) : hostConnectedPeerIds();
  return peerIds
    .filter(function(id) { return id !== excludedPeerId; })
    .map(function(id) {
      const conn = connections.get(id);
      const pseudo = (conn && conn.pseudo ? String(conn.pseudo).trim() : '') || shortId(id);
      var entry = { id: id, pseudo: pseudo, pseudoColor: conn && conn.pseudoColor ? conn.pseudoColor : null };
      if (conn && conn.videoActive) {
        entry.videoActive = true;
        if (conn.videoTopology && conn.videoTopology.mode === 'sfu') {
          entry.videoTopology = 'sfu';
          // A late joiner gets no mesh call for an SFU sharer, so it needs the
          // publisher's {sessionId, trackName} to subscribe on its own.
          entry.videoProviderRef = _rememberedProviderRef(id, 'video') || undefined;
        }
      }
      if (conn && conn.screenActive) {
        entry.screenActive = true;
        if (conn.screenTopology && conn.screenTopology.mode === 'sfu') {
          entry.screenTopology = 'sfu';
          entry.screenProviderRef = _rememberedProviderRef(id, 'screen') || undefined;
        }
      }
      if (conn && conn.protocolVersion != null) entry.protocolVersion = conn.protocolVersion;
      if (conn && conn.appVersion) entry.appVersion = conn.appVersion;
      // Only when known: a migration placeholder knows neither, and saying
      // nothing is what stops a receiver from forgetting what it was told.
      if (conn && Array.isArray(conn.caps)) entry.caps = conn.caps;
      if (conn && conn.keyedOffer !== undefined) entry.keyedOffer = conn.keyedOffer;
      return entry;
    });
}

function connectToNewHost(newHostId) {
  connectingToHostId = newHostId;
  _migrationCandidateId = newHostId;
  rememberPeer(newHostId);
  stopHostHeartbeat();
  stopPeerHeartbeatSweep();
  console.log('[migration] Preparing connection to elected host ' + migrationPeerLabel(newHostId) + '.');
  updateRoomHeader();
  _attemptHostConnection(newHostId, HOST_MAX_RETRIES);
}

function _attemptHostConnection(targetHostId, retriesLeft) {
  if (!inRoom || !peer || peer.destroyed) return;
  if (targetHostId !== _migrationCandidateId) return;

  var gen = ++_hostConnGeneration;
  var hostData = peer.connect(targetHostId, { reliable: true });
  if (!hostData) {
    // peer.connect() returns undefined when the peer is disconnected from the
    // signaling broker. Try to reconnect to the broker, then retry / re-elect.
    console.warn('[migration] peer.connect returned undefined (broker disconnected). Reconnecting…');
    try { if (peer && !peer.destroyed && peer.disconnected) peer.reconnect(); } catch (_) {}
    if (!inRoom) return;
    if (retriesLeft > 0) {
      setTimeout(function() { _attemptHostConnection(targetHostId, retriesLeft - 1); }, HOST_RETRY_DELAY);
    } else {
      _migrationExcluded.add(targetHostId);
      _migrationCandidateId = null;
      proceedWithHostElection();
    }
    return;
  }
  var receivedPeerList = false;
  var opened = false;
  var handled = false;

  console.log(
    '[migration] Connecting to host ' + migrationPeerLabel(targetHostId) +
    '. Gen: ' + gen + '. Retries left: ' + retriesLeft + '.'
  );

  // Timeout if connection doesn't open
  var timer = setTimeout(function() {
    if (gen !== _hostConnGeneration) return;
    console.warn('[migration] Connection to ' + migrationPeerLabel(targetHostId) + ' timed out before opening.');
    if (!opened && !handled) hostData.close();
  }, HOST_CONNECT_TIMEOUT);

  hostData.on('open', function() {
    if (gen !== _hostConnGeneration) { hostData.close(); return; }
    opened = true;
    clearTimeout(timer);
    hostData.send(helloMessage());
  });

  hostData.on('data', function(msg) {
    if (gen !== _hostConnGeneration) return;

    if (msg && msg.type === 'pseudo-assigned') {
      applyAssignedSelfProfile(msg.pseudo, msg.pseudoColor || null);
      return;
    }

    if (msg && msg.type === 'peer-list') {
      receivedPeerList = true;
      _migrationCandidateId = null;
      _migrationExcluded.clear();
      roomState = ROOM_STATE_CONNECTED;
      roomCode = targetHostId;
      isHost = false;
      connectingToHostId = null;
      clearPublishState();
      noteHostHeartbeat();
      startHostHeartbeatMonitor();
      stopPeerHeartbeatSweep();
      startPeerHeartbeat();
      publishRoomActive(true);
      localStorage.setItem('active-room-code', targetHostId);
      iframeEmit({ type: 'host-changed', roomCode: targetHostId, isSelf: false });
      updateRoomHeader();
      var prev = connections.get(targetHostId) || { media: null, pseudoColor: null, talking: false };
      connections.set(targetHostId, Object.assign({}, prev, {
        data: hostData,
        pseudo: msg.hostPseudo || shortId(targetHostId),
        pseudoColor: msg.hostPseudoColor || null
      }));
      console.log('[migration] Connected to new host ' + migrationPeerLabel(targetHostId) + '. Received peer-list.');
      // The transcript belongs to a room whose code is now this new host's id,
      // and anything the old host never echoed back has to go out again.
      saveChatLog();
      resendPendingChat();
      // A new host lists peers it has not heard from yet: for its settle window
      // their silence about a keyed offer means "not known", not "none".
      _keyedHostChangedAt = Date.now();
      safeHandleHostMessage(msg);
      // Whatever we said about keyed video went to a host that is gone.
      resendKeyedAcks();
      return;
    }

    if (receivedPeerList) safeHandleHostMessage(msg);
  });

  hostData.on('close', function() {
    clearTimeout(timer);
    if (gen !== _hostConnGeneration) return;
    if (handled) return;

    if (receivedPeerList) {
      // Was live then dropped — host died during our session
      handled = true;
      stopPeerHeartbeat();
      console.warn('[migration] Connection to host ' + migrationPeerLabel(targetHostId) + ' closed after receiving peer-list.');
      if (inRoom) initiateHostMigration(targetHostId);
      return;
    }

    // Never received peer-list — connection failed before success
    handled = true;
    if (!inRoom) return;
    if (retriesLeft > 0) {
      console.warn('[migration] Failed to connect to ' + migrationPeerLabel(targetHostId) + '. Retrying (' + retriesLeft + ' left).');
      setTimeout(function() {
        _attemptHostConnection(targetHostId, retriesLeft - 1);
      }, HOST_RETRY_DELAY);
    } else {
      console.warn('[migration] Failed to connect to ' + migrationPeerLabel(targetHostId) + '. No retries remain, re-electing.');
      _migrationExcluded.add(targetHostId);
      _migrationCandidateId = null;
      proceedWithHostElection();
    }
  });

  hostData.on('error', function(err) {
    console.warn('[migration] Host connection error: ' + (err && err.message ? err.message : String(err)));
  });
}

function connectToHost(hostId, opts) {
  var redirectsLeft = opts.redirectsLeft || 0;
  var onInitialJoinResolve = opts.onInitialJoinResolve || null;
  var onInitialJoinReject = opts.onInitialJoinReject || null;

  if (!peer || peer.destroyed) return;

  var gen = ++_hostConnGeneration;
  var hostData = peer.connect(hostId, { reliable: true });
  if (!hostData) {
    // peer.connect() returns undefined when disconnected from the broker.
    console.warn('[initial] peer.connect returned undefined (broker disconnected). Reconnecting…');
    try { if (peer && !peer.destroyed && peer.disconnected) peer.reconnect(); } catch (_) {}
    if (onInitialJoinReject) onInitialJoinReject(new Error('Lost connection to the signaling server. Please try again.'));
    return;
  }
  var receivedPeerList = false;
  var redirected = false;
  var opened = false;
  var handled = false;

  console.log(
    '[initial] Connecting to host ' + migrationPeerLabel(hostId) +
    '. Gen: ' + gen + '. Redirects left: ' + redirectsLeft + '.'
  );
  devLog('→ DC to ' + hostId + ' (gen ' + gen + ')');

  // Timeout if connection doesn't open
  var timer = setTimeout(function() {
    if (gen !== _hostConnGeneration) return;
    console.warn('[initial] Connection to ' + migrationPeerLabel(hostId) + ' timed out before opening.');
    devLog('✗ DC timed out (8s)', 'warn');
    if (!opened && !handled) {
      handled = true;
      hostData.close();
      if (onInitialJoinReject) onInitialJoinReject(new Error('Could not reach host — connection timed out.'));
    }
  }, HOST_CONNECT_TIMEOUT);

  hostData.on('open', function() {
    if (gen !== _hostConnGeneration) { hostData.close(); return; }
    opened = true;
    clearTimeout(timer);
    devLog('✓ DC open → hello sent');
    hostData.send(helloMessage());
  });

  hostData.on('data', function(msg) {
    if (gen !== _hostConnGeneration) return;

    // Handle redirect
    if (msg && msg.type === 'redirect') {
      if (!msg.hostId) {
        if (onInitialJoinReject && !handled) {
          handled = true;
          onInitialJoinReject(new Error('Received redirect without a host id.'));
        }
        return;
      }
      if (msg.hostId === hostId) {
        if (onInitialJoinReject && !handled) {
          handled = true;
          onInitialJoinReject(new Error('Received a redirect back to the same host.'));
        }
        return;
      }
      if (redirectsLeft <= 0) {
        if (onInitialJoinReject && !handled) {
          handled = true;
          onInitialJoinReject(new Error('Too many host redirects while joining.'));
        }
        return;
      }
      redirected = true;
      console.log('[initial] ' + migrationPeerLabel(hostId) + ' redirected to ' + migrationPeerLabel(msg.hostId) + '.');
      devLog('↻ Redirected to ' + msg.hostId);
      resetKnownPeers([msg.hostId]);
      hostData.close();
      connectToHost(msg.hostId, { redirectsLeft: redirectsLeft - 1, onInitialJoinResolve: onInitialJoinResolve, onInitialJoinReject: onInitialJoinReject });
      return;
    }

    // Handle peer-list (join success)
    if (msg && msg.type === 'peer-list') {
      receivedPeerList = true;
      if (!peer || peer.destroyed) return; // cancelled mid-join
      devLog('✓ Joined! ' + (msg.peers ? msg.peers.length : 0) + ' peer(s) in room');
      finishJoin(hostId, hostData);
      safeHandleHostMessage(msg);
      if (onInitialJoinResolve) onInitialJoinResolve(peer.id);
      return;
    }

    if (msg && msg.type === 'pseudo-assigned') {
      applyAssignedSelfProfile(msg.pseudo, msg.pseudoColor || null);
      return;
    }

    // Pass other messages to host handler (after peer-list received)
    if (receivedPeerList) safeHandleHostMessage(msg);
  });

  hostData.on('close', function() {
    clearTimeout(timer);
    if (gen !== _hostConnGeneration) return;
    if (handled) return;

    if (receivedPeerList) {
      // Was live (joined) then dropped — host actually died
      stopPeerHeartbeat();
      console.warn('[initial] Connection to host ' + migrationPeerLabel(hostId) + ' closed after receiving peer-list.');
      if (inRoom) initiateHostMigration(hostId);
      return;
    }

    // Never received peer-list — connection failed before joining
    handled = true;
    devLog('✗ DC closed before joining', 'warn');
    if (redirected) return;
    if (onInitialJoinReject) onInitialJoinReject(new Error('Connection to host closed before joining.'));
  });

  hostData.on('error', function(err) {
    var msg = err && err.message ? err.message : String(err);
    console.warn('[initial] Host connection error: ' + msg);
    devLog('✗ DC error: ' + msg, 'error');
  });
}

function handleIncomingCall(call) {
  // Route video calls to the video handler
  if (call.metadata && call.metadata.type === 'video') {
    handleIncomingVideoCall(call);
    return;
  }
  // Route screen share calls to the screen handler
  if (call.metadata && call.metadata.type === 'screen') {
    handleIncomingScreenCall(call);
    return;
  }
  call.answer(stream || new MediaStream(), audioCallOptions());
  call.on('stream', function(remote) {
    attachAudio(call.peer, remote);
    const prev = connections.get(call.peer) || { data: null, pseudo: shortId(call.peer), pseudoColor: null, talking: false };
    connections.set(call.peer, Object.assign({}, prev, { media: call }));
    applyAudioTuningToPeer(call.peer);
    updatePeerList();
  });
  call.on('close', function() { clearPeerMedia(call.peer); });
  call.on('error', function(err) { console.warn('[call]', err); });
}

// --- Host logic --------------------------------------------------------------

function sendHostPeerList(dataConn, excludedPeerId) {
  if (!dataConn) return;
  var successorIds = reconcileHostSuccessorIds();
  var hostProfile = selfPseudoProfile();
  var selfConn = excludedPeerId ? connections.get(excludedPeerId) : null;
  dataConn.send({
    type: 'peer-list',
    peers: buildHostPeerList(excludedPeerId),
    hostId: peer.id,
    hostPseudo: hostProfile.pseudo,
    hostPseudoColor: hostProfile.pseudoColor || null,
    selfPseudo: selfConn && selfConn.pseudo ? selfConn.pseudo : null,
    selfPseudoColor: selfConn && selfConn.pseudoColor ? selfConn.pseudoColor : null,
    hostVideoActive: localVideoActive,
    hostScreenActive: localScreenActive,
    hostVideoTopology: (_localVideoTopology.video && _localVideoTopology.video.mode === 'sfu') ? 'sfu' : 'p2p',
    hostScreenTopology: (_localVideoTopology.screen && _localVideoTopology.screen.mode === 'sfu') ? 'sfu' : 'p2p',
    hostVideoProviderRef: _rememberedProviderRef(peer.id, 'video') || undefined,
    hostScreenProviderRef: _rememberedProviderRef(peer.id, 'screen') || undefined,
    // The offer as last put on the wire, so a peer-list never overtakes a
    // video-keyed still waiting behind the sender queue.
    hostCaps: localCaps(),
    hostKeyedOffer: _keyedSentOffer || null,
    videoModeEnabled: videoModeEnabled,
    debugMode: isDevModeEnabled(),
    jitterMs: hostJitterBroadcastMs(),
    deputyId: successorIds[0] || null,
    successorIds: successorIds,
    protocolVersion: PROTOCOL_VERSION,
    appVersion: VOXAL_VERSION
  });
  dataConn.send({
    type: 'heartbeat',
    at: Date.now(),
    debugMode: isDevModeEnabled(),
    jitterMs: hostJitterBroadcastMs(),
    deputyId: successorIds[0] || null,
    successorIds: successorIds
  });
}

function broadcastHostPeerLists() {
  // Don't prune ghost peers during the migration settle window — they may still reconnect.
  if (!isMigrationSettling()) pruneHostGhostPeers('broadcast-peer-list');
  connections.forEach(function(conn, peerId) {
    if (!conn || !conn.data) return;
    sendHostPeerList(conn.data, peerId);
  });
  // Keep the deputy in sync with the room secret whenever successor chain changes
  if (_publishedRoomId) {
    broadcastRoomPublished();
    schedulePublishRefresh();
  }
  if (activeChannel) {
    schedulePresenceRefresh();
  }
}

function handleJoinerDataConnection(dataConn) {
  const joinerId = dataConn.peer;

  dataConn.on('open', function() {
    const previous = connections.get(joinerId);
    dataConn._voxalExistingPeer = !!previous;
    rememberPeer(joinerId);
    const existing = previous || { media: null, pseudo: shortId(joinerId), pseudoColor: null, talking: false };
    connections.set(joinerId, Object.assign({}, existing, {
      data: dataConn,
      pseudo: existing.pseudo || shortId(joinerId),
      lastHeartbeatAt: Date.now()
    }));
    if (previous && previous.data && previous.data !== dataConn) {
      console.warn('[host] Replacing duplicate data connection from ' + migrationPeerLabel(joinerId) + '.');
      previous.data.close();
    }
  });

  dataConn.on('data', function(msg) {
    if (!isCurrentPeerDataConnection(joinerId, dataConn)) return;
    if (!msg || typeof msg !== 'object') return; // ignore malformed packets
    notePeerHeartbeat(joinerId, msg.at ? msg.at : Date.now());
    // The one message that arrives ~24 times a second: out of the chain early.
    if (msg.type === 'avatar-frame') { relayAvatarFrameAtHost(joinerId, msg.f, msg.h); return; }
    if (msg.type === 'hello') {
      rememberPeer(joinerId);
      const requestedPseudo = msg.pseudo || shortId(joinerId);
      const canonical = canonicalizePeerProfile(joinerId, requestedPseudo, msg.pseudoColor || null);
      const pseudo = canonical.pseudo;
      const existing = connections.get(joinerId) || { data: dataConn, media: null, pseudoColor: null, talking: false };
      connections.set(joinerId, Object.assign({}, existing, {
        pseudo: pseudo,
        pseudoColor: canonical.pseudoColor,
        // Authoritative for its sender: an older app that says nothing has
        // no capability and no offer, rather than whatever we last heard.
        caps: sanitizeCaps(msg.caps) || [],
        keyedOffer: sanitizeKeyedOffer(msg.keyedOffer)
      }));
      noteRemoteVersion('joiner ' + shortId(joinerId), msg.protocolVersion, msg.appVersion, joinerId);

      sendDataIfOpen(dataConn, {
        type: 'pseudo-assigned',
        pseudo: pseudo,
        pseudoColor: canonical.pseudoColor
      });
      sendHostPeerList(dataConn, joinerId);

      // The transcript so far. Served from the host's own replica, which is why
      // a migration needs to hand nothing over — see the chat section.
      if (chatLog.length) {
        sendDataIfOpen(dataConn, {
          type: 'chat-history',
          messages: chatLog.map(serializeChatMessage)
        });
      }

      // Inform joiner of the public lobby ID if the room is published
      if (_publishedRoomId) {
        var isDeputy = (joinerId === currentDeputyId());
        dataConn.send({ type: 'room-published', roomId: _publishedRoomId, secret: isDeputy ? (_publishSecret || null) : null });
      }

      // Inform joiner of video mode if enabled
      if (videoModeEnabled) {
        dataConn.send({ type: 'video-mode', enabled: true });
      }

      if (!dataConn._voxalExistingPeer) {
        connections.forEach(function(c, id) {
          if (id !== joinerId && c.data) sendDataIfOpen(c.data, {
            type: 'peer-joined',
            peerId: joinerId,
            pseudo: pseudo,
            pseudoColor: canonical.pseudoColor
          });
        });
        playCarillon();
      }
      // Always broadcast updated peer-list to all existing peers so they receive
      // the latest successorIds (deputy chain). Without this, existing peers only
      // see peer-joined (which carries no successorIds) and keep stale election
      // state — causing split-brain if the host dies right after the new join.
      broadcastHostPeerLists();

      // If host has active video over P2P, call the newcomer. When the host's
      // video is on the SFU, skip the mesh "call" entirely — the newcomer picks
      // it up on its own via peer-list's videoTopology:'sfu' (see the joiner-side
      // peer-list handler) instead of being called.
      var hostVideoIsSfu = _localVideoTopology.video && _localVideoTopology.video.mode === 'sfu';
      if (localVideoActive && localVideoStream && !hostVideoIsSfu && !avatarSending()) {
        var videoCall = peer.call(joinerId, localVideoStream, videoCallOptions('video'));
        if (videoCall) {
          tuneVideoCall(videoCall, 'camera');
          var jConn = connections.get(joinerId);
          if (jConn) jConn.videoMediaOut = videoCall;
          videoCall.on('stream', function(remote) {
            var ex = connections.get(joinerId);
            if (!ex || !ex.remoteVideoStream || !ex.remoteVideoStream.active) {
              attachRemoteVideo(joinerId, remote);
            }
          });
          videoCall.on('close', function() {
            var jc = connections.get(joinerId);
            if (jc && jc.videoMediaOut === videoCall) jc.videoMediaOut = null;
          });
        }
      }
      // Tell other P2P video-active peers to call the newcomer. An SFU-topology
      // sharer needs no such nudge — the newcomer subscribes to it directly.
      connections.forEach(function(c, id) {
        var isSfu = c.videoTopology && c.videoTopology.mode === 'sfu';
        if (id !== joinerId && c.videoActive && !isSfu && c.data) {
          sendDataIfOpen(c.data, { type: 'video-call-peer', peerId: joinerId });
        }
      });

      // Same P2P-vs-SFU split for the host's own screen share.
      var hostScreenIsSfu = _localVideoTopology.screen && _localVideoTopology.screen.mode === 'sfu';
      if (localScreenActive && localScreenStream && !hostScreenIsSfu) {
        var screenCall = peer.call(joinerId, localScreenStream, videoCallOptions('screen'));
        if (screenCall) {
          tuneVideoCall(screenCall, 'screen');
          var jConn2 = connections.get(joinerId);
          if (jConn2) jConn2.screenMediaOut = screenCall;
          screenCall.on('close', function() {
            var jc2 = connections.get(joinerId);
            if (jc2 && jc2.screenMediaOut === screenCall) jc2.screenMediaOut = null;
          });
        }
      }
      // Tell other P2P screen-active peers to call the newcomer.
      connections.forEach(function(c, id) {
        var isSfu = c.screenTopology && c.screenTopology.mode === 'sfu';
        if (id !== joinerId && c.screenActive && !isSfu && c.data) {
          sendDataIfOpen(c.data, { type: 'screen-call-peer', peerId: joinerId });
        }
      });

      updatePeerList();

    } else if (msg.type === 'heartbeat') {
      return;

    } else if (msg.type === 'talking') {
      updatePeerTalking(joinerId, msg.active);
      connections.forEach(function(c, id) {
        if (id !== joinerId && c.data) sendDataIfOpen(c.data, { type: 'talking', peerId: joinerId, active: msg.active });
      });
    } else if (msg.type === 'pseudo') {
      const requestedPseudo = msg.pseudo || shortId(joinerId);
      const canonical = canonicalizePeerProfile(joinerId, requestedPseudo, msg.pseudoColor || null);
      const pseudo = canonical.pseudo;
      const existing = connections.get(joinerId) || { data: dataConn, media: null, pseudoColor: null, talking: false };
      connections.set(joinerId, Object.assign({}, existing, {
        pseudo: pseudo,
        pseudoColor: canonical.pseudoColor
      }));
      sendDataIfOpen(dataConn, {
        type: 'pseudo-assigned',
        pseudo: pseudo,
        pseudoColor: canonical.pseudoColor
      });
      updatePeerList();
      connections.forEach(function(c, id) {
        if (id !== joinerId && c.data) sendDataIfOpen(c.data, {
          type: 'peer-renamed',
          peerId: joinerId,
          pseudo: pseudo,
          pseudoColor: canonical.pseudoColor
        });
      });
    } else if (msg.type === 'video-offer') {
      // Relay to all other peers, forwarding the sender's routing topology so
      // everyone knows whether to expect a MediaConnection or to subscribe via
      // the SFU. Never inferred/defaulted to 'sfu' — an absent/unrecognized
      // value is treated as 'p2p', the always-available path.
      markPeerVideoActive(joinerId, true);
      // The host is a viewer too, just like any other peer — this both applies
      // the topology locally (migrating off the old path when it changed) and
      // hands back the normalized mode to relay.
      var voTopology = applyRemoteTrackTopology(joinerId, 'video', msg.topology, msg.providerRef);
      connections.forEach(function(c, id) {
        if (id !== joinerId && c.data) {
          sendDataIfOpen(c.data, { type: 'video-offer', peerId: joinerId, topology: voTopology, providerRef: msg.providerRef });
        }
      });
    } else if (msg.type === 'video-stop') {
      // Relay to all other peers
      var vsConn = connections.get(joinerId);
      if (vsConn && vsConn.videoTopology && vsConn.videoTopology.mode === 'sfu') sfuUnsubscribeTrack('video', joinerId);
      detachRemoteVideo(joinerId);
      connections.forEach(function(c, id) {
        if (id !== joinerId && c.data) sendDataIfOpen(c.data, { type: 'video-stop', peerId: joinerId });
      });
    } else if (msg.type === 'video-keyed') {
      // `joinerId`, never msg.peerId: a peer only ever offers for itself.
      handleKeyedOfferAtHost(joinerId, msg.offer);
    } else if (msg.type === 'video-keyed-ready') {
      handleKeyedAckAtHost(joinerId, msg);
    } else if (msg.type === 'screen-offer') {
      markPeerScreenActive(joinerId, true);
      var soTopology = applyRemoteTrackTopology(joinerId, 'screen', msg.topology, msg.providerRef);
      connections.forEach(function(c, id) {
        if (id !== joinerId && c.data) {
          sendDataIfOpen(c.data, { type: 'screen-offer', peerId: joinerId, topology: soTopology, providerRef: msg.providerRef });
        }
      });
    } else if (msg.type === 'screen-stop') {
      var ssConn = connections.get(joinerId);
      if (ssConn && ssConn.screenTopology && ssConn.screenTopology.mode === 'sfu') sfuUnsubscribeTrack('screen', joinerId);
      detachRemoteScreen(joinerId);
      connections.forEach(function(c, id) {
        if (id !== joinerId && c.data) sendDataIfOpen(c.data, { type: 'screen-stop', peerId: joinerId });
      });
    } else if (msg.type === 'audio-check-request') {
      handleAudioCheckRequestAtHost(joinerId, msg.peerId || null, msg.durationMs);
    } else if (msg.type === 'audio-check-response') {
      if (msg.from && msg.from !== (peer && peer.id)) {
        var acReq = connections.get(msg.from);
        if (acReq && acReq.data) sendDataIfOpen(acReq.data, {
          type: 'audio-check-response', peerId: joinerId, report: msg.report, declined: msg.declined
        });
      } else {
        onAudioCheckResponse(joinerId, msg.report, msg.declined);
      }
    } else if (msg.type === 'log-session-request' || msg.type === 'log-session-stop') {
      // Remote debug logs, viewer -> target: answer for the host, else relay on.
      handleLogControlAtHost(joinerId, msg.peerId || null, msg.type, msg.fromPseudo);
    } else if (msg.type === 'log-session-response' || msg.type === 'log-session-end' || msg.type === 'log-entries') {
      handleLogReplyAtHost(joinerId, msg);
    } else if (msg.type === 'device-info-request') {
      // A peer wants someone's device info: answer for the host, else relay to the target.
      handleDeviceInfoRequestAtHost(joinerId, msg.peerId);
    } else if (msg.type === 'device-info-response') {
      // Store this joiner's snapshot; relay back if it was for another requester.
      updatePeerDeviceInfo(joinerId, msg.info, msg.declined);
      if (msg.from && msg.from !== (peer && peer.id)) {
        var reqConn = connections.get(msg.from);
        if (reqConn && reqConn.data) sendDataIfOpen(reqConn.data, { type: 'device-info-response', peerId: joinerId, info: msg.info, declined: msg.declined });
      } else {
        onDeviceInfoResponse(joinerId, msg.info, msg.declined);
      }
    } else if (msg.type === 'chat') {
      // `joinerId`, never msg.peerId: the sender field is the host's to stamp.
      var chatText = chatTextFromWire(msg.text);
      var chatId   = chatIdFromWire(msg.id, joinerId);
      if (chatText && chatId) fanOutChatMessage(joinerId, chatId, chatText, msg.replyTo);
    } else if (msg.type === 'chat-edit') {
      // `joinerId` again: only the author may correct a line, and the host is
      // the only party that knows who the author was.
      fanOutChatEdit(joinerId, msg.msgId, msg.text);
    } else if (msg.type === 'chat-react') {
      fanOutChatReaction(joinerId, msg.msgId, msg.emoji);
    } else if (msg.type === 'chat-typing') {
      fanOutChatTyping(joinerId, !!msg.active);
    }
  });

  dataConn.on('close', function() {
    if (!isCurrentPeerDataConnection(joinerId, dataConn)) return;
    // Defer the peer-left / roster broadcast by one tick. If our own Peer is
    // being torn down, ALL our connections close in a synchronous cascade and
    // `peer.destroyed` only flips true once that cascade finishes — so checking
    // it inside the close handler is too early (it reads false). On the next
    // tick a self-destroying host sees destroyed=true and skips: it must NOT
    // broadcast a shrunken peer-list/successor chain to the survivors on its way
    // out, or it poisons their migration election (dropping peers whose host
    // link merely collapsed alongside ours) and causes split-brain. A genuine
    // single peer-leave passes this check and broadcasts as before.
    setTimeout(function() {
      if (!peer || peer.destroyed || !inRoom || !isHost) return;
      if (!isCurrentPeerDataConnection(joinerId, dataConn)) return; // peer reconnected meanwhile
      forgetPeer(joinerId);
      connections.forEach(function(c) {
        if (c.data) sendDataIfOpen(c.data, { type: 'peer-left', peerId: joinerId });
      });
      playGoodbye();
      removePeer(joinerId);
      broadcastHostPeerLists();
    }, 0);
  });

  dataConn.on('error', function(err) { console.warn('[data]', err); });
}

function handleJoinRedirectConnection(dataConn) {
  const joinerId = dataConn.peer;

  dataConn.on('open', function() {
    if (!inRoom || isHost || !roomCode || joinerId === roomCode) {
      dataConn.close();
      return;
    }
    console.log(
      '[join] Redirecting ' + migrationPeerLabel(joinerId) +
      ' to current host ' + migrationPeerLabel(roomCode) + '.'
    );
    dataConn.send({
      type: 'redirect',
      hostId: roomCode,
      hostPseudo: migrationPeerAlias(roomCode) || shortId(roomCode)
    });
    setTimeout(function() { dataConn.close(); }, 100);
  });

  dataConn.on('error', function(err) { console.warn('[data]', err); });
}

function applyHostRoutingHints(msg) {
  if (!msg) return;
  if (Array.isArray(msg.successorIds)) {
    setAuthoritativeSuccessorIds(msg.successorIds);
    return;
  }
  if (msg.deputyId) {
    setAuthoritativeSuccessorIds([msg.deputyId]);
  }
}

async function createRoom(onJoined) {
  var cancelled = false;
  _cancelJoin = function() {
    cancelled = true;
    _cancelJoin = null;
    if (peer && !peer.destroyed) peer.destroy();
  };

  // Creating a room always starts a fresh Peer, so anything still open here is
  // a leftover — typically the failed join that fell back to us. Drop it before
  // the await, so it cannot outlive us on the broker.
  discardJoinPeer();
  knownPeerIds.clear();
  _lastAuthoritativePeerIds = null;
  _authoritativeSuccessorIds = [];
  const iceServers = await fetchIceServers();
  if (cancelled) throw new Error('Connection cancelled.');
  peer = new Peer(Object.assign({ config: { iceServers } }, peerServerOptions()));
  peer.on('connection', function(dataConn) { handleJoinerDataConnection(dataConn); });
  peer.on('call',       function(call)     { handleIncomingCall(call); });
  let settled = false;
  function settle(fn, val) {
    if (settled) return;
    settled = true;
    _cancelJoin = null;
    fn(val);
  }
  await new Promise(function(resolve, reject) {
    _cancelJoin = function() {
      devLog('→ Create cancelled');
      peer.destroy();
      settle(reject, new Error('Connection cancelled.'));
    };
    peer.on('open', function(id) {
      if (cancelled) { peer.destroy(); settle(reject, new Error('Connection cancelled.')); return; }
      isHost = true; roomCode = id; inRoom = true;
      resetChatState();
      loadChatLog(id);
      roomState = ROOM_STATE_CONNECTED;
      stopHostHeartbeatMonitor();
      stopPeerHeartbeat();
      startPeerHeartbeatSweep();
      startHostHeartbeat();
      publishRoomActive(true);
      localStorage.setItem('active-room-code', id);
      updateRoomHeader();
      nativePTTJoin();
      startKeepAlive();
      requestAudioFocus(); // Keep foreground service running while in room
      initAudioRouteForRoom(); // Every room starts on the loudspeaker
      showScreen('room');
      updatePeerList();
      updateShortcutDisplay();
      updateVideoModeUI();
      startStatsPolling();
      saveRejoinSnapshot();
      iframeEmit({ type: 'joined', roomCode: id, peerId: id });
      if (onJoined) onJoined(id);

      autoAcquireMicOnJoin();
      autoStartVideoOnJoin();

      settle(resolve, id);
    });
    peer.on('error', function(err) {
      if (!settled) {
        settle(reject, err);
        handlePeerRuntimeError(err, false, function() {});
        return;
      }
      handlePeerRuntimeError(err, true, reject);
    });
  });
}

// --- Non-host logic ----------------------------------------------------------

// Defensive wrapper around handleHostMessage. In a P2P room any peer drives the
// data channel, so a malformed or hostile message must never throw out of a data
// handler and disrupt the room — at worst we drop that one packet.
function safeHandleHostMessage(msg) {
  try {
    handleHostMessage(msg);
  } catch (e) {
    console.warn('[host-msg] dropped malformed "' + (msg && msg.type) + '" message:', e);
  }
}

function handleHostMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  noteHostHeartbeat(msg.at ? msg.at : Date.now());
  applyHostRoutingHints(msg);
  // Mirror the host's debug-mode flag (carried in peer-list + heartbeat) so the
  // device-info "i" button only appears while the host is actually debugging.
  if (typeof msg.debugMode === 'boolean' && _hostDebugMode !== msg.debugMode) {
    _hostDebugMode = msg.debugMode;
    if (inRoom && !isHost) { updatePeerList(); updateDebugConsentBanner(); }
  }
  // Room-wide jitter buffer pushed by a host that is debugging. Carried in
  // peer-list + heartbeat like debugMode; absent (or null) clears the override.
  if ('jitterMs' in msg) {
    var pushed = sanitizeJitterMs(msg.jitterMs);
    if (pushed !== _hostJitterMs) {
      _hostJitterMs = pushed;
      if (inRoom && !isHost) reapplyAudioTuningToAllPeers();
    }
  }
  if (msg.type === 'heartbeat') return;
  if (msg.type === 'avatar-frame') { handleAvatarFrame(msg.peerId, msg.f, msg.h); return; }
  if (msg.type === 'audio-check-request') {
    respondToAudioCheckRequest(msg.from || null, msg.durationMs);
    return;
  }
  if (msg.type === 'audio-check-response') {
    onAudioCheckResponse(msg.peerId, msg.report, msg.declined);
    return;
  }
  if (msg.type === 'log-session-request') {
    handleLogSessionRequest(msg.from || null, msg.fromPseudo);
    return;
  }
  if (msg.type === 'log-session-stop') {
    handleLogSessionStop(msg.from || null);
    return;
  }
  if (msg.type === 'log-session-response' || msg.type === 'log-session-end' || msg.type === 'log-entries') {
    handleLogReplyMessage(msg.peerId, msg);
    return;
  }
  if (msg.type === 'device-info-request') {
    respondToDeviceInfoRequest(msg.from || null);
    return;
  }
  if (msg.type === 'device-info-response') {
    onDeviceInfoResponse(msg.peerId, msg.info, msg.declined);
    return;
  }
  if (msg.type === 'chat') {
    if (appendChatMessage(msg)) { renderChat(); saveChatLog(); updateChatUnreadBadge(); }
    return;
  }
  if (msg.type === 'chat-history') {
    var backfilled = 0;
    (msg.messages || []).forEach(function(entry) {
      if (appendChatMessage(entry, { quiet: true })) backfilled++;
    });
    if (backfilled) { renderChat(); saveChatLog(); }
    return;
  }
  if (msg.type === 'chat-edit') {
    if (applyChatEdit(msg.msgId, msg.text, msg.peerId, msg.editedAt)) {
      renderChat();
      saveChatLog();
      // The message being corrected may be the one the composer is quoting, or
      // still up as a peek — both draw its text, so both are re-derived.
      refreshChatPeekText(msg.msgId);
    }
    return;
  }
  if (msg.type === 'chat-react') {
    var reacted = applyChatReaction(msg.msgId, msg.emoji, msg.peerId);
    if (reacted) {
      renderChat();
      saveChatLog();
      noteChatReactionApplied(reacted, msg.msgId, msg.emoji, msg.peerId);
    }
    return;
  }
  if (msg.type === 'chat-typing') {
    noteChatTyping(msg.peerId, !!msg.active);
    return;
  }
  if (msg.type === 'pseudo-assigned') {
    applyAssignedSelfProfile(msg.pseudo, msg.pseudoColor || null);
    return;
  }
  if (msg.type === 'peer-list') {
    if (msg.selfPseudo) {
      applyAssignedSelfProfile(msg.selfPseudo, msg.selfPseudoColor || null);
    }
    const listedPeerIds = (msg.peers || []).map(function(p) { return p.id; }).concat([roomCode]);
    const listedPeerSet = new Set(listedPeerIds);

    resetAuthoritativePeerIds(listedPeerIds);
    resetKnownPeers(listedPeerIds);

    Array.from(connections.keys()).forEach(function(existingPeerId) {
      if (!listedPeerSet.has(existingPeerId)) {
        removePeer(existingPeerId);
      }
    });

    var hostEntry = {
      id: roomCode,
      pseudo: msg.hostPseudo || shortId(roomCode),
      pseudoColor: msg.hostPseudoColor || null,
      videoActive: !!msg.hostVideoActive,
      screenActive: !!msg.hostScreenActive,
      videoTopology: msg.hostVideoTopology,
      screenTopology: msg.hostScreenTopology,
      videoProviderRef: msg.hostVideoProviderRef,
      screenProviderRef: msg.hostScreenProviderRef,
      protocolVersion: msg.protocolVersion,
      appVersion: msg.appVersion
    };
    // Carried over only when the host said them, so the per-entry rules below
    // read "absent" exactly as they do for everyone else.
    if (Object.prototype.hasOwnProperty.call(msg, 'hostCaps')) hostEntry.caps = msg.hostCaps;
    if (Object.prototype.hasOwnProperty.call(msg, 'hostKeyedOffer')) hostEntry.keyedOffer = msg.hostKeyedOffer;
    const authoritativePeers = (msg.peers || []).concat([hostEntry]);
    // Keyed camera, absence rules. Capabilities are only ever overwritten by
    // what is said, never downgraded by silence: a placeholder or an older host
    // must not erase them, and a peer id is one app session anyway. A missing
    // offer means "none" only from a host that would have relayed one, outside
    // the settle window after a migration, while placeholders (which know
    // nothing) are still listed.
    var hostCapsNow = sanitizeCaps(msg.hostCaps);
    if (!hostCapsNow) {
      var hostConnNow = connections.get(roomCode);
      hostCapsNow = (hostConnNow && Array.isArray(hostConnNow.caps)) ? hostConnNow.caps : null;
    }
    var keyedSilenceIsNone = !!(KEYED_VIDEO_CAP && hostCapsNow && hostCapsNow.indexOf(KEYED_VIDEO_CAP) !== -1) &&
      !isMigrationSettling() && Date.now() - _keyedHostChangedAt >= MIGRATION_SETTLE_MS;
    // Peers whose already-active video/screen is SFU-routed: this client won't
    // receive a mesh MediaConnection for them (no "call the newcomer" nudge is
    // sent for SFU sharers, see the host-side peer-joined handler), so it must
    // subscribe on its own once connections/peer.id are in place below.
    var toSubscribeVideo = [];
    var toSubscribeScreen = [];
    authoritativePeers.forEach(function(p) {
      const peerId = p.id;
      const pseudo = p.pseudo;
      const prev = connections.get(peerId);
      var update = { pseudo: pseudo, pseudoColor: p.pseudoColor || null };
      // `videoTopology`/`screenTopology` are deliberately NOT set here. They are
      // applyRemoteTrackTopology's record of what is actually carrying the track,
      // and it compares against them to decide whether anything changed. Setting
      // them up-front made a publisher this client had never subscribed to look
      // like one whose transport was being swapped, so the first sight of every
      // already-relayed peer tore down a subscription that did not exist yet.
      if (p.videoActive) {
        update.videoActive = true;
        if (p.videoTopology === 'sfu' && peerId !== peer.id) {
          toSubscribeVideo.push({ peerId: peerId, ref: p.videoProviderRef });
        }
      }
      if (p.screenActive) {
        update.screenActive = true;
        if (p.screenTopology === 'sfu' && peerId !== peer.id) {
          toSubscribeScreen.push({ peerId: peerId, ref: p.screenProviderRef });
        }
      }
      if (peerId !== peer.id) {
        var caps = sanitizeCaps(p.caps);
        if (caps) update.caps = caps;
        if (Object.prototype.hasOwnProperty.call(p, 'keyedOffer')) update.keyedOffer = sanitizeKeyedOffer(p.keyedOffer);
        else if (keyedSilenceIsNone) update.keyedOffer = null;
      }
      // Mutated in place rather than replaced. An in-flight sfuSubscribeTrack
      // holds a reference to this object across its awaits; swapping in a copy
      // orphaned the subscription it wrote back, so the next peer-list saw no
      // live media and tore it down again — churn that never converged.
      if (prev) Object.assign(prev, update);
      else connections.set(peerId, Object.assign({ data: null, media: null, pseudoColor: null, talking: false }, update));
      noteRemoteVersion((peerId === roomCode ? 'host ' : 'peer ') + shortId(peerId), p.protocolVersion, p.appVersion, peerId);
    });
    // Routed through applyRemoteTrackTopology rather than subscribing directly:
    // a peer-list is broadcast on every join, leave, prune, rename and settings
    // change, and this list barely ever changes between them. Subscribing
    // unconditionally here re-created a peer connection per publisher per
    // broadcast — leaking the previous one and burning the capability rate
    // limit, which is what made a new joiner's camera black for everyone.
    // applyRemoteTrackTopology already no-ops on an unchanged {mode, ref}.
    toSubscribeVideo.forEach(function(t) {
      applyRemoteTrackTopology(t.peerId, 'video', 'sfu', t.ref);
    });
    toSubscribeScreen.forEach(function(t) {
      applyRemoteTrackTopology(t.peerId, 'screen', 'sfu', t.ref);
    });

    // Sync video mode state from host
    if (msg.videoModeEnabled !== undefined) {
      videoModeEnabled = true;
      updateVideoModeUI();
    }

    // Establish outgoing audio to all peers. When joined muted (no mic yet)
    // this is a no-op until the user first speaks; connectOutgoingAudioToPeers
    // guards against a null stream and tracks calls via audioMediaOut.
    connectOutgoingAudioToPeers();
    updatePeerList();
    saveRejoinSnapshot();

  } else if (msg.type === 'peer-joined') {
    rememberPeer(msg.peerId);
    const wasKnown = connections.has(msg.peerId);
    const existing = connections.get(msg.peerId) || { data: null, media: null, talking: false };
    connections.set(msg.peerId, Object.assign({}, existing, {
      pseudo: msg.pseudo || existing.pseudo || shortId(msg.peerId),
      pseudoColor: msg.pseudoColor || existing.pseudoColor || null
    }));
    if (!wasKnown) {
      playCarillon();
    }
    updatePeerList();

  } else if (msg.type === 'peer-left') {
    forgetPeer(msg.peerId);
    playGoodbye();
    removePeer(msg.peerId);

  } else if (msg.type === 'talking') {
    updatePeerTalking(msg.peerId, msg.active);
  } else if (msg.type === 'peer-renamed') {
    const existing = connections.get(msg.peerId) || { data: null, media: null, pseudoColor: null, talking: false };
    connections.set(msg.peerId, Object.assign({}, existing, {
      pseudo: msg.pseudo || shortId(msg.peerId),
      pseudoColor: msg.pseudoColor || null
    }));
    updatePeerList();
  } else if (msg.type === 'room-published') {
    _publishedRoomId = msg.roomId || null;
    _publishSecret = msg.secret || null;
    updateRoomHeader();
  } else if (msg.type === 'video-mode') {
    videoModeEnabled = true;
    updateVideoModeUI();
  } else if (msg.type === 'video-offer') {
    markPeerVideoActive(msg.peerId, true);
    applyRemoteTrackTopology(msg.peerId, 'video', msg.topology, msg.providerRef);
  } else if (msg.type === 'video-stop') {
    var vsMsgConn = connections.get(msg.peerId);
    if (vsMsgConn && vsMsgConn.videoTopology && vsMsgConn.videoTopology.mode === 'sfu') sfuUnsubscribeTrack('video', msg.peerId);
    detachRemoteVideo(msg.peerId);
  } else if (msg.type === 'video-keyed') {
    // A sender's offer — the host's own, or one it relayed under its source.
    noteKeyedOffer(msg.peerId, msg.offer);
  } else if (msg.type === 'video-keyed-ready') {
    // An ack for us as a sender. One addressed to anybody else is not ours.
    if (peer && msg.to === peer.id) noteKeyedAck(msg.peerId, msg);
  } else if (msg.type === 'video-call-peer') {
    // Host is telling us to call a newcomer with our video
    if (localVideoActive && localVideoStream && msg.peerId && !avatarSending()) {
      var vc = peer.call(msg.peerId, localVideoStream, videoCallOptions('video'));
      if (vc) {
        tuneVideoCall(vc, 'camera');
        var tc = connections.get(msg.peerId);
        if (tc) tc.videoMediaOut = vc;
        vc.on('stream', function(remote) {
          var ex = connections.get(msg.peerId);
          if (!ex || !ex.remoteVideoStream || !ex.remoteVideoStream.active) {
            attachRemoteVideo(msg.peerId, remote);
          }
        });
        vc.on('close', function() {
          var tc2 = connections.get(msg.peerId);
          if (tc2 && tc2.videoMediaOut === vc) tc2.videoMediaOut = null;
        });
      }
    }
  } else if (msg.type === 'screen-offer') {
    markPeerScreenActive(msg.peerId, true);
    applyRemoteTrackTopology(msg.peerId, 'screen', msg.topology, msg.providerRef);
  } else if (msg.type === 'screen-stop') {
    var ssMsgConn = connections.get(msg.peerId);
    if (ssMsgConn && ssMsgConn.screenTopology && ssMsgConn.screenTopology.mode === 'sfu') sfuUnsubscribeTrack('screen', msg.peerId);
    detachRemoteScreen(msg.peerId);
  } else if (msg.type === 'screen-call-peer') {
    // Host is telling us to call a newcomer with our screen
    if (localScreenActive && localScreenStream && msg.peerId) {
      var sc = peer.call(msg.peerId, localScreenStream, videoCallOptions('screen'));
      if (sc) {
        tuneVideoCall(sc, 'screen');
        var tc3 = connections.get(msg.peerId);
        if (tc3) tc3.screenMediaOut = sc;
        sc.on('stream', function(remote) {
          var ex2 = connections.get(msg.peerId);
          if (!ex2 || !ex2.remoteScreenStream || !ex2.remoteScreenStream.active) {
            attachRemoteScreen(msg.peerId, remote);
          }
        });
        sc.on('close', function() {
          var tc4 = connections.get(msg.peerId);
          if (tc4 && tc4.screenMediaOut === sc) tc4.screenMediaOut = null;
        });
      }
    }
  }
}

async function joinRoom(code, onJoined) {
  code = normalizeRoomCode(code);
  if (!code) return;

  // Set cancellation hook immediately so the button works during all awaits below.
  var cancelled = false;
  _cancelJoin = function() {
    cancelled = true;
    _cancelJoin = null;
    if (peer && !peer.destroyed) peer.destroy();
  };

  var requestedCode = code;
  devLog('→ Joining room ' + code + '…');
  // Resolve public lobby identifier to PeerJS peer ID if applicable
  var resolved = await lookupRoom(code);
  if (cancelled) throw new Error('Connection cancelled.');
  if (resolved) {
    devLog('✓ Resolved lobby "' + code + '" → ' + resolved);
    activeChannelRoomId = requestedCode;
    code = resolved;
  } else if (!UUID_RE.test(requestedCode)) {
    var channelResolved = await resolvePresenceChannelHost(requestedCode);
    if (cancelled) throw new Error('Connection cancelled.');
    if (channelResolved && channelResolved.hostId) {
      devLog('✓ Resolved presence channel "' + requestedCode + '" → ' + channelResolved.hostId);
      activeChannel = channelResolved.channelName || requestedCode;
      activeChannelRoomId = '';
      code = channelResolved.hostId;
    } else if (channelResolved && !channelResolved.hostId) {
      // Channel found but empty — callers that go through joinOrCreateByChannelName
      // never reach here; this path is only hit by direct joinRoom() calls.
      activeChannel = channelResolved.channelName || requestedCode;
      await createRoom(onJoined);
      return;
    }
  } else if (UUID_RE.test(requestedCode)) {
    // Direct peer-id join: keep UUID as display/share code unless a room id is later published.
    activeChannelRoomId = '';
  }

  // Safety net: if code is still non-UUID here, all resolution failed.
  // Become the host rather than attempting to connect to a non-existent peer.
  if (!UUID_RE.test(code)) {
    await createRoom(onJoined);
    publishRoom().catch(function(e) { console.warn('[publish] auto-publish failed:', e.message); });
    return;
  }

  resetKnownPeers([code]);
  _lastAuthoritativePeerIds = null;
  _authoritativeSuccessorIds = [];
  const iceServers = await fetchIceServers();
  if (cancelled) throw new Error('Connection cancelled.');
  devLog('✓ ICE: ' + iceServers.length + ' server(s)');
  devLog('→ Connecting to PeerJS broker…');
  peer = new Peer(Object.assign({ config: { iceServers } }, peerServerOptions()));
  var joinPeer = peer;
  // Accept incoming connections in case this peer becomes host after migration
  peer.on('connection', function(dataConn) {
    if (shouldAcceptJoinerDataConnection(dataConn.peer)) {
      if (!isHost) becomeHost();
      handleJoinerDataConnection(dataConn);
      return;
    }
    if (inRoom && roomCode) handleJoinRedirectConnection(dataConn);
  });
  peer.on('call',  function(call) { handleIncomingCall(call); });
  let settled = false;
  await new Promise(function(resolve, reject) {
    var joinTimeout = setTimeout(function() {
      devLog('✗ Timed out after 30s', 'error');
      peer.destroy();
      settle(reject, new Error('Could not join room — connection timed out. Please check your network and try again.'));
    }, 30000);

    function settle(fn, val) {
      if (settled) return;
      settled = true;
      clearTimeout(joinTimeout);
      _cancelJoin = null;
      fn(val);
    }

    // Override cancel hook now that we have a peer to destroy
    _cancelJoin = function() {
      devLog('→ Cancelled');
      cancelled = true;
      peer.destroy();
      settle(reject, new Error('Connection cancelled.'));
    };

    peer.on('open', function() {
      if (cancelled) { settle(reject, new Error('Connection cancelled.')); return; }
      devLog('✓ PeerJS open (' + peer.id + ') → connecting to host');
      if (onJoined) onJoined(peer.id); // register presence as soon as we have our peer_id
      roomState = ROOM_STATE_CONNECTING;
      connectToHost(code, {
        redirectsLeft: MAX_JOIN_REDIRECTS,
        onInitialJoinResolve: function(peerId) { settle(resolve, peerId); },
        onInitialJoinReject:  function(err)    { settle(reject, err); }
      });
    });
    peer.on('error', function(err) {
      if (!settled) {
        devLog('✗ PeerJS error: ' + (err.message || String(err)), 'error');
        handlePeerRuntimeError(err, false, function(e) { settle(reject, e); });
        return;
      }
      // A dead host is reported more than once: the broker queues every
      // signalling message we sent it and answers each one with its own EXPIRE,
      // so 'peer-unavailable' keeps arriving after the first one already
      // rejected this join. By then the caller has moved on — it is creating
      // the room instead — and inRoom is still false, so the settled branch
      // below would put "Room not found or host is unreachable" on screen for a
      // room that is about to open fine. Errors from a Peer we have replaced,
      // or destroyed, are about nobody's join any more.
      if (peer !== joinPeer || joinPeer.destroyed) {
        console.warn('[peer-runtime] (superseded join)', err);
        return;
      }
      handlePeerRuntimeError(err, true, reject);
    });
  });
}

async function attemptRejoin() {
  var snapshot = loadRejoinSnapshot();
  if (!snapshot) throw new Error('No room to rejoin.');
  var candidates = rejoinCandidates(snapshot);
  if (!candidates.length) throw new Error('No peers from the previous room are available.');

  for (var i = 0; i < candidates.length; i++) {
    try {
      await joinRoom(candidates[i]);
      return; // success — new room state will overwrite the snapshot
    } catch (err) {
      // Clean up the failed Peer before retrying
      discardJoinPeer();
      if (!isNonFatalPeerRuntimeError(err)) {
        // Fatal error — release mic and bail
        stopMicStreamFully(stream); stream = null; audioTrack = null;
        throw err;
      }
      // Non-fatal (peer-unavailable): try next candidate
    }
  }

  // All UUID candidates exhausted — if the room had a named code, re-resolve it.
  // This handles stale hosts: the API may already point at a new host (or we become one).
  if (snapshot.channelName) {
    await joinOrCreateByChannelName(snapshot.channelName);
    return;
  }

  stopMicStreamFully(stream); stream = null; audioTrack = null;
  throw new Error('Could not reconnect — no peers from the previous room are available.');
}

function finishJoin(targetHostId, hostData) {
  if (inRoom) return;
  roomCode = targetHostId;
  isHost = false;
  inRoom = true;
  resetChatState();
  loadChatLog(targetHostId);
  connectingToHostId = null;
  roomState = ROOM_STATE_CONNECTED;
  noteHostHeartbeat();
  startHostHeartbeatMonitor();
  stopPeerHeartbeatSweep();
  startPeerHeartbeat();
  clearRoomCodeInput();
  publishRoomActive(true);
  localStorage.setItem('active-room-code', targetHostId);
  rememberPeer(targetHostId);
  connections.set(targetHostId, { data: hostData, media: null, pseudo: shortId(targetHostId), pseudoColor: null, talking: false });
  updateRoomHeader();
  nativePTTJoin();
  startKeepAlive();
  requestAudioFocus(); // Keep foreground service running while in room
  initAudioRouteForRoom(); // Every room starts on the loudspeaker
  showScreen('room');
  updatePeerList();
  updateDebugConsentBanner();
  updateShortcutDisplay();
  updateVideoModeUI();
  startStatsPolling();
  iframeEmit({ type: 'joined', roomCode: targetHostId, peerId: peer.id });

  autoAcquireMicOnJoin();
  autoStartVideoOnJoin();
}

// --- Presence UI ------------------------------------------------------------

function renderPresenceChannels() {
  const list = $('channels-list');
  if (!presenceData.length) {
    list.innerHTML = '<p class="presence-empty">No channels found.</p>';
    return;
  }
  list.innerHTML = '';
  presenceData.forEach(function(item, idx) {
    const ch        = item.channel;
    const connected = item.connected || [];
    const names     = connected.map(function(c) { return c.display_name || 'Anonymous'; }).join(', ');
    const peerCountRaw = typeof item.peer_count === 'number' ? item.peer_count : parseInt(item.peer_count, 10);
    const peerCount = Number.isFinite(peerCountRaw) ? peerCountRaw : connected.length;
    const div       = document.createElement('div');
    div.className   = 'channel-item';
    div.setAttribute('role', 'button');
    div.tabIndex    = 0;
    div.innerHTML =
      '<div class="channel-info">' +
        '<span class="channel-name">' + ch.name + '</span>' +
        (names ? '<span class="channel-members">' + names + '</span>' : '') +
      '</div>' +
      (peerCount ? '<span class="channel-count">' + peerCount + '</span>' : '') +
      '<span class="channel-join-icon">›</span>';
    function handleJoin() {
      if (div.classList.contains('loading') || !beginHomeAction()) return;
      div.classList.add('loading');
      if (_audioCtx.state === 'suspended') _audioCtx.resume();
      lockHomeCTAs();
      joinChannel(presenceData[idx]).catch(function(err) {
        if (err && err.message === 'Connection cancelled.') return;
        showError(err.message);
      }).finally(function() { div.classList.remove('loading'); unlockHomeCTAs(); endHomeAction(); });
    }
    div.addEventListener('click', handleJoin);
    div.addEventListener('keydown', function(e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleJoin(); } });
    list.appendChild(div);
  });
}

async function refreshPresence() {
  if (!presenceConfigured()) return;
  const list = $('channels-list');
  try {
    presenceData = await fetchPresence();
    syncMyPseudoFromPresence();
    renderPresenceChannels();
  } catch (e) {
    list.textContent = '';
    const err = document.createElement('p');
    err.className = 'presence-error';
    err.textContent = (e && e.message) ? e.message : String(e);
    list.appendChild(err);
  }
}

function startPresencePolling() {
  stopPresencePolling();
  if (!presenceConfigured()) { $('presence-panel').classList.add('hidden'); return; }
  $('presence-panel').classList.remove('hidden');
  $('channels-list').innerHTML = '<p class="presence-loading">Loading…</p>';
  refreshPresence();
  presenceInterval = setInterval(refreshPresence, 15000);
}

function stopPresencePolling() {
  if (presenceInterval) { clearInterval(presenceInterval); presenceInterval = null; }
}

// Called after auth completes (deep link or postMessage). Picks the best org
// and starts presence polling — works whether or not the settings modal is open.
async function selectOrgAndStartPolling() {
  try {
    const orgs      = await fetchOrgs();
    var savedOrgId  = presenceOrgId();
    var validSaved  = orgs.find(function(o) { return o.id === savedOrgId; });
    var bestOrgId   = validSaved ? savedOrgId : (orgs.length > 0 ? orgs[0].id : '');
    if (bestOrgId) localStorage.setItem(PRESENCE_ORG_KEY, bestOrgId);
    // If modal is open, sync its select element
    var select = document.getElementById('select-presence-org');
    if (select && !document.getElementById('modal-settings').classList.contains('hidden')) {
      select.innerHTML = '<option value="">— select organisation —</option>' +
        orgs.map(function(o) {
          var label = o.name + (o.role === 'admin' ? ' ★' : '');
          return '<option value="' + o.id + '"' + (o.id === bestOrgId ? ' selected' : '') + '>' + label + '</option>';
        }).join('');
    }
    if (presenceConfigured()) {
      stopPresencePolling();
      startPresencePolling();
    }
    // Outside the guard on purpose: signing into an account with no usable org
    // still changes which relay we should be on, and the previous resolution
    // must not survive it.
    refreshIceServers();
  } catch (e) {
    console.error('[Auth] selectOrgAndStartPolling failed:', e.message);
  }
}

async function joinChannel(item) {
  const connected    = item.connected || [];
  activeChannel      = item.channel.name;
  activeChannelRoomId = publicAssociatedRoomId(associatedRoomIdFromPresenceItem(item));
  const postPresence = function(peerId) {
    postSession(activeChannel, peerId, buildPresenceSessionPayload(peerId)).then(function(data) {
      var associated = publicAssociatedRoomId(associatedRoomIdFromSessionResponse(data));
      if (associated && associated !== activeChannelRoomId) {
        activeChannelRoomId = associated;
        updateRoomHeader();
      }
      return refreshPresence();
    }).catch(function(e) {
      console.warn('[Presence] session registration failed:', e.message);
    });
  };
  // Presence shows no reachable host. Before creating a fresh room, check the
  // anonymous-rooms service — a host may be live there (presence poll lag, or a
  // host that only registered anonymously) and is exactly what the embedded /
  // iframe path resolves. Join it if present; otherwise create.
  var recoverOrCreate = async function() {
    var anonHostId = await lookupRoom(activeChannel);
    if (anonHostId) {
      try {
        await joinRoom(anonHostId, postPresence);
        return;
      } catch (err) {
        if (err && err.message === 'Connection cancelled.') throw err;
        if (isMicDeniedError(err)) throw err;
        // Stale anonymous host — fall through to create.
        discardJoinPeer();
      }
    }
    showInviteLoading(activeChannel || '', 'Connecting…');
    await createRoom(postPresence);
  };
  if (connected.length === 0) {
    await recoverOrCreate();
  } else {
    const candidateHostIds = Array.from(new Set(
      connected
        .map(function(c) { return c && c.peer_id ? String(c.peer_id).trim() : ''; })
        .filter(Boolean)
        .sort()
    ));
    var lastError = null;
    var allUnavailable = true;
    for (var i = 0; i < candidateHostIds.length; i++) {
      var hostId = candidateHostIds[i];
      try {
        await joinRoom(hostId, postPresence);
        return;
      } catch (err) {
        lastError = err;
        discardJoinPeer();
        if (!isNonFatalPeerRuntimeError(err)) {
          allUnavailable = false;
          break;
        }
      }
    }
    if (allUnavailable) {
      await recoverOrCreate();
      return;
    }
    throw lastError || new Error('Could not join this channel.');
  }
}

// Join or create a room by non-UUID name.
// With presence configured: delegates to joinChannel which handles host lookup
// and presence session registration.
// Without presence: falls back to the anonymous room service — joins an existing
// host if one is registered, otherwise creates the room and publishes it.
async function joinOrCreateByChannelName(channelName) {
  var normalizedName = String(channelName || '').trim();
  if (!normalizedName) return;

  var cancelled = false;
  _cancelJoin = function() {
    cancelled = true;
    _cancelJoin = null;
    if (peer && !peer.destroyed) peer.destroy();
  };

  if (presenceConfigured()) {
    var list = Array.isArray(presenceData) && presenceData.length ? presenceData : [];
    if (!list.length) {
      try { list = await fetchPresence(); } catch (_) { list = []; }
    }
    if (cancelled) throw new Error('Connection cancelled.');
    var target = normalizedName.toLowerCase();
    var item = null;
    for (var i = 0; i < list.length; i++) {
      var li = list[i] || {};
      if (String((li.channel || {}).name || '').trim().toLowerCase() === target) { item = li; break; }
    }
    if (item) {
      await joinChannel(item);
      return;
    }
    // Channel not in org's presence list — fall through to anonymous-rooms path.
  }

  // No presence configured, or channel not found in org — use anonymous room service.
  var lookupRes = null;
  try { lookupRes = await tauriFetch(ANONYMOUS_ROOMS_BASE + '/' + encodeURIComponent(normalizedName), { cache: 'no-store' }); }
  catch (_) {}
  if (cancelled) throw new Error('Connection cancelled.');

  if (lookupRes && lookupRes.ok) {
    var roomData = null;
    try { roomData = await lookupRes.json(); } catch (_) {}
    var hostId = (roomData && (roomData.room_id || roomData.voxal_room_code)) || null;
    var claimSlug = (roomData && roomData.room_code) || normalizedName;

    if (hostId) {
      // Room has a registered host — try to join.
      try {
        await joinRoom(hostId);
        activeChannelRoomId = normalizedName;
        updateRoomHeader();
        return;
      } catch (joinErr) {
        if (joinErr.message === 'Connection cancelled.') throw joinErr;
        if (isMicDeniedError(joinErr)) throw joinErr;
        // Stale host — fall through to claim the slot.
        discardJoinPeer();
        devLog('✗ Stale host for "' + claimSlug + '", claiming host slot…', 'warn');
      }
      if (cancelled) throw new Error('Connection cancelled.');
    }

    // No host or stale host — become the new host and claim the slot via PATCH.
    await createRoom();
    if (cancelled) return;
    activeChannelRoomId = claimSlug;
    updateRoomHeader();
    tauriFetch(ANONYMOUS_ROOMS_BASE + '/by-code/' + encodeURIComponent(claimSlug), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voxal_room_code: roomCode }),
    }).then(function(r) { return r.ok ? r.json() : null; })
      .then(function(data) {
        _publishedRoomId = (data && data.room_code) || claimSlug;
        updateRoomHeader();
      })
      .catch(function(e) { console.warn('[room] PATCH host failed:', e.message); });
    return;
  }

  // Room not found (404) — create it and POST with this slug to claim it.
  await createRoom();
  publishRoom({ room_code: normalizedName }).catch(function(e) {
    console.warn('[publish] auto-publish failed:', e.message);
  });
}

// --- Bootstrap ---------------------------------------------------------------

// A language change repaints the markup itself (i18n.js); what main.js builds
// at runtime is rebuilt here.
I18N.onChange(function() {
  if (I18N.lang !== 'en' || _pttHintBuilt) refreshPttHint();
  if (window._updateRejoinBar) window._updateRejoinBar();
  if (typeof inRoom !== 'undefined' && inRoom) {
    updatePeerList();
    if (typeof updateRoomHeader === 'function') updateRoomHeader();
  }
});

window.addEventListener('DOMContentLoaded', function() {
  function applyEmbedHeaderMode() {
    if (!_isIframe || !HIDE_EMBED_HEADER) return;
    document.body.classList.add('embed-hide-header');
  }

  function applyTinyEmbedMode() {
    if (!IS_TINY_EMBED) return;
    document.body.classList.add('embed-tiny');

    // Pop-out: opt-in via ?popout=1, and only when actually embedded in a parent page.
    var popoutBtn = $('btn-popout-tiny');
    if (popoutBtn) {
      if (_isIframe && ALLOW_POPOUT) {
        document.body.classList.add('embed-can-popout');
        popoutBtn.addEventListener('click', popOutTinyEmbed);
      } else {
        popoutBtn.remove();
      }
    }

    var btn = $('btn-toggle-peers');
    var pttBtn = $('ptt-btn');
    var pttHint = $('ptt-hint');
    if (pttBtn && pttHint) {
      var helper = (pttHint.textContent || '').replace(/\s+/g, ' ').trim();
      if (helper) {
        pttBtn.title = helper;
        pttBtn.setAttribute('aria-label', helper);
      }
    }
    window._updateTinyPeersToggle = function() {
      if (!IS_TINY_EMBED || !btn) return;
      btn.classList.add('hidden');
    };
    window._updateTinyPeersToggle();
    var staleLeft = $('btn-peers-left');
    if (staleLeft && staleLeft.parentNode) staleLeft.parentNode.removeChild(staleLeft);
    var staleRight = $('btn-peers-right');
    if (staleRight && staleRight.parentNode) staleRight.parentNode.removeChild(staleRight);

    function updateTinyRoomBreakpoint() {
      var w = document.body.offsetWidth;
      document.body.classList.toggle('tiny-micro',   w <= 100);
      document.body.classList.toggle('tiny-compact', w > 100 && w < 200);
    }
    new ResizeObserver(updateTinyRoomBreakpoint).observe(document.body);
    updateTinyRoomBreakpoint();
  }

  applyPopoutIdentityFromUrl();
  // Voxal Connect returns here as https://<origin>/auth/callback?token=…&state=…
  if (!consumeAuthCallbackFromUrl()) reportAbandonedAuth();
  applyEmbedHeaderMode();
  applyTinyEmbedMode();

  // Notify capacitor-updater that the bundle loaded successfully (enables auto-revert on crash)
  if (IS_NATIVE_MOBILE && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorUpdater) {
    window.Capacitor.Plugins.CapacitorUpdater.notifyAppReady();
  }

  // Dev log panel: show/hide based on current dev mode state
  updateDevLogPanel();
  var toggleBtn = document.getElementById('btn-toggle-dev-log');
  if (toggleBtn) toggleBtn.addEventListener('click', function() {
    var panel = document.getElementById('dev-log-panel');
    if (!panel) return;
    var collapsed = panel.classList.toggle('collapsed');
    toggleBtn.textContent = collapsed ? '▸' : '▾';
    toggleBtn.setAttribute('aria-label', collapsed ? tr('js.expand_log', 'Expand log') : tr('ui.collapse_log', 'Collapse log'));
  });
  var clearBtn = document.getElementById('btn-clear-dev-log');
  if (clearBtn) clearBtn.addEventListener('click', function() {
    var entries = document.getElementById('dev-log-entries');
    if (entries) entries.innerHTML = '';
    _devLogBuffer.length = 0;
    if (_devLogChannel) try { _devLogChannel.postMessage({ type: 'clear' }); } catch (_) {}
  });
  var popoutBtn = document.getElementById('btn-popout-dev-log');
  if (popoutBtn) popoutBtn.addEventListener('click', openDevLogWindow);
  var copyLogBtn = document.getElementById('btn-copy-dev-log');
  if (copyLogBtn) copyLogBtn.addEventListener('click', function() {
    var entries = document.getElementById('dev-log-entries');
    if (!entries) return;
    var lines = Array.from(entries.querySelectorAll('.dev-log-entry')).map(function(el) {
      var time = el.querySelector('.dev-log-time');
      var msg  = el.querySelector('.dev-log-msg');
      return (time ? time.textContent : '') + '  ' + (msg ? msg.textContent : '');
    });
    var text = lines.join('\n');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function() { showCopyToast(tr('js.log_copied', 'Log copied')); }).catch(function() { fallbackCopy(text); showCopyToast(tr('js.log_copied', 'Log copied')); });
    } else {
      fallbackCopy(text);
      showCopyToast(tr('js.log_copied', 'Log copied'));
    }
  });

  const homePseudoInput = $('input-pseudo');
  if (homePseudoInput) {
    homePseudoInput.value = myPseudo;
    homePseudoInput.addEventListener('input', function(e) { setMyPseudo(e.target.value); });
  }
  const settingsPseudoInput = $('input-pseudo-settings');
  if (settingsPseudoInput) {
    settingsPseudoInput.value = myPseudo;
    settingsPseudoInput.addEventListener('input', function(e) { setMyPseudo(e.target.value); });
  }
  const invitePseudoInput = $('input-pseudo-invite');
  if (invitePseudoInput) {
    invitePseudoInput.value = myPseudo;
    invitePseudoInput.addEventListener('input', function(e) { setMyPseudo(e.target.value); });
  }

  // Connect button: visible only when NOT logged in
  window.updateConnectVisibility = function updateConnectVisibility() {
    var connected = !!presenceToken();
    var btnMain = document.getElementById('btn-connect-voxal-home');
    var btnSettings = document.getElementById('btn-connect-voxal');
    var orgSection = document.getElementById('account-org-section');
    if (btnMain)     btnMain.style.display     = connected ? 'none' : '';
    if (btnSettings) btnSettings.style.display = connected ? 'none' : '';
    if (orgSection) orgSection.classList.toggle('hidden', !connected);
    updateHomeLoggedOutLayout();
  }

  // Disconnect row: visible only when token is set
  window.updateDisconnectVisibility = function updateDisconnectVisibility() {
    var row = $('disconnect-row');
    if (row) row.style.display = presenceToken() ? '' : 'none';
  }
  updateDisconnectVisibility(); updateConnectVisibility();

  // --- Theme toggle ---
  const THEME_KEY = 'theme';
  function applyTheme(val) {
    document.documentElement.setAttribute('data-theme', val || 'system');
    var toggle = document.getElementById('theme-toggle');
    if (!toggle) return;
    toggle.querySelectorAll('button[data-theme]').forEach(function(btn) {
      btn.classList.toggle('active', btn.dataset.theme === (val || 'system'));
    });
  }
  applyTheme(localStorage.getItem(THEME_KEY) || 'system');
  var themeToggle = document.getElementById('theme-toggle');
  if (themeToggle) {
    themeToggle.addEventListener('click', function(e) {
      var btn = e.target.closest('button[data-theme]');
      if (!btn) return;
      var val = btn.dataset.theme;
      localStorage.setItem(THEME_KEY, val);
      applyTheme(val);
    });
  }

  // Handedness — which side the talk button sits on in the landscape layout.
  const HANDEDNESS_KEY = 'handedness';
  function applyHandedness(val) {
    var v = val === 'left' ? 'left' : 'right';
    document.documentElement.setAttribute('data-hand', v);
    var toggle = document.getElementById('hand-toggle');
    if (!toggle) return;
    toggle.querySelectorAll('button[data-hand]').forEach(function(btn) {
      btn.classList.toggle('active', btn.dataset.hand === v);
    });
  }
  applyHandedness(localStorage.getItem(HANDEDNESS_KEY));
  var handToggle = document.getElementById('hand-toggle');
  if (handToggle) {
    handToggle.addEventListener('click', function(e) {
      var btn = e.target.closest('button[data-hand]');
      if (!btn) return;
      localStorage.setItem(HANDEDNESS_KEY, btn.dataset.hand);
      applyHandedness(btn.dataset.hand);
    });
  }

  // Clear (×) buttons inside .input-clearable wrappers
  document.querySelectorAll('.input-clear').forEach(function(btn) {
    btn.addEventListener('click', function() {
      var target = document.getElementById(btn.dataset.target);
      if (!target) return;
      target.value = '';
      target.dispatchEvent(new Event('input', { bubbles: true }));
      target.focus();
    });
  });

  if (window.__TAURI__ && shortcutStr !== DEFAULT_SHORTCUT && !isModifierOnly(shortcutStr)) {
    window.__TAURI__.core.invoke('update_ptt_shortcut', { shortcut: shortcutStr })
      .catch(function() { shortcutStr = DEFAULT_SHORTCUT; localStorage.removeItem('ptt-shortcut'); });
  }
  updateShortcutDisplay();

  // Capacitor: extend WebView behind Dynamic Island with light status-bar icons
  const CapStatusBar = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.StatusBar;
  if (CapStatusBar) {
    CapStatusBar.setOverlaysWebView({ overlay: true });
    CapStatusBar.setStyle({ style: 'DARK' }); // light icons on dark background
  }

  // Hide shortcut UI on native mobile — no keyboard shortcuts on touch devices
  const isNativeMobile = window.Capacitor && window.Capacitor.isNativePlatform();
  if (!isNativeMobile && !window.__TAURI__) {
    document.body.classList.add('platform-web');
  }
  if (isNativeMobile) {
    document.body.classList.add('platform-mobile');
    var _sn = $('shortcut-normal'); if (_sn) _sn.style.display = 'none';
    var _sr = $('shortcut-recording'); if (_sr) _sr.style.display = 'none';
    var _ss = $('shortcut-spacer'); if (_ss) _ss.style.display = 'none';
    var _micSourceRow = $('settings-audio-mic-row'); if (_micSourceRow) _micSourceRow.style.display = 'none';
    var _videoSection = $('settings-video'); if (_videoSection) _videoSection.style.display = 'none';
    var _devPopoutBtn = $('btn-popout-dev-log'); if (_devPopoutBtn) _devPopoutBtn.style.display = 'none';
    $('btn-copy').title = tr('ui.copy_room_code', 'Copy room code');
  }
  // The hint follows the DEVICE, not the wrapper. Installed to the home screen
  // a phone runs the plain web build, and the markup in index.html starts out
  // telling it to hold a key it does not have — so any touch device gets the
  // plain sentence, native app and mobile browser alike. Written last so it
  // wins over whatever the markup shipped.
  if (IS_MOBILE_DEVICE) $('ptt-hint').textContent = pttHintMobile();

  $('btn-create').addEventListener('click', function() {
    if (!beginHomeAction()) return;
    if (_audioCtx.state === 'suspended') _audioCtx.resume();
    var btn = $('btn-create');
    setLoading(btn, true, tr('ui.create_room', 'Create Room'));
    lockHomeCTAs();
    createRoom().catch(function(err) {
      if (isMicDeniedError(err)) showMicDeniedError(function() { $('btn-create').click(); });
      else showError(err.message);
    }).finally(function() { setLoading(btn, false); unlockHomeCTAs(); endHomeAction(); });
  });
  $('btn-join').addEventListener('click', function() {
    var btn = $('btn-join');
    // If currently connecting, act as Cancel
    if (_cancelJoin) {
      _cancelJoin();
      _cancelJoin = null;
      return;
    }
    if (!beginHomeAction()) return;
    if (_audioCtx.state === 'suspended') _audioCtx.resume();
    btn.innerHTML = '<span class="btn-spinner"></span>Cancel';
    btn.classList.add('btn-ghost');
    btn.classList.remove('btn-secondary');
    lockHomeCTAs();
    var rawCode = $('input-code').value.trim();
    var joinCode = normalizeRoomCode(rawCode);
    var joinPromise = !UUID_RE.test(joinCode)
      ? joinOrCreateByChannelName(joinCode)
      : joinRoom(rawCode);
    joinPromise
      .catch(function(err) {
        if (err.message === 'Connection cancelled.') { showCopyToast(tr('js.connection_cancelled', 'Connection cancelled')); return; }
        if (isMicDeniedError(err)) showMicDeniedError(function() { $('btn-join').click(); });
        else showError(err.message);
      })
      .finally(function() {
        btn.textContent = tr('ui.join', 'Join');
        btn.classList.remove('btn-ghost');
        btn.classList.add('btn-secondary');
        unlockHomeCTAs();
        endHomeAction();
      });
  });
  function normalizeRoomInputField() {
    var input = $('input-code');
    if (!input) return;
    var normalized = normalizeRoomCode(input.value);
    if (normalized && normalized !== input.value) input.value = normalized;
  }
  $('input-code').addEventListener('paste', function() {
    // Let the pasted value land first, then normalize invite URLs to room codes.
    setTimeout(normalizeRoomInputField, 0);
  });
  $('input-code').addEventListener('blur', normalizeRoomInputField);
  $('input-code').addEventListener('keydown', function(e) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    var joinBtn = $('btn-join');
    if (joinBtn) joinBtn.click();
  });

  var cancelInviteJoinBtn = $('btn-cancel-invite-join');
  if (cancelInviteJoinBtn) {
    cancelInviteJoinBtn.addEventListener('click', function() {
      if (cancelInviteJoinBtn.dataset.action === 'connect' && _invitePendingRoomId) {
        startInviteRoomJoin(_invitePendingRoomId);
        return;
      }
      if (cancelInviteJoinBtn.dataset.action === 'join-web' && _inviteWebFallbackRoomId) {
        startInviteRoomJoin(_inviteWebFallbackRoomId);
        return;
      }
      if (_cancelJoin) {
        _cancelJoin();
        _cancelJoin = null;
      }
      _inviteWebFallbackRoomId = '';
      if (IS_TINY_EMBED && _invitePendingRoomId) {
        showTinyInviteConnect(_invitePendingRoomId, _invitePendingPeerCount);
        return;
      }
      setInviteLoadingCtaMode('back');
      showScreen('home');
    });
  }

  var invitedRoomCode = consumeRoomInviteFromQuery();
  if (invitedRoomCode) {
    // On native (Tauri/Capacitor) the deep-link is already being handled; join directly.
    // On tiny embeds, auto-join if a name is already set or the iframe is in micro mode
    // (≤ 100 px — too small for the name-entry screen; a random name will be used).
    // On regular web, try opening the native app first, then fall back.
    var isNative = window.__TAURI__ || (window.Capacitor && window.Capacitor.isNativePlatform());
    if (IS_TINY_EMBED) {
      var isMicro = document.body.classList.contains('tiny-micro');
      if ((myPseudo || '').trim() || isMicro) {
        startInviteRoomJoin(invitedRoomCode);
      } else {
        showTinyInviteConnect(invitedRoomCode);
      }
    } else if (isNative || FORCE_WEB_JOIN) {
      startInviteRoomJoin(invitedRoomCode);
    } else {
      _tryNativeAppThenJoin(invitedRoomCode);
    }
  }

  // Where the relay currently comes from, in words the user can act on. Derived
  // from the live resolution, NOT from the persisted org-only metered-status key
  // — that key is blank for anonymous users with a perfectly working relay.
  // No parentheses in these — they are rendered inside a "(…)" already.
  const ICE_SOURCE_LABELS = {
    embed:     'provided by this site',
    org:       'your Voxal organisation',
    metered:   'metered.ca',
    anonymous: 'Cloudflare, anonymous',
  };

  // { state: 'ok' | 'warn' | 'none' | 'pending', text }
  function turnStatusSummary() {
    if (!_lastIceResolution) return { state: 'pending', text: tr('js.checking_relay', 'Checking relay…') };

    const { source, relayCount } = _lastIceResolution;
    if (!relayCount) {
      return { state: 'none', text: 'TURN not configured' };
    }

    // The built-in public relay is retired and does not work. Reporting it as
    // "configured" just because servers were returned would be a lie with a
    // green tick on it.
    if (source === 'fallback') {
      if (usingDefaultFallbackRelay(fallbackIceServers())) {
        return { state: 'warn', text: 'TURN — built-in public relay (retired, unlikely to work)' };
      }
      return { state: 'ok', text: 'TURN — ' + relayCount + ' server' + (relayCount === 1 ? '' : 's') + ' (custom relay)' };
    }

    const label = ICE_SOURCE_LABELS[source];
    return {
      state: 'ok',
      text: 'TURN — ' + relayCount + ' server' + (relayCount === 1 ? '' : 's') +
            (label ? ' (' + label + ')' : ''),
    };
  }

  // TURN settings modal
  function connStatusHTML() {
    const turn = turnStatusSummary();
    // A relayed round trip is the only actual proof, as opposed to "configured".
    const verified = turn.state === 'ok' && _relayVerifiedAt ? ' · verified' : '';
    const turnLine =
      turn.state === 'ok'   ? '<span class="cs-ok">✓</span> ' + turn.text + verified
      : turn.state === 'warn' ? '<span class="cs-err">⚠</span> ' + turn.text
      : turn.state === 'pending' ? '<span class="cs-muted">…</span> ' + turn.text
      : '<span class="cs-muted">—</span> ' + turn.text;

    const voxalLine = presenceToken()
      ? '<span class="cs-ok">✓</span> Voxal Connect — ' + (function() {
          var total = 0;
          presenceData.forEach(function(item) { total += (item.connected || []).length; });
          return total + ' user' + (total !== 1 ? 's' : '') + ' online';
        })()
      : '<span class="cs-muted">—</span> Not connected to Voxal';

    return '<div class="cs-row">' + voxalLine + '</div>' +
           '<div class="cs-row"><span class="cs-ok">✓</span> STUN available</div>' +
           '<div class="cs-row">' + turnLine + '</div>';
  }

  window.updateTurnBadge = function updateTurnBadge() {
    const online = navigator.onLine;
    const badge  = $('turn-badge');
    if (!badge) return;
    badge.classList.remove('ok', 'partial');
    if (!online) {
      // red (default) — no connection possible
    } else if (turnStatusSummary().state === 'ok') {
      badge.classList.add('ok');      // green — STUN + a relay we believe in
    } else {
      badge.classList.add('partial'); // orange — STUN only
    }
    var content = document.getElementById('conn-status-content');
    if (content) content.innerHTML = connStatusHTML();
  }

  // Show/hide the connection status popover
  var popoverOpen = false;
  function showConnPopover() {
    var content = document.getElementById('conn-status-content');
    if (content) content.innerHTML = connStatusHTML();
    document.getElementById('conn-status-popover').classList.remove('hidden');
    popoverOpen = true;
  }
  function hideConnPopover() {
    document.getElementById('conn-status-popover').classList.add('hidden');
    popoverOpen = false;
  }
  var turnBadge = $('turn-badge');
  turnBadge.addEventListener('click', function() {
    if (popoverOpen) hideConnPopover(); else showConnPopover();
  });
  turnBadge.addEventListener('keydown', function(e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (popoverOpen) hideConnPopover(); else showConnPopover(); } });

  async function testTurnCredentials() {
    const appName = $('input-metered-app').value.trim();
    const apiKey  = $('input-metered-key').value.trim();
    const statusEl = $('turn-test-status');
    const btn      = $('btn-test-turn');

    if (!appName || !apiKey) {
      statusEl.style.color = '';
      statusEl.textContent = tr('js.enter_app_name_and_api_key_first', 'Enter app name and API key first.');
      return;
    }

    btn.disabled = true;
    statusEl.style.color = '';
    statusEl.textContent = tr('js.testing', 'Testing…');

    try {
      const url = 'https://' + appName + '.metered.live/api/v1/turn/credentials?apiKey=' + apiKey;
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const servers = await res.json();
      if (!Array.isArray(servers) || servers.length === 0) throw new Error('No servers returned');
      localStorage.setItem(METERED_STATUS_STORE_KEY, 'ok');
      localStorage.setItem(METERED_COUNT_STORE_KEY, String(servers.length));
      localStorage.setItem(METERED_SERVERS_STORE_KEY, JSON.stringify(servers));
      statusEl.style.color = 'var(--green)';
      statusEl.textContent = '✓ ' + servers.length + ' servers ready';
    } catch (e) {
      localStorage.setItem(METERED_STATUS_STORE_KEY, 'error');
      localStorage.removeItem(METERED_COUNT_STORE_KEY);
      localStorage.removeItem(METERED_SERVERS_STORE_KEY);
      statusEl.style.color = '#fb923c';
      statusEl.textContent = '✕ ' + e.message;
    }

    btn.disabled = false;
    updateTurnBadge();
    if (localStorage.getItem(METERED_STATUS_STORE_KEY) === 'ok') wireStatusHover(statusEl);
  }

  function wireStatusHover(el) {
    el.style.cursor = 'help';
    el.onmouseenter = function() {
      var raw = localStorage.getItem(METERED_SERVERS_STORE_KEY);
      if (!raw) return;
      try { showTurnServersPopover(el, JSON.parse(raw)); } catch(e) {}
    };
    el.onmouseleave = hideTurnServersPopover;
  }

  function showTurnServersPopover(anchor, servers) {
    var pop = document.getElementById('turn-servers-popover');
    if (!pop) {
      pop = document.createElement('div');
      pop.id = 'turn-servers-popover';
      pop.className = 'turn-servers-popover';
      document.body.appendChild(pop);
    }
    pop.innerHTML = servers.map(function(s) {
      var urls = Array.isArray(s.urls) ? s.urls : [s.urls];
      return urls.map(function(u) { return '<div class="tsrv-row">' + u + '</div>'; }).join('');
    }).join('');
    var rect = anchor.getBoundingClientRect();
    pop.style.top  = (rect.bottom + window.scrollY + 4) + 'px';
    pop.style.left = (rect.left  + window.scrollX) + 'px';
    pop.classList.remove('hidden');
  }

  function hideTurnServersPopover() {
    var pop = document.getElementById('turn-servers-popover');
    if (pop) pop.classList.add('hidden');
  }

  let _prefsWin   = null; // track the Tauri preferences window
  let _devLogWin  = null; // track the Tauri devlog window
  let _aboutWin   = null; // track the Tauri about window

  function setDevLogPopped(popped) {
    var panel = document.getElementById('dev-log-panel');
    if (panel) panel.classList.toggle('popped-out', popped);
  }

  function closeDevLogWindow() {
    if (!_devLogWin) return;
    try {
      _devLogWin.close();
    } catch (_) {}
    _devLogWin = null;
    setDevLogPopped(false);
  }

  function openDevLogWindow() {
    if (!_devLogChannel) {
      _devLogChannel = new BroadcastChannel('voxal-devlog');
      _devLogChannel.onmessage = function(e) {
        if (e.data && e.data.type === 'ready') {
          _devLogChannel.postMessage({ type: 'backfill', entries: _devLogBuffer.slice() });
        } else if (e.data && e.data.type === 'clear') {
          var panel = document.getElementById('dev-log-entries');
          if (panel) panel.innerHTML = '';
          _devLogBuffer.length = 0;
        } else if (e.data && e.data.type === 'dock') {
          closeDevLogWindow();
        }
      };
    }
    if (window.__TAURI__) {
      try {
        const { WebviewWindow } = window.__TAURI__.webviewWindow;
        if (_devLogWin) {
          _devLogWin.setFocus().catch(function() { _devLogWin = null; openDevLogWindow(); });
          return;
        }
        const win = new WebviewWindow('devlog', {
          url: 'devlog.html',
          title: 'Voxal — Dev Log',
          width: 640,
          height: 480,
          resizable: true,
          center: true,
        });
        _devLogWin = win;
        win.once('tauri://destroyed', function() { _devLogWin = null; setDevLogPopped(false); });
        setDevLogPopped(true);
        return;
      } catch (e) {
        console.warn('[DevLog] Could not open devlog window:', e.message);
      }
    }
    // Web fallback
    var w = window.open('devlog.html', 'voxal-devlog', 'width=640,height=480,resizable=yes');
    if (w) {
      _devLogWin = w;
      w.focus();
      setDevLogPopped(true);
    }
  }

  window.addEventListener('beforeunload', closeDevLogWindow);

  function initAboutSection(versionElId, dateElId) {
    var versionEl = document.getElementById(versionElId);
    var dateEl    = document.getElementById(dateElId);
    if (!versionEl || !dateEl) return;

    var isNative = !!window.__TAURI__ ||
      !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

    // build-info.js is stamped by `make gen-build-info` (web deploy, and every
    // native build: build/build-debug/build-signed/cap-sync — see Makefile).
    // On web there's no app version number, so the commit stands in for it.
    // On native the real app version stays, and the commit rides next to the
    // build date instead.
    if (typeof window.VOXAL_COMMIT !== 'undefined') {
      var stampedDate = new Date(window.VOXAL_WEB_BUILD_DATE).toLocaleDateString('en-GB', {
        day: 'numeric', month: 'short', year: 'numeric'
      });
      if (!isNative) {
        versionEl.textContent = window.VOXAL_COMMIT;
        dateEl.textContent = stampedDate;
        return;
      }
      dateEl.textContent = stampedDate + ' · ' + window.VOXAL_COMMIT;
    } else {
      dateEl.textContent = new Date(VOXAL_BUILD_DATE).toLocaleDateString('en-GB', {
        day: 'numeric', month: 'short', year: 'numeric'
      });
    }

    function setVersion(v) { versionEl.textContent = 'v' + v; }

    if (window.Capacitor && window.Capacitor.isNativePlatform() &&
        window.Capacitor.Plugins && window.Capacitor.Plugins.App) {
      window.Capacitor.Plugins.App.getInfo()
        .then(function(info) { setVersion(info.version); })
        .catch(function() { setVersion(VOXAL_VERSION); });
    } else {
      setVersion(VOXAL_VERSION);
    }
  }

  function openSettings() {
    // The connection-status popover is anchored to the topbar the modal is about
    // to cover. Leaving it open left it floating over the settings dialog with
    // no way to dismiss it — the badge that toggles it is now behind the modal.
    hideConnPopover();
    // On Tauri desktop: try to open / focus a dedicated preferences window
    if (window.__TAURI__) {
      try {
        const { WebviewWindow } = window.__TAURI__.webviewWindow;
        if (_prefsWin) {
          _prefsWin.setFocus().catch(function() {
            _prefsWin = null;
            openSettings(); // retry — window was closed
          });
          return;
        }
        const win = new WebviewWindow('preferences', {
          url: 'settings.html',
          title: 'Voxal — Preferences',
          width: 1040,
          height: 760,
          resizable: true,
          center: true,
        });
        _prefsWin = win;
        win.once('tauri://destroyed', function() { _prefsWin = null; });
        return;
      } catch (e) {
        console.warn('[Settings] Could not open preferences window, using modal:', e.message);
      }
    }
    // Web / mobile (or Tauri fallback): use the in-app modal
    $('input-pseudo-settings').value = myPseudo;
    $('input-service-url').value    = localStorage.getItem(SERVICE_URL_KEY) || 'https://vybzjzwsqrggatcrnqxe.supabase.co/functions/v1/session';
    $('input-metered-app').value    = localStorage.getItem(METERED_APP_STORE_KEY) || '';
    $('input-metered-key').value    = localStorage.getItem(METERED_API_STORE_KEY) || '';
    loadRelayControls();
    syncVideoRoutingControls();
    loadJitterControls();
    syncNoiseSuppressionControls();
    refreshMediaDeviceSelectors();
    $('input-presence-token').value = presenceToken();
    // Restore saved TURN test result
    var savedTurnStatus = localStorage.getItem(METERED_STATUS_STORE_KEY);
    var savedTurnCount  = localStorage.getItem(METERED_COUNT_STORE_KEY);
    var statusEl = $('turn-test-status');
    if (savedTurnStatus === 'ok' && savedTurnCount) {
      statusEl.style.color = 'var(--green)';
      statusEl.textContent = '✓ ' + savedTurnCount + ' servers ready';
      wireStatusHover(statusEl);
    } else if (savedTurnStatus === 'error') {
      statusEl.style.color = '#fb923c';
      statusEl.textContent = tr('js.test_failed', '✕ Test failed');
      statusEl.onmouseenter = null;
    } else {
      statusEl.textContent = '';
      statusEl.onmouseenter = null;
    }
    updateDisconnectVisibility(); updateConnectVisibility();
    // Sync dev mode toggle
    var devBtn = document.getElementById('toggle-dev-mode-modal');
    if (devBtn) {
      var devOn = isDevModeEnabled();
      devBtn.setAttribute('aria-checked', String(devOn));
      devBtn.classList.toggle('active', devOn);
      devBtn.textContent = devOn ? 'ON' : 'OFF';
    }
    var vpBtn = document.getElementById('toggle-viewport-readout-modal');
    if (vpBtn) {
      var vpOn = localStorage.getItem(VIEWPORT_READOUT_KEY) === 'true';
      vpBtn.setAttribute('aria-checked', String(vpOn));
      vpBtn.classList.toggle('active', vpOn);
      vpBtn.textContent = vpOn ? 'ON' : 'OFF';
    }
    var shareBtn = document.getElementById('toggle-debug-share-modal');
    if (shareBtn) {
      var shareOn = isDeviceInfoSharingEnabled();
      shareBtn.setAttribute('aria-checked', String(shareOn));
      shareBtn.classList.toggle('active', shareOn);
      shareBtn.textContent = shareOn ? 'ON' : 'OFF';
    }
    updateVideoModeUI();
    syncMicHintToggle();
    stopMicTest();
    stopCameraPreview();
    initModalSettingsSidebar();
    // Populate About section
    initAboutSection('about-version-modal', 'about-build-date-modal');
    showSettingsModal();
    if (presenceToken()) loadOrgs();
  }
  function closeSettings() {
    stopMicTest();
    stopCameraPreview();
    var speakerStatus = $('speaker-test-status');
    if (speakerStatus) speakerStatus.textContent = '';
    hideSettingsModal();
    startPresencePolling(); // refresh in case org changed
  }

  // Below 640px .modal-content is a bottom sheet (see styles.css); everywhere
  // else these are a plain instant show/hide, unchanged from before.
  const SETTINGS_SHEET_TRANSITION_MS = 300;
  function isSettingsSheetLayout() { return window.matchMedia('(max-width: 640px)').matches; }
  function showSettingsModal() {
    var modalEl = $('modal-settings');
    var contentEl = modalEl.querySelector('.modal-content');
    modalEl.classList.remove('hidden');
    if (contentEl && isSettingsSheetLayout()) {
      contentEl.classList.remove('modal-sheet-open'); // rest at translateY(100%) for one frame
      requestAnimationFrame(function() {
        requestAnimationFrame(function() { contentEl.classList.add('modal-sheet-open'); });
      });
    }
  }
  function hideSettingsModal() {
    var modalEl = $('modal-settings');
    var contentEl = modalEl.querySelector('.modal-content');
    if (contentEl && isSettingsSheetLayout()) {
      contentEl.classList.remove('modal-sheet-open'); // slide back down
      setTimeout(function() { modalEl.classList.add('hidden'); }, SETTINGS_SHEET_TRANSITION_MS);
    } else {
      modalEl.classList.add('hidden');
    }
  }

  // Swipe-down-to-dismiss for the full-screen mobile settings sheet. Only
  // starts tracking when the inner scroller is already at its top — otherwise
  // the first pixel of a downward swipe would hijack an ordinary scroll-up
  // gesture inside a long settings section.
  const SETTINGS_SWIPE_CLOSE_PX = 120;
  function setupSettingsSwipeToClose() {
    var content = document.querySelector('#modal-settings .modal-content');
    var scroller = document.querySelector('#modal-settings .modal-settings-scrollable');
    var backdrop = $('modal-backdrop');
    if (!content || !scroller) return;
    var startY = 0, dy = 0, tracking = false;

    content.addEventListener('touchstart', function(e) {
      if (e.touches.length !== 1) return;
      tracking = scroller.scrollTop <= 0;
      startY = e.touches[0].clientY;
      dy = 0;
      content.style.transition = 'none';
    }, { passive: true });

    content.addEventListener('touchmove', function(e) {
      if (!tracking) return;
      dy = e.touches[0].clientY - startY;
      if (dy <= 0) { dy = 0; content.style.transform = ''; if (backdrop) backdrop.style.opacity = ''; return; }
      content.style.transform = 'translateY(' + dy + 'px)';
      if (backdrop) backdrop.style.opacity = String(Math.max(0, 1 - dy / 300));
    }, { passive: true });

    var finish = function() {
      if (!tracking) return;
      tracking = false;
      content.style.transition = '';
      content.style.transform = '';
      if (backdrop) backdrop.style.opacity = '';
      if (dy > SETTINGS_SWIPE_CLOSE_PX) closeSettings();
      dy = 0;
    };
    content.addEventListener('touchend', finish);
    content.addEventListener('touchcancel', finish);
  }

  function disconnectAccount() {
    const token = presenceToken();
    if (token) deleteSession();
    localStorage.removeItem(PRESENCE_TOKEN_KEY);
    localStorage.removeItem(PRESENCE_ORG_KEY);
    $('input-presence-token').value = '';
    $('select-presence-org').innerHTML = '<option value="">— enter API token first —</option>';
    $('select-presence-org').disabled = true;
    $('org-load-status').textContent  = '';
    stopPresencePolling();
    renderPresenceChannels([]);
    updateDisconnectVisibility(); updateConnectVisibility();
    // The org relay went away with the account — re-resolve so we fall back to
    // the anonymous credential now, not on the next room.
    refreshIceServers();
    // Stay in settings — navigate home in background
    var tinyRoomId = _invitePendingRoomId;
    var tinyPeerCount = _invitePendingPeerCount;
    if (inRoom) {
      leaveRoom();
      return;
    }
    if (IS_TINY_EMBED && tinyRoomId) {
      showTinyInviteConnect(tinyRoomId, tinyPeerCount);
      return;
    }
    if (!IS_TINY_EMBED) showScreen('home');
  }

  async function loadOrgs() {
    const select    = $('select-presence-org');
    const statusEl  = $('org-load-status');
    select.disabled = true;
    statusEl.textContent = tr('js.loading', 'Loading…');
    statusEl.style.color = '';
    try {
      const orgs       = await fetchOrgs();
      var savedOrgId   = presenceOrgId();
      var validSaved   = orgs.find(function(o) { return o.id === savedOrgId; });
      var currentOrgId = validSaved ? savedOrgId : (orgs.length > 0 ? orgs[0].id : '');
      if (currentOrgId) localStorage.setItem(PRESENCE_ORG_KEY, currentOrgId);
      select.innerHTML = '<option value="">— select organisation —</option>' +
        orgs.map(function(o) {
          var label = o.name + (o.role === 'admin' ? ' ★' : '');
          return '<option value="' + o.id + '"' + (o.id === currentOrgId ? ' selected' : '') + '>' + label + '</option>';
        }).join('');
      statusEl.textContent = '';
      if (presenceConfigured()) {
        stopPresencePolling();
        startPresencePolling();
        fetchIceServers().catch(function(e) { console.warn('[ICE] prefetch failed:', e.message); });
      }
    } catch (e) {
      statusEl.style.color = 'var(--red)';
      statusEl.textContent = e.message;
    }
    select.disabled = false;
  }

  updateTurnBadge();
  $('input-service-url').addEventListener('input', function(e) {
    var val = e.target.value.trim();
    if (val) localStorage.setItem(SERVICE_URL_KEY, val);
    else localStorage.removeItem(SERVICE_URL_KEY);
  });
  $('input-metered-app').addEventListener('input', function(e) {
    localStorage.setItem(METERED_APP_STORE_KEY, e.target.value.trim());
    localStorage.removeItem(METERED_STATUS_STORE_KEY);
    $('turn-test-status').textContent = '';
    updateTurnBadge();
  });
  $('input-metered-key').addEventListener('input', function(e) {
    localStorage.setItem(METERED_API_STORE_KEY, e.target.value.trim());
    localStorage.removeItem(METERED_STATUS_STORE_KEY);
    $('turn-test-status').textContent = '';
    updateTurnBadge();
  });
  document.querySelectorAll('input[name="relay-mode"]').forEach(function(r) {
    r.addEventListener('change', syncRelayFromControls);
  });
  ['input-relay-url', 'input-relay-user', 'input-relay-pass'].forEach(function(id) {
    var el = $(id);
    if (el) el.addEventListener('input', syncRelayFromControls);
  });
  document.querySelectorAll('input[name="video-routing-mode"]').forEach(function(r) {
    r.addEventListener('change', function(e) {
      if (!e.target.checked) return;
      localStorage.setItem(VIDEO_ROUTING_KEY, e.target.value);
      reconcileVideoTopology();
    });
  });
  document.querySelectorAll('input[name="jitter-mode"]').forEach(function(r) {
    r.addEventListener('change', syncJitterFromControls);
  });
  var jitterSlider = $('input-jitter-ms');
  if (jitterSlider) jitterSlider.addEventListener('input', syncJitterFromControls);
  document.querySelectorAll('input[name="noise-suppression-mode"]').forEach(function(input) {
    input.addEventListener('change', function(e) {
      if (!e.target.checked) return;
      localStorage.setItem(NOISE_SUPPRESSION_KEY, e.target.value);
      // The mode is only read inside getMicStream(), so a live call keeps the
      // old pipeline until it re-acquires. No-op when not in a room.
      reacquireMicForRoom();
    });
  });
  var micSelect = $('select-mic-device');
  if (micSelect) {
    micSelect.addEventListener('change', function(e) {
      if (e.target.value) localStorage.setItem(MIC_DEVICE_KEY, e.target.value);
      else localStorage.removeItem(MIC_DEVICE_KEY);
      if (_micTestStream) startMicTest().catch(function(err) { console.warn('[Mic test]', err.message); stopMicTest(); });
      reacquireMicForRoom();   // same staleness as the mode above
    });
  }
  var camSelect = $('select-camera-device');
  if (camSelect) {
    camSelect.addEventListener('change', function(e) {
      if (e.target.value) localStorage.setItem(CAMERA_DEVICE_KEY, e.target.value);
      else localStorage.removeItem(CAMERA_DEVICE_KEY);
      if (_cameraPreviewStream) startCameraPreview().catch(function(err) { console.warn('[Camera preview]', err.message); stopCameraPreview(); });
    });
  }
  var speakerSelect = $('select-speaker-device');
  if (speakerSelect) {
    speakerSelect.addEventListener('change', function(e) {
      if (e.target.value) localStorage.setItem(SPEAKER_DEVICE_KEY, e.target.value);
      else localStorage.removeItem(SPEAKER_DEVICE_KEY);
      applySpeakerSinkToAllAudio();
    });
  }
  refreshMediaDeviceSelectors();
  syncNoiseSuppressionControls();
  syncVideoRoutingControls();
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', refreshMediaDeviceSelectors);
  }
  $('btn-open-settings').addEventListener('click', function() {
    // On web/mobile, open settings.
    if (!window.__TAURI__) openSettings();
  });
  $('btn-open-settings-room').addEventListener('click', function() {
    openSettings();
  });
  // About: a plain modal, no state to load beyond the version line.
  function setAboutOpen(open) {
    var el = $('modal-about');
    var content = el.querySelector('.modal-content');
    // Below 640px .modal-content rests off-screen (bottom sheet) until
    // .modal-sheet-open is added, so it must be toggled like the settings sheet.
    var sheet = content && isSettingsSheetLayout();
    if (open) {
      var v = $('about-version-home');
      if (v) v.textContent = typeof VOXAL_VERSION !== 'undefined' ? 'v' + VOXAL_VERSION : '';
      el.classList.remove('hidden');
      if (sheet) {
        content.classList.remove('modal-sheet-open');
        requestAnimationFrame(function() {
          requestAnimationFrame(function() { content.classList.add('modal-sheet-open'); });
        });
      }
    } else if (sheet) {
      content.classList.remove('modal-sheet-open');
      setTimeout(function() { el.classList.add('hidden'); }, SETTINGS_SHEET_TRANSITION_MS);
    } else {
      el.classList.add('hidden');
    }
  }
  $('btn-open-about').addEventListener('click', function() { setAboutOpen(true); });
  $('btn-close-about').addEventListener('click', function() { setAboutOpen(false); });
  $('about-backdrop').addEventListener('click', function() { setAboutOpen(false); });
  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' && !$('modal-about').classList.contains('hidden')) {
      e.preventDefault();
      setAboutOpen(false);
    }
  });
  // On desktop the native menu handles settings — hide the gear icon,
  // but keep the button visible so the TURN status LED remains.
  if (window.__TAURI__) {
    var gearIcon = document.querySelector('#btn-open-settings .gear-icon');
    if (gearIcon) gearIcon.style.display = 'none';
    $('btn-open-settings').style.cursor = 'default';
    $('btn-open-settings').title = '';
    // Same reasoning for the in-room gear, and here the button can go entirely:
    // unlike the home one it carries no status LED, so nothing is lost. Settings
    // are already one click away in the menu bar (Voxal → Preferences, ⌘,).
    var roomGear = $('btn-open-settings-room');
    if (roomGear) roomGear.classList.add('hidden');
  }
  $('btn-close-settings').addEventListener('click', closeSettings);
  $('btn-close-settings-footer').addEventListener('click', closeSettings);
  $('modal-backdrop').addEventListener('click', closeSettings);
  setupSettingsSwipeToClose();
  $('btn-test-turn').addEventListener('click', testTurnCredentials);
  var btnMicTest = $('btn-test-mic');
  if (btnMicTest) btnMicTest.addEventListener('click', toggleMicTest);
  var btnEchoTest = $('btn-test-echo');
  if (btnEchoTest) btnEchoTest.addEventListener('click', toggleEchoTest);
  var btnSpeakerTest = $('btn-test-speaker');
  if (btnSpeakerTest) btnSpeakerTest.addEventListener('click', function() { testSpeakerOutput().catch(function(e) { console.warn('[Speaker test]', e.message); }); });
  var btnCameraPreview = $('btn-preview-camera');
  if (btnCameraPreview) btnCameraPreview.addEventListener('click', toggleCameraPreview);
  $('btn-disconnect').addEventListener('click', disconnectAccount);
  $('btn-connect-voxal').addEventListener('click', connectWithVoxalAccount);

  var vpToggleModal = document.getElementById('toggle-viewport-readout-modal');
  if (vpToggleModal) {
    vpToggleModal.addEventListener('click', function() {
      var on = localStorage.getItem(VIEWPORT_READOUT_KEY) !== 'true';
      localStorage.setItem(VIEWPORT_READOUT_KEY, String(on));
      vpToggleModal.setAttribute('aria-checked', String(on));
      vpToggleModal.classList.toggle('active', on);
      vpToggleModal.textContent = on ? 'ON' : 'OFF';
      updateViewportDebug();
    });
  }

  var devToggleModal = document.getElementById('toggle-dev-mode-modal');
  if (devToggleModal) {
    devToggleModal.addEventListener('click', function() {
      var on = !isDevModeEnabled();
      localStorage.setItem(DEV_MODE_KEY, String(on));
      devToggleModal.setAttribute('aria-checked', String(on));
      devToggleModal.classList.toggle('active', on);
      devToggleModal.textContent = on ? 'ON' : 'OFF';
      // Auto-open Advanced details when dev mode is turned on
      var advDetails = devToggleModal.closest('details');
      if (advDetails && on) advDetails.open = true;
      updateDevLogPanel();
      updateVideoModeUI();
      if (inRoom) {
        updatePeerList();
        // Let peers learn the host's debug state so their "i" button toggles too.
        if (isHost) broadcastHostPeerLists();
      }
    });
  }

  var netUsageSummary = document.getElementById('net-usage-summary');
  if (netUsageSummary) {
    netUsageSummary.addEventListener('click', function() { setNetUsageExpanded(!_netUsageExpanded); });
    renderNetUsagePanel();
  }

  var micHintToggle = document.getElementById('toggle-mic-hint-modal');
  if (micHintToggle) {
    micHintToggle.addEventListener('click', function() {
      setMicHintEnabled(!micHintEnabled());
    });
  }

  var shareToggleModal = document.getElementById('toggle-debug-share-modal');
  if (shareToggleModal) {
    shareToggleModal.addEventListener('click', function() {
      setDeviceInfoConsent(isDeviceInfoSharingEnabled() ? 'declined' : 'accepted');
      syncDeviceShareToggles();
      updateDebugConsentBanner();
    });
  }

  var acceptBtn = document.getElementById('btn-debug-accept');
  if (acceptBtn) {
    acceptBtn.addEventListener('click', function() {
      setDeviceInfoConsent('accepted');
      updateDebugConsentBanner();
      syncDeviceShareToggles();
    });
  }
  var declineBtn = document.getElementById('btn-debug-decline');
  if (declineBtn) {
    declineBtn.addEventListener('click', function() {
      setDeviceInfoConsent('declined');
      updateDebugConsentBanner();
      syncDeviceShareToggles();
    });
  }

  // Remote debug logs: the authorization prompt and the "you are sharing" banner
  // on the device being read, plus the viewer's log panel.
  var logAllowBtn = document.getElementById('btn-log-consent-allow');
  if (logAllowBtn) logAllowBtn.addEventListener('click', function() { acceptLogSessionRequest(); });
  var logDenyBtn = document.getElementById('btn-log-consent-deny');
  if (logDenyBtn) logDenyBtn.addEventListener('click', function() { declineLogSessionRequest(); });
  var logStopBtn = document.getElementById('btn-log-share-stop');
  if (logStopBtn) logStopBtn.addEventListener('click', function() { stopLogSharing('stopped'); });
  var logCloseBtn = document.getElementById('btn-close-remote-log');
  if (logCloseBtn) logCloseBtn.addEventListener('click', function() { closeRemoteLogPanel(); });
  var logCopyBtn = document.getElementById('btn-copy-remote-log');
  if (logCopyBtn) {
    logCopyBtn.addEventListener('click', function() {
      if (!_remoteLogViewPeerId) return;
      copyTextToClipboard(remoteLogAsText(_remoteLogViewPeerId), tr('js.log_copied_2', 'Log copied!'));
    });
  }

  // iOS/Android: deep links come back via @capacitor/app appUrlOpen.
  // Handles both voxal:// custom scheme and https://web.voxal.app App Links.
  if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App) {
    var CapApp = window.Capacitor.Plugins.App;
    CapApp.addListener('appUrlOpen', function(data) {
      if (data && data.url) handleDeepLink(data.url);
    });
    // Handle cold-launch via deep link
    CapApp.getLaunchUrl().then(function(data) {
      if (data && data.url) handleDeepLink(data.url);
    }).catch(function() {});

    // On Android, PeerJS drops its WebSocket signaling connection while backgrounded.
    // On resume, reconnect the peer without creating a new one (preserves host state).
    CapApp.addListener('resume', function() {
      if (_audioCtx.state === 'suspended') _audioCtx.resume();
      if (!inRoom || !peer) return;
      if (peer.disconnected && !peer.destroyed) {
        console.log('[android] Peer disconnected while backgrounded, reconnecting signaling...');
        peer.reconnect();
      }
    });
  }

  // Tauri: "Voxal → Preferences…" and "About Voxal" menu items
  if (window.__TAURI__) {
    window.__TAURI__.event.listen('deep-link://new-url', function(e) {
      var urls = Array.isArray(e.payload) ? e.payload : [e.payload];
      urls.forEach(function(url) {
        if (url) handleDeepLink(url);
      });
    });
    var tauriDeepLink = window.__TAURI__.deepLink;
    if (tauriDeepLink && typeof tauriDeepLink.getCurrent === 'function') {
      tauriDeepLink.getCurrent().then(function(urls) {
        (urls || []).forEach(function(url) {
          if (url) handleDeepLink(url);
        });
      }).catch(function() {});
    }
    window.__TAURI__.event.listen('open-preferences', openSettings);
    window.__TAURI__.event.listen('open-about', function() {
      if (_aboutWin) {
        _aboutWin.setFocus().catch(function() { _aboutWin = null; openAboutWindow(); });
        return;
      }
      openAboutWindow();
    });
    window.__TAURI__.event.listen('update-available', function(e) {
      showCopyToast(tr('js.updating_to_version', 'Updating to v{version}…', { version: e.payload || '?' }));
    });
  }

  function openAboutWindow() {
    try {
      const { WebviewWindow } = window.__TAURI__.webviewWindow;
      const win = new WebviewWindow('about', {
        url: 'about.html',
        title: tr('ui.about_voxal', 'About Voxal'),
        width: 340,
        height: 420,
        resizable: false,
        center: true,
        minimizable: false,
        maximizable: false,
      });
      _aboutWin = win;
      win.once('tauri://destroyed', function() { _aboutWin = null; });
    } catch (e) {
      console.warn('[About] Could not open about window:', e.message);
    }
  }

  // Cross-window sync: when settings.html (Tauri preferences window) writes to
  // localStorage, the main window receives a storage event and refreshes.
  window.addEventListener('storage', function(e) {
    if (e.key === THEME_KEY) {
      applyTheme(e.newValue || 'system');
      return;
    }
    if (e.key === PSEUDO_KEY && window.__TAURI__) {
      myPseudo = e.newValue || '';
      sessionStorage.setItem(PSEUDO_SESSION_KEY, myPseudo);
      const homeInput = $('input-pseudo');
      const settingsInput = $('input-pseudo-settings');
      const inviteInput = $('input-pseudo-invite');
      if (homeInput) homeInput.value = myPseudo;
      if (settingsInput) settingsInput.value = myPseudo;
      if (inviteInput) inviteInput.value = myPseudo;
      updateHomeLoggedOutLayout();
      if (inRoom) {
        updatePeerList();
        announcePseudoChange();
      }
      return;
    }
    var relevantKeys = [PRESENCE_TOKEN_KEY, PRESENCE_ORG_KEY, METERED_APP_STORE_KEY,
                          METERED_API_STORE_KEY, METERED_STATUS_STORE_KEY, DEV_MODE_KEY, VIEWPORT_READOUT_KEY,
                          SPEAKER_DEVICE_KEY, JITTER_BUFFER_KEY, ECHO_BRIDGE_REQUEST_KEY,
                          NOISE_SUPPRESSION_KEY, MIC_DEVICE_KEY, VIDEO_ROUTING_KEY,
                          NETWORK_USAGE_REQUEST_KEY, VIDEO_BACKGROUND_STORAGE_KEY,
                          VIDEO_BLUR_STRENGTH_KEY, VIDEO_EDGE_SHARPNESS_KEY,
                          VIDEO_DETECTION_QUALITY_KEY, VIDEO_LIGHT_ADAPT_KEY,
                          VIDEO_REFERENCE_KEY, VIDEO_SUBJECT_ONLY_KEY, VIDEO_FULLHD_KEY,
                          AVATAR_MODE_KEY];
    if (relevantKeys.indexOf(e.key) === -1) return;
    if (e.key === AVATAR_MODE_KEY) {
      // Avatar mode, flipped in the preferences window: this window holds the camera.
      onAvatarModeChanged();
      return;
    }
    if (e.key === VIDEO_FULLHD_KEY) {
      // Full HD, flipped in the preferences window: a new capture size, which
      // only this window (it holds the camera) can do.
      if (_videoFullHD) _videoFullHD.sync();
      onFullHDChanged();
      return;
    }
    if (e.key === VIDEO_SUBJECT_ONLY_KEY) {
      // "Let others draw my scene", flipped in the preferences window, which
      // holds no calls. Which peer is sent which track is decided here — per
      // sender, with replaceTrack, never through applyVideoBackground().
      if (_videoBgSubjectOnly) { try { _videoBgSubjectOnly.sync(); } catch (err) { /* ignore */ } }
      refreshKeyedSend();
      renderKeyedStatus();
      return;
    }
    if (e.key === VIDEO_BLUR_STRENGTH_KEY) {
      // Changed from the desktop preferences window, which stores but cannot
      // apply — it has no capture pipeline. Re-deriving the strides is the
      // whole of the change: no track swap, so peers see nothing at all.
      if (VideoEffects.active()) VideoEffects.active().applyStrength();
      if (_videoBgStrength) _videoBgStrength.sync();
      return;
    }
    if (e.key === VIDEO_EDGE_SHARPNESS_KEY || e.key === VIDEO_DETECTION_QUALITY_KEY ||
        e.key === VIDEO_LIGHT_ADAPT_KEY) {
      // The other three halves of the same bridge. Each re-reads one
      // preference into the running processor — uniforms for the edge, the
      // segmentation timer for the accuracy, a flag for the low-light gain —
      // and none of them touches the published track.
      var proc = VideoEffects.active();
      if (proc) {
        try {
          if (e.key === VIDEO_EDGE_SHARPNESS_KEY) proc.applyEdge();
          else if (e.key === VIDEO_DETECTION_QUALITY_KEY) proc.applyQuality();
          else proc.applyLightAdapt();
        } catch (err) { /* a preference must never take the call's video down */ }
      }
      if (e.key === VIDEO_EDGE_SHARPNESS_KEY && _videoBgSharpness) _videoBgSharpness.sync();
      else if (e.key === VIDEO_DETECTION_QUALITY_KEY && _videoBgQuality) _videoBgQuality.sync();
      else if (e.key === VIDEO_LIGHT_ADAPT_KEY && _videoBgLight) _videoBgLight.sync();
      return;
    }
    if (e.key === VIDEO_REFERENCE_KEY) {
      // The fixed-camera switch, flipped in the preferences window. The
      // picture lives here, so this is also where switching it off forgets it.
      try { VideoEffects.refreshReference(); } catch (err) { /* ignore */ }
      if (_videoBgReference) _videoBgReference.sync();
      return;
    }
    if (e.key === VIDEO_BACKGROUND_STORAGE_KEY) {
      // Changed from the desktop preferences window, which has no capture
      // pipeline of its own — same reason the mic keys are handled here.
      applyVideoBackground(e.newValue || 'off');
      return;
    }
    if (e.key === NOISE_SUPPRESSION_KEY || e.key === MIC_DEVICE_KEY) {
      // Changed from the desktop preferences window — that window cannot touch
      // the capture pipeline (no module system, so no getMicStream there), so
      // the main window has to do the swap.
      if (e.key === NOISE_SUPPRESSION_KEY) syncNoiseSuppressionControls();
      else refreshMediaDeviceSelectors();
      reacquireMicForRoom();
      return;
    }
    if (e.key === JITTER_BUFFER_KEY) {
      // Changed from the desktop preferences window — apply it to live links.
      loadJitterControls();
      reapplyAudioTuningToAllPeers();
      if (inRoom && isHost) broadcastHostPeerLists();
      return;
    }
    if (e.key === VIDEO_ROUTING_KEY) {
      // Changed from the desktop preferences window — re-evaluate topology for
      // whatever we're currently sharing. Never touches audio.
      syncVideoRoutingControls();
      reconcileVideoTopology();
      return;
    }
    if (e.key === VIEWPORT_READOUT_KEY) updateViewportDebug();
    if (e.key === DEV_MODE_KEY) {
      updateDevLogPanel();
      updateViewportDebug();
      if (inRoom) {
        // Keep polling regardless of dev mode: the adaptive jitter buffer and
        // the peer dot's ICE colour both feed off these samples, and the poll
        // already gates the dev-only badge rendering internally.
        startStatsPolling();
        updateVideoModeUI();
        updatePeerList();
        if (isHost) broadcastHostPeerLists();
      }
      return;
    }
    if (e.key === SPEAKER_DEVICE_KEY) {
      applySpeakerSinkToAllAudio();
      return;
    }
    if (e.key === ECHO_BRIDGE_REQUEST_KEY) {
      // The preferences window cannot run the network test itself — see the
      // bridge notes above echoStatus(). Run it here and report back.
      var req = null;
      try { req = JSON.parse(e.newValue || 'null'); } catch (_) {}
      if (!req) return;
      if (req.action === 'stop' && echoTestRunning()) stopEchoTest({ replay: true });
      else if (req.action === 'start' && !echoTestRunning()) toggleEchoTest();
      // Nothing to do means the two windows disagree about what is running (a
      // reopened preferences window starts from a blank slate). Re-publish so
      // the remote button snaps back instead of sitting on "Stopping…".
      else publishEchoBridgeState('');
      return;
    }
    if (e.key === NETWORK_USAGE_REQUEST_KEY) {
      // The preferences window has no peer connections to measure — it asks to
      // be fed, and stops asking when the panel closes.
      var usageReq = null;
      try { usageReq = JSON.parse(e.newValue || 'null'); } catch (_) {}
      setNetworkUsageWatching(!!(usageReq && usageReq.watching));
      return;
    }
    updateTurnBadge();
    if (e.key === PRESENCE_TOKEN_KEY || e.key === PRESENCE_ORG_KEY) {
      updateDisconnectVisibility(); updateConnectVisibility();
      // Signed in or out from the desktop preferences window — the main window
      // owns the ICE state, so it has to re-resolve here too.
      refreshIceServers();
      stopPresencePolling();
      if (presenceConfigured()) {
        startPresencePolling();
      } else {
        renderPresenceChannels([]);
        if (inRoom) leaveRoom();
        showScreen('home');
      }
    }
  });

  window.addEventListener('online', function() {
    updateTurnBadge();
    // Auto-reconnect the PeerJS signaling channel if we dropped while offline
    if (inRoom && peer && peer.disconnected && !peer.destroyed) {
      console.log('[network] Back online — reconnecting peer signaling...');
      peer.reconnect();
    }
  });
  window.addEventListener('offline', updateTurnBadge);

  // iframe postMessage: receive commands from the parent page
  if (_isIframe) {
    window.addEventListener('message', function(e) {
      var msg = e.data;
      if (!msg || typeof msg !== 'object') return;
      // When the embed has declared its origin (?parentOrigin), reject commands
      // from anywhere else. No-op for embeds that don't declare one (legacy).
      if (!isTrustedParentMessage(e)) {
        console.warn('[iframe] Ignoring "' + msg.type + '" from disallowed origin: ' + e.origin);
        return;
      }
      if (msg.type === 'auth' && msg.token) {
        // Portal passes its session token (and optionally orgId) so the user
        // doesn't have to go through the OAuth popup while already logged in.
        localStorage.setItem(PRESENCE_TOKEN_KEY, msg.token);
        if (msg.orgId) localStorage.setItem(PRESENCE_ORG_KEY, msg.orgId);
        updateDisconnectVisibility(); updateConnectVisibility();
        selectOrgAndStartPolling();
      } else if (msg.type === 'join' && msg.roomCode) {
        if (_audioCtx.state === 'suspended') _audioCtx.resume();
        if (inRoom) leaveRoom();
        joinRoom(String(msg.roomCode)).catch(function(err) { iframeEmit({ type: 'error', message: err.message }); });
      } else if (msg.type === 'create') {
        if (_audioCtx.state === 'suspended') _audioCtx.resume();
        if (inRoom) leaveRoom();
        var iframeChannelName = typeof msg.channelName === 'string' ? msg.channelName.trim() : '';
        if (iframeChannelName) activeChannel = iframeChannelName;
        var iframeAssociatedRoomId = normalizeRoomCode(
          String(msg.roomCode || msg.roomId || '')
        );
        if (iframeAssociatedRoomId) activeChannelRoomId = iframeAssociatedRoomId;
        showInviteLoading(roomDisplayCode() || activeChannel || '', 'Connecting…');
        createRoom(function(peerId) {
          if (!activeChannel || !presenceConfigured()) return;
          postSession(activeChannel, peerId, buildPresenceSessionPayload(peerId)).then(function(data) {
            var associated = publicAssociatedRoomId(associatedRoomIdFromSessionResponse(data));
            if (associated && associated !== activeChannelRoomId) {
              activeChannelRoomId = associated;
              updateRoomHeader();
            }
            return refreshPresence();
          }).catch(function(e) {
            console.warn('[Presence] session registration failed:', e.message);
          });
        }).catch(function(err) { iframeEmit({ type: 'error', message: err.message }); });
      } else if (msg.type === 'leave') {
        if (inRoom) leaveRoom();
      } else if (msg.type === 'key' && msg.source === 'voxal-parent') {
        if (msg.code === 'Space' && !shouldIgnorePTTShortcuts()) {
          if (msg.down) { setTalking(true); } else { setTalking(false); }
        }
      } else if (msg.type === 'config') {
        // ICE servers (incl. TURN credentials) supplied by the embedding page.
        // Origin-validated because it carries credentials: the embed must declare
        // its origin via ?parentOrigin=... and the message must come from it.
        var allowedOrigin = getAllowedParentOrigin();
        if (!allowedOrigin || e.origin !== allowedOrigin) {
          console.warn('[iframe] Ignoring config from disallowed origin: ' + e.origin);
          return;
        }
        applyIframeConfig(msg);
      }
    });
    // Signal readiness so the parent knows it's safe to send the auth command
    iframeEmit({ type: 'ready' });
  }

  // Presence credentials
  $('input-presence-token').addEventListener('input', function(e) {
    localStorage.setItem(PRESENCE_TOKEN_KEY, e.target.value.trim());
    localStorage.removeItem(PRESENCE_ORG_KEY);
    $('select-presence-org').innerHTML = '<option value="">— select organisation —</option>';
    $('select-presence-org').disabled = true;
    $('org-load-status').textContent = '';
    updateDisconnectVisibility(); updateConnectVisibility();
  });
  $('input-presence-token').addEventListener('keydown', function(e) {
    if (e.key === 'Enter' && presenceToken()) loadOrgs();
  });
  $('input-presence-token').addEventListener('blur', function() {
    if (presenceToken()) loadOrgs();
  });
  $('select-presence-org').addEventListener('change', function(e) {
    localStorage.setItem(PRESENCE_ORG_KEY, e.target.value);
    // Each org has its own relay configuration — one may have TURN where the
    // other has none.
    refreshIceServers();
  });
  $('btn-refresh-presence').addEventListener('click', refreshPresence);

  // Start presence polling on load (if configured)
  startPresencePolling();

  // Warm the ICE cache as soon as the app loads, for EVERY user.
  //
  // This used to run only inside `if (presenceConfigured())` — i.e. signed-in
  // org users — so an anonymous visitor never resolved ICE until createRoom() /
  // joinRoom() awaited it. That put the credential endpoint's latency (plus a
  // cold serverless start) directly on the critical path of joining, and left
  // the relay badge stuck on "Checking relay…" on the welcome screen.
  //
  // Fire-and-forget: nothing on the home screen waits for it, and by the time
  // the user creates or joins a room the in-memory cache is already warm.
  fetchIceServers().catch(function(e) { console.warn('[ICE] prefetch failed:', e.message); });

  $('btn-copy').addEventListener('click', function() {
    var text = roomDisplayCode();
    if (!text) return;
    copyTextToClipboard(text, tr('js.room_code_copied', 'Room code copied!'));
  });
  $('btn-leave').addEventListener('click', leaveRoom);
  $('btn-leave-tiny').addEventListener('click', leaveRoom);
  registerWebMcpTools();

  $('btn-publish-room').addEventListener('click', function() {
    var btn = $('btn-publish-room');
    btn.disabled = true;
    publishRoom()
      .catch(function(err) { showError('Could not publish room: ' + err.message); })
      .finally(function() { btn.disabled = false; });
  });

  $('btn-unpublish-room').addEventListener('click', function() {
    unpublishRoom();
  });

  $('btn-share-room').addEventListener('click', function() {
    var roomId = roomDisplayCode();
    if (!roomId) return;
    var url = roomInviteUrl(roomId);
    if (!url) return;
    shareInviteLink(url);
  });

  // --- Rejoin bar ---
  function _createRejoinBar() {
    var bar = document.createElement('div');
    bar.id = 'rejoin-bar';
    bar.className = 'rejoin-bar';
    bar.innerHTML =
      '<span class="rejoin-icon">↩</span>' +
      '<span id="rejoin-label" class="rejoin-label">' + tr('ui.last_room', 'Last room') + '</span>' +
      '<button id="btn-rejoin" class="btn btn-secondary rejoin-btn">' + tr('ui.rejoin', 'Rejoin') + '</button>' +
      '<button id="btn-dismiss-rejoin" class="btn-icon rejoin-dismiss" aria-label="' + tr('ui.dismiss', 'Dismiss') + '">✕</button>';
    var joinRow = document.querySelector('.join-row');
    if (joinRow && joinRow.parentNode) joinRow.parentNode.insertBefore(bar, joinRow.nextSibling);
    _wireRejoinBar(bar);
    return bar;
  }

  function _wireRejoinBar(bar) {
    bar.querySelector('#btn-rejoin').addEventListener('click', function() {
      var btn = $('btn-rejoin');
      var snapshot = loadRejoinSnapshot();
      if (!snapshot) { var b = $('rejoin-bar'); if (b) b.remove(); return; }
      setLoading(btn, true, tr('ui.rejoin', 'Rejoin'));
      lockHomeCTAs();
      bar.querySelector('#btn-dismiss-rejoin').disabled = true;
      attemptRejoin()
        .catch(function(err) {
          showError(err.message);
          clearRejoinSnapshot();
          clearChatLog();
          _rejoinDismissed = true;
          var b = $('rejoin-bar');
          if (b) b.remove();
        })
        .finally(function() {
          setLoading(btn, false, tr('ui.rejoin', 'Rejoin'));
          unlockHomeCTAs();
          var d = bar.querySelector('#btn-dismiss-rejoin');
          if (d) d.disabled = false;
          endHomeAction();
        });
    });
    bar.querySelector('#btn-dismiss-rejoin').addEventListener('click', function() {
      clearRejoinSnapshot();
      clearChatLog();
      _rejoinDismissed = true;
      bar.remove();
    });
  }

  var updateRejoinBar = function() {
    var snapshot = loadRejoinSnapshot();
    var bar = $('rejoin-bar');
    if (!snapshot || _rejoinDismissed) { if (bar) bar.classList.add('hidden'); return; }
    // No point rejoining if there were no other peers in the room
    if (rejoinCandidates(snapshot).length === 0) { if (bar) bar.classList.add('hidden'); return; }
    if (!bar) bar = _createRejoinBar();
    var peerCount = (snapshot.peerIds || []).length;
    var labelEl = $('rejoin-label');
    if (labelEl) labelEl.textContent = tr('js.last_room_peers', { one: 'Last room · {n} peer', other: 'Last room · {n} peers' }, { n: peerCount });
    bar.classList.remove('hidden');
  };
  window._updateRejoinBar = updateRejoinBar;

  // Wire the initially-rendered rejoin bar (if present in DOM on first load)
  var _initialBar = $('rejoin-bar');
  if (_initialBar) _wireRejoinBar(_initialBar);

  // --- Recent rooms list ---
  var updateRecentRooms = function() {
    var wrap = $('recent-rooms');
    var listEl = $('recent-rooms-list');
    if (!wrap || !listEl) return;
    var rooms = loadRecentRooms();
    if (!rooms.length) { wrap.classList.add('hidden'); return; }
    listEl.textContent = '';
    rooms.forEach(function(code) {
      var chip = document.createElement('div');
      chip.className = 'recent-room-chip';
      var joinBtn = document.createElement('button');
      joinBtn.type = 'button';
      joinBtn.className = 'recent-room-join';
      joinBtn.textContent = code;
      joinBtn.title = tr('js.join_code', 'Join "{code}"', { code: code });
      joinBtn.addEventListener('click', function() {
        var input = $('input-code');
        if (input) input.value = code;
        // Reuse the Join button flow: spinner/cancel UX, CTA locking, errors.
        $('btn-join').click();
      });
      var removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'btn-icon recent-room-remove';
      removeBtn.setAttribute('aria-label', 'Remove "' + code + '" from recent rooms');
      removeBtn.textContent = '✕';
      removeBtn.addEventListener('click', function() { removeRecentRoom(code); });
      chip.appendChild(joinBtn);
      chip.appendChild(removeBtn);
      listEl.appendChild(chip);
    });
    wrap.classList.remove('hidden');
  };
  window._updateRecentRooms = updateRecentRooms;
  updateRecentRooms();
  $('btn-back').addEventListener('click', function() { showScreen('home'); });
  $('btn-retry-mic').addEventListener('click', function() {
    if (typeof _pendingMicAction === 'function') {
      _pendingMicAction();
      _pendingMicAction = null;
    }
  });

  const pttBtn = $('ptt-btn');
  var lastPttTapTime = 0;
  var DOUBLE_TAP_MS  = 300;
  var ignorePttUp    = false;

  pttBtn.addEventListener('pointerdown', function(e) {
    e.preventDefault();
    pttBtn.setPointerCapture(e.pointerId);
    var now = Date.now();
    if (now - lastPttTapTime < DOUBLE_TAP_MS) {
      lastPttTapTime = 0;
      ignorePttUp = true;
      setFreeHand(true);
      return;
    }
    if (freeHandMode) {
      pttBtn.classList.add('active'); // visual press feedback while hands-free is on
    } else {
      setTalking(true);
    }
  });
  pttBtn.addEventListener('pointerup', function(e) {
    if (ignorePttUp) { ignorePttUp = false; return; }
    lastPttTapTime = Date.now();
    if (freeHandMode) setFreeHand(false);
    else setTalking(false);
  });
  pttBtn.addEventListener('pointercancel', function(e) {
    ignorePttUp = false;
    lastPttTapTime = 0;
    if (freeHandMode) setFreeHand(false);
    else setTalking(false);
  });

  $('btn-freehand').addEventListener('click', function() { setFreeHand(!freeHandMode); });
  initChatUI();
  // The window this app opened with IS the voice column, until the user says
  // otherwise — record it before anything has a chance to grow it.
  initDesktopWindowShape();
  // Edit shortcut — delegated since the button is dynamically rendered in ptt-hint
  $('ptt-hint').addEventListener('click', function(e) {
    var btn = e.target.closest('#btn-edit-shortcut');
    if (btn) startRecordingShortcut();
  });
  $('btn-cancel-shortcut').addEventListener('click', stopRecordingShortcut);

  // Video / screen sharing buttons
  var videoModeBtnEl = $('btn-video-mode');
  if (videoModeBtnEl) videoModeBtnEl.addEventListener('click', toggleVideoMode);
  $('btn-share-camera').addEventListener('click', function() {
    if (localVideoActive) stopVideoShare(); else startVideoShare();
  });
  initSelfVideoBadge();
  initVideoBackgroundUI();
  var screenBtnEl = $('btn-share-screen');
  if (screenBtnEl) {
    screenBtnEl.addEventListener('click', function() {
      if (localScreenActive) stopScreenShare(); else startScreenShare();
    });
  }
  var audioRouteBtnEl = $('btn-audio-route');
  if (audioRouteBtnEl) {
    audioRouteBtnEl.addEventListener('click', function() { toggleAudioRoute(); });
  }
  $('video-viewer-close').addEventListener('click', closeVideoViewer);
  $('video-viewer-minimize').addEventListener('click', popOutVideoViewer);
  $('video-viewer-maximize').addEventListener('click', function() {
    var panel = document.getElementById('video-viewer-panel');
    if (panel) {
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(function() {});
      } else if (panel.requestFullscreen) {
        panel.requestFullscreen().catch(function() {});
      }
    }
  });
  $('screen-viewer-close').addEventListener('click', closeScreenViewer);
  $('screen-viewer-minimize').addEventListener('click', popOutScreenViewer);
  $('screen-viewer-maximize').addEventListener('click', function() {
    var panel = document.getElementById('screen-viewer-panel');
    if (panel) {
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(function() {});
      } else if (panel.requestFullscreen) {
        panel.requestFullscreen().catch(function() {});
      }
    }
  });

  // Hide maximize and minimize buttons on iOS (WKWebView doesn't support fullscreen or PiP for WebRTC)
  if (window.Capacitor && window.Capacitor.isNativePlatform() && /iPhone|iPad|iPod/.test(navigator.userAgent)) {
    $('video-viewer-maximize').style.display = 'none';
    $('video-viewer-minimize').style.display = 'none';
    $('screen-viewer-maximize').style.display = 'none';
    $('screen-viewer-minimize').style.display = 'none';
  }

  // Return from PiP to integrated panel
  var viewerVid = document.getElementById('video-viewer-element');
  if (viewerVid) {
    viewerVid.addEventListener('leavepictureinpicture', function() {
      if (_videoViewerPeerId) openVideoViewer(_videoViewerPeerId);
    });
    // iOS webkit PiP: return to inline when exiting PiP
    viewerVid.addEventListener('webkitpresentationmodechanged', function() {
      if (viewerVid.webkitPresentationMode === 'inline' && _videoViewerPeerId) {
        openVideoViewer(_videoViewerPeerId);
      }
    });
    // iOS: when user exits native video fullscreen, hide the panel
    viewerVid.addEventListener('webkitendfullscreen', function() {
      var panel = document.getElementById('video-viewer-panel');
      if (panel) panel.classList.add('hidden');
    });
  }

  // Return from PiP to integrated panel (screen share)
  var screenViewerVid = document.getElementById('screen-viewer-element');
  if (screenViewerVid) {
    screenViewerVid.addEventListener('leavepictureinpicture', function() {
      if (_screenViewerPeerId) openScreenViewer(_screenViewerPeerId);
    });
  }

  // Make video viewer panel draggable (mouse + touch)
  (function() {
    var titlebar = document.getElementById('video-viewer-titlebar');
    var panel = document.getElementById('video-viewer-panel');
    var dragging = false, startX, startY, startLeft, startTop;
    function dragStart(x, y) {
      dragging = true;
      startX = x; startY = y;
      var rect = panel.getBoundingClientRect();
      startLeft = rect.left; startTop = rect.top;
    }
    function dragMove(x, y) {
      if (!dragging) return;
      panel.style.left = (startLeft + x - startX) + 'px';
      panel.style.top = (startTop + y - startY) + 'px';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
    }
    function dragEnd() { dragging = false; }
    titlebar.addEventListener('mousedown', function(e) { dragStart(e.clientX, e.clientY); e.preventDefault(); });
    document.addEventListener('mousemove', function(e) { dragMove(e.clientX, e.clientY); });
    document.addEventListener('mouseup', dragEnd);
    titlebar.addEventListener('touchstart', function(e) {
      if (e.touches.length === 1) { dragStart(e.touches[0].clientX, e.touches[0].clientY); e.preventDefault(); }
    }, { passive: false });
    document.addEventListener('touchmove', function(e) {
      if (dragging && e.touches.length === 1) { dragMove(e.touches[0].clientX, e.touches[0].clientY); }
    }, { passive: true });
    document.addEventListener('touchend', dragEnd);
    document.addEventListener('touchcancel', dragEnd);
  })();

  // Make screen viewer panel draggable (mouse + touch)
  (function() {
    var titlebar = document.getElementById('screen-viewer-titlebar');
    var panel = document.getElementById('screen-viewer-panel');
    if (!titlebar || !panel) return;
    var dragging = false, startX, startY, startLeft, startTop;
    function dragStart(x, y) {
      dragging = true;
      startX = x; startY = y;
      var rect = panel.getBoundingClientRect();
      startLeft = rect.left; startTop = rect.top;
    }
    function dragMove(x, y) {
      if (!dragging) return;
      panel.style.left = (startLeft + x - startX) + 'px';
      panel.style.top = (startTop + y - startY) + 'px';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
    }
    function dragEnd() { dragging = false; }
    titlebar.addEventListener('mousedown', function(e) { dragStart(e.clientX, e.clientY); e.preventDefault(); });
    document.addEventListener('mousemove', function(e) { dragMove(e.clientX, e.clientY); });
    document.addEventListener('mouseup', dragEnd);
    titlebar.addEventListener('touchstart', function(e) {
      if (e.touches.length === 1) { dragStart(e.touches[0].clientX, e.touches[0].clientY); e.preventDefault(); }
    }, { passive: false });
    document.addEventListener('touchmove', function(e) {
      if (dragging && e.touches.length === 1) { dragMove(e.touches[0].clientX, e.touches[0].clientY); }
    }, { passive: true });
    document.addEventListener('touchend', dragEnd);
    document.addEventListener('touchcancel', dragEnd);
  })();

  var lastSpaceRelease = 0;
  var ignoreSpaceUp = false;
  document.addEventListener('keydown', function(e) {
    // Close settings modal on Enter or Escape (takes priority over everything)
    if (!$('modal-settings').classList.contains('hidden')) {
      if (e.key === 'Escape') { closeSettings(); e.preventDefault(); }
      if (e.key === 'Enter') {
        const fields = [$('input-metered-app'), $('input-metered-key'), $('input-presence-token'), $('select-presence-org')];
        const idx = fields.indexOf(document.activeElement);
        if (idx >= 0 && idx < fields.length - 1) { fields[idx + 1].focus(); }
        else { closeSettings(); }
        e.preventDefault();
      }
      if (e.key === 'Tab') {
        const fields = [$('input-metered-app'), $('input-metered-key'), $('input-presence-token'), $('select-presence-org')];
        const idx  = fields.indexOf(document.activeElement);
        const next = e.shiftKey ? (idx - 1 + fields.length) : (idx + 1);
        fields[next % fields.length].focus();
        e.preventDefault();
      }
      return; // don't process PTT or shortcuts while modal is open
    }
    // Before the text-field guard, deliberately: these are modifier
    // combinations, so they mean the same thing with the composer focused as
    // without it — which is what makes ⌘K reachable from inside the chat.
    if (!recordingShortcut && handleRoomAccelShortcut(e)) return;
    // Escape closes the palette from wherever the focus ended up — its own
    // input handles the common case, but a palette nobody can dismiss is worse
    // than one that is dismissed twice.
    if (e.key === 'Escape' && commandPaletteOpen()) { e.preventDefault(); closeCommandPalette(); return; }
    // Same rule for the message sheet: it opens from a gesture, so there may be
    // no keyboard focus anywhere near it to dismiss it from.
    if (e.key === 'Escape' && chatMessageMenuOpen()) { e.preventDefault(); closeChatMessageMenu(); return; }
    if (shouldIgnorePTTShortcuts()) return;
    if (recordingShortcut) { e.preventDefault(); if (!MODIFIER_CODES.includes(e.code)) { const s = shortcutFromEvent(e); if (s) applyNewShortcut(s); } return; }
    if (e.code === 'Space' && !e.repeat) {
      e.preventDefault();
      var now = Date.now();
      if (now - lastSpaceRelease < DOUBLE_TAP_MS) {
        lastSpaceRelease = 0;
        ignoreSpaceUp = true;
        setFreeHand(!freeHandMode);
      } else if (freeHandMode) {
        $('ptt-btn').classList.add('active');
      } else {
        setTalking(true);
      }
      return;
    }
    if (e.code === 'Enter' && !e.repeat && inRoom) { setFreeHand(!freeHandMode); e.preventDefault(); return; }
    if (matchesShortcut(e) && !e.repeat) { setTalking(true);                                          e.preventDefault(); }
  });
  document.addEventListener('keyup', function(e) {
    if (recordingShortcut && MODIFIER_ONLY_MAP[e.code]) { e.preventDefault(); applyNewShortcut(MODIFIER_ONLY_MAP[e.code]); return; }
    if (shouldIgnorePTTShortcuts()) return;
    if (e.code === 'Space') {
      if (ignoreSpaceUp) { ignoreSpaceUp = false; return; }
      lastSpaceRelease = Date.now();
      if (freeHandMode) {
        $('ptt-btn').classList.remove('active');
        setFreeHand(false);
      } else {
        setTalking(false);
      }
      return;
    }
    if (keyCodeOf(shortcutStr) === e.code) setTalking(false);
    if (isModifierOnly(shortcutStr) && (MODIFIER_ONLY_VARIANTS[shortcutStr] || []).includes(e.code)) setTalking(false);
  });

  // Tauri-only: global shortcut works even when app is in background
  if (window.__TAURI__) {
    const listen = window.__TAURI__.event.listen;
    var lastTauriRelease = 0;
    var ignoreTauriRelease = false;
    listen('ptt-press', function() {
      if (recordingShortcut || shouldIgnorePTTShortcuts()) return;
      var now = Date.now();
      if (now - lastTauriRelease < DOUBLE_TAP_MS) {
        // Double-press: toggle hands-free mode (same as double-tap on mobile)
        lastTauriRelease = 0;
        ignoreTauriRelease = true;
        setFreeHand(!freeHandMode);
        return;
      }
      if (freeHandMode) {
        // In hands-free mode: shortcut acts as PTT override (mic already on — just show visual feedback)
        $('ptt-btn').classList.add('active');
      } else {
        setTalking(true);
      }
    });
    listen('ptt-release', function() {
      if (recordingShortcut || shouldIgnorePTTShortcuts()) return;
      if (ignoreTauriRelease) { ignoreTauriRelease = false; return; }
      lastTauriRelease = Date.now();
      if (freeHandMode) {
        // Release while in hands-free mode: turn off hands-free (mic goes silent)
        $('ptt-btn').classList.remove('active');
        setFreeHand(false);
      } else {
        setTalking(false);
      }
    });
  }

  // iOS PushToTalk framework: Dynamic Island / Lock Screen button events
  if (PTT) {
    PTT.addListener('ptt-press',   function() { setTalking(true);  });
    PTT.addListener('ptt-release', function() { setTalking(false); });
    // User tapped "Leave" in the system PTT UI (Lock Screen / Dynamic Island).
    PTT.addListener('ptt-left',    function() { if (inRoom) leaveRoom(); });
    PTT.addListener('ptt-error',   function(e) { console.warn('[PTT]', e.message); });
  }

  // Resume audio context and keep-alive when app returns to foreground
  document.addEventListener('visibilitychange', function() {
    var visible = document.visibilityState === 'visible';
    setLocalCameraSuspended(!visible);
    if (!visible) return;
    // A wake-lock sentinel is auto-released whenever the page is hidden, so
    // coming back is the only place it can be re-taken.
    if (_stageWakeLockWanted) requestStageWakeLock();
    if (_audioCtx.state === 'suspended') _audioCtx.resume();
    if (inRoom) {
      startKeepAlive();
      if (peer && peer.disconnected && !peer.destroyed) {
        peer.reconnect();
      }
      // Only non-host peers have a host DataConnection in the map.
      if (!isHost && !connectingToHostId) {
        const hostConn = connections.get(roomCode);
        if (!hostConn || !hostConn.data || hostConn.data.closed) {
          console.warn('[visibility] Host connection lost, reconnecting...');
          initiateHostMigration(roomCode);
        }
      }
    }
  });

  // Capacitor delivers a real app-lifecycle event; on iOS the WebContent
  // process can be suspended before a visibilitychange is dispatched, so the
  // native signal is the more reliable of the two. Both are idempotent.
  if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App) {
    window.Capacitor.Plugins.App.addListener('appStateChange', function(state) {
      var active = !!(state && state.isActive);
      setLocalCameraSuspended(!active);
      if (active && _stageWakeLockWanted) requestStageWakeLock();
    });
  }
});
