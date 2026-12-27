// GET /api/health -> tiny status check (no Gemini call, no key exposure).
export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return res.status(405).json({ error: 'Use GET.' });
  }
  return res.status(200).json({
    ok: true,
    service: 'up8-fieldforge-ai',
    model: process.env.GEMINI_MODEL || 'gemini-3-flash-preview',
    keyConfigured: !!process.env.GEMINI_API_KEY,
    tokenConfigured: !!process.env.FF_APP_TOKEN
  });
}
