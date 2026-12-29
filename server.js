'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 8080;
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-3-flash-preview').trim();
const MCP_API_KEY = (process.env.MCP_API_KEY || '').trim();
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'inventory.json');
const MAX_BODY_BYTES = 15 * 1024 * 1024; // 15 MB for phone photos

const INDEX_PATH = path.join(__dirname, 'index.html');
const indexHtml = fs.readFileSync(INDEX_PATH);

const DEFAULT_INVENTORY = [
  {
    id: crypto.randomUUID(),
    merk: 'Creality',
    materiaal: 'EN-PLA',
    kleur: 'Red',
    kleurHex: '#dc2626',
    diameter: '1.75mm',
    gewichtPerRol: 1,
    printTemp: '195-220°C',
    bedTemp: '50-60°C',
    aantal: 1,
    opslaglocatie: '',
    opmerking: 'Code: 5B42612000020A'
  }
];

function normalizeHex(hex) {
  const s = String(hex || '').trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^[0-9a-f]{6}$/i.test(s)) return '#' + s.toLowerCase();
  return '#3b82f6';
}

function normalizeItem(raw) {
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : crypto.randomUUID(),
    merk: String(raw.merk ?? '').trim(),
    materiaal: String(raw.materiaal ?? 'PLA').trim(),
    kleur: String(raw.kleur ?? '').trim(),
    kleurHex: normalizeHex(raw.kleurHex),
    diameter: String(raw.diameter ?? '1.75mm').trim() || '1.75mm',
    gewichtPerRol: Number(raw.gewichtPerRol ?? raw.gewicht ?? 1) || 1,
    printTemp: String(raw.printTemp ?? '').trim(),
    bedTemp: String(raw.bedTemp ?? '').trim(),
    aantal: Math.max(0, Number.isFinite(Number(raw.aantal)) ? Math.round(Number(raw.aantal)) : 1),
    opslaglocatie: String(raw.opslaglocatie ?? '').trim(),
    opmerking: String(raw.opmerking ?? '').trim()
  };
}

function ensureDataDir() {
  const dir = path.dirname(DATA_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function loadInventory() {
  try {
    ensureDataDir();
    if (!fs.existsSync(DATA_FILE)) {
      saveInventory(DEFAULT_INVENTORY);
      return DEFAULT_INVENTORY.map((item) => ({ ...item }));
    }
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('Inventory file is not an array');
    const normalized = parsed.map(normalizeItem);
    // Persist ids if any item was missing one
    if (parsed.some((p) => !p.id)) {
      saveInventory(normalized);
    }
    return normalized;
  } catch (err) {
    console.error(`[storage] Kan ${DATA_FILE} niet lezen (${err.message}), gebruik standaardvoorraad.`);
    return DEFAULT_INVENTORY.map((item) => ({ ...item }));
  }
}

function saveInventory(items) {
  ensureDataDir();
  const normalized = items.map(normalizeItem);
  const tmpFile = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(normalized, null, 2), 'utf8');
  fs.renameSync(tmpFile, DATA_FILE);
  return normalized;
}

function computeStats(items) {
  let totaalRollen = 0;
  let totaalGewichtKg = 0;
  const merken = new Set();
  const materialen = new Set();
  const locaties = new Set();

  for (const item of items) {
    const count = Number(item.aantal) || 0;
    const kg = Number(item.gewichtPerRol) || 0;
    totaalRollen += count;
    totaalGewichtKg += count * kg;
    if (item.merk) merken.add(item.merk);
    if (item.materiaal) materialen.add(item.materiaal);
    if (item.opslaglocatie) locaties.add(item.opslaglocatie);
  }

  return {
    totaalRollen,
    totaalGewichtKg: Number(totaalGewichtKg.toFixed(2)),
    aantalMerken: merken.size,
    merken: [...merken],
    materialen: [...materialen],
    opslaglocaties: [...locaties]
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...extraHeaders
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
        reject(Object.assign(new Error('Payload is te groot (max 15 MB).'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('Ongeldige JSON-invoer.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// ---------- Gemini AI helpers ----------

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

// ---------- MCP Server (Streamable HTTP, JSON-RPC 2.0) ----------

const MCP_TOOLS = [
  {
    name: 'get_inventory',
    description: 'Lees de huidige 3D-filamentvoorraad en statistieken. Optioneel filterbaar op merk, materiaal, kleur of opslaglocatie.',
    inputSchema: {
      type: 'object',
      properties: {
        merk: { type: 'string', description: 'Filter op merk (hoofdletterongevoelig, deelmatch).' },
        materiaal: { type: 'string', description: 'Filter op materiaal (bijv. PLA, PETG, ABS).' },
        kleur: { type: 'string', description: 'Filter op kleur.' },
        opslaglocatie: { type: 'string', description: 'Filter op opslaglocatie.' }
      }
    }
  },
  {
    name: 'add_filament',
    description: 'Voeg een nieuwe filamentrol toe aan de voorraad.',
    inputSchema: {
      type: 'object',
      properties: {
        merk: { type: 'string', description: 'Merk van het filament, bijv. Creality, Bambu Lab, eSUN.' },
        materiaal: { type: 'string', description: 'Materiaal, bijv. PLA, PETG, ABS, TPU.' },
        kleur: { type: 'string', description: 'Kleurnaam, bijv. Zwart, Rood.' },
        kleurHex: { type: 'string', description: 'Optionele HEX-kleurcode, bijv. #dc2626.' },
        diameter: { type: 'string', description: 'Diameter, standaard 1.75mm.' },
        gewichtPerRol: { type: 'number', description: 'Gewicht per rol in kg, standaard 1.' },
        printTemp: { type: 'string', description: 'Printtemperatuur, bijv. 195-220°C.' },
        bedTemp: { type: 'string', description: 'Bedtemperatuur, bijv. 50-60°C.' },
        aantal: { type: 'integer', description: 'Aantal rollen, standaard 1.' },
        opslaglocatie: { type: 'string', description: 'Optionele opslaglocatie, bijv. Kast A plank 2 of Drybox 1.' },
        opmerking: { type: 'string', description: 'Optionele opmerking of artikelnummer.' }
      },
      required: ['merk', 'materiaal', 'kleur']
    }
  },
  {
    name: 'update_filament_count',
    description: 'Pas het aantal rollen van een bestaand filament aan met delta (+/-) of een exact aantal.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'ID van het filament uit get_inventory.' },
        delta: { type: 'integer', description: 'Verandering in aantal, bijv. -1 of +2.' },
        aantal: { type: 'integer', description: 'Nieuw exact aantal rollen (als alternatief voor delta).' }
      },
      required: ['id']
    }
  },
  {
    name: 'update_filament',
    description: 'Werk opslaglocatie, opmerking of andere velden van een bestaand filament bij.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'ID van het filament uit get_inventory.' },
        opslaglocatie: { type: 'string', description: 'Nieuwe opslaglocatie.' },
        opmerking: { type: 'string', description: 'Nieuwe opmerking.' },
        kleur: { type: 'string', description: 'Nieuwe kleurnaam.' },
        kleurHex: { type: 'string', description: 'Nieuwe HEX-kleurcode.' },
        aantal: { type: 'integer', description: 'Nieuw aantal rollen.' }
      },
      required: ['id']
    }
  },
  {
    name: 'delete_filament',
    description: 'Verwijder een filament uit de voorraad op basis van het ID.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'ID van het filament uit get_inventory.' }
      },
      required: ['id']
    }
  }
];

function checkMcpAuth(req) {
  if (!MCP_API_KEY) return true;
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const headerKey = String(req.headers['x-api-key'] || '').trim();
  const provided = bearer || headerKey;
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(MCP_API_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function mcpTextResult(data, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    isError
  };
}

function executeMcpTool(name, args = {}) {
  const items = loadInventory();

  if (name === 'get_inventory') {
    const match = (field, filter) => {
      if (!filter) return true;
      return String(field || '').toLowerCase().includes(String(filter).toLowerCase());
    };
    const filtered = items.filter((item) =>
      match(item.merk, args.merk) &&
      match(item.materiaal, args.materiaal) &&
      match(item.kleur, args.kleur) &&
      match(item.opslaglocatie, args.opslaglocatie)
    );
    return mcpTextResult({
      stats: computeStats(filtered),
      items: filtered
    });
  }

  if (name === 'add_filament') {
    if (!args.merk || !args.materiaal || !args.kleur) {
      return mcpTextResult({ error: 'merk, materiaal en kleur zijn verplicht.' }, true);
    }
    const newItem = normalizeItem({
      ...args,
      id: crypto.randomUUID(),
      aantal: args.aantal ?? 1
    });
    const updated = saveInventory([newItem, ...items]);
    return mcpTextResult({
      message: 'Filament toegevoegd aan voorraad.',
      item: updated[0],
      stats: computeStats(updated)
    });
  }

  if (name === 'update_filament_count') {
    const idx = items.findIndex((i) => i.id === args.id);
    if (idx === -1) {
      return mcpTextResult({ error: `Filament met id '${args.id}' niet gevonden.` }, true);
    }
    const current = Number(items[idx].aantal) || 0;
    const next = typeof args.aantal === 'number'
      ? Math.max(0, Math.round(args.aantal))
      : Math.max(0, current + Math.round(Number(args.delta) || 0));
    items[idx] = { ...items[idx], aantal: next };
    const updated = saveInventory(items);
    return mcpTextResult({
      message: 'Aantal bijgewerkt.',
      item: updated[idx]
    });
  }

  if (name === 'update_filament') {
    const idx = items.findIndex((i) => i.id === args.id);
    if (idx === -1) {
      return mcpTextResult({ error: `Filament met id '${args.id}' niet gevonden.` }, true);
    }
    const merged = { ...items[idx] };
    for (const key of ['opslaglocatie', 'opmerking', 'kleur', 'kleurHex', 'aantal']) {
      if (args[key] !== undefined) merged[key] = args[key];
    }
    items[idx] = normalizeItem(merged);
    const updated = saveInventory(items);
    return mcpTextResult({
      message: 'Filament bijgewerkt.',
      item: updated[idx]
    });
  }

  if (name === 'delete_filament') {
    const idx = items.findIndex((i) => i.id === args.id);
    if (idx === -1) {
      return mcpTextResult({ error: `Filament met id '${args.id}' niet gevonden.` }, true);
    }
    const [removed] = items.splice(idx, 1);
    saveInventory(items);
    return mcpTextResult({
      message: 'Filament verwijderd.',
      removed
    });
  }

  return mcpTextResult({ error: `Onbekende tool: ${name}` }, true);
}

function handleMcpMessage(msg) {
  const { jsonrpc, id, method, params } = msg || {};
  if (jsonrpc !== '2.0' || typeof method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code: -32600, message: 'Invalid Request' }
    };
  }

  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return null; // Notification: no response body
  }

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: {
          name: 'filament-voorraad',
          version: '1.0.0'
        }
      }
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: MCP_TOOLS }
    };
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const toolArgs = params?.arguments || {};
    console.log(`[mcp] tool=${toolName}`);
    const result = executeMcpTool(toolName, toolArgs);
    return { jsonrpc: '2.0', id, result };
  }

  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code: -32601, message: `Method not found: ${method}` }
  };
}

// ---------- HTTP Server ----------

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  // CORS preflight for MCP clients
  if (req.method === 'OPTIONS' && urlPath === '/mcp') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, Mcp-Session-Id'
    });
    res.end();
    return;
  }

  if (req.method === 'GET' && urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/config') {
    sendJson(res, 200, {
      serverKeyConfigured: Boolean(GEMINI_API_KEY),
      model: GEMINI_MODEL,
      persistenceEnabled: true,
      mcpEnabled: true,
      mcpAuthRequired: Boolean(MCP_API_KEY)
    });
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/inventory') {
    sendJson(res, 200, loadInventory());
    return;
  }

  if (req.method === 'PUT' && urlPath === '/api/inventory') {
    try {
      const body = await readJsonBody(req);
      if (!Array.isArray(body)) {
        sendJson(res, 400, { error: 'Verwacht een JSON-array met filamenten.' });
        return;
      }
      const saved = saveInventory(body);
      sendJson(res, 200, saved);
    } catch (err) {
      sendJson(res, err.status || 500, { error: err.message || 'Kon voorraad niet opslaan.' });
    }
    return;
  }

  if (urlPath === '/mcp') {
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, Mcp-Session-Id'
    };

    if (!checkMcpAuth(req)) {
      sendJson(res, 401, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized: geldige MCP_API_KEY vereist (Authorization: Bearer ...).' }
      }, corsHeaders);
      return;
    }

    if (req.method === 'DELETE') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (req.method === 'GET') {
      sendJson(res, 405, { error: 'Gebruik POST /mcp voor Streamable HTTP MCP requests.' }, corsHeaders);
      return;
    }

    if (req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        if (Array.isArray(body)) {
          const responses = body.map(handleMcpMessage).filter(Boolean);
          if (responses.length === 0) {
            res.writeHead(202, corsHeaders);
            res.end();
            return;
          }
          sendJson(res, 200, responses, corsHeaders);
          return;
        }
        const response = handleMcpMessage(body);
        if (response === null) {
          res.writeHead(202, corsHeaders);
          res.end();
          return;
        }
        sendJson(res, 200, response, corsHeaders);
      } catch (err) {
        sendJson(res, err.status || 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: err.message || 'Parse error' }
        }, corsHeaders);
      }
      return;
    }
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
  console.log(`Filament Voorraad draait op http://0.0.0.0:${PORT}`);
  console.log(`- Gemini server key: ${GEMINI_API_KEY ? 'actief' : 'niet ingesteld'}`);
  console.log(`- Opslagbestand: ${DATA_FILE}`);
  console.log(`- MCP endpoint: /mcp (auth: ${MCP_API_KEY ? 'Bearer token vereist' : 'open op LAN'})`);
});
