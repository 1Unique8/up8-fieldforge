/* FieldForge: "Auto-fill with Gemini" (Station A).
 * Sends the Front/Back photos (and a few frames from the optional video) to the
 * up8-fieldforge-ai Vercel function, which holds the Gemini key. The answer is
 * shown as SUGGESTIONS: nothing touches the form until you press Accept, and
 * you can edit each value first. Nothing is saved until you press Save.
 * Self-contained so index.html only needs: <script src="autofill.js" defer><\/script> */
(function () {
  'use strict';
  var ENDPOINT = (function () { try { return localStorage.getItem('ff_autofill_url'); } catch (e) { return null; } })()
    || 'https://up8-fieldforge-ai.vercel.app/api/autofill';
  // Shared app token. It ships in the public app, so it is NOT a secret: it only stops casual drive-by calls.
  var APP_TOKEN = 'zDfHqhTQW4ypSLXGk2O6YUwJBQn9GA';
  var SEND_EDGE = 1024;      // longest edge sent to Gemini (px)
  var FRAME_EDGE = 768;      // video frames are smaller
  var MAX_FRAMES = 3;
  var SIDES = [
    { side: 'front', input: 'photoFront', preview: 'previewFront' },
    { side: 'back', input: 'photoBack', preview: 'previewBack' }
  ];

  var form = document.getElementById('specimenForm');
  var photos = form && form.querySelector('.photos');
  if (!form || !photos) return;

  var style = document.createElement('style');
  style.textContent = [
    '.af-wrap{margin:12px 0}',
    '.af-btn{width:100%;padding:11px 12px;font-size:14px}',
    '.af-note{font-size:12px;color:var(--text-muted);margin-top:6px}',
    '.af-note.warn{color:var(--warn)}',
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

  var wrap = document.createElement('div');
  wrap.className = 'af-wrap';
  wrap.innerHTML = '<button type="button" class="secondary af-btn" id="afBtn">Auto-fill with Gemini</button>' +
    '<label class="af-note" id="afVideoOpt" hidden style="display:none"><input type="checkbox" id="afVideo" checked> Also use a few frames from the video</label>' +
    '<div class="af-note" id="afStatus" aria-live="polite">Reads your Front/Back photos and suggests the description, hardness, SG and streak. You accept or edit each one. Photos are sent to Google Gemini only when you tap this.</div>' +
    '<div class="af-panel" id="afPanel" hidden></div>';
  photos.insertAdjacentElement('afterend', wrap);
  var btn = wrap.querySelector('#afBtn');
  var statusEl = wrap.querySelector('#afStatus');
  var panel = wrap.querySelector('#afPanel');
  var videoOpt = wrap.querySelector('#afVideoOpt');
  var running = false;

  function setStatus(t, warn) { statusEl.textContent = t; statusEl.classList.toggle('warn', !!warn); }
  var $ = function (id) { return document.getElementById(id); };

  // Show the video option only when a clip is chosen.
  var videoField = $('videoField');
  function syncVideoOpt() {
    var has = !!(videoField && videoField.files && videoField.files[0]);
    videoOpt.hidden = !has; videoOpt.style.display = has ? '' : 'none';
  }
  if (videoField) videoField.addEventListener('change', syncVideoOpt);

  // ---- image preparation ----
  function pendingBlob(cfg) {
    // Prefer the photo as taken (before any background cut-out) when the app still has it.
    try {
      if (typeof pendingOriginals !== 'undefined' && pendingOriginals[cfg.side]) return Promise.resolve(pendingOriginals[cfg.side]);
      if (typeof pendingPhotos !== 'undefined' && pendingPhotos[cfg.side]) return Promise.resolve(pendingPhotos[cfg.side]);
    } catch (e) { /* fall through to the preview image */ }
    var img = $(cfg.preview);
    if (img && img.src && img.style.display !== 'none') return fetch(img.src).then(function (r) { return r.blob(); });
    return Promise.resolve(null);
  }
  function toJpegBase64(source, w, h, edge) {
    var k = Math.min(1, edge / Math.max(w, h));
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    var g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);   // flatten any transparency
    g.drawImage(source, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.85).split(',')[1];
  }
  async function blobToB64(blob, edge) {
    var bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    try { return toJpegBase64(bmp, bmp.width, bmp.height, edge); } finally { if (bmp.close) bmp.close(); }
  }
  async function videoFrames(file) {
    var url = URL.createObjectURL(file);
    var v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
    var out = [];
    try {
      await new Promise(function (res, rej) { v.onloadedmetadata = res; v.onerror = function () { rej(new Error('video')); }; setTimeout(function () { rej(new Error('video timeout')); }, 8000); });
      var d = v.duration;
      if (!isFinite(d) || d <= 0 || !v.videoWidth) return out;
      for (var i = 1; i <= MAX_FRAMES; i++) {
        await new Promise(function (res, rej) {
          v.onseeked = res; v.onerror = function () { rej(new Error('seek')); };
          setTimeout(function () { rej(new Error('seek timeout')); }, 6000);
          v.currentTime = d * i / (MAX_FRAMES + 1);
        });
        out.push({ role: 'video', mime: 'image/jpeg', data: toJpegBase64(v, v.videoWidth, v.videoHeight, FRAME_EDGE) });
      }
    } catch (e) { /* frames are optional */ }
    finally { URL.revokeObjectURL(url); v.removeAttribute('src'); }
    return out;
  }

  // ---- applying suggestions to the form ----
  function fire(el) { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }
  var FIELDS = [
    { key: 'material', label: 'Material / rock type', multiline: false,
      current: function () { return ''; },
      apply: function (v) { var d = $('description'); var t = 'Material: ' + v + '.'; if (d.value.indexOf(t) === 0) return; d.value = d.value.trim() ? t + ' ' + d.value : t; fire(d); },
      hint: 'There is no separate material box, so this goes at the start of the description.' },
    { key: 'description', label: 'Visual description', multiline: true, target: 'description' },
    { key: 'size', label: 'Size L × W × H (inches)', target: 'size', hint: 'Only suggested when a ruler or coin is visible.' },
    { key: 'mohsVal', label: 'Mohs value', target: 'mohsVal', hint: 'Typical for this material, not measured. The Mohs checkbox stays as you left it.' },
    { key: 'sgVal', label: 'SG value', target: 'sgVal', hint: 'Typical for this material, not measured.' },
    { key: 'streakVal', label: 'Streak colour', target: 'streakVal', hint: 'Typical for this material, not measured.' },
    { key: 'locality', label: 'Locality', select: 'locality', hint: 'A photo rarely shows where a stone came from. Treat as a guess.' }
  ];

  function renderSuggestions(resp) {
    var s = resp.suggestions || {};
    panel.textContent = '';
    panel.hidden = false;
    var head = document.createElement('div'); head.className = 'af-head';
    var t = document.createElement('strong'); t.textContent = 'Gemini suggestions';
    var meta = document.createElement('span'); meta.className = 'af-meta';
    meta.textContent = (resp.model || 'Gemini') + ' · ' + (resp.imagesUsed || []).join(' + ') + ' · ' + ((resp.ms || 0) / 1000).toFixed(1) + ' s';
    head.appendChild(t); head.appendChild(meta); panel.appendChild(head);
    var banner = document.createElement('div'); banner.className = 'af-meta';
    banner.textContent = 'Nothing is applied until you press Accept. Edit a value first if needed. Press Save to keep the specimen.';
    panel.appendChild(banner);
    if (s.imageQuality) { var q = document.createElement('div'); q.className = 'af-note warn'; q.textContent = 'Photo note: ' + s.imageQuality; panel.appendChild(q); }

    var acceptors = [];
    FIELDS.forEach(function (f) {
      var sug = s[f.key];
      if (!sug || !sug.value) return;
      var row = document.createElement('div'); row.className = 'af-row';
      var lab = document.createElement('div'); lab.className = 'af-label';
      var ln = document.createElement('span'); ln.textContent = f.label;
      var cf = document.createElement('span'); cf.className = 'af-conf ' + (sug.confidence || 'low'); cf.textContent = (sug.confidence || 'low') + ' confidence';
      lab.appendChild(ln); lab.appendChild(cf); row.appendChild(lab);
      var editor;
      if (f.select) {
        editor = document.createElement('select'); editor.className = 'af-edit';
        Array.prototype.forEach.call($(f.select).options, function (o) { var op = document.createElement('option'); op.value = o.value; op.textContent = o.textContent; editor.appendChild(op); });
        editor.value = sug.value;
        if (editor.value !== sug.value) return;
      } else if (f.multiline) { editor = document.createElement('textarea'); editor.rows = 3; editor.className = 'af-edit'; editor.value = sug.value; }
      else { editor = document.createElement('input'); editor.type = 'text'; editor.className = 'af-edit'; editor.value = sug.value; }
      editor.setAttribute('aria-label', f.label + ' suggestion');
      row.appendChild(editor);
      if (sug.reasoning) { var why = document.createElement('div'); why.className = 'af-why'; why.textContent = 'Why: ' + sug.reasoning; row.appendChild(why); }
      if (f.hint) { var h = document.createElement('div'); h.className = 'af-why'; h.textContent = f.hint; row.appendChild(h); }
      var targetEl = f.target ? $(f.target) : (f.select ? $(f.select) : null);
      var curVal = targetEl ? targetEl.value : '';
      if (f.key === 'locality') curVal = '';           // the select always has a value; do not warn
      if (curVal && curVal !== sug.value && f.key !== 'locality') { var cur = document.createElement('div'); cur.className = 'af-cur'; cur.textContent = 'Currently in the form: ' + curVal; row.appendChild(cur); }
      var act = document.createElement('div'); act.className = 'af-actions';
      var ok = document.createElement('button'); ok.type = 'button'; ok.textContent = curVal && f.key !== 'locality' ? 'Replace' : 'Accept';
      var no = document.createElement('button'); no.type = 'button'; no.className = 'secondary'; no.textContent = 'Dismiss';
      var state = document.createElement('span'); state.className = 'af-meta';
      var accept = function () {
        var v = f.select ? editor.value : editor.value.trim();
        if (!v) return;
        if (f.apply) f.apply(v); else { targetEl.value = v; fire(targetEl); }
        row.classList.add('done'); ok.disabled = no.disabled = editor.disabled = true; state.textContent = 'Applied to the form';
      };
      ok.addEventListener('click', accept);
      no.addEventListener('click', function () { row.classList.add('done'); ok.disabled = no.disabled = editor.disabled = true; state.textContent = 'Dismissed'; });
      act.appendChild(ok); act.appendChild(no); act.appendChild(state); row.appendChild(act);
      if (sug.confidence !== 'low' && f.key !== 'locality') acceptors.push({ ok: ok, accept: accept });
      panel.appendChild(row);
    });

    function infoRow(label, text, actionLabel, onAction) {
      var row = document.createElement('div'); row.className = 'af-row';
      var lab = document.createElement('div'); lab.className = 'af-label'; lab.textContent = label; row.appendChild(lab);
      var p = document.createElement('div'); p.className = 'af-info'; p.textContent = text; row.appendChild(p);
      if (onAction) {
        var a = document.createElement('div'); a.className = 'af-actions';
        var b = document.createElement('button'); b.type = 'button'; b.className = 'secondary'; b.textContent = actionLabel;
        b.addEventListener('click', function () { onAction(); b.disabled = true; b.textContent = 'Added'; });
        a.appendChild(b); row.appendChild(a);
      }
      panel.appendChild(row);
    }
    if (s.suggestedTests && s.suggestedTests.length) {
      infoRow('Suggested tests to confirm', s.suggestedTests.join(' · '), 'Add to test notes', function () {
        var n = $('testNotes'); var line = 'Suggested tests: ' + s.suggestedTests.join('; ') + '.';
        n.value = n.value.trim() ? n.value.trim() + '\n' + line : line; fire(n);
      });
    }
    if (s.alternatives && s.alternatives.length) infoRow('Other possibilities', s.alternatives.join(' · '));
    if (s.disposition && s.disposition.value) infoRow('Disposition idea (' + (s.disposition.confidence || 'low') + ')', s.disposition.value + (s.disposition.reasoning ? ': ' + s.disposition.reasoning : ''));

    var foot = document.createElement('div'); foot.className = 'af-footer';
    if (acceptors.length) {
      var all = document.createElement('button'); all.type = 'button'; all.textContent = 'Accept all high/medium confidence';
      all.addEventListener('click', function () { acceptors.forEach(function (a) { if (!a.ok.disabled) a.accept(); }); });
      foot.appendChild(all);
    }
    var close = document.createElement('button'); close.type = 'button'; close.className = 'secondary'; close.textContent = 'Close suggestions';
    close.addEventListener('click', function () { panel.hidden = true; panel.textContent = ''; });
    foot.appendChild(close); panel.appendChild(foot);
  }

  // ---- request ----
  btn.addEventListener('click', async function () {
    if (running) return;
    if (!navigator.onLine) { setStatus('You are offline. Auto-fill needs a connection. Everything else still works.', true); return; }
    running = true; btn.disabled = true; panel.hidden = true; panel.textContent = '';
    var label = btn.textContent; btn.textContent = 'Asking Gemini…';
    try {
      setStatus('Preparing photos…');
      var images = [];
      for (var i = 0; i < SIDES.length; i++) {
        var blob = await pendingBlob(SIDES[i]);
        if (blob) images.push({ role: SIDES[i].side, mime: 'image/jpeg', data: await blobToB64(blob, SEND_EDGE) });
      }
      if (!images.length) { setStatus('Add a Front or Back photo first, then tap Auto-fill.', true); return; }
      var vf = videoField && videoField.files && videoField.files[0];
      if (vf && $('afVideo').checked) images = images.concat(await videoFrames(vf));
      setStatus('Asking Gemini to look at ' + images.length + ' image' + (images.length > 1 ? 's' : '') + '…');
      var notes = [$('testNotes').value, $('description').value].filter(Boolean).join(' | ').slice(0, 500);
      var ctrl = new AbortController(); var timer = setTimeout(function () { ctrl.abort(); }, 60000);
      var headers = { 'content-type': 'application/json' };
      if (APP_TOKEN && APP_TOKEN.indexOf('__') !== 0) headers['x-ff-token'] = APP_TOKEN;
      var resp;
      try { resp = await fetch(ENDPOINT, { method: 'POST', headers: headers, body: JSON.stringify({ images: images, notes: notes }), signal: ctrl.signal }); }
      finally { clearTimeout(timer); }
      var data = await resp.json().catch(function () { return {}; });
      if (!resp.ok) { setStatus(data.error || ('Auto-fill failed (' + resp.status + ').'), true); return; }
      renderSuggestions(data);
      setStatus('Suggestions ready. Review each one below. These are guesses from photos, so check before you rely on them.');
    } catch (err) {
      setStatus(err && err.name === 'AbortError' ? 'Gemini took too long. Try again.' : 'Could not reach the auto-fill service. Check your connection and try again.', true);
    } finally {
      running = false; btn.disabled = false; btn.textContent = label;
    }
  });
})();
