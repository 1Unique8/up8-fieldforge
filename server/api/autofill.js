// POST /api/autofill
// Sends a specimen's Front/Back photos (and optionally a few video frames) to
// Gemini and returns structured field suggestions for the FieldForge form.
//
// The Gemini key lives only in this function's environment (GEMINI_API_KEY).
// Abuse protection, in layers:
//   1. CORS + Origin allow-list (blocks other websites from using it in a browser).
//   2. A shared app token (X-FF-Token). It ships inside the public PWA, so it is
//      NOT a secret: it only stops casual drive-by calls.
//   3. Per-IP and per-instance rate limits (in memory, best effort).
//   4. Hard caps on request size, image count, MIME type and image bytes.
// Set a monthly spend cap on the Gemini key in Google AI Studio as the real backstop.

import { timingSafeEqual } from 'node:crypto';

const DEFAULT_MODEL = 'gemini-3-flash-preview';
const FALLBACK_MODEL = 'gemini-3.1-flash-lite';
const LOCALHOST_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const MAX_BODY_BYTES = 3.5 * 1024 * 1024;
const MAX_IMAGE_B64 = 900 * 1024;
const MAX_IMAGE_BYTES = 700 * 1024;
const MAX_IMAGES = 6;
const PER_IP_LIMIT = 20;
const PER_IP_WINDOW_MS = 10 * 60 * 1000;
const PER_INSTANCE_DAILY = 400;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png']);
const ALLOWED_ROLES = new Set(['front', 'back', 'video']);

const LOCALITY_CODES = ['Unknown', 'PEN', 'PRI', 'OLI', 'SUM', 'SIM/TUL', 'OKAN', 'YEL', 'HED', 'VRN', 'Other'];
const CONF = ['high', 'medium', 'low'];
const DISPOSITIONS = ['Unknown', 'Throw it back', 'Educational specimen', 'Jewelry / lapidary', 'Crush / process'];

const ipHits = new Map();
let dayKey = '', dayCount = 0;

function parseOrigin(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.origin !== raw.replace(/\/$/, '')) return null;
    if (url.protocol === 'https:') return url.origin;
    if (url.protocol === 'http:' && LOCALHOST_RE.test(url.origin)) return url.origin;
    return null;
  } catch {
    return null;
  }
}

function allowedOrigins() {
  const set = new Set(['https://fieldforge.uniqueperspective8.com']);
  for (const extra of String(process.env.FF_EXTRA_ORIGINS || '').split(',')) {
    const origin = parseOrigin(extra);
    if (origin) set.add(origin);
  }
  return set;
}

function allowedOrigin(origin) {
  if (!origin) return null;
  if (allowedOrigins().has(origin)) return origin;
  if (LOCALHOST_RE.test(origin)) return origin;
  return null;
}

function tokensEqual(provided, expected) {
  const a = Buffer.from(String(provided || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (!b.length) return false;
  if (a.length !== b.length) {
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const real = String(req.headers['x-real-ip'] || '').trim();
  const fallback = String(req.socket?.remoteAddress || 'unknown');
  return (forwarded || real || fallback).slice(0, 128);
}

function rateLimited(ip) {
  const now = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dayKey) { dayKey = today; dayCount = 0; }
  if (dayCount >= PER_INSTANCE_DAILY) return 'Daily limit reached. Try again tomorrow.';
  const hits = (ipHits.get(ip) || []).filter(t => now - t < PER_IP_WINDOW_MS);
  if (hits.length >= PER_IP_LIMIT) { ipHits.set(ip, hits); return 'Too many requests from this device. Wait a few minutes.'; }
  hits.push(now);
  ipHits.set(ip, hits);
  if (ipHits.size > 5000) ipHits.clear();
  dayCount++;
  return null;
}

function json(res, status, body) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.status(status).json(body);
}

function bodyByteLength(body) {
  try {
    if (typeof body === 'string') return Buffer.byteLength(body, 'utf8');
    return Buffer.byteLength(JSON.stringify(body == null ? {} : body), 'utf8');
  } catch {
    return MAX_BODY_BYTES + 1;
  }
}

function decodeImage(img) {
  if (!img || typeof img !== 'object') return { error: 'One of the images is not valid.' };
  const role = ALLOWED_ROLES.has(img.role) ? img.role : null;
  if (!role) return { error: 'Each image must be a front photo, back photo, or video frame.' };
  const mime = String(img.mime || '').toLowerCase() === 'image/jpg' ? 'image/jpeg' : String(img.mime || '').toLowerCase();
  if (!ALLOWED_MIME.has(mime)) return { error: 'Images must be JPEG or PNG.' };
  const data = String(img.data || '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  if (!data || data.length > MAX_IMAGE_B64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    return { error: 'One of the images is too large or not valid.' };
  }
  let buf;
  try { buf = Buffer.from(data, 'base64'); } catch { return { error: 'One of the images is too large or not valid.' }; }
  if (!buf.length || buf.length > MAX_IMAGE_BYTES) return { error: 'One of the images is too large or not valid.' };
  if (mime === 'image/jpeg' && !(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) {
    return { error: 'One of the images is not a valid JPEG.' };
  }
  if (mime === 'image/png' && !(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) {
    return { error: 'One of the images is not a valid PNG.' };
  }
  return { role, mime, data };
}

const field = (desc) => ({
  type: 'OBJECT',
  description: desc,
  properties: {
    value: { type: 'STRING', description: 'Suggested value. Empty string if you cannot tell from the images.' },
    confidence: { type: 'STRING', enum: CONF },
    reasoning: { type: 'STRING', description: 'One short sentence: what in the images supports this.' }
  },
  required: ['value', 'confidence', 'reasoning'],
  propertyOrdering: ['value', 'confidence', 'reasoning']
});

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    material: field('Material / rock type / mineral, e.g. "Banded agate", "Red jasper", "Obsidian", "Chalcedony", "Copper wire-wrapped jasper pendant". Most specific name you can support.'),
    description: field('Visual description for the "Visual description / color / texture" field: colours, banding, lustre, translucency, texture, rind/matrix, condition, form (rough, slab, tumbled, cabochon, jewelry). 1-3 sentences.'),
    size: field('Size L x W x H in inches, ONLY if a ruler, coin or other known scale object is visible. Otherwise value "" with confidence low.'),
    mohsVal: field('TYPICAL Mohs hardness for the identified material (e.g. "6.5-7"). This is a reference value, not a measurement.'),
    sgVal: field('TYPICAL specific gravity for the identified material (e.g. "2.58-2.64"). Reference value, not a measurement.'),
    streakVal: field('TYPICAL streak colour for the identified material. Reference value, not a measurement.'),
    locality: {
      type: 'OBJECT',
      description: 'Locality code guess. Photos almost never show where a stone was found, so this must be low confidence and usually "Unknown".',
      properties: {
        value: { type: 'STRING', enum: LOCALITY_CODES },
        confidence: { type: 'STRING', enum: ['low'] },
        reasoning: { type: 'STRING' }
      },
      required: ['value', 'confidence', 'reasoning'],
      propertyOrdering: ['value', 'confidence', 'reasoning']
    },
    suggestedTests: { type: 'ARRAY', items: { type: 'STRING' }, description: '2-4 quick field/workshop tests that would confirm or rule out the identification.' },
    disposition: {
      type: 'OBJECT',
      properties: {
        value: { type: 'STRING', enum: DISPOSITIONS },
        confidence: { type: 'STRING', enum: CONF },
        reasoning: { type: 'STRING' }
      },
      required: ['value', 'confidence', 'reasoning'],
      propertyOrdering: ['value', 'confidence', 'reasoning']
    },
    alternatives: { type: 'ARRAY', items: { type: 'STRING' }, description: 'Up to 3 other plausible identifications.' },
    imageQuality: { type: 'STRING', description: 'Short note if the photos are blurry, too dark, or do not show a rock/mineral/jewelry item. Empty if fine.' }
  },
  required: ['material', 'description', 'size', 'mohsVal', 'sgVal', 'streakVal', 'locality', 'suggestedTests', 'disposition', 'alternatives', 'imageQuality'],
  propertyOrdering: ['material', 'description', 'size', 'mohsVal', 'sgVal', 'streakVal', 'locality', 'suggestedTests', 'disposition', 'alternatives', 'imageQuality']
};

const SYSTEM_PROMPT = `You help Up8 (Unique Perspective 8), a small rock, mineral and lapidary studio in Oliver, British Columbia, log field specimens into its FieldForge intake app.
Typical specimens: Okanagan and Similkameen finds such as agate, jasper, chalcedony (incl. carnelian), common opal, petrified wood, obsidian and other volcanic glass, basalt, rhyolite, quartz, epidote, garnet, magnetite and Hedley/Princeton area skarn and copper minerals, plus finished cabochons, slabs and copper or sterling silver wire-wrap jewelry made from them.
Locality codes used by the app: PEN Penticton, PRI Princeton, OLI Oliver, SUM Summerland, SIM/TUL Similkameen/Tulameen, OKAN Okanagan (general), YEL Yellow Lake, HED Hedley, VRN Vernon, Other.

You get a FRONT photo, a BACK photo, and sometimes a few frames from a short rotation video of ONE specimen. Fill the JSON schema:
- Base everything on what is visible. Prefer a cautious, correct name ("Chalcedony / agate (probable)") over a confident wrong one.
- Confidence: high = clearly diagnostic in the photos; medium = likely but should be checked; low = a guess.
- mohsVal, sgVal and streakVal are TYPICAL reference values for the material you identified, never measurements. Say "typical for <material>" in the reasoning.
- size: only estimate inches if a ruler, coin or known object is in frame; otherwise "" with low confidence.
- NEVER output GPS coordinates, latitudes/longitudes, claim numbers or exact site names anywhere. You cannot know where a stone was found from a photo.
- locality: almost always "Unknown" (low). Only suggest a code if a visible label or note in the photo names the place, and still mark it low.
- For jewelry, name the stone and the metal (copper vs sterling silver) only if colour/stamping makes it clear; otherwise say "metal unconfirmed".
- disposition: one of Throw it back / Educational specimen / Jewelry / lapidary / Crush / process, judged on lapidary potential (solid, colourful, fracture-free) vs common rock.
- Use Canadian spelling (colour). Keep reasoning to one short sentence per field.`;

// Linear-time coordinate scrubber (security review: coordinate scrubber CPU exhaustion).
// The previous patterns used overlapping whitespace repetitions (\s* beside a separator
// class that includes a space), which backtrack polynomially on a partial coordinate
// followed by a long whitespace run. These allow at most one space at each gap, and
// scrub() bounds the text and collapses whitespace before matching.
const COORD_RE = /-?\d{1,3}\.\d{3,}(?: ?°)?(?: ?[NSEW])?(?: ?[,;/] ?| )-?\d{1,3}\.\d{3,}(?: ?°)?(?: ?[NSEW])?/gi;
const DMS_RE = /\d{1,3} ?° ?\d{1,2} ?['′](?: ?\d{1,2}(?:\.\d+)? ?["″])? ?[NSEW]/gi;

function scrub(s, maxLen = 600) {
  const bounded = String(s ?? '').slice(0, maxLen * 2).replace(/\s+/g, ' ');
  return bounded
    .replace(COORD_RE, '[coordinates removed]')
    .replace(DMS_RE, '[coordinates removed]')
    .slice(0, maxLen);
}
function normField(f, allowed) {
  const out = {
    value: scrub(f && f.value),
    confidence: CONF.includes(f && f.confidence) ? f.confidence : 'low',
    reasoning: scrub(f && f.reasoning).slice(0, 300)
  };
  if (allowed && (!allowed.includes(out.value) || out.value === 'Unknown')) out.value = '';
  return out;
}

function normalize(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const out = {
    material: normField(r.material),
    description: normField(r.description),
    size: normField(r.size),
    mohsVal: normField(r.mohsVal),
    sgVal: normField(r.sgVal),
    streakVal: normField(r.streakVal),
    locality: normField(r.locality, LOCALITY_CODES),
    disposition: normField(r.disposition, DISPOSITIONS),
    suggestedTests: (Array.isArray(r.suggestedTests) ? r.suggestedTests : []).slice(0, 5).map(item => scrub(item)).filter(Boolean),
    alternatives: (Array.isArray(r.alternatives) ? r.alternatives : []).slice(0, 3).map(item => scrub(item)).filter(Boolean),
    imageQuality: scrub(r.imageQuality).slice(0, 300)
  };
  out.locality.confidence = 'low';
  if (!/\d/.test(out.size.value)) out.size = { value: '', confidence: 'low', reasoning: out.size.reasoning || 'No scale object visible.' };
  return out;
}

function safeModelName(name, fallback) {
  const value = String(name || fallback || '').trim();
  return /^[A-Za-z0-9._-]{1,80}$/.test(value) ? value : fallback;
}

async function callGemini(model, parts, key, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: 'user', parts }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: RESPONSE_SCHEMA,
          temperature: 0.2,
          maxOutputTokens: 4096,
          thinkingConfig: { thinkingLevel: process.env.GEMINI_THINKING || 'low' }
        }
      })
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const err = new Error('Gemini request failed');
      err.status = resp.status;
      throw err;
    }
    const text = (((data.candidates || [])[0] || {}).content || {}).parts?.map(p => p.text || '').join('') || '';
    if (!text) {
      const err = new Error('Gemini returned no answer');
      err.status = 502;
      throw err;
    }
    let parsed;
    try { parsed = JSON.parse(text); } catch {
      const err = new Error('Gemini returned invalid JSON');
      err.status = 502;
      throw err;
    }
    return { json: parsed, usage: data.usageMetadata || {}, modelVersion: data.modelVersion || model };
  } finally {
    clearTimeout(timer);
  }
}

function applyCors(req, res) {
  const origin = allowedOrigin(req.headers.origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'content-type, x-ff-token');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  return origin;
}

export default async function handler(req, res) {
  try {
    const origin = applyCors(req, res);
    if (req.method === 'OPTIONS') return origin ? res.status(204).end() : json(res, 403, { error: 'Origin not allowed.' });
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      return json(res, 405, { error: 'Use POST.' });
    }
    if (!origin) return json(res, 403, { error: 'Origin not allowed.' });

    const expected = process.env.FF_APP_TOKEN;
    if (!expected) return json(res, 500, { error: 'Server is not configured.' });
    if (!tokensEqual(req.headers['x-ff-token'], expected)) {
      return json(res, 401, { error: 'App token missing or wrong. Reload the app.' });
    }

    const ip = clientIp(req);
    const limited = rateLimited(ip);
    if (limited) {
      res.setHeader('Retry-After', '600');
      return json(res, 429, { error: limited });
    }

    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') return json(res, 415, { error: 'Send JSON.' });

    const len = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(len) && len > MAX_BODY_BYTES) {
      return json(res, 413, { error: 'Photos too large. The app should resize them; reload and try again.' });
    }

    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch { body = null; }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json(res, 400, { error: 'Send a JSON object with photos.' });
    }
    if (bodyByteLength(body) > MAX_BODY_BYTES) {
      return json(res, 413, { error: 'Photos too large. The app should resize them; reload and try again.' });
    }

    const key = process.env.GEMINI_API_KEY;
    if (!key) return json(res, 500, { error: 'Server is missing its Gemini key.' });

    const images = Array.isArray(body.images) ? body.images : [];
    if (!images.length) return json(res, 400, { error: 'Add a front or back photo first.' });
    if (images.length > MAX_IMAGES) return json(res, 400, { error: `At most ${MAX_IMAGES} images.` });

    const parts = [];
    const roles = [];
    let sawPhoto = false;
    for (const img of images) {
      const decoded = decodeImage(img);
      if (decoded.error) return json(res, 400, { error: decoded.error });
      if (decoded.role === 'front' || decoded.role === 'back') sawPhoto = true;
      parts.push({ text: decoded.role === 'video' ? 'VIDEO FRAME:' : `${decoded.role.toUpperCase()} PHOTO:` });
      parts.push({ inlineData: { mimeType: decoded.mime, data: decoded.data } });
      roles.push(decoded.role);
    }
    if (!sawPhoto) return json(res, 400, { error: 'Add a front or back photo first.' });

    const notes = typeof body.notes === 'string' ? scrub(body.notes, 500) : '';
    parts.push({ text: notes ? `Collector's own notes so far (may help, may be incomplete): ${notes}\nReturn the JSON now.` : 'Return the JSON now.' });

    const model = safeModelName(process.env.GEMINI_MODEL, DEFAULT_MODEL);
    const t0 = Date.now();
    let result, usedModel = model;
    try {
      result = await callGemini(model, parts, key, 22000);
    } catch (err) {
      if ([429, 500, 503, 404].includes(err.status) || err.name === 'AbortError') {
        console.warn('primary model failed, falling back', model, err.status || '', err.name || '');
        try {
          usedModel = FALLBACK_MODEL;
          result = await callGemini(FALLBACK_MODEL, parts, key, 28000);
        } catch (err2) {
          console.error('gemini failed', err.status || err.name || 'error', err2.status || err2.name || 'error');
          return json(res, 502, { error: 'Gemini is busy or unavailable right now. Try again in a minute.' });
        }
      } else {
        console.error('gemini error', err.status || err.name || 'error');
        return json(res, 502, { error: 'Gemini could not read these photos. Try clearer photos, or try again.' });
      }
    }

    const u = result.usage || {};
    console.log(JSON.stringify({
      ev: 'autofill',
      ms: Date.now() - t0,
      model: result.modelVersion,
      images: roles.join('+'),
      inTok: u.promptTokenCount,
      outTok: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0)
    }));
    return json(res, 200, {
      suggestions: normalize(result.json),
      model: result.modelVersion || usedModel,
      imagesUsed: roles,
      usage: { inputTokens: u.promptTokenCount || 0, outputTokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) },
      ms: Date.now() - t0
    });
  } catch (err) {
    console.error('autofill handler error', err && err.name ? err.name : 'error');
    if (!res.headersSent) return json(res, 500, { error: 'Auto-fill failed. Try again.' });
  }
}
