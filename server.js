'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT) || 8080;
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-3-flash-preview').trim();
const MAX_BODY_BYTES = 15 * 1024 * 1024; // 15 MB for phone photos

const INDEX_PATH = path.join(__dirname, 'index.html');
const indexHtml = fs.readFileSync(INDEX_PATH);

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(Object.assign(new Error('Afbeelding is te groot (max 15 MB).'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Ongeldige JSON-invoer.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function buildGeminiPayload(mode, imageBase64, mimeType) {
  const thinkingConfig = GEMINI_MODEL.startsWith('gemini-3')
    ? { thinkingLevel: 'minimal' }
    : undefined;

  if (mode === 'color') {
    return {
      contents: [{
        parts: [
          {
            text: 'Bepaal de hoofdkleur van het 3D-printer filament op deze foto. Geef een duidelijke kleurnaam (in het Nederlands of gangbare Engelse naam) en een zo nauwkeurig mogelijke HEX-kleurcode terug.'
          },
          { inline_data: { mime_type: mimeType, data: imageBase64 } }
        ]
      }],
      generationConfig: {
        ...(thinkingConfig ? { thinkingConfig } : {}),
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            kleur: { type: 'STRING' },
            kleurHex: { type: 'STRING' }
          },
          required: ['kleur', 'kleurHex']
        }
      }
    };
  }

  return {
    contents: [{
      parts: [
        {
          text: [
            'Analyseer deze sticker van een 3D-printer filamentrol.',
            'Geef alle gegevens terug in het gevraagde JSON-formaat.',
            'Regels:',
            '- Gewicht als getal in kg (bijv. 1000g -> 1, 250g -> 0.25).',
            '- kleurHex als geldige 7-tekens HEX-code (bijv. #dc2626).',
            '- opmerking: artikelnummer, batchcode of extra info.',
            '- onzekereVelden: array met exacte veldnamen waarover je twijfelt of die moeilijk leesbaar zijn. Kies alleen uit: merk, materiaal, kleur, kleurHex, diameter, gewicht, printTemp, bedTemp, opmerking.',
            '- kleurOnzeker: true als de kleur niet duidelijk op de sticker staat of de kleurtint onzeker is.'
          ].join('\n')
        },
        { inline_data: { mime_type: mimeType, data: imageBase64 } }
      ]
    }],
    generationConfig: {
      ...(thinkingConfig ? { thinkingConfig } : {}),
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          merk: { type: 'STRING' },
          materiaal: { type: 'STRING' },
          kleur: { type: 'STRING' },
          kleurHex: { type: 'STRING' },
          diameter: { type: 'STRING' },
          gewicht: { type: 'NUMBER' },
          printTemp: { type: 'STRING' },
          bedTemp: { type: 'STRING' },
          opmerking: { type: 'STRING' },
          onzekereVelden: {
            type: 'ARRAY',
            items: { type: 'STRING' }
          },
          kleurOnzeker: { type: 'BOOLEAN' }
        },
        required: ['merk', 'materiaal', 'kleur', 'kleurHex', 'diameter', 'gewicht', 'printTemp', 'bedTemp', 'opmerking', 'onzekereVelden', 'kleurOnzeker']
      }
    }
  };
}

function extractJsonText(apiJson) {
  const parts = apiJson?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  const textPart = parts.find((p) => !p.thought && typeof p.text === 'string' && p.text.trim())
    || parts.find((p) => typeof p.text === 'string' && p.text.trim());
  if (!textPart) return '';
  return textPart.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/config') {
    sendJson(res, 200, {
      serverKeyConfigured: Boolean(GEMINI_API_KEY),
      model: GEMINI_MODEL
    });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/analyze') {
    if (!GEMINI_API_KEY) {
      sendJson(res, 503, { error: 'GEMINI_API_KEY is niet ingesteld in de Docker container.' });
      return;
    }

    const startedAt = Date.now();
    try {
      const body = await readJsonBody(req);
      const mode = body.mode === 'color' ? 'color' : 'sticker';
      const imageBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64.trim() : '';
      const mimeType = typeof body.mimeType === 'string' && body.mimeType.startsWith('image/')
        ? body.mimeType
        : 'image/jpeg';

      if (!imageBase64) {
        sendJson(res, 400, { error: 'Geen afbeelding meegestuurd.' });
        return;
      }

      const sizeKb = Math.round((imageBase64.length * 3) / 4 / 1024);
      console.log(`[analyze] start mode=${mode} model=${GEMINI_MODEL} image=${sizeKb}KB`);

      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
      const apiRes = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildGeminiPayload(mode, imageBase64, mimeType)),
        signal: AbortSignal.timeout(40000)
      });

      const apiJson = await apiRes.json().catch(() => ({}));
      const elapsedMs = Date.now() - startedAt;
      if (!apiRes.ok) {
        console.error(`[analyze] error status=${apiRes.status} elapsed=${elapsedMs}ms msg=${apiJson?.error?.message || 'unknown'}`);
        sendJson(res, apiRes.status, {
          error: apiJson?.error?.message || `Gemini API-fout (${apiRes.status})`
        });
        return;
      }

      const text = extractJsonText(apiJson);
      if (!text) {
        console.error(`[analyze] empty response elapsed=${elapsedMs}ms`);
        sendJson(res, 502, { error: 'Leeg antwoord ontvangen van Gemini API.' });
        return;
      }

      const parsed = JSON.parse(text);
      console.log(`[analyze] ok mode=${mode} elapsed=${elapsedMs}ms`);
      sendJson(res, 200, parsed);
    } catch (err) {
      const elapsedMs = Date.now() - startedAt;
      const isTimeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      console.error(`[analyze] exception elapsed=${elapsedMs}ms timeout=${isTimeout} msg=${err.message}`);
      sendJson(res, isTimeout ? 504 : (err.status || 500), {
        error: isTimeout ? 'Time-out bij Gemini API (40s).' : (err.message || 'Interne serverfout.')
      });
    }
    return;
  }

  if (req.method === 'GET' && (urlPath === '/' || urlPath === '/index.html')) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(indexHtml);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Filament Voorraad draait op http://0.0.0.0:${PORT} (server API key: ${GEMINI_API_KEY ? 'actief' : 'niet ingesteld'})`);
});
