#!/usr/bin/env node
// Plan zadań etapu 0 (D2, docs/budowa/README.md): walidator pliku
// `docs/budowa/zadania.json` i wybór następnego zadania. Czyste funkcje
// (bramka „Zadania: tylko planista” i testy) oraz wiersz poleceń dla
// `scripts/start-sesji.sh`. Bez zależności spoza Node.
//
//   node scripts/ci/zadania.mjs [plik]          # walidacja (bez pliku: stdin)
//   node scripts/ci/zadania.mjs --nastepne [plik]
//
// `--nastepne` wypisuje w pierwszej linii `zadanie Z-NNN`, `pusty` (lista
// pusta) albo `brak` (nic do wzięcia), dalej tekst dla człowieka.
// Kod wyjścia: 0 plan poprawny, 1 plan niepoprawny (powody na stderr).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const STATUSY = ['do-zrobienia', 'w-toku', 'zrobione', 'wstrzymane'];
/** Identyfikator zadania (Z- i co najmniej 3 cyfry). Ten sam wzór sprawdza Recenzja AI (`recenzja-ai.mjs`). */
export const ID_ZADANIA = /^Z-\d{3,}$/;
const ID = ID_ZADANIA;
const POLA = ['id', 'tytul', 'status', 'zalezy_od', 'opis', 'kryteria'];
const tablicaTekstow = (w) => Array.isArray(w) && w.every((x) => typeof x === 'string');
const opisz = (w) => JSON.stringify(w)?.slice(0, 60) ?? String(w);

/** Lista błędów planu (pusta = poprawny). */
export function sprawdzZadania(dane) {
  if (!dane || typeof dane !== 'object' || Array.isArray(dane)) return ['plan musi być obiektem JSON {"wersja":1,"zadania":[…]}'];
  const bledy = [];
  if (dane.wersja !== 1) bledy.push(`wersja musi być 1, jest ${opisz(dane.wersja)}`);
  if (!Array.isArray(dane.zadania)) return [...bledy, 'pole "zadania" musi być listą'];

  const poId = new Map();
  dane.zadania.forEach((z, i) => {
    if (!z || typeof z !== 'object' || Array.isArray(z)) return bledy.push(`zadanie nr ${i + 1}: musi być obiektem`);
    const kto = typeof z.id === 'string' && z.id ? z.id : `zadanie nr ${i + 1}`;
    if (typeof z.id !== 'string' || !ID.test(z.id)) bledy.push(`${kto}: id ${opisz(z.id)} nie pasuje do Z-001 (Z- i co najmniej 3 cyfry)`);
    else if (poId.has(z.id)) bledy.push(`powtórzone id ${z.id}`);
    else poId.set(z.id, z);
    for (const pole of Object.keys(z)) if (!POLA.includes(pole)) bledy.push(`${kto}: nieznane pole ${pole} (dozwolone: ${POLA.join(', ')})`);
    if (typeof z.tytul !== 'string' || !z.tytul.trim()) bledy.push(`${kto}: pole tytul musi być niepustym tekstem`);
    if (typeof z.opis !== 'string') bledy.push(`${kto}: pole opis musi być tekstem`);
    if (!STATUSY.includes(z.status)) bledy.push(`${kto}: status ${opisz(z.status)} nieznany (dozwolone: ${STATUSY.join(', ')})`);
    if (!tablicaTekstow(z.zalezy_od)) bledy.push(`${kto}: pole zalezy_od musi być listą id`);
    if (!tablicaTekstow(z.kryteria)) bledy.push(`${kto}: pole kryteria musi być listą tekstów`);
  });

  const zaleznosci = (z) => (tablicaTekstow(z.zalezy_od) ? z.zalezy_od : []);
  for (const z of poId.values()) {
    for (const d of zaleznosci(z)) {
      const cel = poId.get(d);
      if (!cel) bledy.push(`${z.id}: zależy od ${d}, którego nie ma w planie`);
      else if ((z.status === 'w-toku' || z.status === 'zrobione') && cel.status !== 'zrobione')
        bledy.push(`${z.id}: status ${z.status}, a zależność ${d} ma status ${cel.status} (musi być zrobione)`);
    }
  }

  // Cykl: przeszukiwanie w głąb; „w drodze” = na bieżącej ścieżce.
  const stan = new Map();
  const zgloszone = new Set();
  const odwiedz = (id, droga) => {
    if (stan.get(id) === 'gotowe' || !poId.has(id)) return;
    if (stan.get(id) === 'w drodze') {
      const cykl = [...droga.slice(droga.indexOf(id)), id];
      const klucz = [...new Set(cykl)].sort().join(',');
      if (!zgloszone.has(klucz)) bledy.push(`cykl zależności: ${cykl.join(' -> ')}`);
      zgloszone.add(klucz);
      return;
    }
    stan.set(id, 'w drodze');
    for (const d of zaleznosci(poId.get(id))) odwiedz(d, [...droga, id]);
    stan.set(id, 'gotowe');
  };
  for (const id of poId.keys()) odwiedz(id, []);
  // Teksty z planu (klucze, id) bez znaków sterujących: jeden błąd = jedna linia logu.
  return bledy.map((b) => b.replace(/[\u0000-\u001f\u007f]/g, '?'));
}

/** Pierwsze zadanie `do-zrobienia`, którego wszystkie zależności są `zrobione`; inaczej null. */
export function nastepneZadanie(dane) {
  const zadania = Array.isArray(dane?.zadania) ? dane.zadania : [];
  const status = new Map(zadania.map((z) => [z?.id, z?.status]));
  return zadania.find((z) => z?.status === 'do-zrobienia' && (z.zalezy_od ?? []).every((d) => status.get(d) === 'zrobione')) ?? null;
}

/** Tekst pliku → { dane, bledy }. */
export function czytajZadania(tekst) {
  let dane;
  try {
    dane = JSON.parse(tekst);
  } catch (e) {
    // Komunikat V8 cytuje kawałek treści (z nowymi liniami): bez znaków sterujących.
    return { dane: null, bledy: [`plik nie jest poprawnym JSON: ${e.message.replace(/[\u0000-\u001f\u007f]/g, '?')}`] };
  }
  return { dane, bledy: sprawdzZadania(dane) };
}

function main(argv) {
  const nastepne = argv.includes('--nastepne');
  const plik = argv.find((a) => a !== '--nastepne');
  let tekst;
  try {
    tekst = readFileSync(plik ?? 0, 'utf8');
  } catch (e) {
    console.error(`Nie da się odczytać planu zadań: ${e.message}`);
    return 1;
  }
  const { dane, bledy } = czytajZadania(tekst);
  if (bledy.length > 0) {
    console.error(`Plan zadań niepoprawny:\n${bledy.map((b) => `- ${b}`).join('\n')}`);
    return 1;
  }
  if (!nastepne) {
    console.log(`Plan zadań poprawny (${dane.zadania.length} zadań).`);
    return 0;
  }
  const z = nastepneZadanie(dane);
  if (dane.zadania.length === 0) console.log('pusty');
  else if (!z) console.log('brak');
  else {
    // Jedna linia na pole: nowa linia w tekście planu nie udaje pierwszej linii wyniku.
    const linia = (t) => t.replace(/\s+/g, ' ').trim();
    const kryteria = z.kryteria.map((k) => `  - ${linia(k)}`);
    const opis = linia(z.opis);
    console.log([`zadanie ${z.id}`, `${z.id}: ${linia(z.tytul)}`, ...(opis ? [`Opis: ${opis}`] : []), ...(kryteria.length ? ['Kryteria:', ...kryteria] : [])].join('\n'));
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
