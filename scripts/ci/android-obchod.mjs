#!/usr/bin/env node
// Obchód aplikacji na emulatorze Androida (M12b, lista 7a w PLAN-APLIKACJA-MOBILNA.md).
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { adb, czekajNa, dotknij, drzewo, naWierzchu, otworzLink, powloka, przewin, spij, uruchom, wstecz, zrzut } from './android-telefon.mjs';

const KATALOG = process.env.OBCHOD_DIR ?? 'obchod';
mkdirSync(KATALOG, { recursive: true });
const wyniki = [];
let numer = 0;
const foto = (nazwa) => zrzut(KATALOG, `${String(++numer).padStart(3, '0')}-${nazwa}`);
const zapiszDrzewo = (nazwa) => writeFileSync(join(KATALOG, `${nazwa}.json`), JSON.stringify(drzewo().filter((w) => w.tekst || w.opis || w.klikalny), null, 1));

async function krok(nazwa, praca) {
  const od = Date.now();
  try {
    await praca();
    wyniki.push({ nazwa, wynik: 'przeszło', s: Math.round((Date.now() - od) / 1000) });
  } catch (blad) {
    let zdjecie;
    try { zdjecie = foto(`BLAD-${nazwa}`); } catch { zdjecie = null; }
    wyniki.push({ nazwa, wynik: 'nie przeszło', blad: String(blad.message).slice(0, 900), zdjecie, s: Math.round((Date.now() - od) / 1000) });
  }
  console.log(JSON.stringify(wyniki.at(-1)));
}

adb('install', '-r', join(process.env.APK_DIR, 'faktway-telefon.apk'));
adb('logcat', '-c');
await krok('start', async () => {
  powloka('am start -n pl.faktway.app/.MainActivity');
  foto('start-0'); await spij(400); foto('start-1'); await spij(4000); foto('start-2');
  zapiszDrzewo('drzewo-start');
  await dotknij(/^Odblokuj/);
  foto('po-odblokowaniu');
  zapiszDrzewo('drzewo-pulpit');
});
for (const z of ['Faktury', 'Koszty', 'Księgowość', 'Więcej', 'Pulpit']) {
  await krok(`zakladka-${z}`, async () => {
    await dotknij(z, { ktory: -1 });
    foto(`zakladka-${z}`);
    zapiszDrzewo(`drzewo-${z}`);
  });
}
for (const s of ['faktury/nowa', 'koszty/dodaj', 'wiecej/kontrahenci/k-lipowa', 'przeplywy', 'ksiegowosc/kpir']) {
  await krok(`link-${s}`, async () => {
    await otworzLink(s);
    foto(`link-${s.replaceAll('/', '-')}`);
    zapiszDrzewo(`drzewo-link-${s.replaceAll('/', '-')}`);
    await wstecz();
  });
}
writeFileSync(join(KATALOG, 'logcat.txt'), adb('logcat', '-d', '-v', 'time', '*:W'));
writeFileSync(join(KATALOG, 'wynik.json'), JSON.stringify(wyniki, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, wyniki.map((w) => `- ${w.nazwa}: ${w.wynik}${w.blad ? ` (${w.blad})` : ''}`).join('\n'));
process.exitCode = wyniki.some((w) => w.wynik !== 'przeszło') ? 1 : 0;
