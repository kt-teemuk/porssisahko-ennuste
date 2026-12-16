/**
 * Pörssisähkön hintaennuste – NETTIVERSIO (salasanasuojattu)
 *
 * Toimii Deno Deployssa (ilmainen): https://console.deno.com → New Playground → liitä tämä
 * tiedosto → aseta ympäristömuuttuja SALASANA → Deploy. Tarkemmat ohjeet: NETTIVERSIO-OHJE.txt
 *
 * Ympäristömuuttujat:
 *   SALASANA   (pakollinen) sivun salasana
 *   KAYTTAJA   (valinnainen) käyttäjätunnus, oletus "sahko"
 *
 * Sivu kysyy tunnuksen ja salasanan selaimen omalla kirjautumisikkunalla (HTTP Basic Auth,
 * aina HTTPS-yhteyden yli). Ennuste lasketaan palvelimella ja pidetään välimuistissa tunnin.
 * Osoitteet:  /              ennustesivu
 *             /?alv=0        verottomat hinnat
 *             /?marginaali=0.49  oman sähkösopimuksen marginaali (c/kWh) lisätään kaikkiin hintoihin
 *             /api/ennuste   samat tiedot JSON-muodossa
 *
 * Tietolähteet ja malli ovat samat kuin ennuste.ts-ohjelmassa:
 *   hinnat sahkotin.fi (+ api.porssisahko.net), ydinvoiman käyttökeskeytykset Nord Pool REMIT UMM,
 *   sää Open-Meteo. Malli: jäännöskuorma = kulutus − tuuli − aurinko − ydin − vesi → ridge-regressio.
 */

// ================================================================== ASETUKSET

const FORECAST_DAYS = 7; // lasketaan aina 7 päivää; sivulla voi valita näytetäänkö 4 vai 7
export const SHOW_DAYS_OPTIONS = [5, 7];
/** Päivät, joita alkaen ennuste on vain suuntaa antava (0 = tänään). */
const INDICATIVE_FROM_DAY = 5;
const HISTORY_DAYS = 400;
const HALF_LIFE_DAYS = 30;
const RIDGE_LAMBDA = 2.0;
const CACHE_MINUTES = 60;
const TZ = "Europe/Helsinki";

/** Asennettu tuulivoima (MW), Suomen uusiutuvat ry. Lisää rivejä uusien tilastojen myötä. */
export const WIND_CAPACITY_MW: [string, number][] = [
  ["2025-01-01", 8400],
  ["2026-01-01", 9433],
  ["2026-07-01", 9535],
];
/** Asennettu aurinkovoima (MW): teollinen + pientuotanto (arvio). */
export const SOLAR_CAPACITY_MW: [string, number][] = [
  ["2025-01-01", 1250],
  ["2026-01-01", 1550],
  ["2026-07-01", 2050],
];
/** Vesivoiman tyypillinen keskiteho kuukausittain (GW). */
const HYDRO_GW_BY_MONTH = [1.6, 1.5, 1.4, 1.6, 2.6, 2.0, 1.6, 1.4, 1.4, 1.6, 1.6, 1.6];
/** Vesivoiman asennettu teho (MW). */
export const HYDRO_CAPACITY_MW = 3200;

/**
 * Sähkönsiirto ja sähkövero kokonaishintaa varten (c/kWh, sis. ALV 25,5 %).
 * Päivitä, kun verkkoyhtiön hinnasto tai sähkövero muuttuu.
 *  - Siirto: Caruna Espoo Oy, Yösiirto (Espoo, Kauniainen, Kirkkonummi; sama hinta 2026 ja 1.1.2027 alkaen):
 *    päivä klo 7–22, yö klo 22–7
 *  - Sähkövero: veroluokka I 1.4.2026 alkaen, sis. huoltovarmuusmaksun (2,325 c/kWh + ALV)
 */
export const FEES = {
  name: "Caruna Espoo Yösiirto",
  transferDay: 2.64,
  transferNight: 1.15,
  tax: 2.917875,
  nightFrom: 22, // klo 22–7 yöhinta
  nightTo: 7,
  vatIncluded: 0.255,
};
/** Onko tunti yösiirron aikaa (paikallista aikaa). */
export const isNightHour = (t: number) => { const h = local(t).h; return h >= FEES.nightFrom || h < FEES.nightTo; };
/** Siirto + vero tunnille t (c/kWh, sis. ALV). */
export const feesAt = (t: number) => (isNightHour(t) ? FEES.transferNight : FEES.transferDay) + FEES.tax;
/**
 * Siirto + vero muunnettuna samaan yksikköön kuin pörssihinta (€/MWh ilman ALV:tä), jotta ne voidaan
 * lisätä hintaan ennen kuin näkymä lisää valitun ALV:n. ALV 25,5 % → näkyy sis. ALV, ALV 0 → ilman.
 */
export const feesEurMwh = (t: number) => (feesAt(t) / (1 + FEES.vatIncluded)) * 10;
/** Ydinvoimayksiköt ja nettotehot (MW). */
const NUCLEAR_UNITS: Record<string, number> = {
  "Olkiluoto 1": 890,
  "Olkiluoto 2": 890,
  "Olkiluoto 3": 1600,
  "Loviisa 1": 514,
  "Loviisa 2": 514,
};

const WIND_SITES: [number, number][] = [
  [64.68, 24.48], [64.26, 23.95], [65.66, 25.06], [65.32, 25.37],
  [64.14, 25.37], [62.27, 21.38], [62.47, 21.33], [61.48, 21.8],
];
const TEMP_SITES: [number, number][] = [[60.17, 24.94], [61.5, 23.76], [62.89, 27.68], [65.01, 25.47]];

// ================================================================== APUFUNKTIOT

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const floorHour = (t: number) => Math.floor(t / HOUR) * HOUR;

const helFmt = new Intl.DateTimeFormat("fi-FI", {
  timeZone: TZ, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", weekday: "short", hourCycle: "h23",
});
type LocalParts = { y: number; m: number; d: number; h: number; wd: string; dayKey: string };
const localCache = new Map<number, LocalParts>();
export function local(t: number): LocalParts {
  let p = localCache.get(t);
  if (p) return p;
  const q = Object.fromEntries(helFmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const y = Number(q.year), m = Number(q.month), d = Number(q.day);
  p = { y, m, d, h: Number(q.hour), wd: q.weekday, dayKey: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` };
  if (localCache.size > 50_000) localCache.clear();
  localCache.set(t, p);
  return p;
}

function easter(y: number): Date {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  return new Date(Date.UTC(y, Math.floor((h + l - 7 * m + 114) / 31) - 1, ((h + l - 7 * m + 114) % 31) + 1));
}
const holidayCache = new Map<number, Set<string>>();
function holidays(y: number): Set<string> {
  let s = holidayCache.get(y);
  if (s) return s;
  const key = (d: Date) => d.toISOString().slice(0, 10);
  const e = easter(y).getTime();
  s = new Set([
    `${y}-01-01`, `${y}-01-06`, `${y}-05-01`, `${y}-12-06`, `${y}-12-24`, `${y}-12-25`, `${y}-12-26`, `${y}-12-31`,
    key(new Date(e - 2 * DAY)), key(new Date(e + DAY)), key(new Date(e + 39 * DAY)),
  ]);
  for (let d = 19; d <= 25; d++) {
    const dt = new Date(Date.UTC(y, 5, d));
    if (dt.getUTCDay() === 5) { s.add(key(dt)); s.add(key(new Date(dt.getTime() + DAY))); }
  }
  holidayCache.set(y, s);
  return s;
}
const isOffDay = (lp: LocalParts) => lp.wd.startsWith("la") || lp.wd.startsWith("su") || holidays(lp.y).has(lp.dayKey);

export function capacityAt(series: [string, number][], t: number): number {
  const pts = series.map(([d, v]) => [Date.parse(d + "T00:00:00Z"), v] as const);
  if (t <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    if (t <= pts[i][0]) {
      const [a, va] = pts[i - 1], [b, vb] = pts[i];
      return va + ((vb - va) * (t - a)) / (b - a);
    }
  }
  return pts[pts.length - 1][1];
}

function powerCurve(ws: number): number {
  if (ws < 3 || ws > 25) return 0;
  if (ws >= 12) return 1;
  return (ws ** 3 - 27) / (12 ** 3 - 27);
}

// deno-lint-ignore no-explicit-any
async function getJson(url: string, timeoutMs = 30_000, tries = 3): Promise<any> {
  let lastErr: Error = new Error("tuntematon virhe");
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((r) => setTimeout(r, 4000 * i)); // tauko ennen uutta yritystä
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "porssisahko-ennuste/2.1", Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return await res.json();
      lastErr = new Error(`${res.status} ${res.statusText} – ${new URL(url).host}`);
      if (res.status < 500 && res.status !== 429) break; // pysyvä virhe: ei kannata yrittää uudelleen
    } catch (err) {
      lastErr = err as Error;
    }
  }
  throw lastErr;
}
const isoDate = (t: number) => new Date(t).toISOString().slice(0, 10);

// ================================================================== DATAN HAKU

async function fetchPrices(from: number, to: number, warn: string[]): Promise<Map<number, number>> {
  const buckets = new Map<number, number[]>();
  const push = (m: Map<number, number[]>, t: number, v: number) => {
    if (!Number.isFinite(t) || !Number.isFinite(v)) return;
    const h = floorHour(t);
    (m.get(h) ?? m.set(h, []).get(h)!).push(v);
  };
  let ok = false;
  const chunks: Promise<void>[] = [];
  for (let s = from; s < to; s += 30 * DAY) {
    const e = Math.min(to, s + 30 * DAY);
    chunks.push(
      getJson(`https://sahkotin.fi/prices?start=${new Date(s).toISOString()}&end=${new Date(e).toISOString()}`)
        .then((j) => { for (const p of j.prices ?? []) push(buckets, Date.parse(p.date), Number(p.value)); ok = true; })
        .catch((err) => { warn.push(`sahkotin.fi: ${(err as Error).message}`); }),
    );
  }
  await Promise.all(chunks);
  try {
    const j = await getJson("https://api.porssisahko.net/v2/latest-prices.json");
    const extra = new Map<number, number[]>();
    for (const p of j.prices ?? []) push(extra, Date.parse(p.startDate), (Number(p.price) / 1.255) * 10);
    for (const [h, vs] of extra) if (!buckets.has(h)) buckets.set(h, vs);
    ok = true;
  } catch (err) {
    // varalähde: näytetään käyttäjälle vain, jos myös päälähde petti
    if (ok) console.warn(`  (porssisahko.net: ${(err as Error).message})`);
    else warn.push(`porssisahko.net: ${(err as Error).message}`);
  }
  if (!ok) throw new Error("Hintoja ei saatu haettua mistään lähteestä.");
  const out = new Map<number, number>();
  for (const [h, vs] of buckets) out.set(h, vs.reduce((a, b) => a + b, 0) / vs.length);
  return out;
}

type Weather = { wind: number; temp: number; solar: number };

// deno-lint-ignore no-explicit-any
function parseOpenMeteo(raw: any, out: Map<number, Weather>, overwrite: boolean) {
  // deno-lint-ignore no-explicit-any
  const arr: any[] = Array.isArray(raw) ? raw : [raw];
  const nW = WIND_SITES.length;
  const times: string[] = arr[0].hourly.time;
  times.forEach((ts, i) => {
    const t = Date.parse(ts + ":00Z");
    if (!overwrite && out.has(t)) return;
    let wp = 0, wn = 0, temp = 0, tn = 0, sol = 0, sn = 0;
    arr.forEach((loc, k) => {
      const hr = loc.hourly;
      if (k < nW) {
        const w = hr.wind_speed_100m[i];
        if (w != null) { wp += powerCurve(w); wn++; }
      } else {
        const tt = hr.temperature_2m[i], s = hr.shortwave_radiation[i];
        if (tt != null) { temp += tt; tn++; }
        if (s != null) { sol += s; sn++; }
      }
    });
    if (wn && tn) out.set(t, { wind: wp / wn, temp: temp / tn, solar: sn ? sol / sn / 1000 : 0 });
  });
}

/** Säähistorian välimuisti: tunti (ms) → [tuulivoimaindeksi, lämpötila, säteily]. Säilytetään ajojen välillä. */
export type WeatherCache = Record<string, [number, number, number]>;

/**
 * Säähistoria (arkistoidut ennusteet) + tuorein sääennuste.
 * Historia haetaan 60 päivän paloissa ja uudelleenyrityksin. Jos välimuisti on annettu, siitä
 * käytetään vanhat tunnit ja Open-Meteosta haetaan vain viimeiset päivät.
 */
async function fetchWeather(from: number, to: number, warn: string[], cache?: WeatherCache): Promise<Map<number, Weather>> {
  const sites = [...WIND_SITES, ...TEMP_SITES];
  const q =
    `latitude=${sites.map((s) => s[0]).join(",")}&longitude=${sites.map((s) => s[1]).join(",")}` +
    "&hourly=wind_speed_100m,temperature_2m,shortwave_radiation&wind_speed_unit=ms&timezone=GMT";
  const out = new Map<number, Weather>();

  // 1) Välimuisti (vain menneet tunnit, ei viimeisiä 3 vrk – arkistoidut ennusteet voivat vielä täydentyä)
  const stableUntil = floorHour(Date.now() - 3 * DAY);
  let cachedUntil = from;
  if (cache) {
    let n = 0;
    for (const [k, v] of Object.entries(cache)) {
      const t = Number(k);
      if (t < from || t >= stableUntil) continue;
      out.set(t, { wind: v[0], temp: v[1], solar: v[2] });
      n++;
    }
    // välimuistia käytetään, jos se kattaa jakson lähes kokonaan
    const expected = (stableUntil - from) / HOUR;
    if (n > expected * 0.97) cachedUntil = stableUntil;
    else out.clear();
  }

  // 2) Puuttuva historia 60 päivän paloissa
  const chunks: [number, number][] = [];
  for (let s = cachedUntil; s < to; s += 60 * DAY) chunks.push([s, Math.min(to, s + 60 * DAY)]);
  const hist = await Promise.allSettled(
    chunks.map(([s, e]) =>
      getJson(`https://historical-forecast-api.open-meteo.com/v1/forecast?${q}&start_date=${isoDate(s)}&end_date=${isoDate(e)}`, 60_000, 3)
    ),
  );
  let failed = 0;
  hist.forEach((h, i) => {
    if (h.status === "fulfilled") parseOpenMeteo(h.value, out, false);
    else { failed++; warn.push(`Säähistoria ${isoDate(chunks[i][0])}–${isoDate(chunks[i][1])}: ${(h.reason as Error).message}`); }
  });

  // 3) Tuorein ennuste korvaa historian tulevilta ja viimeisiltä tunneilta
  try {
    parseOpenMeteo(await getJson(`https://api.open-meteo.com/v1/forecast?${q}&past_days=2&forecast_days=${FORECAST_DAYS + 2}`, 45_000, 3), out, true);
  } catch (err) {
    // Arkistoitujen ennusteiden rajapinta sisältää myös tulevat päivät, joten ennusterajapinnan
    // katkos näytetään käyttäjälle vain, jos säätietoa ei sen takia ole koko ennustejaksolle.
    const futureHours = [...out.keys()].filter((t) => t > Date.now()).length;
    const msg = `Open-Meteo-ennuste: ${(err as Error).message}`;
    if (futureHours >= FORECAST_DAYS * 24 - 12) console.warn(`  (${msg} – käytettiin varalähdettä)`);
    else warn.push(msg);
  }
  // 4) Varalähde: jos historia jäi vajaaksi, haetaan ennusterajapinnasta n. 3 kk menneisyyttä
  if (failed) {
    try {
      parseOpenMeteo(await getJson(`https://api.open-meteo.com/v1/forecast?${q}&past_days=92&forecast_days=1`, 60_000, 2), out, false);
    } catch (err) {
      warn.push(`Säähistorian varalähde: ${(err as Error).message}`);
    }
  }
  const future = [...out.keys()].filter((t) => t > Date.now()).length;
  if (future < 24) throw new Error("Sääennustetta ei saatu.");
  if (out.size < 24 * 45) throw new Error(`Säähistoriaa liian vähän (${Math.round(out.size / 24)} vrk).`);

  // Päivitä välimuisti
  if (cache) {
    for (const k of Object.keys(cache)) if (Number(k) < from) delete cache[k];
    for (const [t, w] of out) {
      if (t < stableUntil) cache[String(t)] = [+w.wind.toFixed(4), +w.temp.toFixed(2), +w.solar.toFixed(4)];
    }
  }
  return out;
}

export type Outage = { unit: string; start: number; end: number; mw: number; planned: boolean; reason: string };

async function fetchNuclear(warn: string[]): Promise<Outage[]> {
  const outages: Outage[] = [];
  const norm = (n: string) => n.replace(/\s*Block\s*/i, " ").replace(/\s+/g, " ").trim();
  try {
    const j = await getJson(
      "https://ummapi.nordpoolgroup.com/messages?limit=5000&areas=10YFI-1--------U&fuelTypes=14&messageTypes=1",
    );
    for (const m of j.items ?? []) {
      if (m.eventStatus === 3 || m.isOutdated) continue;
      for (const u of [...(m.generationUnits ?? []), ...(m.productionUnits ?? [])]) {
        const unit = norm(u.productionUnitName ?? u.name ?? "");
        if (!(unit in NUCLEAR_UNITS)) continue;
        for (const p of u.timePeriods ?? []) {
          outages.push({
            unit,
            start: Date.parse(p.eventStart),
            end: Date.parse(p.eventStop),
            mw: Number(p.unavailableCapacity),
            planned: m.unavailabilityType === 2,
            reason: String(m.unavailabilityReason ?? "").replace(/\s+/g, " ").trim(),
          });
        }
      }
    }
  } catch (err) {
    warn.push(`Nord Pool UMM: ${(err as Error).message} – ydinvoima oletettu täydelle teholle`);
  }
  return outages;
}

function makeNuclearLookup(outages: Outage[], from: number) {
  const byUnit = new Map<string, Outage[]>();
  for (const o of outages) if (o.end > from) (byUnit.get(o.unit) ?? byUnit.set(o.unit, []).get(o.unit)!).push(o);
  return (t: number) => {
    let total = 0;
    for (const [unit, cap] of Object.entries(NUCLEAR_UNITS)) {
      let un = 0;
      for (const o of byUnit.get(unit) ?? []) if (o.start < t + HOUR && o.end > t) un = Math.max(un, o.mw);
      total += cap - Math.min(un, cap);
    }
    return total;
  };
}

// ================================================================== MALLI

export type Supply = { demand: number; wind: number; solar: number; nuclear: number; hydro: number; residual: number };

function supply(t: number, w: Weather, nucMW: number): Supply {
  const lp = local(t);
  const peak = lp.h >= 7 && lp.h <= 20 ? 1 : 0;
  const off = isOffDay(lp) ? 1 : 0;
  const demand = 7.5 + 0.17 * Math.max(0, 15 - w.temp) + 0.8 * peak * (1 - off) - 0.4 * off;
  const wind = (w.wind * capacityAt(WIND_CAPACITY_MW, t)) / 1000;
  const solar = (w.solar * capacityAt(SOLAR_CAPACITY_MW, t)) / 1000;
  const nuclear = nucMW / 1000;
  const hydro = HYDRO_GW_BY_MONTH[lp.m - 1];
  return { demand, wind, solar, nuclear, hydro, residual: demand - wind - solar - nuclear - hydro };
}

function features(t: number, w: Weather, s: Supply): number[] {
  const lp = local(t);
  const off = isOffDay(lp) ? 1 : 0;
  const peak = lp.h >= 7 && lp.h <= 20 ? 1 : 0;
  const hours = new Array(23).fill(0);
  if (lp.h > 0) hours[lp.h - 1] = 1;
  const R = s.residual;
  return [R, ...[-2, 0, 2, 4, 6].map((k) => Math.max(0, R - k)), w.wind, w.temp, off, off * peak, ...hours];
}

const toY = (p: number) => Math.asinh(p / 20);
const fromY = (y: number) => 20 * Math.sinh(y);

type Model = { mean: number[]; sd: number[]; beta: number[] };

function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}

function fit(X: number[][], y: number[], wts: number[]): Model {
  const p = X[0].length;
  const W = wts.reduce((a, b) => a + b, 0);
  const mean = new Array(p).fill(0), sd = new Array(p).fill(0);
  X.forEach((r, i) => r.forEach((v, j) => (mean[j] += (wts[i] * v) / W)));
  X.forEach((r, i) => r.forEach((v, j) => (sd[j] += (wts[i] * (v - mean[j]) ** 2) / W)));
  for (let j = 0; j < p; j++) sd[j] = Math.sqrt(sd[j]) || 1;
  const q = p + 1;
  const A = Array.from({ length: q }, () => new Array(q).fill(0));
  const b = new Array(q).fill(0);
  X.forEach((r, i) => {
    const z = [1, ...r.map((v, j) => (v - mean[j]) / sd[j])];
    for (let a = 0; a < q; a++) {
      b[a] += wts[i] * z[a] * y[i];
      for (let c = a; c < q; c++) A[a][c] += wts[i] * z[a] * z[c];
    }
  });
  for (let a = 0; a < q; a++) {
    for (let c = 0; c < a; c++) A[a][c] = A[c][a];
    if (a > 0) A[a][a] += (RIDGE_LAMBDA * W) / X.length;
  }
  return { mean, sd, beta: solve(A, b) };
}

const predictY = (m: Model, x: number[]) =>
  m.beta[0] + x.reduce((s, v, j) => s + m.beta[j + 1] * ((v - m.mean[j]) / m.sd[j]), 0);

type TrainRow = { t: number; x: number[]; y: number };
function trainOn(rows: TrainRow[], ref: number): Model {
  const tr = rows.filter((r) => r.t <= ref);
  const wts = tr.map((r) => Math.pow(0.5, (ref - r.t) / (HALF_LIFE_DAYS * DAY)));
  return fit(tr.map((r) => r.x), tr.map((r) => r.y), wts);
}

/** Painotettu kvantiili useasta otoksesta: kunkin otoksen kokonaispaino w jaetaan sen havainnoille. */
function weightedQuantile(groups: { xs: number[]; w: number }[], q: number): number {
  const pts: [number, number][] = [];
  for (const g of groups) if (g.w > 0 && g.xs.length) for (const x of g.xs) pts.push([x, g.w / g.xs.length]);
  if (!pts.length) return 0;
  pts.sort((a, b) => a[0] - b[0]);
  const total = pts.reduce((s, p) => s + p[1], 0);
  let acc = 0;
  for (const [x, w] of pts) { acc += w; if (acc / total >= q) return x; }
  return pts[pts.length - 1][0];
}

function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return 0;
  const i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}

// ================================================================== ENNUSTE

export type Row = { t: number; known: boolean; price: number; low: number; high: number; s: Supply | null };
/** Tallennettu ennuste: tuntihinnat (€/MWh, ALV 0) alkaen hetkestä t0. */
export type ArchiveEntry = { issued: number; t0: number; p: (number | null)[]; lo?: (number | null)[]; hi?: (number | null)[] };
/** Vaihteluvälin perusta ja toteutunut osumisprosentti. */
export type BandInfo = { weights: number[]; days: number[]; coverage: number | null; coverageN: number };
/** Päiväkohtainen osuvuus: toteutunut keskihinta ja ennusteet 1–4 päivää etukäteen (null = ei ennustetta). */
export type DayAcc = { day: string; actual: number; fc: (number | null)[] };
export type HorizonAcc = { h: number; days: number; maeDay: number; maeHour: number; hit: number };
export type PastPoint = { t: number; price: number; prev: number | null };
export type Forecast = {
  created: number;
  rows: Row[];
  maeHour: number;
  maeDay: number;
  maeNaive: number;
  nucNow: number;
  nucMax: number;
  outages: Outage[];
  warnings: string[];
  /** Viimeiset 48 h toteutuneet hinnat + päivää aiemmin tehty ennuste. */
  past: PastPoint[];
  /** Mallin takautuva testi (ennustettu kunkin päivän alussa vain silloin saatavilla olleella datalla). */
  backtestDays: DayAcc[];
  backtestAcc: HorizonAcc[];
  /** Oikeasti tallennetut ennusteet ja niiden osuvuus (kertyy käytön myötä). */
  archive: ArchiveEntry[];
  archiveDays: DayAcc[];
  archiveAcc: HorizonAcc[];
  band: BandInfo;
};

const HORIZONS = 6; // ennuste 1–6 päivää etukäteen (7 päivän jakso sisältää myös tämän päivän)
const ARCHIVE_DAYS = 45;
const BAND_FULL_TRUST_DAYS = 14; // näin monen päivän tallennettujen ennusteiden jälkeen vaihteluväli perustuu niihin kokonaan
/** Paikallisten päivämäärien erotus päivinä. */
const dayDiff = (a: number, b: number) => {
  const la = local(a), lb = local(b);
  return Math.round((Date.UTC(la.y, la.m - 1, la.d) - Date.UTC(lb.y, lb.m - 1, lb.d)) / DAY);
};

/** Laskee päivä- ja horisonttikohtaisen osuvuuden. hours: [kohdetunti, horisontti, ennuste, toteutunut]. */
function summarize(hours: [number, number, number, number][], keepDays = 21): { days: DayAcc[]; acc: HorizonAcc[] } {
  const byDay = new Map<string, { a: Map<number, number>; f: number[][] }>();
  const hourErr: number[][] = Array.from({ length: HORIZONS }, () => []);
  for (const [t, h, fc, act] of hours) {
    if (h < 1 || h > HORIZONS) continue;
    const k = local(t).dayKey;
    const d = byDay.get(k) ?? byDay.set(k, { a: new Map(), f: Array.from({ length: HORIZONS }, () => []) }).get(k)!;
    d.a.set(t, act);
    d.f[h - 1].push(fc);
    hourErr[h - 1].push(Math.abs(fc - act));
  }
  const avg = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  const days: DayAcc[] = [];
  for (const [day, d] of [...byDay].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    // vain päivät, joista toteutuneet hinnat ovat koko päivältä (≥ 20 h)
    const full = d.f.map((v) => (v.length >= 20 ? avg(v) : null));
    if (d.a.size < 20) continue;
    days.push({ day, actual: avg([...d.a.values()]), fc: full });
  }
  const acc: HorizonAcc[] = [];
  for (let h = 1; h <= HORIZONS; h++) {
    const errs = days.filter((d) => d.fc[h - 1] != null).map((d) => Math.abs(d.fc[h - 1]! - d.actual));
    acc.push({
      h,
      days: errs.length,
      maeDay: errs.length ? avg(errs) : NaN,
      maeHour: hourErr[h - 1].length ? avg(hourErr[h - 1]) : NaN,
      hit: errs.length ? errs.filter((e) => e <= 10 / 1.255).length / errs.length : NaN, // ±1 c/kWh sis. ALV
    });
  }
  return { days: days.slice(-keepDays), acc };
}

export async function computeForecast(archiveIn: ArchiveEntry[] = [], weatherCache?: WeatherCache): Promise<Forecast> {
  const warn: string[] = [];
  const now = Date.now();
  const startHist = floorHour(now - HISTORY_DAYS * DAY);
  const endFc = floorHour(now + (FORECAST_DAYS + 1) * DAY);

  const [prices, weather, outages] = await Promise.all([
    fetchPrices(startHist, endFc, warn),
    fetchWeather(startHist, endFc, warn, weatherCache),
    fetchNuclear(warn),
  ]);
  const nuclearAt = makeNuclearLookup(outages, startHist);
  const supplyAt = (t: number) => {
    const w = weather.get(t);
    return w ? supply(t, w, nuclearAt(t)) : null;
  };

  const train: TrainRow[] = [];
  for (const [t, p] of prices) {
    const s = supplyAt(t);
    if (s) train.push({ t, x: features(t, weather.get(t)!, s), y: toY(p) });
  }
  train.sort((a, b) => a.t - b.t);
  if (train.length < 24 * 30) throw new Error(`Liian vähän opetusdataa (${train.length} tuntia).`);
  const lastKnown = Math.max(...prices.keys());

  // ---- Takautuva testi: ennuste tehdään jokaisen päivän alussa (klo 00) viimeisen 35 päivän ajalta
  //      ja sitä verrataan seuraavien 1–4 päivän toteutuneisiin hintoihin.
  const resByHorizon: number[][] = Array.from({ length: HORIZONS + 1 }, () => []);
  const btHours: [number, number, number, number][] = [];
  const btPrev = new Map<number, number>(); // päivää aiemmin tehty ennuste tunneittain
  let aeN = 0, nN = 0;
  for (let o = floorHour(lastKnown - DAY); o > lastKnown - 36 * DAY; o -= HOUR) {
    if (local(o).h !== 0) continue;
    const m = trainOn(train, o);
    for (const r of train) {
      if (r.t < o + 1 || r.t > o + (HORIZONS + 1) * DAY) continue;
      const h = dayDiff(r.t, o);
      if (h < 1 || h > HORIZONS) continue;
      const yhat = predictY(m, r.x);
      const e = fromY(yhat), a = fromY(r.y);
      btHours.push([r.t, h, e, a]);
      resByHorizon[h].push(r.y - yhat);
      if (h === 1) btPrev.set(r.t, e);
      const p7 = prices.get(r.t - 7 * DAY);
      if (p7 != null) { aeN += Math.abs(p7 - a); nN++; }
    }
  }
  const bt = summarize(btHours);

  // ---- Tallennettujen ennusteiden toteutuneet virheet (asinh-asteikolla) horisonteittain
  const archive = archiveIn.filter((e) => e && Array.isArray(e.p) && e.issued > now - ARCHIVE_DAYS * DAY);
  archive.sort((a, b) => a.issued - b.issued);
  const arHours: [number, number, number, number][] = [];
  const arPrev = new Map<number, number>();
  const arRes: number[][] = Array.from({ length: HORIZONS + 1 }, () => []);
  const arDays: Set<string>[] = Array.from({ length: HORIZONS + 1 }, () => new Set());
  let covIn = 0, covN = 0;
  for (const e of archive) {
    e.p.forEach((v, i) => {
      const t = e.t0 + i * HOUR;
      const act = prices.get(t);
      if (v == null || act == null) return;
      const h = dayDiff(t, e.issued);
      arHours.push([t, h, v, act]);
      if (h === 1) arPrev.set(t, v);
      if (h >= 1 && h <= HORIZONS) {
        arRes[h].push(toY(act) - toY(v));
        arDays[h].add(local(t).dayKey);
      }
      const lo = e.lo?.[i], hi = e.hi?.[i];
      if (lo != null && hi != null) { covN++; if (act >= lo - 0.05 && act <= hi + 0.05) covIn++; }
    });
  }

  /**
   * Vaihteluväli: takautuvan testin ja tallennettujen ennusteiden toteutuneiden virheiden painotettu
   * yhdistelmä. Tallennettujen ennusteiden paino kasvaa niiden kertyessä: 14 päivän jälkeen
   * vaihteluväli perustuu kokonaan siihen, miten ennuste on oikeasti osunut.
   */
  const archiveWeight = (h: number) => Math.min(1, arDays[h].size / BAND_FULL_TRUST_DAYS);
  const bandQ = (h: number, q: number) =>
    weightedQuantile([{ xs: resByHorizon[h], w: 1 - archiveWeight(h) }, { xs: arRes[h], w: archiveWeight(h) }], q);
  const bandLo = Array.from({ length: HORIZONS + 1 }, (_, h) => (h ? bandQ(h, 0.1) : 0));
  const bandHi = Array.from({ length: HORIZONS + 1 }, (_, h) => (h ? bandQ(h, 0.9) : 0));

  // ---- Lopullinen malli ja ennuste
  const model = trainOn(train, lastKnown);
  const firstDay = local(floorHour(now)).dayKey;
  const rows: Row[] = [];
  for (let t = floorHour(now); t < endFc; t += HOUR) {
    const lp = local(t);
    const dayIdx = Math.round((Date.UTC(lp.y, lp.m - 1, lp.d) - Date.parse(firstDay + "T00:00:00Z")) / DAY);
    if (dayIdx >= FORECAST_DAYS) break;
    const s = supplyAt(t);
    const known = prices.get(t);
    if (known != null) {
      rows.push({ t, known: true, price: known, low: known, high: known, s });
      continue;
    }
    if (!s) continue;
    const yhat = predictY(model, features(t, weather.get(t)!, s));
    const h = Math.min(HORIZONS, Math.max(1, dayDiff(t, lastKnown)));
    rows.push({ t, known: false, price: fromY(yhat), low: fromY(yhat + bandLo[h]), high: fromY(yhat + bandHi[h]), s });
  }

  // ---- Tallennetaan päivän ensimmäinen ennuste vaihteluväleineen
  const today = local(now).dayKey;
  const fcRows = rows.filter((r) => !r.known);
  if (fcRows.length && !archive.some((e) => local(e.issued).dayKey === today)) {
    const t0 = fcRows[0].t;
    const r1 = (v: number) => Math.round(v * 10) / 10;
    const byT = new Map(fcRows.map((r) => [r.t, r]));
    const p: (number | null)[] = [], lo: (number | null)[] = [], hi: (number | null)[] = [];
    for (let t = t0; t <= fcRows[fcRows.length - 1].t; t += HOUR) {
      const r = byT.get(t);
      p.push(r ? r1(r.price) : null); lo.push(r ? r1(r.low) : null); hi.push(r ? r1(r.high) : null);
    }
    archive.push({ issued: now, t0, p, lo, hi });
  }
  const ar = summarize(arHours);

  // ---- Viimeiset 48 h kuvaajaan: toteutunut + päivää aiemmin tehty ennuste
  const past: PastPoint[] = [];
  for (let t = floorHour(now) - 48 * HOUR; t < floorHour(now); t += HOUR) {
    const p = prices.get(t);
    if (p != null) past.push({ t, price: p, prev: arPrev.get(t) ?? btPrev.get(t) ?? null });
  }

  const allDayErr = bt.acc.filter((a) => a.days).map((a) => a.maeDay);
  const allHourErr = bt.acc.filter((a) => a.days).map((a) => a.maeHour);
  return {
    created: now,
    rows,
    maeHour: allHourErr.reduce((a, b) => a + b, 0) / allHourErr.length,
    maeDay: allDayErr.reduce((a, b) => a + b, 0) / allDayErr.length,
    maeNaive: aeN / nN,
    nucNow: nuclearAt(floorHour(now)),
    nucMax: Object.values(NUCLEAR_UNITS).reduce((a, b) => a + b, 0),
    outages: outages.filter((o) => o.end > now && o.start < endFc && o.mw >= 100).sort((a, b) => a.start - b.start),
    warnings: warn,
    past,
    backtestDays: bt.days,
    backtestAcc: bt.acc,
    archive,
    archiveDays: ar.days,
    archiveAcc: ar.acc,
    band: {
      weights: Array.from({ length: HORIZONS }, (_, i) => archiveWeight(i + 1)),
      days: Array.from({ length: HORIZONS }, (_, i) => arDays[i + 1].size),
      coverage: covN >= 48 ? covIn / covN : null,
      coverageN: covN,
    },
  };
}

let cache: { f: Forecast; at: number } | null = null;
let pending: Promise<Forecast> | null = null;
let memArchive: ArchiveEntry[] = []; // Deno-versiossa arkisto säilyy vain muistissa
async function getForecast(): Promise<Forecast> {
  if (cache && Date.now() - cache.at < CACHE_MINUTES * 60_000) return cache.f;
  if (!pending) {
    pending = computeForecast(memArchive)
      .then((f) => { cache = { f, at: Date.now() }; memArchive = f.archive; return f; })
      .finally(() => { pending = null; });
  }
  try {
    return await pending;
  } catch (err) {
    if (cache) { // käytä edellistä ennustetta, jos uuden laskeminen epäonnistuu
      cache.f.warnings = [...cache.f.warnings, `Päivitys epäonnistui: ${(err as Error).message}`];
      return cache.f;
    }
    throw err;
  }
}

// ================================================================== SIVU

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
export const fi = (x: number, d = 2) => x.toFixed(d).replace(".", ",");
const fmtTime = (t: number) => { const l = local(t); return `${l.wd} ${l.d}.${l.m}. klo ${String(l.h).padStart(2, "0")}`; };

export function renderPage(f: Forecast, vat: number, margin: number, interactive = true, showDays = 5, total = true): string {
  showDays = SHOW_DAYS_OPTIONS.includes(showDays) ? showDays : 5;
  const maxH = showDays - 1; // näytettävien ennusteiden pisin horisontti
  const c = (eurMwh: number) => (eurMwh / 10) * (1 + vat) + margin;
  const cd = (eurMwh: number) => (eurMwh / 10) * (1 + vat); // erotuksille ilman marginaalia
  const vatLabel = (vat > 0 ? `c/kWh, sis. ALV ${fi(vat * 100, 1).replace(",0", "")} %` : "c/kWh, ALV 0 %") +
    (margin ? `, sis. marginaali ${fi(margin, 2)} c/kWh` : "") +
    (total ? `, sis. siirto (${FEES.name}: päivä ${fi(FEES.transferDay / (vat > 0 ? 1 : 1 + FEES.vatIncluded))} / yö ${fi(FEES.transferNight / (vat > 0 ? 1 : 1 + FEES.vatIncluded))}) ja sähkövero ${fi(FEES.tax / (vat > 0 ? 1 : 1 + FEES.vatIncluded))}` : ", pelkkä sähköenergia");
  const q = (alv: number, pv = showDays, tot = total) => `?alv=${alv}${margin ? `&marginaali=${margin}` : ""}&paivat=${pv}&hinta=${tot ? "kokonais" : "sahko"}`;
  // Kokonaishinta: pörssihinta + siirto (päivä/yö) + sähkövero tunneittain
  const F = (t: number) => (total ? feesEurMwh(t) : 0);
  const alvNow = +(vat * 100).toFixed(1);
  const dayIndex = (t: number) => {
    const a = local(t), b = local(f.created);
    return Math.round((Date.UTC(a.y, a.m - 1, a.d) - Date.UTC(b.y, b.m - 1, b.d)) / DAY);
  };
  const rows = f.rows.filter((r) => dayIndex(r.t) < showDays)
    .map((r) => ({ ...r, price: r.price + F(r.t), low: r.low + F(r.t), high: r.high + F(r.t) }));
  const days = new Map<string, Row[]>();
  for (const r of rows) { const k = local(r.t).dayKey; (days.get(k) ?? days.set(k, []).get(k)!).push(r); }
  const avg = (rs: Row[]) => rs.reduce((s, r) => s + r.price, 0) / rs.length;
  const sAvg = (rs: Row[], g: (s: Supply) => number) => {
    const v = rs.filter((r) => r.s).map((r) => g(r.s!));
    return v.length ? fi(v.reduce((a, b) => a + b, 0) / v.length, 1) : "–";
  };
  const cheapest = (rs: Row[]) => {
    let best = -1, bestAvg = Infinity;
    for (let i = 0; i + 3 <= rs.length; i++) {
      const a = (rs[i].price + rs[i + 1].price + rs[i + 2].price) / 3;
      if (a < bestAvg) { bestAvg = a; best = i; }
    }
    return best < 0 ? "–" : `klo ${local(rs[best].t).h}–${local(rs[best].t).h + 3}`;
  };

  // --- kuvaaja (SVG): viimeiset 48 h + ennustejakso
  type P = { t: number; price: number; low: number; high: number; known: boolean; prev: number | null };
  const pts: P[] = [
    ...(f.past ?? []).map((p) => ({ t: p.t, price: p.price + F(p.t), low: p.price + F(p.t), high: p.price + F(p.t), known: true, prev: p.prev != null ? p.prev + F(p.t) : null })),
    ...rows.map((r) => ({ t: r.t, price: r.price, low: r.low, high: r.high, known: r.known, prev: null })),
  ];
  const nowIdx = (f.past ?? []).length;
  const W = 1000, H = 340, L = 44, R = 10, T = 14, B = 34;
  const vals = pts.flatMap((r) => [c(r.low), c(r.high), c(r.price), ...(r.prev != null ? [c(r.prev)] : [])]);
  const yMin = Math.min(0, ...vals), yMax = Math.max(1, ...vals) * 1.05;
  const x = (i: number) => L + (i / Math.max(1, pts.length - 1)) * (W - L - R);
  const y = (v: number) => T + (1 - (v - yMin) / (yMax - yMin)) * (H - T - B);
  const fcIdx = pts.findIndex((r) => !r.known);
  const bandPts = pts.map((r, i) => ({ r, i })).filter(({ i }) => fcIdx >= 0 && i >= fcIdx - 1);
  const band = bandPts.map(({ r, i }) => `${x(i).toFixed(1)},${y(c(r.high)).toFixed(1)}`).join(" ") + " " +
    bandPts.map(({ r, i }) => `${x(i).toFixed(1)},${y(c(r.low)).toFixed(1)}`).reverse().join(" ");
  const line = (pred: (r: P, i: number) => boolean, val: (r: P) => number | null = (r) => r.price) =>
    pts.map((r, i) => (pred(r, i) && val(r) != null ? `${x(i).toFixed(1)},${y(c(val(r)!)).toFixed(1)}` : "")).filter(Boolean).join(" ");
  let grid = "";
  const step = Math.max(1, Math.ceil((yMax - yMin) / 6));
  for (let v = Math.ceil(yMin / step) * step; v <= yMax; v += step)
    grid += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="g"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  pts.forEach((r, i) => {
    const lp = local(r.t);
    if (lp.h === 0)
      grid += `<line x1="${x(i)}" x2="${x(i)}" y1="${T}" y2="${H - B}" class="g"/><text x="${x(i) + 4}" y="${H - B + 20}">${lp.wd} ${lp.d}.${lp.m}.</text>`;
  });
  const nowX = x(nowIdx);
  const hasPrev = pts.some((p) => p.prev != null);
  // tiedot kursorin kohdalla näytettävää hintaa varten
  const tip = pts.map((r) => {
    const lp = local(r.t);
    return [
      `${lp.wd} ${lp.d}.${lp.m}. klo ${String(lp.h).padStart(2, "0")}–${String(lp.h + 1).padStart(2, "0")}`,
      fi(c(r.price)),
      r.known ? (r.t < f.created - HOUR ? 1 : 2) : 0,
      r.known ? "" : `${fi(c(r.low), 1)}–${fi(c(r.high), 1)}`,
      r.prev != null ? fi(c(r.prev)) : "",
    ];
  });
  const svgChart = `<div class="chart" id="kuvaaja"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Hintakuvaaja">${grid}
<polygon points="${band}" fill="var(--band)" opacity=".8"/>
${hasPrev ? `<polyline points="${line((r) => r.prev != null, (r) => r.prev)}" fill="none" stroke="var(--mut)" stroke-width="1.6" stroke-dasharray="4 3"/>` : ""}
<polyline points="${line((r) => r.known)}" fill="none" stroke="var(--k)" stroke-width="2.2"/>
<polyline points="${line((_, i) => fcIdx >= 0 && i >= Math.max(0, fcIdx - 1))}" fill="none" stroke="var(--f)" stroke-width="2.2"/>
<line x1="${nowX}" x2="${nowX}" y1="${T}" y2="${H - B}" stroke="var(--fg)" stroke-dasharray="3 3" opacity=".4"/>
<text x="${nowX + 4}" y="${T + 10}" style="font-size:11px">nyt</text>
<line id="kv" x1="0" x2="0" y1="${T}" y2="${H - B}" stroke="var(--fg)" stroke-width="1" opacity="0"/>
<circle id="kp" r="4.5" fill="var(--fg)" opacity="0"/></svg><div id="kt" class="tt" hidden></div></div>
<script>(()=>{const D=${JSON.stringify(tip).replace(/</g, "\\u003c")},X=${JSON.stringify(pts.map((_, i) => +x(i).toFixed(1)))},Y=${JSON.stringify(pts.map((r) => +y(c(r.price)).toFixed(1)))},W=${W};
const box=document.getElementById("kuvaaja"),svg=box.querySelector("svg"),v=document.getElementById("kv"),p=document.getElementById("kp"),t=document.getElementById("kt");
const lab=["ennuste","toteutunut","vahvistettu"];
function show(e){const r=svg.getBoundingClientRect();const sx=(e.clientX-r.left)/r.width*W;let i=0,b=1e9;for(let k=0;k<X.length;k++){const d=Math.abs(X[k]-sx);if(d<b){b=d;i=k}}
const d=D[i];v.setAttribute("x1",X[i]);v.setAttribute("x2",X[i]);v.setAttribute("opacity",".5");p.setAttribute("cx",X[i]);p.setAttribute("cy",Y[i]);p.setAttribute("opacity","1");
t.innerHTML="<b>"+d[1]+" c/kWh</b><span>"+d[0]+"</span><span>"+lab[d[2]]+(d[3]?" · 80 % väli "+d[3]:"")+"</span>"+(d[4]?"<span>ennuste päivää aiemmin: "+d[4]+"</span>":"");
t.hidden=false;const px=X[i]/W*r.width,bw=box.getBoundingClientRect().width,tw=t.offsetWidth;t.style.left=Math.max(0,Math.min(bw-tw,px-tw/2))+"px";}
function hide(){v.setAttribute("opacity","0");p.setAttribute("opacity","0");t.hidden=true}
svg.addEventListener("pointermove",show);svg.addEventListener("pointerdown",show);svg.addEventListener("pointerleave",hide);})()</script>`;

  // --- päivätaulukko ja tuntilistat
  const dayCards = [...days].map(([, rs]) => {
    const lp = local(rs[0].t);
    const src = rs.every((r) => r.known) ? "vahvistettu" : rs.some((r) => r.known) ? "osin vahvistettu" : dayIndex(rs[0].t) >= INDICATIVE_FROM_DAY ? "suuntaa antava" : "ennuste";
    const hours = rs.map((r) => {
      const h = String(local(r.t).h).padStart(2, "0");
      const band = r.known ? "" : `<span class="rng">${fi(c(r.low), 1)}–${fi(c(r.high), 1)}</span>`;
      return `<tr class="${r.known ? "" : "fc"}"><td>${h}</td><td>${fi(c(r.price))}${r.known ? "" : " *"}</td><td>${band}</td></tr>`;
    }).join("");
    return `<details class="day"><summary><span class="d">${lp.wd} ${lp.d}.${lp.m}.</span><span class="p">${fi(c(avg(rs)))}</span><span class="m">min ${fi(c(Math.min(...rs.map((r) => r.price))), 1)} · max ${fi(c(Math.max(...rs.map((r) => r.price))), 1)} · halvin 3 h ${cheapest(rs)}</span><span class="m">tuuli ${sAvg(rs, (s) => s.wind)} GW · ydin ${sAvg(rs, (s) => s.nuclear)} GW · vesi ${sAvg(rs, (s) => s.hydro)} GW · jäännöskuorma ${sAvg(rs, (s) => s.residual)} GW</span><span class="tag ${src === "ennuste" ? "e" : src === "suuntaa antava" ? "s" : "v"}">${src}</span></summary>
<table class="hours"><tr><th>Tunti</th><th>Hinta</th><th>80 % väli</th></tr>${hours}</table></details>`;
  }).join("");

  const outages = f.outages.length
    ? `<ul>${f.outages.map((o) => `<li><b>${esc(o.unit)}</b> −${Math.round(o.mw)} MW · ${fmtTime(o.start)} – ${fmtTime(o.end)} · ${o.planned ? "suunniteltu" : "häiriö"}${o.reason ? ` <span class="muted">(${esc(o.reason.slice(0, 70))})</span>` : ""}</li>`).join("")}</ul>`
    : "<p>Ei ilmoitettuja käyttökeskeytyksiä ennustejaksolla.</p>";
  const warnings = f.warnings.length ? `<p class="warn">${f.warnings.map(esc).join("<br>")}</p>` : "";

  return `<!DOCTYPE html><html lang="fi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Pörssisähkön hintaennuste</title>
<style>
:root{--fg:#1d1d1f;--mut:#6e6e73;--bg:#fff;--card:#f5f5f7;--line:#e3e3e6;--k:#1f6feb;--f:#e8590c;--band:#fcd9bd}
@media(prefers-color-scheme:dark){:root{--fg:#f5f5f7;--mut:#a1a1a6;--bg:#151516;--card:#222224;--line:#38383b;--band:#5a3418}}
*{box-sizing:border-box}body{font-family:system-ui,-apple-system,sans-serif;max-width:1040px;margin:0 auto;padding:16px;color:var(--fg);background:var(--bg)}
h1{font-size:22px;margin:4px 0}h2{font-size:16px;margin:26px 0 8px}.muted,.sub{color:var(--mut)}.sub{font-size:14px;margin:0 0 12px}
.kpi{display:flex;gap:10px;flex-wrap:wrap;margin:12px 0}.kpi div{background:var(--card);border-radius:10px;padding:10px 14px;min-width:150px}
.kpi b{display:block;font-size:20px}.kpi span{font-size:12px;color:var(--mut)}.kpi span.brk{display:block;margin-top:4px}
.en{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin:0 0 16px}.en>div{background:var(--card);border-radius:10px;padding:10px 14px}
.en .t{font-size:13px;font-weight:600}.en b{display:block;font-size:19px;margin-top:2px}.en b small{font-size:13px;font-weight:400;color:var(--mut)}
.en .bar{height:6px;border-radius:3px;background:var(--line);margin:6px 0 4px;overflow:hidden}.en .bar i{display:block;height:100%;border-radius:3px}
.en span{font-size:12px;color:var(--mut)}
svg{width:100%;height:auto}svg text{font-size:12px;fill:var(--mut)}@media(max-width:640px){svg text{font-size:26px}}.g{stroke:var(--line)}
.lg{font-size:13px;color:var(--mut)}.lg i{display:inline-block;width:14px;height:4px;margin:0 5px 2px 12px;vertical-align:middle}
.day{background:var(--card);border-radius:10px;margin:8px 0;padding:10px 14px}.day summary{cursor:pointer;list-style:none;display:flex;flex-wrap:wrap;gap:4px 14px;align-items:baseline}
.day summary::-webkit-details-marker{display:none}.d{font-weight:600;min-width:70px}.p{font-size:20px;font-weight:700}.m{font-size:13px;color:var(--mut);flex-basis:100%}
.tag{font-size:12px;padding:1px 8px;border-radius:10px;margin-left:auto}.tag.v{background:#dbe9ff;color:#174ea6}.tag.s{background:#eee;color:#555}
.seg{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden;vertical-align:middle}.seg a{padding:3px 12px;text-decoration:none;color:var(--fg);font-size:13px}.seg a.on{background:var(--k);color:#fff}.tag.e{background:#ffe3cf;color:#8a3400}
.hours{border-collapse:collapse;margin-top:10px;width:100%;max-width:360px}.hours td,.hours th{padding:3px 8px;text-align:right;border-bottom:1px solid var(--line);font-size:14px}
.hours td:first-child,.hours th:first-child{text-align:left}.fc td:nth-child(2){color:var(--f)}.rng{color:var(--mut);font-size:12px}
.mf{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;font-size:14px;margin:0 0 12px}.mf input[name=marginaali]{width:80px;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--fg);font-size:15px}.mf button{padding:5px 12px;border-radius:6px;border:0;background:var(--k);color:#fff;font-size:14px}.mf .muted{font-size:12px;flex-basis:100%}
.chart{position:relative;touch-action:pan-y}.chart svg{cursor:crosshair}.tt{position:absolute;top:0;pointer-events:none;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:6px 10px;box-shadow:0 2px 10px rgba(0,0,0,.15);font-size:12px;white-space:nowrap}
.tt b{display:block;font-size:16px}.tt span{display:block;color:var(--mut)}
.acc{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:0 0 12px}.acc>div{background:var(--card);border-radius:10px;padding:10px 14px}.acc b{display:block;font-size:19px}.acc span{display:block;font-size:12px;color:var(--mut)}
.acct{border-collapse:collapse;width:100%;font-size:14px}.acct td,.acct th{padding:5px 8px;text-align:right;border-bottom:1px solid var(--line)}.acct td:first-child,.acct th:first-child{text-align:left}.acct small{font-size:11px}.up{color:#c92a2a}.dn{color:#2b8a3e}
.warn{background:#fff4ce;color:#5c4400;padding:8px 12px;border-radius:8px;font-size:13px}footer{color:var(--mut);font-size:12px;margin-top:28px;line-height:1.5}
a{color:var(--k)}
</style></head><body>
<h1>Pörssisähkön hintaennuste</h1>
<p class="sub">${vatLabel} · laskettu ${new Date(f.created).toLocaleString("fi-FI", { timeZone: TZ })}${interactive ? ` · <a href="${q(vat > 0 ? 0 : 25.5)}">${vat > 0 ? "näytä verottomat" : "näytä verolliset"}</a>` : ""}</p>
${interactive ? `<p class="sub">Hinta <span class="seg"><a href="${q(alvNow, showDays, true)}" class="${total ? "on" : ""}">kokonaishinta</a><a href="${q(alvNow, showDays, false)}" class="${total ? "" : "on"}">pelkkä sähkö</a></span> &nbsp; Näytä <span class="seg">${SHOW_DAYS_OPTIONS.map((n) => `<a href="${q(alvNow, n)}" class="${n === showDays ? "on" : ""}">${n} pv</a>`).join("")}</span>${showDays === 7 ? ` <span class="muted" style="font-size:12px">– päivät ${INDICATIVE_FROM_DAY + 1}–7 ovat suuntaa antavia</span>` : ""}</p>` : ""}
${interactive ? `<form class="mf" method="get"><input type="hidden" name="alv" value="${alvNow}"><input type="hidden" name="paivat" value="${showDays}"><input type="hidden" name="hinta" value="${total ? "kokonais" : "sahko"}">
<label>Sähkösopimuksen marginaali <input name="marginaali" inputmode="decimal" placeholder="esim. 0,49" value="${margin ? fi(margin, 2) : ""}"> c/kWh</label>
<button>Päivitä</button>${margin ? ` <a href="?alv=${alvNow}&marginaali=0&paivat=${showDays}&hinta=${total ? "kokonais" : "sahko"}">poista</a>` : ""}
<span class="muted">Syötä sopimuksesi mukaisena${vat > 0 ? " (yleensä sis. ALV)" : " (ALV 0)"}. Lisätään kaikkiin hintoihin ja muistetaan tässä selaimessa.</span></form>
<script>(()=>{try{const u=new URL(location.href);let ch=false;for(const k of ["marginaali","paivat","hinta"]){if(u.searchParams.has(k)){localStorage.setItem(k,u.searchParams.get(k)||"")}else{const v=localStorage.getItem(k);if(v&&v!=="0"){u.searchParams.set(k,v);ch=true}}}if(ch)location.replace(u)}catch(e){}})()</script>` : `<p class="muted" style="font-size:13px;margin:0 0 12px">Marginaali kysytään ohjelman käynnistyksen yhteydessä (tai: node ennuste.mjs --marginaali=0.49).</p>`}
${warnings}
<div class="kpi">
<div><b>${fi(c(rows[0]?.price ?? NaN))}</b><span>hinta nyt</span>${total && rows[0] ? `<span class="brk">sähkö ${fi(c(rows[0].price - F(rows[0].t)))} + siirto ja vero ${fi(cd(F(rows[0].t)))} (${isNightHour(rows[0].t) ? "yö" : "päivä"})</span>` : ""}</div>
<div><b>± ${fi((typicalDayError(f, maxH) / 10) * (1 + vat))}</b><span>päivän keskihinnan tyypillinen virhe (${showDays} pv)</span></div>
</div>
${energyCards(f)}
<div class="lg"><i style="background:var(--k)"></i>toteutunut / vahvistettu<i style="background:var(--f)"></i>ennuste<i style="background:var(--band);height:10px"></i>80 % vaihteluväli${hasPrev ? `<i style="background:var(--mut);height:2px"></i>ennuste päivää aiemmin` : ""}<span class="muted"> · vie kursori tai sormi kuvaajan päälle</span></div>
${svgChart}
<h2>Päivät <span class="muted" style="font-weight:400;font-size:13px">– avaa päivä nähdäksesi tuntihinnat</span></h2>
${dayCards}
${accuracySection(f, vat, maxH)}
<h2>Ydinvoiman käyttökeskeytykset ennustejaksolla</h2>
${outages}
<footer>Takautuvassa testissä (35 päivää, ennusteet 1–6 päivää etukäteen) tuntihinnan keskivirhe ${fi(cd(f.maeHour))} c/kWh ja päivän keskihinnan ${fi(cd(f.maeDay))} c/kWh
(vertailu "sama kuin viikko sitten": ${fi(cd(f.maeNaive))} c/kWh).<br>
Jäännöskuorma = arvioitu kulutus − tuuli − aurinko − ydin − vesi. Mitä suurempi, sitä enemmän tarvitaan tuontia ja kallista säätövoimaa.<br>
Lähteet: hinnat sahkotin.fi / Nord Pool, sää Open-Meteo, ydinvoiman käyttökeskeytykset Nord Pool REMIT UMM.
Ennuste ei tiedä äkillisiä vikoja eikä siirtoyhteyksien rajoituksia ennen kuin ne ilmoitetaan.</footer>
</body></html>`;
}

/** Ennusteen osuvuus: tallennetut ennusteet vs. toteutunut, ja mallin takautuva testi. */
/** Tyypillinen päivän keskihinnan virhe näytettävillä horisonteilla (tallennetut ennusteet, kun niitä on viikon ajalta). */
function typicalDayError(f: Forecast, maxH: number): number {
  const useArchive = (f.archiveDays ?? []).length >= 7;
  const acc = (useArchive ? f.archiveAcc : f.backtestAcc ?? []).filter((a) => a.h <= maxH && a.days && Number.isFinite(a.maeDay));
  return acc.length ? acc.reduce((s, a) => s + a.maeDay, 0) / acc.length : f.maeDay;
}

function accuracySection(f: Forecast, vat: number, maxH = 4): string {
  const cd = (eurMwh: number) => (eurMwh / 10) * (1 + vat);
  if (!f.backtestAcc) return "";
  const useArchive = (f.archiveDays ?? []).length >= 7;
  const acc = useArchive ? f.archiveAcc : f.backtestAcc;
  const cards = acc.filter((a) => a.days && a.h <= maxH).map((a) => `<div><span>${a.h === 1 ? "huomisen hinta" : `${a.h} päivää etukäteen`}</span><b>± ${fi(cd(a.maeDay))}</b><span>päivän keskihinnan virhe · osuma ±1 c ${Math.round(a.hit * 100)} %</span><span>tuntihinnan virhe ± ${fi(cd(a.maeHour))}</span></div>`).join("");
  const table = (days: DayAcc[], title: string, note: string) => {
    if (!days.length) return "";
    const cell = (fc: number | null, act: number) => {
      if (fc == null) return "<td>–</td>";
      const d = cd(fc - act);
      return `<td>${fi(cd(fc))} <small class="${d > 0 ? "up" : "dn"}">${d > 0 ? "+" : "−"}${fi(Math.abs(d))}</small></td>`;
    };
    const rowsHtml = [...days].reverse().slice(0, 14).map((d) => {
      const [y, m, dd] = d.day.split("-").map(Number);
      const wd = new Intl.DateTimeFormat("fi-FI", { weekday: "short", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, dd)));
      return `<tr><td>${wd} ${dd}.${m}.</td><td><b>${fi(cd(d.actual))}</b></td>${d.fc.slice(0, maxH).map((v) => cell(v, d.actual)).join("")}</tr>`;
    }).join("");
    return `<details class="day" ${useArchive === (title.startsWith("Tallennetut")) ? "open" : ""}><summary><span class="d">${title}</span><span class="m">${note}</span></summary>
<table class="acct"><tr><th>Päivä</th><th>Toteutunut</th>${Array.from({ length: maxH }, (_, i) => `<th>${i ? `${i + 1} pv` : "1 pv ennen"}</th>`).join("")}</tr>${rowsHtml}</table></details>`;
  };
  const arN = (f.archiveDays ?? []).length;
  return `<h2>Ennusteen osuvuus <span class="muted" style="font-weight:400;font-size:13px">– päivän keskihinta, ALV ${vat > 0 ? "sis." : "0"}, ilman marginaalia</span></h2>
<p class="muted" style="font-size:13px;margin:0 0 10px">${useArchive ? `Perustuu ${arN} päivän tallennettuihin ennusteisiin, joita on verrattu toteutuneisiin hintoihin.` : `Tallennettuja ennusteita on vasta ${arN} päivältä, joten luvut perustuvat toistaiseksi mallin takautuvaan testiin (35 päivää). Tallennetut ennusteet otetaan käyttöön, kun niitä on kertynyt viikon ajalta.`}</p>
<div class="acc">${cards}</div>
${bandNote(f)}
${table(f.archiveDays ?? [], "Tallennetut ennusteet", arN ? `${arN} päivää, toteutunut vs. silloin tehty ennuste` : "kertyy päivittäin")}
${table(f.backtestDays, "Takautuva testi", "malli ajettu kunkin päivän alussa silloin saatavilla olleella datalla")}`;
}

/** Kertoo, mihin tulevan ennusteen vaihteluväli perustuu ja miten se on osunut. */
function bandNote(f: Forecast): string {
  const b = f.band;
  if (!b) return "";
  const avgW = b.weights.reduce((a, x) => a + x, 0) / b.weights.length;
  const basis = avgW >= 0.999
    ? "perustuu kokonaan tallennettujen ennusteiden toteutuneisiin virheisiin"
    : avgW > 0
    ? `perustuu ${Math.round(avgW * 100)} %:sti tallennettujen ennusteiden toteutuneisiin virheisiin ja loput takautuvaan testiin (täysi paino ${BAND_FULL_TRUST_DAYS} päivän jälkeen)`
    : `perustuu toistaiseksi takautuvaan testiin; tallennettujen ennusteiden virheet otetaan mukaan sitä mukaa kuin niitä kertyy (täysi paino ${BAND_FULL_TRUST_DAYS} päivän jälkeen)`;
  const cov = b.coverage != null
    ? ` Toteutunut hinta on osunut aiemmin ilmoitetulle 80 %:n välille <b>${Math.round(b.coverage * 100)} %</b> tunneista (${b.coverageN} tuntia).`
    : "";
  return `<p class="muted" style="font-size:13px;margin:-2px 0 12px">Kuvaajan 80 %:n vaihteluväli ${basis}.${cov}</p>`;
}

/** Tuotantomuotojen kortit: käytettävissä oleva / tuotettu teho nyt vs. asennettu kapasiteetti. */
function energyCards(f: Forecast): string {
  const s = f.rows[0]?.s;
  if (!s) return "";
  const t = f.created;
  const mw = (gw: number) => Math.round(gw * 1000).toLocaleString("fi-FI");
  const cap = (n: number) => Math.round(n).toLocaleString("fi-FI");
  const card = (title: string, color: string, nowMW: number, capMW: number, note: string) => {
    const pct = capMW > 0 ? Math.max(0, Math.min(100, (nowMW / capMW) * 100)) : 0;
    return `<div><span class="t">${title}</span><b>${cap(nowMW)} <small>/ ${cap(capMW)} MW</small></b>` +
      `<div class="bar"><i style="width:${pct.toFixed(0)}%;background:${color}"></i></div><span>${note} · ${pct.toFixed(0)} %</span></div>`;
  };
  const windCap = capacityAt(WIND_CAPACITY_MW, t), solarCap = capacityAt(SOLAR_CAPACITY_MW, t);
  return `<h2>Tuotanto nyt <span class="muted" style="font-weight:400;font-size:13px">– käytettävissä / asennettu kapasiteetti</span></h2><div class="en">
${card("Ydinvoima", "#7c4dff", f.nucNow, f.nucMax, "käytettävissä, UMM-ilmoitukset")}
${card("Tuulivoima", "#1f9d8b", s.wind * 1000, windCap, "arvio tuuliennusteesta")}
${card("Vesivoima", "#1f6feb", s.hydro * 1000, HYDRO_CAPACITY_MW, "kuukauden tyyppituotanto")}
${card("Aurinkovoima", "#f2b705", s.solar * 1000, solarCap, "arvio säteilystä")}
</div><p class="muted" style="font-size:12px;margin:-8px 0 14px">Kulutus nyt arviolta ${mw(s.demand)} MW · jäännöskuorma ${mw(s.residual)} MW (katetaan tuonnilla, CHP:llä ja säätövoimalla)</p>`;
}

// ================================================================== PALVELIN + SALASANA

// deno-lint-ignore no-explicit-any
const env = (k: string): string | undefined => (globalThis as any).Deno?.env.get(k);

function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

function authorized(req: Request): boolean {
  const password = env("SALASANA") ?? "";
  const user = env("KAYTTAJA") ?? "sahko";
  const h = req.headers.get("authorization") ?? "";
  if (!h.startsWith("Basic ")) return false;
  let decoded = "";
  try { decoded = new TextDecoder().decode(Uint8Array.from(atob(h.slice(6)), (ch) => ch.charCodeAt(0))); } catch { return false; }
  const i = decoded.indexOf(":");
  return i >= 0 && safeEqual(decoded.slice(0, i), user) && safeEqual(decoded.slice(i + 1), password);
}

const securityHeaders = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/favicon.ico") return new Response(null, { status: 404 });

  if (!(env("SALASANA") ?? "")) {
    return new Response("Salasanaa ei ole asetettu. Lisää Deno Deployn asetuksiin ympäristömuuttuja SALASANA.", {
      status: 503, headers: { "Content-Type": "text/plain; charset=utf-8", ...securityHeaders },
    });
  }
  if (!authorized(req)) {
    await new Promise((r) => setTimeout(r, 400)); // hidastaa salasanan arvailua
    return new Response("Kirjautuminen vaaditaan.", {
      status: 401,
      headers: { "WWW-Authenticate": 'Basic realm="Porssisahkon hintaennuste", charset="UTF-8"', "Content-Type": "text/plain; charset=utf-8", ...securityHeaders },
    });
  }

  try {
    const f = await getForecast();
    if (url.pathname === "/api/ennuste") {
      return Response.json({
        laskettu: new Date(f.created).toISOString(),
        yksikko: "EUR/MWh ALV 0",
        ydinvoima_nyt_mw: Math.round(f.nucNow),
        tunnit: f.rows.map((r) => ({
          alku: new Date(r.t).toISOString(),
          hinta: +r.price.toFixed(2), ala: +r.low.toFixed(2), yla: +r.high.toFixed(2),
          vahvistettu: r.known,
          tuuli_gw: r.s ? +r.s.wind.toFixed(2) : null, ydin_gw: r.s ? +r.s.nuclear.toFixed(2) : null,
          vesi_gw: r.s ? +r.s.hydro.toFixed(2) : null, jaannoskuorma_gw: r.s ? +r.s.residual.toFixed(2) : null,
        })),
        kayttokeskeytykset: f.outages.map((o) => ({ ...o, start: new Date(o.start).toISOString(), end: new Date(o.end).toISOString() })),
        varoitukset: f.warnings,
      }, { headers: securityHeaders });
    }
    const alvParam = url.searchParams.get("alv");
    const vat = alvParam != null && Number.isFinite(Number(alvParam)) ? Math.min(50, Math.max(0, Number(alvParam))) / 100 : 0.255;
    const mRaw = Number((url.searchParams.get("marginaali") ?? "0").replace(",", ".").trim() || "0");
    const margin = Number.isFinite(mRaw) ? Math.min(100, Math.max(-100, mRaw)) : 0;
    const pv = Number(url.searchParams.get("paivat") ?? 5);
    const total = url.searchParams.get("hinta") !== "sahko";
    return new Response(renderPage(f, vat, margin, true, pv, total), { headers: { "Content-Type": "text/html; charset=utf-8", ...securityHeaders } });
  } catch (err) {
    console.error(err);
    return new Response(`Ennustetta ei voitu laskea: ${(err as Error).message}\nYritä hetken päästä uudelleen.`, {
      status: 502, headers: { "Content-Type": "text/plain; charset=utf-8", ...securityHeaders },
    });
  }
}

// deno-lint-ignore no-explicit-any
if ((import.meta as any).main && (globalThis as any).Deno) {
  // deno-lint-ignore no-explicit-any
  (globalThis as any).Deno.serve(handler);
  getForecast().catch((e) => console.error("Esilaskenta epäonnistui:", e)); // lämmitä välimuisti
}
