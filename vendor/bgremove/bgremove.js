/*
 * FieldForge background removal engine (runs entirely in the browser).
 * Loaded lazily, only when the user taps "Remove background".
 *
 * - Runtime: ONNX Runtime Web 1.17.3 (MIT), single-threaded WASM+SIMD, self-hosted here.
 * - Model:   U^2-Net-P ("u2netp", Apache-2.0, Qin et al.), 4.6 MB, self-hosted here.
 * - No API key, no network call for the photo itself; nothing is uploaded.
 *
 * API (window.FFBgRemove):
 *   load(onProgress)            -> Promise; downloads (or reads from cache) and starts the model
 *   cutout(blob, onStatus)      -> Promise<{ width, height, source: canvas, alpha: Uint8ClampedArray }>
 *   compose(result, mode)       -> canvas   mode: 'white' | 'transparent'
 */
(function () {
  const BASE = new URL('.', document.currentScript.src).href;
  const MODEL_URL = BASE + 'u2netp.onnx';
  const MODEL_BYTES = 4574861;
  const WASM_URL = BASE + 'ort-wasm-simd.wasm';
  const WASM_BYTES = 10551547;
  const WORK_EDGE = 1600;           // longest edge of the cut-out image
  const IN = 320;                   // model input size
  let sessionPromise = null;

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = resolve;
      s.onerror = () => reject(new Error('Could not load the background-removal engine. Check your connection and try again.'));
      document.head.appendChild(s);
    });
  }

  // Streams a file and reports bytes received. Uncompressed sizes are known
  // constants, so the fraction stays right even if the server gzips the transfer.
  async function fetchBytes(url, expected, onBytes) {
    const res = await fetch(url);
    if (!res.ok) throw new Error('Could not download the background-removal files (HTTP ' + res.status + ').');
    if (!res.body || !res.body.getReader) {
      const buf = new Uint8Array(await res.arrayBuffer());
      onBytes && onBytes(buf.length);
      return buf;
    }
    const reader = res.body.getReader();
    const chunks = []; let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      onBytes && onBytes(value.length);
    }
    const out = new Uint8Array(got); let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }

  function supported() {
    if (typeof WebAssembly !== 'object') return false;
    try {
      // Tiny module that uses a SIMD instruction (same probe as wasm-feature-detect).
      return WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,10,10,1,8,0,65,0,253,15,253,98,11]));
    } catch (e) { return false; }
  }

  // onProgress('download', fraction 0..1) while fetching, then ('start', 0).
  function load(onProgress) {
    if (sessionPromise) return sessionPromise;
    sessionPromise = (async () => {
      if (!supported()) throw new Error('This browser does not support WebAssembly SIMD, which background removal needs. Update your browser.');
      onProgress && onProgress('download', 0);
      if (!window.ort) await loadScript(BASE + 'ort.wasm.min.js');
      let got = 0;
      const tick = (n) => { got += n; onProgress && onProgress('download', Math.min(1, got / (WASM_BYTES + MODEL_BYTES))); };
      const wasm = await fetchBytes(WASM_URL, WASM_BYTES, tick);
      const model = await fetchBytes(MODEL_URL, MODEL_BYTES, tick);
      ort.env.wasm.wasmBinary = wasm.buffer;   // already downloaded (and cached by the service worker)
      ort.env.wasm.wasmPaths = BASE;
      ort.env.wasm.numThreads = 1;             // no cross-origin isolation on GitHub Pages
      ort.env.wasm.proxy = false;
      onProgress && onProgress('start', 0);
      return ort.InferenceSession.create(model, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    })().catch(e => { sessionPromise = null; throw e; });
    return sessionPromise;
  }

  async function decode(blob) {
    if (window.createImageBitmap) {
      try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch (e) { /* fall through */ }
    }
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image(); img.src = url; await img.decode();
      return img;
    } finally { URL.revokeObjectURL(url); }
  }

  // ---- Edge refinement: guided filter (He et al.) using the photo as the guide.
  // Snaps the soft 320px model mask to real edges in the full-size photo.
  function boxFilter(src, w, h, r, dst, tmp) {
    // separable running-sum box filter with edge clamping (normalised by window size)
    for (let y = 0; y < h; y++) {
      const row = y * w; let sum = 0;
      for (let x = -r; x <= r; x++) sum += src[row + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        tmp[row + x] = sum / (2 * r + 1);
        sum += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let y = -r; y <= r; y++) sum += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        dst[y * w + x] = sum / (2 * r + 1);
        sum += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
      }
    }
  }
  function guidedRefine(gray, mask, w, h, r, eps) {
    const n = w * h;
    const mI = new Float32Array(n), mP = new Float32Array(n), tmp = new Float32Array(n);
    const a = new Float32Array(n), b = new Float32Array(n), t2 = new Float32Array(n);
    boxFilter(gray, w, h, r, mI, tmp);
    boxFilter(mask, w, h, r, mP, tmp);
    for (let i = 0; i < n; i++) t2[i] = gray[i] * gray[i];
    const cII = new Float32Array(n); boxFilter(t2, w, h, r, cII, tmp);
    for (let i = 0; i < n; i++) t2[i] = gray[i] * mask[i];
    const cIP = new Float32Array(n); boxFilter(t2, w, h, r, cIP, tmp);
    for (let i = 0; i < n; i++) {
      const varI = cII[i] - mI[i] * mI[i];
      const cov = cIP[i] - mI[i] * mP[i];
      const ai = cov / (varI + eps);
      a[i] = ai; b[i] = mP[i] - ai * mI[i];
    }
    boxFilter(a, w, h, r, mI, tmp);   // reuse buffers: mean a
    boxFilter(b, w, h, r, mP, tmp);   // mean b
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = mI[i] * gray[i] + mP[i];
    return out;
  }

  // Pale or glassy areas inside a specimen can look like background to the model.
  // Anything not connected to the picture border through "background" pixels is
  // inside the specimen, so make it solid. (Side effect: a real hole that is
  // completely enclosed by the rock is filled too.)
  function fillEnclosedHoles(alpha, soft, w, h) {
    const n = w * h;
    const reached = new Uint8Array(n);
    const stack = new Int32Array(n);
    let sp = 0;
    const push = (i) => { if (!reached[i] && soft[i] < 0.5) { reached[i] = 1; stack[sp++] = i; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (sp > 0) {
      const i = stack[--sp];
      const x = i % w;
      if (x > 0) push(i - 1);
      if (x < w - 1) push(i + 1);
      if (i >= w) push(i - w);
      if (i < n - w) push(i + w);
    }
    for (let i = 0; i < n; i++) {
      if (!reached[i] && soft[i] < 0.5) alpha[i] = 255;
    }
  }

  async function cutout(blob, onStatus) {
    const session = await load();
    onStatus && onStatus('Reading photo…');
    const bmp = await decode(blob);
    const sw = bmp.width || bmp.naturalWidth, sh = bmp.height || bmp.naturalHeight;
    const k = Math.min(1, WORK_EDGE / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
    const source = document.createElement('canvas'); source.width = w; source.height = h;
    const sctx = source.getContext('2d', { willReadFrequently: true });
    sctx.drawImage(bmp, 0, 0, w, h);
    if (bmp.close) bmp.close();

    // Model input: 320x320 (stretched, like the reference pipeline), ImageNet normalisation.
    onStatus && onStatus('Finding the specimen…');
    await new Promise(r => setTimeout(r, 20));   // let the status paint
    const small = document.createElement('canvas'); small.width = IN; small.height = IN;
    const smctx = small.getContext('2d', { willReadFrequently: true });
    smctx.imageSmoothingQuality = 'high';
    smctx.drawImage(source, 0, 0, IN, IN);
    const px = smctx.getImageData(0, 0, IN, IN).data;
    let maxv = 1e-6;
    for (let i = 0; i < px.length; i += 4) maxv = Math.max(maxv, px[i], px[i + 1], px[i + 2]);
    const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    const input = new Float32Array(3 * IN * IN);
    for (let i = 0, p = 0; i < IN * IN; i++, p += 4) {
      for (let c = 0; c < 3; c++) input[c * IN * IN + i] = (px[p + c] / maxv - mean[c]) / std[c];
    }
    const feeds = {}; feeds[session.inputNames[0]] = new ort.Tensor('float32', input, [1, 3, IN, IN]);
    const out = await session.run(feeds);
    const d = out[session.outputNames[0]].data;
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < d.length; i++) { if (d[i] < mn) mn = d[i]; if (d[i] > mx) mx = d[i]; }
    const range = (mx - mn) || 1;

    // Coarse mask -> full working size (bilinear via canvas).
    onStatus && onStatus('Cleaning up the edges…');
    await new Promise(r => setTimeout(r, 20));
    const mc = document.createElement('canvas'); mc.width = IN; mc.height = IN;
    const mctx = mc.getContext('2d');
    const mimg = mctx.createImageData(IN, IN);
    for (let i = 0; i < IN * IN; i++) {
      const v = Math.round(255 * (d[i] - mn) / range);
      mimg.data[i * 4] = v; mimg.data[i * 4 + 1] = v; mimg.data[i * 4 + 2] = v; mimg.data[i * 4 + 3] = 255;
    }
    mctx.putImageData(mimg, 0, 0);
    const big = document.createElement('canvas'); big.width = w; big.height = h;
    const bctx = big.getContext('2d', { willReadFrequently: true });
    bctx.imageSmoothingEnabled = true; bctx.imageSmoothingQuality = 'high';
    bctx.drawImage(mc, 0, 0, w, h);
    const bpx = bctx.getImageData(0, 0, w, h).data;
    const spx = sctx.getImageData(0, 0, w, h).data;
    const n = w * h;
    const mask = new Float32Array(n), gray = new Float32Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      mask[i] = bpx[p] / 255;
      gray[i] = (0.299 * spx[p] + 0.587 * spx[p + 1] + 0.114 * spx[p + 2]) / 255;
    }
    const r = Math.max(4, Math.round(Math.max(w, h) / 160));
    const refined = guidedRefine(gray, mask, w, h, r, 1e-3);
    // Contrast curve so the matte is mostly solid inside / clear outside, with a thin soft edge.
    const alpha = new Uint8ClampedArray(n);
    for (let i = 0; i < n; i++) {
      let v = (refined[i] - 0.25) / 0.35;          // 0.25..0.60 -> 0..1
      v = v < 0 ? 0 : v > 1 ? 1 : v;
      alpha[i] = Math.round(255 * v * v * (3 - 2 * v));
    }
    fillEnclosedHoles(alpha, refined, w, h);
    return { width: w, height: h, source, alpha };
  }

  function compose(result, mode) {
    const { width: w, height: h, source, alpha } = result;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    const img = source.getContext('2d').getImageData(0, 0, w, h);
    const d = img.data;
    if (mode === 'white') {
      for (let i = 0, p = 0; i < alpha.length; i++, p += 4) {
        const a = alpha[i] / 255;
        d[p] = Math.round(d[p] * a + 255 * (1 - a));
        d[p + 1] = Math.round(d[p + 1] * a + 255 * (1 - a));
        d[p + 2] = Math.round(d[p + 2] * a + 255 * (1 - a));
        d[p + 3] = 255;
      }
    } else {
      for (let i = 0, p = 0; i < alpha.length; i++, p += 4) d[p + 3] = alpha[i];
    }
    ctx.putImageData(img, 0, 0);
    return c;
  }

  window.FFBgRemove = { load, cutout, compose, supported };
})();
