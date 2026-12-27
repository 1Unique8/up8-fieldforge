/* FieldForge: "Auto-fill with Gemini" (Station A).
 * Sends the Front/Back photos (and a few frames from the optional video) to the
 * up8-fieldforge-ai Vercel function, which holds the Gemini key. The answer is
 * shown as SUGGESTIONS: nothing touches the form until you press Accept, and
 * you can edit each value first. Nothing is saved until you press Save.
 * GPS / location is never read or sent.
 * Self-contained so index.html only needs: <script src="autofill.js" defer><\/script> */
(function () {
  'use strict';

  var DEFAULT_ENDPOINT = 'https://up8-fieldforge-ai.vercel.app/api/autofill';
  // Shared app token. It ships in the public app, so it is NOT a secret: it only stops casual drive-by calls.
  var APP_TOKEN = 'zDfHqhTQW4ypSLXGk2O6YUwJBQn9GA';
  var SEND_EDGE = 1024;
  var FRAME_EDGE = 768;
  var MAX_FRAMES = 3;
  var MAX_IMAGES = 5;
  var REQUEST_MS = 60000;
  var CONF = { high: 1, medium: 1, low: 1 };
  var LOCALITY_CODES = { PEN: 1, PRI: 1, OLI: 1, SUM: 1, 'SIM/TUL': 1, OKAN: 1, YEL: 1, HED: 1, VRN: 1, Other: 1 };
  var SIDES = [
    { side: 'front', input: 'photoFront', preview: 'previewFront' },
    { side: 'back', input: 'photoBack', preview: 'previewBack' }
  ];

  var form = document.getElementById('specimenForm');
  var photos = form && form.querySelector('.photos');
  if (!form || !photos) return;

  function $(id) { return document.getElementById(id); }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function asText(value, max) {
    var s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    if (max && s.length > max) s = s.slice(0, max);
    return s;
  }

  // Linear-time coordinate scrubber (Vercel finding: coordinate scrubber CPU exhaustion).
  // Replaces decimal-degree pairs and DMS coordinates with "[coordinates removed]".
  // Every step moves forward, so the running time is linear in the input length.

  const REMOVED = '[coordinates removed]';
  // Input is already bounded and whitespace-collapsed by asText().

  const isDigit = (c) => c >= '0' && c <= '9';
  const isSpace = (c) => c !== undefined && /\s/.test(c);
  const isDir = (c) => c !== undefined && 'NSEWnsew'.includes(c);
  const isQuote = (c) => c === "'" || c === '\u2032';
  const isDQuote = (c) => c === '"' || c === '\u2033';
  const isSep = (c) => c === ',' || c === ';' || c === '/' || c === ' ';

  function skipSpace(s, p) { return isSpace(s[p]) ? p + 1 : p; }

  // -?\d{1,3}\.\d{3,}  -> index after the number, or -1
  function decimalNumber(s, p) {
    if (s[p] === '-') p++;
    const d0 = p;
    while (isDigit(s[p]) && p - d0 < 4) p++;
    const n = p - d0;
    if (n < 1 || n > 3 || s[p] !== '.') return -1;
    p++;
    const f0 = p;
    while (isDigit(s[p])) p++;
    if (p - f0 < 3) return -1;
    return p;
  }

  // \s*[°]?\s*[NSEW]?  (whitespace already collapsed to single spaces)
  function trailingMarks(s, p) {
    p = skipSpace(s, p);
    if (s[p] === '\u00b0') p = skipSpace(s, p + 1);
    if (isDir(s[p])) p++;
    return p;
  }

  // Decimal pair starting at i -> end index, or -1
  function decimalPair(s, i) {
    let p = decimalNumber(s, i);
    if (p < 0) return -1;
    // Gap: \s*[°]?\s*[NSEW]?\s*[,;/ ]\s*
    // A single collapsed space may be optional whitespace or the separator itself.
    const afterDecor = (q) => {
      // q is at the separator candidate
      if (s[q] === ',' || s[q] === ';' || s[q] === '/') return skipSpace(s, q + 1);
      if (s[q] === ' ') {
        // space as separator; a following collapsed space cannot exist
        return q + 1;
      }
      return -1;
    };
    const tryFrom = (q) => {
      // optional direction then separator, allowing the direction to be skipped
      // and a space before the separator.
      const starts = [];
      let a = q;
      // no direction
      starts.push(a);
      let b = skipSpace(s, a);
      if (isDir(s[b])) {
        starts.push(b + 1);
        starts.push(skipSpace(s, b + 1));
      }
      if (b !== a) starts.push(b);
      for (const st of starts) {
        const g = afterDecor(st);
        if (g >= 0) {
          const n = decimalNumber(s, g);
          if (n >= 0) return n;
        }
        // separator after one space
        if (s[st] === ' ') {
          const g2 = afterDecor(st + 1) >= 0 && (s[st + 1] === ',' || s[st + 1] === ';' || s[st + 1] === '/') ? skipSpace(s, st + 2) : -1;
          if (g2 >= 0) {
            const n = decimalNumber(s, g2);
            if (n >= 0) return n;
          }
        }
      }
      return -1;
    };
    let q = p;
    let second = -1;
    // optional degree
    const candidates = [q];
    let d = skipSpace(s, q);
    if (s[d] === '\u00b0') {
      candidates.push(d + 1);
      candidates.push(skipSpace(s, d + 1));
    }
    if (d !== q) candidates.push(d);
    for (const c of candidates) {
      const n = tryFrom(c);
      if (n >= 0) { second = n; break; }
    }
    if (second < 0) return -1;
    p = second;
    if (p < 0) return -1;
    return trailingMarks(s, p);
  }

  // DMS starting at i -> end index, or -1
  // \d{1,3}\s*°\s*\d{1,2}\s*['′]\s*(\d{1,2}(\.\d+)?\s*["″])?\s*[NSEW]
  function dms(s, i) {
    let p = i;
    const d0 = p;
    while (isDigit(s[p]) && p - d0 < 4) p++;
    if (p === d0 || p - d0 > 3) return -1;
    p = skipSpace(s, p);
    if (s[p] !== '\u00b0') return -1;
    p = skipSpace(s, p + 1);
    const m0 = p;
    while (isDigit(s[p]) && p - m0 < 3) p++;
    if (p === m0 || p - m0 > 2) return -1;
    p = skipSpace(s, p);
    if (!isQuote(s[p])) return -1;
    p = skipSpace(s, p + 1);
    // optional seconds
    let q = p;
    const s0 = q;
    while (isDigit(s[q]) && q - s0 < 3) q++;
    if (q > s0 && q - s0 <= 2) {
      if (s[q] === '.') {
        let r = q + 1;
        const r0 = r;
        while (isDigit(s[r])) r++;
        if (r > r0) q = r;
      }
      q = skipSpace(s, q);
      if (isDQuote(s[q])) p = q + 1;
    }
    p = skipSpace(s, p);
    if (!isDir(s[p])) return -1;
    return p + 1;
  }

  // Collapse whitespace runs to one space, remembering where each char came from.
  function collapseWhitespace(s) {
    let out = '';
    const start = [];
    const end = [];
    let i = 0;
    while (i < s.length) {
      if (isSpace(s[i])) {
        let j = i + 1;
        while (j < s.length && isSpace(s[j])) j++;
        out += ' ';
        start.push(i);
        end.push(j);
        i = j;
      } else {
        out += s[i];
        start.push(i);
        end.push(i + 1);
        i++;
      }
    }
    return { out, start, end };
  }

  function scrubCoordinates(input) {
    const s = String(input || '');
    const { out, start, end } = collapseWhitespace(s);
    let result = '';
    let copiedTo = 0; // original index copied so far
    let k = 0;
    while (k < out.length) {
      let e = decimalPair(out, k);
      if (e < 0) e = dms(out, k);
      if (e > k) {
        result += s.slice(copiedTo, start[k]) + REMOVED;
        copiedTo = end[e - 1];
        k = e;
      } else {
        k++;
      }
    }
    return result + s.slice(copiedTo);
  }

  function scrubCoords(value, max) {
    return scrubCoordinates(asText(value, max));
  }

  function safeConfidence(value) {
    return CONF[value] ? value : 'low';
  }

  function resolveEndpoint() {
    var raw = null;
    try { raw = localStorage.getItem('ff_autofill_url'); } catch (e) { raw = null; }
    if (!raw) return DEFAULT_ENDPOINT;
    try {
      var u = new URL(String(raw), location.href);
      var local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
      if (u.protocol === 'https:' || (u.protocol === 'http:' && local)) return u.href;
    } catch (e) { /* keep the default host */ }
    return DEFAULT_ENDPOINT;
  }

  var ENDPOINT = resolveEndpoint();

  var style = document.createElement('style');
  style.textContent = [
    '.af-wrap{margin:12px 0}',
    '.af-btn{width:100%;padding:11px 12px;font-size:14px}',
    '.af-note{font-size:12px;color:var(--text-muted);margin-top:6px}',
    '.af-note.warn{color:var(--warn)}',
    '.af-video-opt{display:flex;align-items:center;gap:8px;margin-top:8px;font-size:13px;color:var(--text)}',
    '.af-video-opt[hidden]{display:none}',
    '.af-panel{margin-top:10px;border:1px solid var(--gold-dim);border-radius:10px;background:var(--surface);padding:12px}',
    '.af-panel[hidden]{display:none}',
    '.af-head{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px}',
    '.af-head strong{color:var(--gold)}',
    '.af-meta{font-size:12px;color:var(--text-muted)}',
    '.af-row{border-top:1px solid var(--line);padding:10px 0}',
    '.af-row.done{opacity:.55}',
    '.af-label{display:flex;gap:8px;align-items:center;font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--text-muted);margin-bottom:4px}',
    '.af-conf{font-size:11px;border-radius:999px;padding:1px 8px;border:1px solid var(--line);text-transform:none;letter-spacing:0}',
    '.af-conf.high{color:var(--success);border-color:var(--success)}',
    '.af-conf.medium{color:var(--gold);border-color:var(--gold-dim)}',
    '.af-conf.low{color:var(--warn);border-color:var(--warn)}',
    '.af-edit{width:100%;font:inherit}',
    '.af-why{font-size:12px;color:var(--text-muted);margin:4px 0}',
    '.af-cur{font-size:12px;color:var(--warn);margin:2px 0}',
    '.af-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:6px}',
    '.af-actions button{padding:7px 12px;font-size:13px}',
    '.af-info{font-size:13px;margin:6px 0;line-height:1.4}',
    '.af-footer{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}',
    '.af-footer button{padding:9px 12px;font-size:13px}'
  ].join('\n');
  document.head.appendChild(style);

  var wrap = el('div', 'af-wrap');
  var btn = el('button', 'secondary af-btn', 'Auto-fill with Gemini');
  btn.type = 'button';
  btn.id = 'afBtn';
  var videoOpt = el('label', 'af-video-opt');
  videoOpt.id = 'afVideoOpt';
  videoOpt.hidden = true;
  var videoCheck = document.createElement('input');
  videoCheck.type = 'checkbox';
  videoCheck.id = 'afVideo';
  videoCheck.checked = true;
  videoOpt.appendChild(videoCheck);
  videoOpt.appendChild(document.createTextNode(' Also use a few frames from the video'));
  var statusEl = el('div', 'af-note', 'Reads your Front/Back photos and suggests the description, hardness, SG and streak. You accept or edit each one. Photos are sent to Google Gemini only when you tap this. GPS is never sent.');
  statusEl.id = 'afStatus';
  statusEl.setAttribute('aria-live', 'polite');
  var panel = el('div', 'af-panel');
  panel.id = 'afPanel';
  panel.hidden = true;
  wrap.appendChild(btn);
  wrap.appendChild(videoOpt);
  wrap.appendChild(statusEl);
  wrap.appendChild(panel);
  photos.insertAdjacentElement('afterend', wrap);

  var running = false;
  var requestSeq = 0;
  var inflight = null;
  var idleLabel = 'Auto-fill with Gemini';

  function invalidateRequest() {
    requestSeq += 1;
    if (inflight) {
      try { inflight.abort(); } catch (e) { /* ignore */ }
      inflight = null;
    }
    running = false;
    btn.disabled = false;
    btn.textContent = idleLabel;
    hidePanel();
  }

  function setStatus(text, warn) {
    statusEl.textContent = text;
    statusEl.classList.toggle('warn', !!warn);
  }

  function hidePanel() {
    panel.hidden = true;
    panel.replaceChildren();
  }

  function pendingVideo() {
    try {
      if (typeof pendingVideoFile !== 'undefined' && pendingVideoFile) return pendingVideoFile;
    } catch (e) { /* lexical global from the intake script */ }
    var field = $('videoField');
    if (field && field.files && field.files[0]) return field.files[0];
    return null;
  }

  function syncVideoOpt() {
    videoOpt.hidden = !pendingVideo();
  }

  function onMediaChanged() {
    invalidateRequest();
    syncVideoOpt();
  }

  var videoField = $('videoField');
  if (videoField) videoField.addEventListener('change', function () { setTimeout(onMediaChanged, 0); });
  var recUse = $('recUse');
  if (recUse) recUse.addEventListener('click', function () { setTimeout(onMediaChanged, 0); });
  var previewVideo = $('previewVideo');
  if (previewVideo && window.MutationObserver) {
    new MutationObserver(function () { syncVideoOpt(); }).observe(previewVideo, { attributes: true, attributeFilter: ['src', 'style'] });
  }
  SIDES.forEach(function (cfg) {
    var input = $(cfg.input);
    if (input) input.addEventListener('change', onMediaChanged);
  });
  form.addEventListener('reset', function () {
    invalidateRequest();
    setTimeout(syncVideoOpt, 0);
    setStatus('Reads your Front/Back photos and suggests the description, hardness, SG and streak. You accept or edit each one. Photos are sent to Google Gemini only when you tap this. GPS is never sent.');
  });

  function pendingBlob(cfg) {
    try {
      if (typeof pendingOriginals !== 'undefined' && pendingOriginals && pendingOriginals[cfg.side]) {
        return Promise.resolve(pendingOriginals[cfg.side]);
      }
      if (typeof pendingPhotos !== 'undefined' && pendingPhotos && pendingPhotos[cfg.side]) {
        return Promise.resolve(pendingPhotos[cfg.side]);
      }
    } catch (e) { /* fall through to the preview image */ }
    var img = $(cfg.preview);
    if (img && img.src && img.style.display !== 'none') {
      return fetch(img.src).then(function (r) { return r.blob(); }).catch(function () { return null; });
    }
    return Promise.resolve(null);
  }

  function toJpegBase64(source, w, h, edge) {
    var k = Math.min(1, edge / Math.max(w, h, 1));
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k));
    c.height = Math.max(1, Math.round(h * k));
    var g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(source, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.85).split(',')[1];
  }

  async function blobToB64(blob, edge) {
    var bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    try { return toJpegBase64(bmp, bmp.width, bmp.height, edge); }
    finally { if (bmp.close) bmp.close(); }
  }

  function waitFor(target, eventName, ms) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        cleanup();
        reject(new Error(eventName + ' timeout'));
      }, ms);
      function cleanup() {
        clearTimeout(timer);
        target.removeEventListener(eventName, onOk);
        target.removeEventListener('error', onErr);
      }
      function onOk() { cleanup(); resolve(); }
      function onErr() { cleanup(); reject(new Error(eventName)); }
      target.addEventListener(eventName, onOk);
      target.addEventListener('error', onErr);
    });
  }

  async function mediaDuration(video) {
    if (isFinite(video.duration) && video.duration > 0) return video.duration;
    try {
      video.currentTime = 1e101;
      await waitFor(video, 'seeked', 6000);
    } catch (e) { /* MediaRecorder WebM often reports Infinity until scanned */ }
    if (isFinite(video.duration) && video.duration > 0) return video.duration;
    try {
      if (video.seekable && video.seekable.length) {
        var end = video.seekable.end(video.seekable.length - 1);
        if (isFinite(end) && end > 0) return end;
      }
    } catch (e) { /* ignore */ }
    return 0;
  }

  async function videoFrames(file) {
    var url = URL.createObjectURL(file);
    var v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    var out = [];
    try {
      var ready = waitFor(v, 'loadedmetadata', 8000);
      v.src = url;
      if (v.readyState < 1) await ready;
      if (!v.videoWidth && v.readyState < 2) {
        try { await waitFor(v, 'loadeddata', 4000); } catch (e) { /* some clips still decode later */ }
      }
      if (!v.videoWidth) return out;
      var duration = await mediaDuration(v);
      var stamps = [];
      if (duration > 0) {
        for (var i = 1; i <= MAX_FRAMES; i++) stamps.push(duration * i / (MAX_FRAMES + 1));
      } else {
        stamps.push(0);
      }
      for (var s = 0; s < stamps.length; s++) {
        try {
          if (stamps[s] > 0) {
            v.currentTime = stamps[s];
            await waitFor(v, 'seeked', 6000);
          }
          if (!v.videoWidth) continue;
          out.push({ role: 'video', mime: 'image/jpeg', data: toJpegBase64(v, v.videoWidth, v.videoHeight, FRAME_EDGE) });
        } catch (e) { /* frames are optional */ }
      }
    } catch (e) { /* frames are optional */ }
    finally {
      URL.revokeObjectURL(url);
      v.removeAttribute('src');
      v.load();
    }
    return out;
  }

  function fire(target) {
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
  }

  var FIELDS = [
    {
      key: 'material', label: 'Material / rock type', multiline: false,
      apply: function (v) {
        var d = $('description');
        var t = 'Material: ' + v + '.';
        if (d.value.indexOf(t) === 0) return;
        d.value = d.value.trim() ? t + ' ' + d.value.trim() : t;
        fire(d);
      },
      hint: 'There is no separate material box, so this goes at the start of the description.'
    },
    {
      key: 'description', label: 'Visual description', multiline: true, target: 'description',
      apply: function (v) {
        var d = $('description');
        var prefix = '';
        var m = /^Material:\s+.+?\.\s*/.exec(d.value || '');
        if (m && v.indexOf('Material:') !== 0) prefix = m[0].replace(/\s*$/, ' ');
        d.value = prefix + v;
        fire(d);
      }
    },
    { key: 'size', label: 'Size L × W × H (inches)', target: 'size', hint: 'Only suggested when a ruler or coin is visible.' },
    { key: 'mohsVal', label: 'Mohs value', target: 'mohsVal', hint: 'Typical for this material, not measured. The Mohs checkbox stays as you left it.' },
    { key: 'sgVal', label: 'SG value', target: 'sgVal', hint: 'Typical for this material, not measured.' },
    { key: 'streakVal', label: 'Streak colour', target: 'streakVal', hint: 'Typical for this material, not measured.' },
    { key: 'locality', label: 'Locality', select: 'locality', hint: 'A photo rarely shows where a stone came from. Treat as a guess.' }
  ];

  function readField(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var value = scrubCoords(raw.value, 400);
    if (!value) return null;
    return { value: value, confidence: safeConfidence(raw.confidence), reasoning: scrubCoords(raw.reasoning, 300) };
  }

  function readList(raw, maxItems) {
    if (!Array.isArray(raw)) return [];
    var out = [];
    for (var i = 0; i < raw.length && out.length < maxItems; i++) {
      var item = scrubCoords(raw[i], 200);
      if (item) out.push(item);
    }
    return out;
  }

  function renderSuggestions(resp) {
    var s = (resp && resp.suggestions && typeof resp.suggestions === 'object') ? resp.suggestions : {};
    panel.replaceChildren();
    panel.hidden = false;

    var head = el('div', 'af-head');
    head.appendChild(el('strong', '', 'Gemini suggestions'));
    var imagesUsed = Array.isArray(resp.imagesUsed) ? resp.imagesUsed.map(function (x) { return asText(x, 20); }).filter(Boolean) : [];
    var seconds = Number(resp.ms);
    if (!isFinite(seconds) || seconds < 0) seconds = 0;
    head.appendChild(el('span', 'af-meta', (asText(resp.model, 80) || 'Gemini') + ' · ' + (imagesUsed.join(' + ') || 'photos') + ' · ' + (seconds / 1000).toFixed(1) + ' s'));
    panel.appendChild(head);
    panel.appendChild(el('div', 'af-meta', 'Nothing is applied until you press Accept. Edit a value first if needed. Press Save to keep the specimen.'));

    var quality = scrubCoords(s.imageQuality, 300);
    if (quality) panel.appendChild(el('div', 'af-note warn', 'Photo note: ' + quality));

    var acceptors = [];
    FIELDS.forEach(function (f) {
      var sug = readField(s[f.key]);
      if (!sug) return;
      if (f.key === 'locality' && !LOCALITY_CODES[sug.value]) return;

      var row = el('div', 'af-row');
      var lab = el('div', 'af-label');
      lab.appendChild(el('span', '', f.label));
      lab.appendChild(el('span', 'af-conf ' + sug.confidence, sug.confidence + ' confidence'));
      row.appendChild(lab);

      var editor;
      if (f.select) {
        editor = document.createElement('select');
        editor.className = 'af-edit';
        var source = $(f.select);
        if (!source) return;
        Array.prototype.forEach.call(source.options, function (o) {
          var op = document.createElement('option');
          op.value = o.value;
          op.textContent = o.textContent;
          editor.appendChild(op);
        });
        editor.value = sug.value;
        if (editor.value !== sug.value) return;
      } else if (f.multiline) {
        editor = document.createElement('textarea');
        editor.rows = 3;
        editor.className = 'af-edit';
        editor.value = sug.value;
      } else {
        editor = document.createElement('input');
        editor.type = 'text';
        editor.className = 'af-edit';
        editor.value = sug.value;
      }
      editor.setAttribute('aria-label', f.label + ' suggestion');
      row.appendChild(editor);
      if (sug.reasoning) row.appendChild(el('div', 'af-why', 'Why: ' + sug.reasoning));
      if (f.hint) row.appendChild(el('div', 'af-why', f.hint));

      var targetEl = f.target ? $(f.target) : (f.select ? $(f.select) : null);
      var curVal = targetEl ? targetEl.value : '';
      if (f.key === 'locality') curVal = '';
      if (curVal && curVal !== sug.value && f.key !== 'locality') {
        row.appendChild(el('div', 'af-cur', 'Currently in the form: ' + curVal));
      }

      var act = el('div', 'af-actions');
      var ok = el('button', '', curVal && f.key !== 'locality' ? 'Replace' : 'Accept');
      ok.type = 'button';
      var no = el('button', 'secondary', 'Dismiss');
      no.type = 'button';
      var state = el('span', 'af-meta');
      var accept = function () {
        var v = f.select ? editor.value : editor.value.trim();
        if (!v) return;
        if (f.apply) f.apply(v);
        else if (targetEl) { targetEl.value = v; fire(targetEl); }
        row.classList.add('done');
        ok.disabled = no.disabled = editor.disabled = true;
        state.textContent = 'Applied to the form';
      };
      ok.addEventListener('click', accept);
      no.addEventListener('click', function () {
        row.classList.add('done');
        ok.disabled = no.disabled = editor.disabled = true;
        state.textContent = 'Dismissed';
      });
      act.appendChild(ok);
      act.appendChild(no);
      act.appendChild(state);
      row.appendChild(act);
      if (sug.confidence !== 'low' && f.key !== 'locality') acceptors.push({ ok: ok, accept: accept });
      panel.appendChild(row);
    });

    function infoRow(label, text, actionLabel, onAction) {
      var row = el('div', 'af-row');
      row.appendChild(el('div', 'af-label', label));
      row.appendChild(el('div', 'af-info', text));
      if (onAction) {
        var a = el('div', 'af-actions');
        var b = el('button', 'secondary', actionLabel);
        b.type = 'button';
        b.addEventListener('click', function () { onAction(); b.disabled = true; b.textContent = 'Added'; });
        a.appendChild(b);
        row.appendChild(a);
      }
      panel.appendChild(row);
    }

    var tests = readList(s.suggestedTests, 5);
    if (tests.length) {
      infoRow('Suggested tests to confirm', tests.join(' · '), 'Add to test notes', function () {
        var n = $('testNotes');
        var line = 'Suggested tests: ' + tests.join('; ') + '.';
        n.value = n.value.trim() ? n.value.trim() + '\n' + line : line;
        fire(n);
      });
    }
    var alternatives = readList(s.alternatives, 3);
    if (alternatives.length) infoRow('Other possibilities', alternatives.join(' · '));
    var disposition = readField(s.disposition);
    if (disposition) {
      infoRow(
        'Disposition idea (' + disposition.confidence + ')',
        disposition.value + (disposition.reasoning ? ': ' + disposition.reasoning : '')
      );
    }

    var foot = el('div', 'af-footer');
    if (acceptors.length) {
      var all = el('button', '', 'Accept all high/medium confidence');
      all.type = 'button';
      all.addEventListener('click', function () {
        acceptors.forEach(function (a) { if (!a.ok.disabled) a.accept(); });
      });
      foot.appendChild(all);
    }
    var close = el('button', 'secondary', 'Close suggestions');
    close.type = 'button';
    close.addEventListener('click', hidePanel);
    foot.appendChild(close);
    panel.appendChild(foot);
  }

  function safeServerError(data, status) {
    var msg = data && typeof data.error === 'string' ? data.error.trim() : '';
    if (msg && msg.length <= 180 && msg.indexOf('<') === -1 && msg.indexOf('>') === -1) return msg;
    return 'Auto-fill failed (' + status + ').';
  }

  btn.addEventListener('click', async function () {
    if (running) return;
    if (!navigator.onLine) {
      setStatus('You are offline. Auto-fill needs a connection. Everything else still works.', true);
      return;
    }
    running = true;
    btn.disabled = true;
    hidePanel();
    var seq = ++requestSeq;
    var label = btn.textContent;
    btn.textContent = 'Asking Gemini…';
    try {
      setStatus('Preparing photos…');
      var images = [];
      for (var i = 0; i < SIDES.length; i++) {
        var blob = await pendingBlob(SIDES[i]);
        if (blob) images.push({ role: SIDES[i].side, mime: 'image/jpeg', data: await blobToB64(blob, SEND_EDGE) });
      }
      if (!images.length) {
        setStatus('Add a Front or Back photo first, then tap Auto-fill.', true);
        return;
      }
      var clip = pendingVideo();
      if (clip && videoCheck.checked) images = images.concat(await videoFrames(clip));
      if (images.length > MAX_IMAGES) images = images.slice(0, MAX_IMAGES);
      setStatus('Asking Gemini to look at ' + images.length + ' image' + (images.length > 1 ? 's' : '') + '…');

      // Notes come only from the description and test notes. GPS is never read.
      var notes = scrubCoords([$('testNotes') && $('testNotes').value, $('description') && $('description').value].filter(Boolean).join(' | '), 500);
      var ctrl = new AbortController();
      inflight = ctrl;
      var timer = setTimeout(function () { ctrl.abort(); }, REQUEST_MS);
      var headers = { 'content-type': 'application/json' };
      if (APP_TOKEN && APP_TOKEN.indexOf('__') !== 0) headers['x-ff-token'] = APP_TOKEN;
      var resp;
      try {
        resp = await fetch(ENDPOINT, {
          method: 'POST',
          headers: headers,
          body: JSON.stringify({ images: images, notes: notes }),
          signal: ctrl.signal,
          credentials: 'omit'
        });
      } finally {
        clearTimeout(timer);
        if (inflight === ctrl) inflight = null;
      }
      if (seq !== requestSeq) return;
      var data = await resp.json().catch(function () { return {}; });
      if (seq !== requestSeq) return;
      if (!resp.ok) {
        setStatus(safeServerError(data, resp.status), true);
        return;
      }
      if (!data || typeof data !== 'object' || !data.suggestions) {
        setStatus('The auto-fill service returned an unexpected answer. Try again.', true);
        return;
      }
      renderSuggestions(data);
      setStatus('Suggestions ready. Review each one below. These are guesses from photos, so check before you rely on them.');
    } catch (err) {
      if (seq !== requestSeq) return;
      setStatus(err && err.name === 'AbortError' ? 'Gemini took too long. Try again.' : 'Could not reach the auto-fill service. Check your connection and try again.', true);
    } finally {
      if (seq === requestSeq) {
        running = false;
        btn.disabled = false;
        btn.textContent = label;
      }
    }
  });

  syncVideoOpt();
})();
