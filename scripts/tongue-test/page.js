// The page of `make tongue-test`. It drives the app's own code: the same tracker,
// network and decisions as the avatar camera; only the drawing is its own.
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var set = function (id, text, on) { $(id).textContent = text; $(id).className = on ? 'out' : ''; };
  var view = $('view'), g = view.getContext('2d');
  var session = null, tongue = null;

  function draw(video, t, out) {
    var w = video.videoWidth, h = video.videoHeight;
    if (w && view.width !== w) { view.width = w; view.height = h; }
    // Mirrored, like a mirror.
    g.setTransform(-1, 0, 0, 1, view.width, 0);
    g.drawImage(video, 0, 0);
    var lm = session.tracker.landmarks(), f = lm && tongue && tongue.mouthFrame(lm, w, h);
    if (!f) return;
    // The square the network sees, in the mouth frame.
    var k = f.s;
    g.transform(f.ax[0], f.ax[1], -f.ax[1], f.ax[0], f.x, f.y);
    g.lineWidth = 2;
    g.strokeStyle = 'rgba(255,255,255,.6)';
    g.strokeRect(-f.side / 2, -f.side / 2, f.side, f.side);
    if (!out || t.p === undefined) return;
    g.strokeStyle = g.fillStyle = '#ff5d6c';
    g.lineWidth = 4;
    g.beginPath(); g.moveTo(0, -tongue.DOWN * k); g.lineTo(t.x * k, (t.y - tongue.DOWN) * k); g.stroke();
    g.beginPath(); g.arc(t.x * k, (t.y - tongue.DOWN) * k, 7, 0, 7); g.fill();
  }

  async function start() {
    $('start').disabled = true;
    localStorage.setItem(FaceAvatar.TONGUE_KEY, '1');
    localStorage.setItem(FaceAvatar.STYLE_KEY, '3d');
    try {
      set('status', 'Asking for the camera…');
      var stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 } });
      var video = document.createElement('video'), last = null;
      video.muted = video.playsInline = true;
      video.srcObject = stream;
      await video.play();
      set('status', 'Loading the face tracker…');
      tongue = await import(new URL('avatar/tongue.js', document.baseURI).href);
      session = FaceAvatar.startSelfView(stream, { captionMirrored: false, onFrame: function (encoded, frame) { last = frame; } });
      session.renderer.canvas.style.transform = 'scaleX(-1)';
      $('avatar').append(session.renderer.canvas);
      await session.ready;
      (function tick() {
        var t = session.tracker.stats().tongue;
        var far = last ? last.shapes[FaceAvatar.BLENDSHAPES.indexOf('tongueOut')] : 0, side = last ? last.tongueSide || 0 : 0;
        draw(video, t, far > 0);
        set('status', t.state === 'on' ? 'Running' : t.state === 'failed' ? 'The network could not be loaded (see the console)' : 'Loading…');
        if (t.ms) set('ms', t.ms.toFixed(1) + ' ms');
        set('sure', t.p === undefined ? '–' : Math.round(t.p * 100) + ' %');
        set('out', far > 0 ? 'OUT' : 'in', far > 0);
        set('far', far > 0 ? Math.round(far * 100) + ' %' : '–');
        // The subject's own left and right.
        set('side', far > 0 ? (side > 0.02 ? 'your left ' : side < -0.02 ? 'your right ' : 'straight ') + Math.round(Math.abs(side) * 100) + ' %' : '–');
        set('up', far > 0 ? (last.tongueUp > 0.6 ? 'up ' : last.tongueUp > 0.3 ? 'at the camera ' : 'hangs ') + Math.round((last.tongueUp || 0) * 100) + ' %' : '–');
        requestAnimationFrame(tick);
      })();
    } catch (e) {
      set('status', 'Could not start: ' + e.message);
      $('start').disabled = false;
    }
  }
  $('start').onclick = start;
})();
