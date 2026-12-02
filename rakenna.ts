/**
 * Rakentaa salasanalla suojatun ennustesivun GitHub Pagesia varten.
 *
 *   SIVUN_SALASANA=... node rakenna.ts      (Node 24+, ajetaan GitHub Actionsissa tunnin välein)
 *
 * 1. Laskee ennusteen (palvelin.ts: hinnat, sää, ydinvoiman käyttökeskeytykset, malli).
 * 2. Salaa ennustedatan: PBKDF2-SHA256 (600 000 kierrosta) → AES-256-GCM.
 *    Julkiseen sivuun päätyy vain salattu data; ilman salasanaa siitä ei näe mitään.
 * 3. Kirjoittaa sivusto/index.html: kirjautumisnäkymä + asiakas.js + salattu data.
 *    Selain purkaa datan salasanalla ja piirtää saman näkymän kuin nettiversio.
 */
import { type ArchiveEntry, computeForecast, type WeatherCache } from "./palvelin.ts";
import { mkdir, readFile, writeFile } from "node:fs/promises";

const ITERATIONS = 600_000;

const password = process.env.SIVUN_SALASANA ?? "";
if (password.length < 8) {
  console.error("SIVUN_SALASANA puuttuu tai on alle 8 merkkiä. Lisää se: Settings → Secrets and variables → Actions.");
  process.exit(1);
}

const b64 = (b: ArrayBuffer | Uint8Array) => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString("base64");

async function encrypt(plain: string) {
  // Suola on pysyvä (repositorion nimi), jotta "muista tällä laitteella" toimii päivitysten yli.
  const salt = new TextEncoder().encode(`porssisahko-ennuste/${process.env.GITHUB_REPOSITORY ?? "paikallinen"}/v1`);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: ITERATIONS },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plain));
  return { v: 1, iter: ITERATIONS, salt: b64(salt), iv: b64(iv), data: b64(data) };
}

/** Hakee edellisen julkaistun sivun ja purkaa siitä ennustearkiston (tallennetut ennusteet). */
async function loadArchive(): Promise<ArchiveEntry[]> {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) return [];
  const [owner, name] = repo.split("/");
  const url = name.toLowerCase() === `${owner.toLowerCase()}.github.io`
    ? `https://${owner.toLowerCase()}.github.io/`
    : `https://${owner.toLowerCase()}.github.io/${name}/`;
  try {
    const res = await fetch(`${url}?t=${Date.now()}`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const m = html.match(/<script id="salattu" type="application\/json">([\s\S]*?)<\/script>/);
    if (!m) throw new Error("salattua dataa ei löytynyt");
    const prev = JSON.parse(m[1]);
    const fromB64 = (x: string) => Uint8Array.from(Buffer.from(x, "base64"));
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: fromB64(prev.salt), iterations: prev.iter },
      base, { name: "AES-GCM", length: 256 }, false, ["decrypt"],
    );
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(prev.iv) }, key, fromB64(prev.data));
    const archive = JSON.parse(new TextDecoder().decode(plain)).archive ?? [];
    console.log(`Edellinen sivu luettu: ${archive.length} tallennettua ennustetta.`);
    return archive;
  } catch (err) {
    console.warn(`  ! Ennustearkistoa ei saatu edelliseltä sivulta (${(err as Error).message}) – aloitetaan tyhjästä.`);
    return [];
  }
}

const archive = await loadArchive();

// Säähistorian välimuisti (GitHub Actions -välimuisti, ei julkinen): nopeuttaa ajoa ja vähentää kyselyitä
const CACHE_FILE = new URL("./valimuisti/saa.json", import.meta.url);
let weatherCache: WeatherCache = {};
try {
  weatherCache = JSON.parse(await readFile(CACHE_FILE, "utf8"));
  console.log(`Säähistorian välimuisti: ${Object.keys(weatherCache).length} tuntia.`);
} catch {
  console.log("Säähistorian välimuistia ei ole – haetaan koko historia.");
}

console.log("Lasketaan ennustetta…");
const f = await computeForecast(archive, weatherCache);
await mkdir(new URL("./valimuisti/", import.meta.url), { recursive: true });
await writeFile(CACHE_FILE, JSON.stringify(weatherCache));
for (const w of f.warnings) console.warn("  ! " + w);
console.log(`Ennuste valmis: ${f.rows.length} tuntia, ydinvoimaa ${Math.round(f.nucNow)} MW.`);

const payload = await encrypt(JSON.stringify(f));
const client = await readFile(new URL("./asiakas.js", import.meta.url), "utf8");

const html = `<!DOCTYPE html><html lang="fi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>Pörssisähkön hintaennuste</title>
<style>
:root{--fg:#1d1d1f;--mut:#6e6e73;--bg:#fff;--card:#f5f5f7;--line:#d2d2d7;--k:#1f6feb}
@media(prefers-color-scheme:dark){:root{--fg:#f5f5f7;--mut:#a1a1a6;--bg:#151516;--card:#222224;--line:#38383b}}
body{font-family:system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg);margin:0;min-height:100vh;display:grid;place-items:center}
form{box-sizing:border-box;background:var(--card);padding:28px;border-radius:14px;width:min(360px,92vw)}
h1{font-size:20px;margin:0 0 4px}p{color:var(--mut);font-size:14px;margin:0 0 18px}
input[type=password]{width:100%;box-sizing:border-box;padding:11px 12px;font-size:16px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg)}
label{display:flex;gap:8px;align-items:center;font-size:14px;margin:12px 0 16px;color:var(--mut)}
button{width:100%;padding:11px;font-size:16px;border:0;border-radius:8px;background:var(--k);color:#fff;cursor:pointer}
button:disabled{opacity:.6}#virhe{color:#d70015;font-size:14px;min-height:20px;margin:10px 0 0}
</style></head><body>
<form id="kirjaudu" hidden>
<h1>Pörssisähkön hintaennuste</h1><p>Syötä salasana nähdäksesi ennusteen.</p>
<input type="password" id="salasana" autocomplete="current-password" placeholder="Salasana" required autofocus>
<label><input type="checkbox" id="muista" checked> Muista tällä laitteella</label>
<button id="nappi">Avaa</button><div id="virhe"></div>
</form>
<noscript>Sivu vaatii JavaScriptin.</noscript>
<script id="salattu" type="application/json">${JSON.stringify(payload)}</script>
<script>${client.replace(/<\/script/gi, "<\\/script")}</script>
</body></html>`;

await mkdir(new URL("./sivusto/", import.meta.url), { recursive: true });
await writeFile(new URL("./sivusto/index.html", import.meta.url), html);
await writeFile(new URL("./sivusto/.nojekyll", import.meta.url), "");
console.log(`sivusto/index.html kirjoitettu (${Math.round(html.length / 1024)} kt).`);
