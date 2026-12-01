# Pörssisähkön hintaennuste

Salasanalla suojattu sivu, joka ennustaa Suomen pörssisähkön hinnan 5 päiväksi eteenpäin.
GitHub Actions laskee ennusteen tunnin välein ja julkaisee sen GitHub Pagesiin salattuna.

## Miten se toimii
- `palvelin.ts` – ennustemalli ja sivun ulkoasu (hinnat sahkotin.fi, sää Open-Meteo,
  ydinvoiman käyttökeskeytykset Nord Pool UMM).
- `rakenna.ts` – laskee ennusteen ja salaa sen (PBKDF2-SHA256 600 000 kierrosta + AES-256-GCM).
- `asiakas.ts` – selaimessa: kysyy salasanan, purkaa datan ja piirtää sivun.
- `.github/workflows/ennuste.yml` – ajastus tunnin välein.

Julkisessa sivussa on vain salattu data. Käytä vähintään 12 merkin salasanaa.

## Asetukset
- Salasana: **Settings → Secrets and variables → Actions → `SIVUN_SALASANA`**.
  Salasanan vaihdon jälkeen aja **Actions → Päivitä hintaennuste → Run workflow**.
- Julkaisu: **Settings → Pages → Source: GitHub Actions**.
- Tuuli- ja aurinkokapasiteetit: taulukot `palvelin.ts`:n alussa.

## Käyttö
- Marginaali: syötä sivun kenttään (muistetaan selaimessa) tai osoitteeseen `?marginaali=0.49`.
- Verottomat hinnat: `?alv=0`.
