import { test, expect } from './fixtures.js';

// Which video codec a mesh camera/screen call uses. The sender leads its offer
// with a newer codec (VP9 camera, AV1 → VP9 screen) on a desktop Chromium; a
// phone or WebKit receiver pushes those to the back of its answer. These pin
// the SDP rewrite, the device policy, and — on two real peer connections — the
// libwebrtc behaviour the whole design rests on: the answer keeps the offer's
// order, and the offerer sends the answer's first codec.

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

/** The payload-type names on the first m=video line, in order. */
function videoOrder(sdp) {
  const lines = sdp.split('\r\n');
  const at = lines.findIndex((l) => l.startsWith('m=video'));
  const names = {};
  for (const l of lines) {
    const r = /^a=rtpmap:(\d+) ([^/\s]+)\//.exec(l);
    if (r) names[r[1]] = r[2].toUpperCase();
  }
  return lines[at].split(' ').slice(3).map((pt) => names[pt]);
}

test.describe('reorderVideoCodecs', () => {
  async function realOffer(page) {
    return page.evaluate(async () => {
      const pc = new RTCPeerConnection();
      const canvas = document.createElement('canvas');
      canvas.width = 16; canvas.height = 16;
      pc.addTrack(canvas.captureStream(5).getVideoTracks()[0]);
      const offer = await pc.createOffer();
      pc.close();
      return offer.sdp;
    });
  }

  test('puts the preferred codecs first, in order, and leaves the rest in place', async ({ page }) => {
    const sdp = await realOffer(page);
    const out = await page.evaluate((s) => reorderVideoCodecs(s, ['AV1', 'VP9'], null), sdp);
    const before = videoOrder(sdp);
    const after = videoOrder(out);
    expect(after.length).toBe(before.length);
    const firstNonPreferred = after.findIndex((n) => n !== 'AV1' && n !== 'VP9');
    // Every AV1 then every VP9 payload type ahead of everything else.
    expect(after.slice(0, firstNonPreferred).every((n, i, a) => i === 0 || a[i - 1] === n || (a[i - 1] === 'AV1' && n === 'VP9'))).toBe(true);
    if (before.includes('VP9')) expect(after.slice(0, firstNonPreferred)).toContain('VP9');
    // The rest keep their relative order (VP8 still ahead of its rtx, etc.).
    const rest = (o) => o.filter((n) => n !== 'AV1' && n !== 'VP9');
    expect(rest(after)).toEqual(rest(before));
    // Only the m= line changed.
    const strip = (s) => s.split('\r\n').filter((l) => !l.startsWith('m=video')).join('\r\n');
    expect(strip(out)).toBe(strip(sdp));
  });

  test('demotes codecs to the back without touching the others', async ({ page }) => {
    const sdp = await realOffer(page);
    const out = await page.evaluate((s) => reorderVideoCodecs(s, null, ['AV1', 'VP9']), sdp);
    const after = videoOrder(out);
    const lastKept = Math.max(...after.map((n, i) => (n !== 'AV1' && n !== 'VP9' ? i : -1)));
    expect(after.slice(lastKept + 1).every((n) => n === 'AV1' || n === 'VP9')).toBe(true);
    expect(after[0]).not.toBe('VP9');
  });

  test('is idempotent, and leaves audio and junk alone', async ({ page }) => {
    const sdp = await realOffer(page);
    const seen = await page.evaluate((s) => {
      const once = reorderVideoCodecs(s, ['VP9'], null);
      const audio = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n';
      return {
        twice: reorderVideoCodecs(once, ['VP9'], null) === once,
        audio: reorderVideoCodecs(audio, ['VP9'], null) === audio,
        empty: reorderVideoCodecs('', ['VP9'], null),
        notString: reorderVideoCodecs(null, ['VP9'], null),
        noPrefs: reorderVideoCodecs(s, [], []) === s,
      };
    }, sdp);
    expect(seen).toEqual({ twice: true, audio: true, empty: '', notString: null, noPrefs: true });
  });
});

test.describe('the device policy', () => {
  test('a desktop Chromium leads with VP9 for a camera and AV1/VP9 for a screen', async ({ page }) => {
    const seen = await page.evaluate(() => {
      const enc = RTCRtpSender.getCapabilities('video').codecs.map((c) => c.mimeType.split('/')[1].toUpperCase());
      return {
        camera: preferredVideoCodecs('camera'),
        screen: preferredVideoCodecs('screen'),
        demote: demotedVideoCodecs(),
        hasAv1: enc.includes('AV1'),
        hasVp9: enc.includes('VP9'),
      };
    });
    expect(seen.camera).toEqual(seen.hasVp9 ? ['VP9'] : []);
    expect(seen.screen).toEqual([seen.hasAv1 && 'AV1', seen.hasVp9 && 'VP9'].filter(Boolean));
    expect(seen.demote).toEqual([]);
  });

  test('`video-codec=default` turns it all off', async ({ page }) => {
    const seen = await page.evaluate(() => {
      localStorage.setItem('video-codec', 'default');
      const out = {
        camera: preferredVideoCodecs('camera'),
        demote: demotedVideoCodecs(),
        opts: videoCallOptions('video'),
        answer: videoAnswerOptions(),
      };
      localStorage.removeItem('video-codec');
      return { ...out, hasTransform: typeof out.opts.sdpTransform === 'function' };
    });
    expect(seen.camera).toEqual([]);
    expect(seen.demote).toEqual([]);
    expect(seen.opts.metadata).toEqual({ type: 'video' });
    expect(seen.hasTransform).toBe(false);
    expect(seen.answer).toBeUndefined();
  });

  test('call options carry the metadata type and, on a desktop, an offer rewrite', async ({ page }) => {
    const seen = await page.evaluate(() => {
      const v = videoCallOptions('video');
      const s = videoCallOptions('screen');
      return { v: v.metadata, s: s.metadata, vt: typeof v.sdpTransform, prefs: preferredVideoCodecs('camera').length };
    });
    expect(seen.v).toEqual({ type: 'video' });
    expect(seen.s).toEqual({ type: 'screen' });
    expect(seen.vt).toBe(seen.prefs ? 'function' : 'undefined');
  });
});

test.describe('on a phone', () => {
  test.use({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Mobile Safari/537.36' });

  test('a phone keeps its own send order and pushes VP9/AV1 back when receiving', async ({ page }) => {
    const seen = await page.evaluate(() => ({
      mobile: IS_MOBILE_DEVICE,
      camera: preferredVideoCodecs('camera'),
      screen: preferredVideoCodecs('screen'),
      demote: demotedVideoCodecs(),
      answer: typeof (videoAnswerOptions() || {}).sdpTransform,
    }));
    expect(seen.mobile).toBe(true);
    expect(seen.camera).toEqual([]);
    expect(seen.screen).toEqual([]);
    expect(seen.demote).toEqual(['AV1', 'VP9']);
    expect(seen.answer).toBe('function');
  });
});

// The design rests on two libwebrtc behaviours; if a Chromium update changed
// either, the codec choice would silently stop doing anything.
test.describe('what two real peer connections negotiate', () => {
  async function negotiate(page, offerFirst, answerLast) {
    return page.evaluate(async ({ offerFirst, answerLast }) => {
      const a = new RTCPeerConnection();
      const b = new RTCPeerConnection();
      const canvas = document.createElement('canvas');
      canvas.width = 32; canvas.height = 32;
      const tr = a.addTransceiver(canvas.captureStream(5).getVideoTracks()[0], { direction: 'sendonly' });
      const offer = await a.createOffer();
      const offerSdp = reorderVideoCodecs(offer.sdp, offerFirst, null);
      await a.setLocalDescription({ type: 'offer', sdp: offerSdp });
      await b.setRemoteDescription({ type: 'offer', sdp: offerSdp });
      const answer = await b.createAnswer();
      const answerSdp = reorderVideoCodecs(answer.sdp, null, answerLast);
      await b.setLocalDescription({ type: 'answer', sdp: answerSdp });
      await a.setRemoteDescription({ type: 'answer', sdp: answerSdp });
      // The send codec is the first negotiated one the sender reports.
      const codecs = tr.sender.getParameters().codecs || [];
      a.close(); b.close();
      return codecs.length ? codecs[0].mimeType : null;
    }, { offerFirst, answerLast });
  }

  test('the offer\'s order is what gets sent', async ({ page }) => {
    const vp9 = await page.evaluate(() => preferredVideoCodecs('camera').includes('VP9'));
    test.skip(!vp9, 'this Chromium cannot encode VP9');
    expect(await negotiate(page, ['VP9'], null)).toBe('video/VP9');
  });

  test('with no rewrite, Chromium sends VP8 — the old default', async ({ page }) => {
    expect(await negotiate(page, null, null)).toBe('video/VP8');
  });

  test('a receiver that demotes VP9 is sent what it was sent before', async ({ page }) => {
    expect(await negotiate(page, ['VP9'], ['AV1', 'VP9'])).toBe('video/VP8');
  });
});
