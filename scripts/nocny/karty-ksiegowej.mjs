#!/usr/bin/env node
// U8: liczby kart księgowej AI dla raportu dnia (scripts/nocny/raport-dnia.mjs,
// sekcja „Karty”). Job `karty` w .github/workflows/raport-dnia.yml, w środowisku
// `ksiegowa` (sekret KSIEGOWA_ODCZYT_TOKEN: tylko main, tylko odczyt repo
// FaktWay/ksiegowa). Liczy wpisy w dwóch katalogach na `main` repo kart:
//   karty/do-sprawdzenia/  czekają na księgową AI;
//   karty/zatwierdzone/    zatwierdzone, czekają na strażnika wzorców.
// Oddaje tylko dwie liczby (wyjścia joba `czeka` i `zatwierdzone`). Nazwy
// i treść kart nie trafiają do wyjścia ani do logu (repo FaktWay jest publiczne).
//
//   KSIEGOWA_TOKEN=… GITHUB_OUTPUT=… node scripts/nocny/karty-ksiegowej.mjs
//
// Kod wyjścia: 0 (także bez tokenu albo bez dostępu: wtedy bez wyjść, raport
// pisze „brak dostępu”), 1 błąd API (job czerwony, raport idzie dalej).
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const REPO_KART = 'FaktWay/ksiegowa';
export const KATALOGI = { czekaNaKsiegowa: 'karty/do-sprawdzenia', zatwierdzone: 'karty/zatwierdzone' };
// Pliki pomocnicze w katalogu, nie karty.
const NIE_KARTA = /^(?:\.|readme(?:\.|$)|indeks(?:\.|$))/i;

/**
 * `ks(sciezka)`: odpowiedź API GitHuba (JSON) albo null przy 404. Brak repo
 * (404) to brak dostępu: null, nie zera. Brak katalogu (git nie trzyma
 * pustych) to zero.
 * @param {{ ks: (sciezka: string) => Promise<unknown> }} opcje
 * @returns {Promise<{ czekaNaKsiegowa: number, zatwierdzone: number } | null>}
 */
export async function policzKarty({ ks }) {
  if ((await ks(`/repos/${REPO_KART}`)) === null) return null;
  /** @type {Record<string, number>} */
  const wynik = {};
  for (const [klucz, katalog] of Object.entries(KATALOGI)) {
    const wpisy = await ks(`/repos/${REPO_KART}/contents/${katalog}?ref=main`);
    if (wpisy === null) {
      wynik[klucz] = 0;
      continue;
    }
    if (!Array.isArray(wpisy)) throw new Error(`${katalog} w repo kart nie jest katalogiem`);
    wynik[klucz] = wpisy.filter((w) => (w?.type === 'file' || w?.type === 'dir') && typeof w.name === 'string' && !NIE_KARTA.test(w.name)).length;
  }
  return { czekaNaKsiegowa: wynik.czekaNaKsiegowa, zatwierdzone: wynik.zatwierdzone };
}

/** Klient API tylko do odczytu; komunikat błędu bez treści odpowiedzi. */
function klient(token) {
  return async (sciezka) => {
    const odpowiedz = await fetch(`https://api.github.com${sciezka}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(20_000),
    });
    if (odpowiedz.status === 404) return null;
    if (!odpowiedz.ok) throw new Error(`GitHub API ${odpowiedz.status} (repo kart)`);
    return odpowiedz.json();
  };
}

async function main() {
  const token = process.env.KSIEGOWA_TOKEN ?? '';
  if (!token) {
    console.log('Karty: brak tokenu KSIEGOWA_ODCZYT_TOKEN, raport pokaże „brak dostępu”.');
    return;
  }
  const liczby = await policzKarty({ ks: klient(token) });
  if (!liczby) {
    console.log('Karty: brak dostępu do repo kart (404), raport pokaże „brak dostępu”.');
    return;
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `czeka=${liczby.czekaNaKsiegowa}\nzatwierdzone=${liczby.zatwierdzone}\n`);
  }
  console.log(`Karty: ${liczby.czekaNaKsiegowa} czeka na księgową AI, ${liczby.zatwierdzone} zatwierdzonych dla strażnika wzorców.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((blad) => {
    console.error(`Karty: błąd: ${blad instanceof Error ? blad.message : String(blad)}`);
    process.exitCode = 1;
  });
}
