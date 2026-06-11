const express = require('express');
const rateLimit = require('express-rate-limit');
const { v4: uuidv4 } = require('uuid');
const fetch = require('node-fetch');
const { requireAuth } = require('../middleware/auth');
const { userQ, scanQ } = require('../utils/database');
const router = express.Router();
const limiter = rateLimit({ windowMs: 60000, max: 20 });
const FREE_SCANS = parseInt(process.env.FREE_SCANS_PER_MONTH || '5', 10);

const PET_TOXINS = {
  dog:    'Xylitol, grapes, raisins, onions, garlic, chocolate, macadamia nuts, avocado, caffeine, alcohol, cooked bones',
  cat:    'Lilies (ALL parts), onion, garlic, xylitol, grapes, raisins, alcohol, raw dough, certain essential oils',
  bird:   'Avocado, chocolate, onion, garlic, xylitol, caffeine, fruit seeds/pits, alcohol, salt',
  fish:   'Excessive salt, copper compounds, chlorine additives, certain preservatives',
  rabbit: 'Iceberg lettuce, onion, garlic, potatoes, high-sugar foods, rhubarb',
  other:  'Xylitol, grapes, onion, garlic, chocolate, alcohol'
};

function buildPrompt(petType) {
  const toxins = PET_TOXINS[petType] || PET_TOXINS.other;
  return `You are an expert pet nutritionist and toxicologist. Analyze the ingredient label image for a ${petType} product.

CRITICAL: For ${petType}s, these ingredients are TOXIC or DANGEROUS: ${toxins}

Return ONLY valid JSON with this exact structure:
{
  "product_name": "Product name or null",
  "product_type": "food/treat/supplement/toy",
  "safety_score": 85,
  "overall_risk": "Low risk",
  "summary": "Plain English safety summary in 2-3 sentences.",
  "toxic_ingredients": [],
  "allergens_detected": [],
  "ingredients": [
    { "name": "Ingredient", "severity": "safe", "category": "PROTEIN", "description": "Brief plain-English note." }
  ]
}

Rules:
- safety_score: integer 0-100. 100=perfectly safe. Deduct heavily for toxic ingredients.
- overall_risk: EXACTLY one of "High risk", "Medium risk", or "Low risk"
- severity: EXACTLY one of "danger", "caution", "safe", "info"
- toxic_ingredients: array of ingredient name strings that are toxic to this specific pet type
- allergens_detected: array of common allergen names found
- ingredients: list up to 15 most notable ingredients
- summary: mention if product is safe or if there are concerns. Mention pet type.
- Return ONLY the JSON object. No markdown fences. No extra text.`;
}

router.post('/', limiter, requireAuth, async (req, res) => {
  try {
    const { image_base64, mime_type, pet_type } = req.body;
    if (!image_base64) return res.status(400).json({ error: 'image_base64 required' });
    if (typeof image_base64 !== 'string' || image_base64.length < 100) return res.status(400).json({ error: 'Invalid image data' });
    const ALLOWED = ['image/jpeg','image/jpg','image/png','image/webp'];
    const safeMime = ALLOWED.includes(mime_type) ? mime_type : 'image/jpeg';
    if (Buffer.byteLength(image_base64, 'base64') > 8 * 1024 * 1024) return res.status(400).json({ error: 'Image too large. Max 8MB.' });

    const petType = ['dog','cat','bird','fish','rabbit','other'].includes(pet_type) ? pet_type : 'dog';
    const user = userQ.byId.get(req.user.id);

    if (!user.is_pro) {
      const { count } = scanQ.monthCount.get(req.user.id);
      if (count >= FREE_SCANS) {
        return res.status(403).json({ error: `Monthly limit of ${FREE_SCANS} free scans reached. Upgrade to Pro for unlimited scans.`, code: 'SCAN_LIMIT_REACHED' });
      }
    }

    const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1200,
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: safeMime, data: image_base64 } },
          { type: 'text', text: buildPrompt(petType) }
        ]}]
      })
    });

    if (!aiRes.ok) { const e = await aiRes.text(); console.error('AI error:', e); throw new Error('AI unavailable'); }
    const aiData = await aiRes.json();
    const raw = (aiData.content || []).map(b => b.text || '').join('').replace(/```json|```/g, '').trim();

    let parsed;
    try { parsed = JSON.parse(raw); }
    catch(e) { return res.status(422).json({ error: 'Could not read this label. Try a clearer photo with good lighting.' }); }

    const harmful = (parsed.ingredients || []).filter(i => i.severity === 'danger' || i.severity === 'caution');
    const scanId = uuidv4();
    scanQ.create.run(
      scanId, req.user.id, petType,
      String(parsed.product_name || '').substring(0, 200) || null,
      String(parsed.product_type || '').substring(0, 100) || null,
      Math.max(0, Math.min(100, parseInt(parsed.safety_score) || 70)),
      parsed.overall_risk || 'Low risk',
      harmful.length,
      JSON.stringify(parsed)
    );

    const remaining = user.is_pro ? null : Math.max(0, FREE_SCANS - (scanQ.monthCount.get(req.user.id).count));
    res.json({ result: parsed, is_pro: !!user.is_pro, scans_remaining: remaining });
  } catch(e) {
    console.error('Analyze:', e.message);
    res.status(500).json({ error: 'Analysis failed. Please try again.' });
  }
});

router.get('/stats', requireAuth, (req, res) => {
  try {
    const user = userQ.byId.get(req.user.id);
    if (user.is_pro) return res.json({ is_pro: true, scans_remaining: null, plan: user.plan });
    const { count } = scanQ.monthCount.get(req.user.id);
    res.json({ is_pro: false, scans_remaining: Math.max(0, FREE_SCANS - count), scans_used: count, plan: 'free' });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

router.get('/history', requireAuth, (req, res) => {
  try {
    const scans = scanQ.recent.all(req.user.id);
    res.json({ scans });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

router.get('/barcode/:code', requireAuth, async (req, res) => {
  try {
    const { code } = req.params;
    if (!/^\d{6,14}$/.test(code)) return res.status(400).json({ error: 'Invalid barcode format' });
    const oFRes = await fetch(`https://world.openfoodfacts.org/api/v0/product/${code}.json`);
    if (!oFRes.ok) return res.status(404).json({ error: 'Product not found' });
    const data = await oFRes.json();
    if (data.status !== 1) return res.status(404).json({ error: 'Product not found in database' });
    const p = data.product || {};
    res.json({
      product_name: p.product_name || p.product_name_en || 'Unknown product',
      ingredients: p.ingredients_text || p.ingredients_text_en || '',
      brand: p.brands || '',
      barcode: code
    });
  } catch(e) {
    res.status(404).json({ error: 'Product not found' });
  }
});

module.exports = router;
