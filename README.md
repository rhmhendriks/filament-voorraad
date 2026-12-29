# 3D Filament Voorraad

Een lichte, Nederlandstalige web-app om je 3D-printer filamentvoorraad bij te houden, stickers automatisch uit te lezen met Gemini AI (`gemini-3-flash-preview`) en te exporteren naar Nederlands Excel-formaat (`.csv`).

## Live app (GitHub Pages)

**[https://rhmhendriks.github.io/filament-voorraad/](https://rhmhendriks.github.io/filament-voorraad/)**

## Functies

- **Voorraadoverzicht** met statistieken (totaal rollen, totaal gewicht, merken, materialen), optionele **opslaglocatie** en `+/-` knoppen.
- **Lokale opslag** in je browser via `localStorage` (`filamentInventory`) — en in Docker **gedeelde opslag** op `/data/inventory.json` zodat web-app en AI's (via MCP) dezelfde voorraad gebruiken.
- **MCP-server (ingebouwd in Docker)** op `/mcp` waarmee Antigravity, Claude, Cursor en andere AI-assistenten je voorraad kunnen lezen, filamenten kunnen toevoegen, aantallen kunnen bijwerken en opslaglocaties kunnen aanpassen.
- **Excel-export (`.csv`)** met UTF-8 BOM, puntkomma (`;`) als scheidingsteken en komma (`,`) voor decimalen.
- **Live camera-scanner** met automatische fallback naar de galerij.
- **Gemini AI-stickeranalyse** (`gemini-3-flash-preview` met gestructureerde JSON-output) voor merk, materiaal, kleur, kleurcode (HEX), diameter, gewicht, print-/bedtemperatuur en opmerking/artikelnummer.
- **Twijfel-detectie**: onzekere velden worden geel gemarkeerd in de controle-modal, met een extra knop om bij kleurtwijfel een foto van het filament zelf te maken.
- **Handmatig toevoegen** via de knop `+ Handmatig toevoegen`.

## Gemini API-sleutel instellen (GitHub Pages)

Er staan **geen** API-sleutels in deze repository. Voor de AI-stickerscanner op GitHub Pages gebruik je eenmalig je eigen gratis sleutel:

1. Ga naar [Google AI Studio](https://aistudio.google.com/apikey) en maak gratis een API-sleutel aan.
2. Open de app en klik rechtsboven op het **instellingen-icoontje** (tandwiel).
3. Plak je API-sleutel en klik op **Opslaan**.

De sleutel wordt uitsluitend lokaal in jouw browser (`localStorage` als `geminiApiKey`) bewaard.

## Tip: gebruiken als app op je telefoon

- **Android (Chrome):** tik op het menu (`⋮`) → **Toevoegen aan startscherm**.
- **iOS (Safari):** tik op het deel-icoon → **Zet op beginscherm**.

---

## Draaien in Docker op je UGREEN NAS

Deze repository bouwt automatisch een lichte multi-arch Docker-container (`linux/amd64` en `linux/arm64` op basis van `node:22-alpine`, zonder externe dependencies) en publiceert deze naar **GitHub Container Registry (GHCR)**:

```text
ghcr.io/rhmhendriks/filament-voorraad:latest
```

### Voordeel van de Docker-versie
De container bevat een kleine ingebouwde server-side proxy (`server.js`). Daardoor staat je `GEMINI_API_KEY` veilig als **environment variable** op je NAS en komt deze **nooit** in de browser of in GitHub terecht. Je hoeft op je apparaten dus geen API-sleutel meer in te vullen in het tandwiel-menu.

### Installeren via de Docker-app op je UGREEN NAS

#### Optie A: Via Image (GUI)
1. Open de **Docker-app** op je UGREEN NAS.
2. Ga naar **Image** → **Downloaden** / **Toevoegen via URL**.
3. Gebruik als image: `ghcr.io/rhmhendriks/filament-voorraad:latest`.
   *(Tip: zorg dat het package op GitHub onder **Packages** op **Public** staat als je NAS zonder login wilt pullen.)*
4. Maak een container aan met:
   - **Poort:** Host `8080` → Container `8080` (TCP)
   - **Omgevingsvariabelen (Environment variables):**
     - `GEMINI_API_KEY` = `<jouw-eigen-gemini-api-sleutel>`
     - `GEMINI_MODEL` = `gemini-3-flash-preview` *(optioneel, dit is al de standaard)*
   - **Opnieuw opstarten:** `unless-stopped` (altijd herstarten)
5. Open in je browser: `http://<IP-van-je-NAS>:8080`.

#### Optie B: Via Project / Docker Compose
Plak de inhoud van [`docker-compose.yml`](docker-compose.yml) in een nieuw project in de UGREEN Docker-app en vervang `JOUW_GEMINI_API_KEY_HIER` door je eigen sleutel.

> **Let op over de live camera op je telefoon:** moderne browsers staan live cameragebruik (`getUserMedia`) alleen toe via `https://` of `localhost`. Via `http://<NAS-IP>:64111` schakelt de app automatisch over naar de knop **Kies uit galerij / toestelcamera**. Wil je ook op je NAS de live preview gebruiken, zet de container dan achter HTTPS (bijv. via de ingebouwde reverse proxy op je NAS).

---

## MCP-koppeling (voor Antigravity en andere AI's)

De Docker-container bevat een ingebouwde **MCP-server** (Streamable HTTP JSON-RPC 2.0, zonder extra dependencies) op:

```text
http://<IP-van-je-NAS>:64111/mcp
```

### Beschikbare MCP-tools
- `get_inventory` — lees voorraad + statistieken (optioneel filteren op `merk`, `materiaal`, `kleur` of `opslaglocatie`).
- `add_filament` — voeg een nieuwe filamentrol toe (inclusief optionele `opslaglocatie` en `opmerking`).
- `update_filament_count` — verhoog/verlaag (`delta`) of zet (`aantal`) het aantal rollen.
- `update_filament` — werk o.a. `opslaglocatie`, `opmerking`, `kleur` of `kleurHex` bij.
- `delete_filament` — verwijder een filamentrol op basis van `id`.

### Beveiliging (optioneel)
Zet in je `docker-compose.yml` de variabele `MCP_API_KEY` om `/mcp` te beveiligen met een Bearer token. Laat je hem weg, dan is `/mcp` open binnen je lokale netwerk.

### Voorbeeld MCP-configuratie
```json
{
  "mcpServers": {
    "filament-voorraad": {
      "url": "http://<IP-van-je-NAS>:64111/mcp",
      "headers": {
        "Authorization": "Bearer JOUW_GEHEIME_MCP_TOKEN"
      }
    }
  }
}
```
*(Gebruik je geen `MCP_API_KEY`, laat dan het `headers`-blok weg.)*
