// The page of `make tongue-test`. It drives the app's own code: the same tracker,
// worker and decisions as the avatar camera; only the drawing is its own.
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var set = function (id, text, on) { $(id).textContent = text; $(id).className = on ? 'out' : ''; };
  var view = $('view'), g = view.getContext('2d');
  var session = null, readings = null, backend = '';

  // The app's model, with two additions: the back end picked here, and the
  // points of every look, to draw them.
  var create = FaceAvatar.createTongueModel;
  FaceAvatar.createTongueModel = function () {
    var worker = null;
    var model = create({
      worker: function () {
        worker = new Worker('avatar/tongue-worker.js', { type: 'module' });
        var post = worker.postMessage.bind(worker);
        worker.postMessage = function (m, transfer) {
          if (m.type === 'load' && backend) m.backend = backend;
          if (m.type === 'read') m.points = true;
          post(m, transfer || []);
        };
        worker.addEventListener('message', function (e) { if (e.data.type === 'reading') readings = e.data; });
        return worker;
      }
    });
    return model;
  };

  function draw(video) {
    if (video.videoWidth && view.width !== video.videoWidth) { view.width = video.videoWidth; view.height = video.videoHeight; }
    // Mirrored, like a mirror.
    g.setTransform(-1, 0, 0, 1, view.width, 0);
    g.drawImage(video, 0, 0);
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (!readings || !readings.points) return;
    // The model's picture, as it saw it, in the corner: its points are placed
    // in that square.
    var s = Math.min(view.width, view.height) * 0.42, k = s / 448, x0 = view.width - s - 10, y0 = 10;
    g.fillStyle = 'rgba(0,0,0,.72)';
    g.fillRect(x0, y0, s, s);
    for (var i = 0; i < readings.points.length / 2; i++) {
      var tongue = (i >= 357 && i < 395) || (i >= 701 && i < 729);
      g.fillStyle = tongue ? '#ff5d6c' : 'rgba(255,255,255,.45)';
      var r = tongue ? 2 : 1;
      g.fillRect(x0 + s - readings.points[i * 2] * k - r / 2, y0 + readings.points[i * 2 + 1] * k - r / 2, r, r);
    }
  }

  async function start() {
    $('start').disabled = $('backend').disabled = true;
    backend = $('backend').value;
    localStorage.setItem(FaceAvatar.TONGUE_KEY, '1');
    localStorage.setItem(FaceAvatar.STYLE_KEY, '3d');
    try {
      set('status', 'Asking for the camera…');
      var stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 } });
      var video = document.createElement('video');
      video.muted = video.playsInline = true;
      video.srcObject = stream;
      await video.play();
      var rule = FaceAvatar.createTongueReader(), last = null;
      set('status', 'Loading the face tracker…');
      session = FaceAvatar.startSelfView(stream, { captionMirrored: false, onFrame: function (encoded, frame) { last = frame; } });
      session.renderer.canvas.style.transform = 'scaleX(-1)';
      $('avatar').append(session.renderer.canvas);
      await session.ready;
      (function tick() {
        draw(video);
        var t = session.tracker.stats().tongue;
        set('status', t.state === 'loading' ? 'Loading the tongue tracker…' : t.state === 'on' ? 'Running' : t.why ? 'Not used: ' + t.why : 'Starting…');
        if (t.backend) set('on', t.backend === 'webgpu' ? 'Graphics card' : 'Processor' + (window.crossOriginIsolated ? '' : ' (one thread)'));
        if (t.ms) set('ms', Math.round(t.ms) + ' ms');
        set('verdict', t.state === 'on' ? 'The app uses the new tracker here' : t.state === 'off' && t.why ? 'The app uses the old colour rule here' : '–');
        if (last) {
          var out = last.shapes[FaceAvatar.BLENDSHAPES.indexOf('tongueOut')] > 0.5;
          var side = last.tongueSide || 0;
          set('model', t.state === 'on' ? (out ? 'OUT' : 'in') + (readings ? '  (spread ' + readings.spread.toFixed(1) + ')' : '') : '–', out);
          // The subject's own left and right.
          set('side', t.state === 'on' && out ? (side > 0.1 ? 'your left ' : side < -0.1 ? 'your right ' : 'straight ') + Math.round(Math.abs(side) * 100) + ' %' : '–');
        }
        requestAnimationFrame(tick);
      })();
      // What the old rule says, on its own look at the same camera.
      var landmarks = session.tracker.landmarks;
      setInterval(function () {
        var lm = landmarks && landmarks();
        if (!lm) return;
        var v = rule.read(video, lm, video.videoWidth, video.videoHeight);
        set('rule', (v > 0.5 ? 'OUT' : 'in') + '  (' + v.toFixed(2) + ')', v > 0.5);
      }, 100);
    } catch (e) {
      set('status', 'Could not start: ' + e.message);
      $('start').disabled = $('backend').disabled = false;
    }
  }
  $('start').onclick = start;
})();
