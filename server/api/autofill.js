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
//   4. Hard caps on request size, image count and image size.
// Set a monthly spend cap on the Gemini key in Google AI Studio as the real backstop.

const DEFAULT_MODEL = 'gemini-3-flash-preview';   // tested 2026-12-15: 3-5 s, consistent IDs. gemini-3.8-flash took 45-130 s; gemini-3.6-flash was erratic (22 s+ timeouts, one coal-for-obsidian miss). Override with GEMINI_MODEL.
const FALLBACK_MODEL = 'gemini-3.1-flash-lite';
const ALLOWED_ORIGINS = new Set([
  'https://fieldforge.uniqueperspective8.com',
  ...(process.env.FF_EXTRA_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)
]);
const LOCALHOST_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const MAX_BODY_BYTES = 3.5 * 1024 * 1024;     // Vercel's own limit is 4.5 MB
const MAX_IMAGE_B64 = 900 * 1024;              // ~650 KB JPEG each (1024px is ~150-300 KB)
const MAX_IMAGES = 6;                          // front + back + up to 4 video frames
const PER_IP_LIMIT = 20;                       // requests per IP per window
const PER_IP_WINDOW_MS = 10 * 60 * 1000;
const PER_INSTANCE_DAILY = 400;                // per warm instance per day

// Gemini enums cannot contain '', so "Unknown" means no suggestion (mapped to '').
const LOCALITY_CODES = ['Unknown', 'PEN', 'PRI', 'OLI', 'SUM', 'SIM/TUL', 'OKAN', 'YEL', 'HED', 'VRN', 'Other'];
const CONF = ['high', 'medium', 'low'];
const DISPOSITIONS = ['Unknown', 'Throw it back', 'Educational specimen', 'Jewelry / lapidary', 'Crush / process'];

const ipHits = new Map();
let dayKey = '', dayCount = 0;

function allowedOrigin(origin) {
  if (!origin) return null;
  if (ALLOWED_ORIGINS.has(origin)) return origin;
  if (LOCALHOST_RE.test(origin)) return origin;
  return null;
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

// Defensive scrub: remove anything that looks like coordinates from free text.
const COORD_RE = /-?\d{1,3}\.\d{3,}\s*[°]?\s*[NSEW]?\s*[,;/ ]\s*-?\d{1,3}\.\d{3,}\s*[°]?\s*[NSEW]?/gi;
const DMS_RE = /\d{1,3}\s*°\s*\d{1,2}\s*['′]\s*(\d{1,2}(\.\d+)?\s*["″])?\s*[NSEW]/gi;
function scrub(s) {
  return String(s || '').replace(COORD_RE, '[coordinates removed]').replace(DMS_RE, '[coordinates removed]').slice(0, 600);
}
function normField(f, allowed) {
  const out = { value: scrub(f && f.value), confidence: CONF.includes(f && f.confidence) ? f.confidence : 'low', reasoning: scrub(f && f.reasoning).slice(0, 300) };
  if (allowed && (!allowed.includes(out.value) || out.value === 'Unknown')) out.value = '';
  return out;
}

function normalize(raw) {
  const r = raw || {};
  const out = {
    material: normField(r.material),
    description: normField(r.description),
    size: normField(r.size),
    mohsVal: normField(r.mohsVal),
    sgVal: normField(r.sgVal),
    streakVal: normField(r.streakVal),
    locality: normField(r.locality, LOCALITY_CODES),
    disposition: normField(r.disposition, DISPOSITIONS),
    suggestedTests: (Array.isArray(r.suggestedTests) ? r.suggestedTests : []).slice(0, 5).map(scrub).filter(Boolean),
    alternatives: (Array.isArray(r.alternatives) ? r.alternatives : []).slice(0, 3).map(scrub).filter(Boolean),
    imageQuality: scrub(r.imageQuality).slice(0, 300)
  };
  // Location can never be read from a photo: always low confidence.
  out.locality.confidence = 'low';
  // Size without a visible scale is not trustworthy.
  if (!/\d/.test(out.size.value)) out.size = { value: '', confidence: 'low', reasoning: out.size.reasoning || 'No scale object visible.' };
  return out;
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
      const err = new Error((data.error && data.error.message) || `Gemini HTTP ${resp.status}`);
      err.status = resp.status;
      throw err;
    }
    const text = (((data.candidates || [])[0] || {}).content || {}).parts?.map(p => p.text || '').join('') || '';
    if (!text) throw Object.assign(new Error('Gemini returned no answer' + (data.promptFeedback?.blockReason ? ` (${data.promptFeedback.blockReason})` : '')), { status: 502 });
    return { json: JSON.parse(text), usage: data.usageMetadata || {}, modelVersion: data.modelVersion || model };
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  const origin = allowedOrigin(req.headers.origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Cache-Control', 'no-store');
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'content-type, x-ff-token');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') return res.status(origin ? 204 : 403).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST.' });
  if (!origin) return res.status(403).json({ error: 'Origin not allowed.' });

  const expected = process.env.FF_APP_TOKEN;
  if (expected && req.headers['x-ff-token'] !== expected) return res.status(401).json({ error: 'App token missing or wrong. Reload the app.' });

  const len = Number(req.headers['content-length'] || 0);
  if (len > MAX_BODY_BYTES) return res.status(413).json({ error: 'Photos too large. The app should resize them; reload and try again.' });

  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const limited = rateLimited(ip);
  if (limited) { res.setHeader('Retry-After', '600'); return res.status(429).json({ error: limited }); }

  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(500).json({ error: 'Server is missing its Gemini key.' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  const images = Array.isArray(body && body.images) ? body.images : [];
  if (!images.length) return res.status(400).json({ error: 'Add a front or back photo first.' });
  if (images.length > MAX_IMAGES) return res.status(400).json({ error: `At most ${MAX_IMAGES} images.` });

  const parts = [];
  const roles = [];
  for (const img of images) {
    const role = ['front', 'back', 'video'].includes(img && img.role) ? img.role : 'photo';
    const mime = img && img.mime === 'image/png' ? 'image/png' : 'image/jpeg';
    const data = String((img && img.data) || '').replace(/^data:[^,]*,/, '');
    if (!data || data.length > MAX_IMAGE_B64 || !/^[A-Za-z0-9+/=]+$/.test(data)) return res.status(400).json({ error: 'One of the images is too large or not valid.' });
    parts.push({ text: role === 'video' ? 'VIDEO FRAME:' : `${role.toUpperCase()} PHOTO:` });
    parts.push({ inlineData: { mimeType: mime, data } });
    roles.push(role);
  }
  const notes = scrub(body.notes).slice(0, 500);
  parts.push({ text: notes ? `Collector's own notes so far (may help, may be incomplete): ${notes}\nReturn the JSON now.` : 'Return the JSON now.' });

  const model = process.env.GEMINI_MODEL || DEFAULT_MODEL;
  const t0 = Date.now();
  let result, usedModel = model;
  try {
    result = await callGemini(model, parts, key, 22000);
  } catch (err) {
    // One retry on a lighter model if the main one is overloaded or unavailable.
    if ([429, 500, 503, 404].includes(err.status) || err.name === 'AbortError') {
      console.warn('primary model failed, falling back', model, err.status, err.name, String(err.message).slice(0, 200));
      try { usedModel = FALLBACK_MODEL; result = await callGemini(FALLBACK_MODEL, parts, key, 28000); }
      catch (err2) { console.error('gemini failed', err.message, err2.message); return res.status(502).json({ error: 'Gemini is busy or unavailable right now. Try again in a minute.' }); }
    } else {
      console.error('gemini error', err.status, err.message);
      return res.status(502).json({ error: 'Gemini could not read these photos. Try clearer photos, or try again.' });
    }
  }
  const u = result.usage;
  console.log(JSON.stringify({ ev: 'autofill', ms: Date.now() - t0, model: result.modelVersion, images: roles.join('+'), inTok: u.promptTokenCount, outTok: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) }));
  return res.status(200).json({
    suggestions: normalize(result.json),
    model: result.modelVersion || usedModel,
    imagesUsed: roles,
    usage: { inputTokens: u.promptTokenCount || 0, outputTokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) },
    ms: Date.now() - t0
  });
}
