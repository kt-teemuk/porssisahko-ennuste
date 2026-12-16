/**
 * Selaimessa ajettava osa: purkaa salatun ennusteen salasanalla ja piirtää näkymän.
 * Käännetään GitHub Actionsissa:  npx esbuild asiakas.ts --bundle --minify --format=iife --outfile=asiakas.js
 */
import { type Forecast, renderPage } from "./palvelin.ts";

type Payload = { v: number; iter: number; salt: string; iv: string; data: string };
const STORE = "pse-avain";

const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)));

const payload: Payload = JSON.parse(document.getElementById("salattu")!.textContent!);

async function deriveKey(password: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: fromB64(payload.salt), iterations: payload.iter },
    base,
    { name: "AES-GCM", length: 256 },
    true,
    ["decrypt"],
  );
}

async function decrypt(key: CryptoKey): Promise<Forecast> {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(payload.iv) }, key, fromB64(payload.data));
  return JSON.parse(new TextDecoder().decode(plain));
}

/** Tallennettu avain on sidottu suolaan: jos salasana tai repositorio vaihtuu, se ei enää kelpaa. */
function storedKey(): string | null {
  for (const s of [sessionStorage, localStorage]) {
    try {
      const v = JSON.parse(s.getItem(STORE) ?? "null");
      if (v && v.salt === payload.salt) return v.key;
    } catch { /* ei tallennettua avainta */ }
  }
  return null;
}
async function storeKey(key: CryptoKey, remember: boolean) {
  const raw = toB64(await crypto.subtle.exportKey("raw", key));
  const v = JSON.stringify({ salt: payload.salt, key: raw });
  try {
    sessionStorage.setItem(STORE, v);
    if (remember) localStorage.setItem(STORE, v);
  } catch { /* yksityinen selaustila tms. */ }
}
function forgetKey() {
  try { sessionStorage.removeItem(STORE); localStorage.removeItem(STORE); } catch { /* */ }
}

/** Odota, että selain on lukenut koko sivun – muuten document.write lisäisi sisällön vanhan perään. */
const ready = () =>
  new Promise<void>((r) => (document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", () => r(), { once: true }) : r()));

async function show(f: Forecast) {
  await ready();
  const q = new URLSearchParams(location.search);
  const alv = Number((q.get("alv") ?? "25.5").replace(",", "."));
  const vat = Number.isFinite(alv) ? Math.min(50, Math.max(0, alv)) / 100 : 0.255;
  const m = Number((q.get("marginaali") ?? "0").replace(",", ".").trim() || "0");
  const margin = Number.isFinite(m) ? Math.min(100, Math.max(-100, m)) : 0;

  const pv = Number(q.get("paivat") ?? 5);
  const total = q.get("hinta") !== "sahko";
  let html = renderPage(f, vat, margin, true, pv, total);
  const ageH = (Date.now() - f.created) / 3600_000;
  if (ageH > 3) {
    html = html.replace("</h1>", `</h1><p class="warn">Ennuste on ${Math.round(ageH)} tuntia vanha – automaattinen päivitys ei ole ehkä toiminut.</p>`);
  }
  html = html.replace(
    "</body>",
    `<p style="text-align:center;font-size:13px;margin:24px 0"><a href="#" onclick="try{sessionStorage.removeItem('${STORE}');localStorage.removeItem('${STORE}')}catch(e){};location.reload();return false">Kirjaudu ulos</a></p></body>`,
  );
  document.open();
  document.write(html);
  document.close();
}

async function main() {
  const saved = storedKey();
  if (saved) {
    try {
      const key = await crypto.subtle.importKey("raw", fromB64(saved), "AES-GCM", true, ["decrypt"]);
      await show(await decrypt(key));
      return;
    } catch {
      forgetKey();
    }
  }
  const form = document.getElementById("kirjaudu") as HTMLFormElement;
  const input = document.getElementById("salasana") as HTMLInputElement;
  const btn = document.getElementById("nappi") as HTMLButtonElement;
  const err = document.getElementById("virhe")!;
  form.hidden = false;
  input.focus();
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    btn.disabled = true;
    btn.textContent = "Avataan…";
    err.textContent = "";
    try {
      const key = await deriveKey(input.value);
      const f = await decrypt(key);
      await storeKey(key, (document.getElementById("muista") as HTMLInputElement).checked);
      await show(f);
    } catch {
      err.textContent = "Väärä salasana.";
      btn.disabled = false;
      btn.textContent = "Avaa";
      input.select();
    }
  });
}

main();
