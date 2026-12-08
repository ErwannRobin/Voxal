import { test, expect } from './fixtures.js';
import { seedRoom } from './_helpers.js';

// A relayed camera goes up as simulcast layers ('f', 'h', 'q'), and each
// receiver asks Cloudflare for one with a step-down policy. The layers are
// named in the providerRef only once the answer has accepted them, so a pull
// never asks for a RID that is not there; a ref without them pulls as before.

function stubMint(page) {
  return page.route('**/api/sfu-session', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ capability: 'fake.capability', expires_at: new Date(Date.now() + 300e3).toISOString(), sfu_app_id: 'app1' }),
  }));
}

// Turns the publish offer into a plausible SFU answer. With `accept`, the
// answer takes every layer; without, it drops simulcast (an SFU or engine
// that declines it).
function answerFor(offer, accept) {
  return offer.split('\r\n')
    .filter((l) => accept || !(l.startsWith('a=simulcast:') || l.startsWith('a=rid:')))
    .map((l) => l
      .replace('a=setup:actpass', 'a=setup:active')
      .replace('a=sendonly', 'a=recvonly')
      .replace(/^a=simulcast:send /, 'a=simulcast:recv ')
      .replace(/^a=rid:(\w+) send$/, 'a=rid:$1 recv'))
    .join('\r\n');
}

async function publish(page, kind, accept) {
  let body = null;
  await page.route('**/api/sfu-track', async (route) => {
    body = route.request().postDataJSON();
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ sessionId: 'cf-pub', sessionDescription: { type: 'answer', sdp: answerFor(body.offer, accept) }, requiresImmediateRenegotiation: false, tracks: [] }),
    });
  });
  await seedRoom(page, { selfId: 'self', isHost: true, roomCode: 'self' });
  const ref = await page.evaluate(async (k) => {
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 360;
    const ctx = canvas.getContext('2d');
    setInterval(() => { ctx.fillStyle = '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0'); ctx.fillRect(0, 0, 640, 360); }, 50);
    return sfuPublishTrack(k, canvas.captureStream(15));
  }, kind);
  return { ref, offer: body && body.offer };
}

test.describe('publishing a relayed camera', () => {
  test('offers three layers and names them once the answer accepts', async ({ page }) => {
    await page.goto('/');
    await stubMint(page);
    const { ref, offer } = await publish(page, 'video', true);
    expect(offer).toContain('a=simulcast:send f;h;q');
    expect(ref.rids).toEqual(['f', 'h', 'q']);
    expect(ref.sessionId).toBe('cf-pub');
  });

  test('an answer without simulcast leaves one layer, and no RIDs to ask for', async ({ page }) => {
    await page.goto('/');
    await stubMint(page);
    const { ref } = await publish(page, 'video', false);
    expect(ref.rids).toBeUndefined();
  });

  test('a shared screen stays one layer', async ({ page }) => {
    await page.goto('/');
    await stubMint(page);
    const { ref, offer } = await publish(page, 'screen', true);
    expect(offer).not.toContain('a=simulcast');
    expect(ref.rids).toBeUndefined();
  });

  test('each layer is capped by its share, sizes left alone', async ({ page }) => {
    await page.goto('/');
    const seen = await page.evaluate(() => {
      const sender = {
        track: { kind: 'video' },
        params: { encodings: [
          { rid: 'f', scaleResolutionDownBy: 1 },
          { rid: 'h', scaleResolutionDownBy: 2 },
          { rid: 'q', scaleResolutionDownBy: 4 },
        ] },
        calls: 0,
        getParameters() { return JSON.parse(JSON.stringify(this.params)); },
        setParameters(p) { this.calls++; this.params = p; return Promise.resolve(); },
      };
      const pc = { getSenders: () => [sender] };
      tuneVideoSenders(pc, 'video');
      tuneVideoSenders(pc, 'video');
      return { enc: sender.params.encodings, calls: sender.calls, cap: cameraMaxBitrate() };
    });
    expect(seen.calls).toBe(1); // the second pass found it tuned
    expect(seen.enc.map((e) => e.maxBitrate)).toEqual([seen.cap, Math.round(seen.cap * 0.3), Math.round(seen.cap * 0.12)]);
    expect(seen.enc.map((e) => e.scaleResolutionDownBy)).toEqual([1, 2, 4]);
  });
});

test.describe('pulling a relayed camera', () => {
  async function pullBody(page, ref) {
    await stubMint(page);
    let body = null;
    await page.route('**/api/sfu-track', (route) => {
      body = route.request().postDataJSON();
      route.fulfill({ status: 502, contentType: 'application/json', body: '{}' });
    });
    await seedRoom(page, {
      selfId: 'self', isHost: true, roomCode: 'self',
      connections: [{ id: 'peer-1', pseudo: 'p1', open: true }],
    });
    await page.evaluate((r) => sfuSubscribeVideo('peer-1', r), ref);
    return body;
  }

  test('a layered track is pulled at the best layer, stepping down as needed', async ({ page }) => {
    await page.goto('/');
    const body = await pullBody(page, { sessionId: 's', trackName: 'peer-1-video', rids: ['f', 'h', 'q'] });
    expect(body.tracks[0].simulcast).toEqual({ preferredRid: 'f', priorityOrdering: 'asciibetical', ridNotAvailable: 'asciibetical' });
  });

  test('a one-layer track (an older publisher) is pulled exactly as before', async ({ page }) => {
    await page.goto('/');
    const body = await pullBody(page, { sessionId: 's', trackName: 'peer-1-video' });
    expect(body.tracks[0]).toEqual({ location: 'remote', sessionId: 's', trackName: 'peer-1-video' });
  });

  test('a peer cannot smuggle junk RIDs through the ref', async ({ page }) => {
    await page.goto('/');
    const seen = await page.evaluate(() => ({
      junk: _normalizeProviderRef({ sessionId: 's', trackName: 't', rids: ['f', '<b>', 7, 'h', 'way-too-long-rid'] }),
      one: _normalizeProviderRef({ sessionId: 's', trackName: 't', rids: ['f'] }),
      many: _normalizeProviderRef({ sessionId: 's', trackName: 't', rids: ['a', 'b', 'c', 'd', 'e', 'f'] }),
      notArray: _normalizeProviderRef({ sessionId: 's', trackName: 't', rids: 'f;h' }),
    }));
    expect(seen.junk).toEqual({ sessionId: 's', trackName: 't', rids: ['f', 'h'] });
    expect(seen.one).toEqual({ sessionId: 's', trackName: 't' });
    expect(seen.many.rids).toEqual(['a', 'b', 'c', 'd']);
    expect(seen.notArray).toEqual({ sessionId: 's', trackName: 't' });
  });
});

test.describe('on a phone', () => {
  test.use({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' });

  test('a phone publishes two layers and pulls one layer down', async ({ page }) => {
    await page.goto('/');
    const seen = await page.evaluate(() => ({
      layers: sfuSimulcastEncodings().map((e) => e.rid),
      pull: sfuSimulcastPull({ sessionId: 's', trackName: 't', rids: ['q', 'f', 'h'] }),
      twoLayers: sfuPreferredRid(['f', 'h']),
    }));
    expect(seen.layers).toEqual(['f', 'h']);
    expect(seen.pull.preferredRid).toBe('h');
    expect(seen.twoLayers).toBe('h');
  });
});
