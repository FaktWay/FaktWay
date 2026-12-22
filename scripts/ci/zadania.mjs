#!/usr/bin/env node
// Plan zadań etapu 0 (D2, docs/budowa/README.md): walidator pliku
// `docs/budowa/zadania.json` i wybór następnego zadania. Czyste funkcje
// (bramka „Zadania: tylko planista” i testy) oraz wiersz poleceń dla
// `scripts/start-sesji.sh`. Bez zależności spoza Node.
//
//   node scripts/ci/zadania.mjs [plik]          # walidacja (bez pliku: stdin)
//   node scripts/ci/zadania.mjs --nastepne [--otwarte f] [--scalone f] [--galezie f] [--scalone-git f] [--postep f]
//                               [--zajecia f] [--zywe-galezie f] [--kopia znacznik] [--pomin Z-NNN]… [--zajmij] [plik]
//
// `--nastepne` wypisuje w pierwszej linii `zadanie Z-NNN`, `pusty` (lista
// pusta) albo `brak` (nic do wzięcia), w drugiej `galaz <nazwa>` albo
// `galaz -` (wypchnięta gałąź zadania do kontynuacji), w trzeciej
// `moje Z-NNN` (ta sesja już je trzyma), `wygaslo Z-NNN` (jej zajęcie wygasło,
// nikt go nie przejął), `zajmij Z-NNN` (co ma zająć) albo
// `zajmij -`, dalej tekst dla człowieka. Z `--zajmij` tekst mówi tylko o tym jednym zadaniu, a pierwsza
// linia bywa też `naprawa Z-NNN` (jego PR jest czerwony) albo `dopilnuj Z-NNN`
// (własny PR z kontrolami w toku). `--otwarte` i `--scalone` to wynik `gh pr list --json`, a
// `--galezie` to nazwy gałęzi z origin, po jednej w linii, a `--scalone-git`
// tematy commitów z origin/main (scalenia spoza okna gh) (U13: zadanie
// z PR nie jest brane drugi raz, czerwony PR jest pierwszy do naprawy).
// `--postep` to pliki `docs/budowa/postep/*` z origin/main, po jednym w linii: dowód,
// że scalony PR zależności jest na `main`. Bez niego zależność czeka na planistę.
// `--zajecia` to linie `Z-NNN <kopia> <czas>` (kto i kiedy zajął zadanie), `--zywe-galezie`
// linie `<gałąź> <czas>` (ostatni commit spoza main), czasy w sekundach.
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

// ── U13: stan PR i gałęzi budowniczego ──────────────────────────────────
// Status w planie zmienia tylko planista, więc po PR zadania (zanim planista
// ustawi `w-toku` albo `zrobione`) sam plan wskazałby je drugi raz. Start sesji
// dokłada więc listy PR z `gh` i gałęzie `budowa/*` z origin.

/** Gałąź budowniczego `budowa/<id>-<temat>` → id zadania albo null. */
export const GALAZ_ZADANIA = /^budowa\/(Z-\d{3,})(?:-[A-Za-z0-9._/-]*)?$/;
export const idZGalezi = (galaz) => (typeof galaz === 'string' ? (GALAZ_ZADANIA.exec(galaz)?.[1] ?? null) : null);

const PORAZKI = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR']);
const bezSterujacych = (t) => String(t).replace(/[\u0000-\u001f\u007f]/g, '?');

/** Ostatni przebieg każdej kontroli (workflow + nazwa) z `statusCheckRollup` (gh). */
function ostatnieKontrole(rollup) {
  const ostatnie = new Map();
  for (const k of Array.isArray(rollup) ? rollup : []) {
    const nazwa = k?.name ?? k?.context;
    if (typeof nazwa !== 'string' || !nazwa) continue;
    const klucz = `${k.workflowName ?? ''}\u0000${nazwa}`;
    // Przebieg w kolejce albo w toku (gh podaje mu startedAt 0001-01-01) jest najnowszy:
    // ponowienie po porażce nie zostawia PR czerwonego, zanim wystartuje.
    const trwa = k.__typename === 'CheckRun' && k.status && k.status !== 'COMPLETED';
    const czas = trwa ? '9999' : String(k.startedAt ?? k.completedAt ?? '');
    const poprzedni = ostatnie.get(klucz);
    if (!poprzedni || czas >= poprzedni.czas) ostatnie.set(klucz, { czas, nazwa, trwa: Boolean(trwa) || k.state === 'PENDING' || k.state === 'EXPECTED', wynik: String(k.conclusion || k.state || '') });
  }
  return [...ostatnie.values()];
}

/** Czy kontrole PR jeszcze trwają. Pusta lista to PR otwarty przed chwilą. */
export function kontroleWToku(rollup) {
  const ostatnie = ostatnieKontrole(rollup);
  return ostatnie.length === 0 || ostatnie.some((o) => o.trwa);
}

/**
 * Nazwy czerwonych kontroli. Liczy się ostatni przebieg każdej kontroli:
 * porażka naprawiona powtórką nie jest czerwona. W toku, pominięta
 * i neutralna nie są czerwone.
 */
export function czerwoneKontrole(rollup) {
  return [...new Set(ostatnieKontrole(rollup).filter((o) => PORAZKI.has(o.wynik)).map((o) => bezSterujacych(o.nazwa)))].sort();
}

/** Plik postępu zadania na `origin/main`. */
const PLIK_POSTEPU = /^docs\/budowa\/postep\/(Z-\d{3,})\.md$/;

/** Temat commitu scalenia z GitHuba: „Merge pull request #N from właściciel/gałąź”. */
const SCALENIE = /^Merge pull request #(\d+) from [^/\s]+\/(\S+)/;

/**
 * Stan zadań z danych GitHuba: `otwarte` i `scalone` to wynik `gh pr list --json`,
 * `galezie` to nazwy gałęzi z origin. Wynik: Map id → { otwarte: [...], scalone: [numery], galezie: [...] }.
 * Liczą się tylko gałęzie `budowa/<id>-*`.
 * `scaloneZGita` to tematy commitów z `origin/main` (scalenia spoza okna gh), a `postep` to pliki
 * `docs/budowa/postep/<id>.md` z `origin/main`.
 * @param {{ otwarte?: Array<Record<string, unknown>>, scalone?: Array<Record<string, unknown>>, galezie?: string[], scaloneZGita?: string[], postep?: string[] }} [dane]
 */
export function stanZadanZPR({ otwarte = [], scalone = [], galezie = [], scaloneZGita = [], postep = [] } = {}) {
  const stan = new Map();
  const wpis = (id) => {
    if (!stan.has(id)) stan.set(id, { otwarte: [], scalone: [], galezie: [], postep: false });
    return stan.get(id);
  };
  // PR z forka może mieć gałąź o tej samej nazwie: nie blokuje zadania i nie trafia
  // do naprawy (budowniczy nie pracuje na cudzym kodzie).
  for (const pr of otwarte) {
    const id = idZGalezi(pr?.headRefName);
    if (!id || !Number.isInteger(pr.number) || pr.isCrossRepository === true) continue;
    const powody = czerwoneKontrole(pr.statusCheckRollup);
    if (pr.mergeable === 'CONFLICTING') powody.push('konflikt z main');
    wpis(id).otwarte.push({ numer: pr.number, powody, galaz: pr.headRefName, trwa: kontroleWToku(pr.statusCheckRollup) });
  }
  for (const pr of scalone) {
    const id = idZGalezi(pr?.headRefName);
    if (id && Number.isInteger(pr.number) && pr.isCrossRepository !== true) wpis(id).scalone.push(pr.number);
  }
  // Historia main: scalenia sprzed okna `gh pr list` (fail-closed także dla starych PR).
  for (const temat of scaloneZGita) {
    const m = SCALENIE.exec(typeof temat === 'string' ? temat : '');
    const id = m ? idZGalezi(m[2]) : null;
    if (id && !wpis(id).scalone.includes(Number(m[1]))) wpis(id).scalone.push(Number(m[1]));
  }
  for (const g of galezie) {
    const id = idZGalezi(g);
    if (id) wpis(id).galezie.push(g);
  }
  for (const plik of postep) {
    const id = PLIK_POSTEPU.exec(plik)?.[1];
    if (id) wpis(id).postep = true;
  }
  for (const w of stan.values()) w.galezie.sort();
  return stan;
}

// ── Zajmowanie zadania: dwóch budowniczych naraz ────────────────────────
// Zajęcie to commit na `refs/zajete/<id>` na origin (robi go `start-sesji.sh --zajmij`).
// Trzyma zadanie od startu do PR; potem pilnuje go sam PR.

/**
 * Po tylu sekundach bez znaku życia zajęcie wygasa. Zadanie trwa do PR 13-35 minut
 * (grudzień 2026), więc żywa sesja mieści się z dużym zapasem, a po sesji, która
 * padła, zadanie wraca do wzięcia po półtorej godziny; inne są wolne cały czas.
 * Znak życia: zajęcie, ponowny start tej samej sesji, wypchnięty commit na gałęzi zadania.
 */
export const WAZNOSC_ZAJECIA_S = 90 * 60;

/**
 * Kto trzyma które zadanie.
 * @param {{ zajecia?: string[], galezie?: string[], kopia?: string, teraz: number }} dane
 *   `zajecia`: linie `Z-NNN <kopia> <czas>`, `galezie`: linie `<gałąź> <czas>`; `kopia` to znacznik tej kopii repo
 * @returns {Map<string, { moje: boolean, zajeto: number, czas: number, wazneDo: number, zywe: boolean }>}
 *   `zajeto`: samo zajęcie, `czas`: ostatni znak życia (także commit na gałęzi)
 */
export function stanZajec({ zajecia = [], galezie = [], kopia = '', teraz }) {
  const wynik = new Map();
  const wpis = (id, czasTekst, moje, zajecie) => {
    const czas = Number(czasTekst);
    if (!Number.isInteger(czas) || czas <= 0) throw new Error(`zajęcie ${id}: zły czas`);
    const w = wynik.get(id) ?? { moje: false, zajeto: 0, czas: 0 };
    wynik.set(id, { moje: w.moje || moje, zajeto: zajecie ? czas : w.zajeto, czas: Math.max(w.czas, czas) });
  };
  for (const linia of zajecia) {
    const [id, czyja, czas] = linia.split(' ');
    if (!ID.test(id)) throw new Error(`zajęcie z dziwnym id: ${bezSterujacych(id)}`);
    wpis(id, czas, kopia !== '' && czyja === kopia, true);
  }
  for (const linia of galezie) {
    const [galaz, czas] = linia.split(' ');
    const id = idZGalezi(galaz);
    if (id) wpis(id, czas, false, false);
  }
  // Czas z przyszłości (zły zegar) też się kończy: zajęcie nie może trzymać zadania bez końca.
  for (const w of wynik.values()) {
    w.wazneDo = w.czas + WAZNOSC_ZAJECIA_S;
    w.zywe = Math.abs(teraz - w.czas) < WAZNOSC_ZAJECIA_S;
  }
  return wynik;
}

/**
 * Wybór dla startu sesji budowniczego (U13):
 * - `doNaprawy`: otwarty PR zadania niezrobionego z czerwoną kontrolą albo konfliktem (pierwsze do roboty);
 * - `czekajace`: zadania z otwartym zielonym (albo trwającym) PR albo ze scalonym PR, którego planista jeszcze nie oznaczył;
 * - `nastepne`: pierwsze `do-zrobienia` ze spełnionymi zależnościami, bez otwartego i bez scalonego PR;
 *   `galaz` to wypchnięta gałąź `budowa/<id>-*` do kontynuacji (krok 4 `/nastepne-zadanie`) albo null.
 *
 * Zależność jest spełniona, gdy planista oznaczył ją `zrobione` albo gdy jej PR jest już na `main`:
 * planista zmienia statusy raz na tydzień, a następne zadanie nie musi na to czekać. „Na main” to
 * scalony PR i plik postępu na `origin/main` (PR scalony do innej gałęzi albo cofnięty go tam nie ma),
 * bez drugiego, otwartego PR i z własnymi zależnościami spełnionymi (`wstrzymane` trzyma też dalsze
 * zadania). `scaloneZaleznosci` to zależności spełnione tylko w ten sposób. PR mógł być częściowy,
 * więc start sesji każe przeczytać ich postęp, a `zapasowe` to pierwsze dalsze zadanie z zależnościami
 * `zrobione`: bierze się je, gdy w zależności została praca (inaczej kolejka stałaby do planisty).
 *
 * Zajęcia (`stanZajec`): zadanie albo czerwony PR, który trzyma inna żywa sesja, trafia do `zajete`.
 * `moje` to zadanie, przy którym ta sesja zostaje: zajęte przez nią ostatnio (nieważne kiedy, byle nikt
 * go nie przejął), bez PR, z czerwonym PR albo z kontrolami w toku. `pominiete` odkłada zadanie na bok.
 */
export function wybierzZadanie(dane, stan = new Map(), zajecia = new Map(), pominiete = []) {
  const zadania = Array.isArray(dane?.zadania) ? dane.zadania : [];
  const poId = new Map(zadania.map((z) => [z?.id, z]));
  const pusty = { otwarte: [], scalone: [], galezie: [], postep: false };
  const zrobione = (id) => poId.get(id)?.status === 'zrobione';
  // Rekurencja się kończy: plan bez cykli sprawdza wcześniej `sprawdzZadania`.
  const spelniona = (id) => {
    if (zrobione(id)) return true;
    const cel = poId.get(id);
    const s = stan.get(id) ?? pusty;
    const naMain = s.scalone.length > 0 && s.otwarte.length === 0 && s.postep;
    return naMain && (cel?.status === 'do-zrobienia' || cel?.status === 'w-toku') && (cel.zalezy_od ?? []).every(spelniona);
  };
  const doNaprawy = [];
  const czekajace = [];
  const zajete = [];
  let moje = null;
  let nastepne = null;
  let zapasowe = null;
  const zostaje = (rodzaj, zadanie, reszta) => {
    // Data zajęcia, nie commita: nowy commit na gałęzi odłożonego zadania nie przestawia sesji.
    const { zajeto, zywe } = zajecia.get(zadanie.id);
    if (!moje || zajeto >= moje.zajeto) moje = { rodzaj, zadanie, zajeto, zywe, ...reszta };
  };
  for (const z of zadania) {
    if (z?.status !== 'do-zrobienia' && z?.status !== 'w-toku') continue;
    const s = stan.get(z.id) ?? pusty;
    const zajecie = zajecia.get(z.id);
    const cudze = Boolean(zajecie) && !zajecie.moje && zajecie.zywe;
    const wlasne = Boolean(zajecie?.moje) && !pominiete.includes(z.id);
    const czerwony = s.otwarte.find((p) => p.powody.length > 0);
    if (czerwony) {
      const naprawa = { numer: czerwony.numer, powody: czerwony.powody, galaz: czerwony.galaz };
      if (cudze) zajete.push({ zadanie: z, wazneDo: zajecie.wazneDo });
      else if (!pominiete.includes(z.id)) doNaprawy.push({ zadanie: z, ...naprawa });
      if (wlasne) zostaje('naprawa', z, naprawa);
    } else if (s.otwarte.length > 0) {
      czekajace.push({ zadanie: z, numer: s.otwarte[0].numer, scalony: false });
      const trwa = s.otwarte.find((p) => p.trwa);
      if (wlasne && trwa) zostaje('dopilnuj', z, { numer: trwa.numer, galaz: trwa.galaz });
    } else if (s.scalone.length > 0) czekajace.push({ zadanie: z, numer: Math.max(...s.scalone), scalony: true });
    else {
      const wolne = z.status === 'do-zrobienia' && (z.zalezy_od ?? []).every(spelniona);
      const scaloneZaleznosci = (z.zalezy_od ?? []).filter((id) => !zrobione(id) && spelniona(id)).map((id) => ({ id, numer: Math.max(...stan.get(id).scalone) }));
      const wybor = { zadanie: z, galaz: s.galezie[0] ?? null, scaloneZaleznosci };
      if (wlasne) zostaje('zadanie', z, wybor);
      if (!wolne || pominiete.includes(z.id)) continue;
      if (cudze) zajete.push({ zadanie: z, wazneDo: zajecie.wazneDo });
      else if (!nastepne) nastepne = wybor;
      else if (!zapasowe && scaloneZaleznosci.length === 0) zapasowe = z;
    }
  }
  if (moje?.rodzaj === 'zadanie') {
    if (moje.zadanie !== nastepne?.zadanie && nastepne?.scaloneZaleznosci.length === 0) zapasowe = nastepne.zadanie;
    nastepne = { zadanie: moje.zadanie, galaz: moje.galaz, scaloneZaleznosci: moje.scaloneZaleznosci };
  }
  return {
    doNaprawy,
    czekajace,
    zajete,
    moje,
    nastepne: nastepne && { ...nastepne, zapasowe: nastepne.scaloneZaleznosci.length > 0 ? zapasowe : null },
  };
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

const NAJWIECEJ_POZYCJI = 5;

const Z_WARTOSCIA = ['--otwarte', '--scalone', '--galezie', '--scalone-git', '--postep', '--zajecia', '--zywe-galezie', '--kopia'];

/** Argumenty: opis na górze pliku. */
function czytajArgumenty(argv) {
  const opcje = { nastepne: false, zajmij: false, pomin: [], kopia: '', plik: null };
  for (const nazwa of Z_WARTOSCIA) opcje[nazwa.slice(2)] ??= null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--nastepne') opcje.nastepne = true;
    else if (a === '--zajmij') opcje.zajmij = true;
    else if (a === '--pomin') opcje.pomin.push(argv[++i] ?? '');
    else if (Z_WARTOSCIA.includes(a)) opcje[a.slice(2)] = argv[++i] ?? '';
    else opcje.plik = a;
  }
  return opcje;
}

/** Stan PR z plików (fail-closed: zły plik to błąd, nie „brak PR”). */
function czytajStanPR(opcje) {
  const lista = (plik, co) => {
    if (opcje[plik] === null) return [];
    const dane = JSON.parse(readFileSync(opcje[plik], 'utf8'));
    if (!Array.isArray(dane)) throw new Error(`${co}: oczekiwana lista PR z gh`);
    return dane;
  };
  const linie = (plik) => (opcje[plik] === null ? [] : readFileSync(opcje[plik], 'utf8').split('\n').map((l) => l.trim()).filter(Boolean));
  const zajecia = stanZajec({ zajecia: linie('zajecia'), galezie: linie('zywe-galezie'), kopia: opcje.kopia, teraz: Math.floor(Date.now() / 1000) });
  const stan = stanZadanZPR({
    otwarte: lista('otwarte', 'otwarte PR'),
    scalone: lista('scalone', 'scalone PR'),
    galezie: linie('galezie'),
    scaloneZGita: linie('scalone-git'),
    postep: linie('postep'),
  });
  return { stan, zajecia };
}

const GODZINA = new Intl.DateTimeFormat('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit' });
const godzina = (sekundy) => GODZINA.format(new Date(sekundy * 1000));

function main(argv) {
  const opcje = czytajArgumenty(argv);
  let tekst;
  try {
    tekst = readFileSync(opcje.plik ?? 0, 'utf8');
  } catch (e) {
    console.error(`Nie da się odczytać planu zadań: ${e.message}`);
    return 1;
  }
  const { dane, bledy } = czytajZadania(tekst);
  if (bledy.length > 0) {
    console.error(`Plan zadań niepoprawny:\n${bledy.map((b) => `- ${b}`).join('\n')}`);
    return 1;
  }
  if (!opcje.nastepne) {
    console.log(`Plan zadań poprawny (${dane.zadania.length} zadań).`);
    return 0;
  }
  let odczyt;
  try {
    odczyt = czytajStanPR(opcje);
  } catch (e) {
    console.error(`Nie da się odczytać stanu PR zadań: ${bezSterujacych(e.message)}`);
    return 1;
  }
  const { doNaprawy, czekajace, zajete, moje, nastepne } = wybierzZadanie(dane, odczyt.stan, odczyt.zajecia, opcje.pomin);
  // Własne zadanie, potem czerwony PR bez opiekuna, potem następne z planu.
  const cel = moje ?? (doNaprawy.length > 0 ? { rodzaj: 'naprawa', ...doNaprawy[0] } : nastepne && { rodzaj: 'zadanie', ...nastepne });
  const tylkoPR = opcje.zajmij && cel && cel.rodzaj !== 'zadanie';
  // Jedna linia na pole: nowa linia w tekście planu nie udaje pierwszej linii wyniku.
  const linia = (t) => t.replace(/\s+/g, ' ').trim();
  const wyjscie = [];
  if (dane.zadania.length === 0) wyjscie.push('pusty');
  else if (tylkoPR) wyjscie.push(`${cel.rodzaj} ${cel.zadanie.id}`);
  else if (!nastepne) wyjscie.push('brak');
  else wyjscie.push(`zadanie ${nastepne.zadanie.id}`);
  wyjscie.push(`galaz ${(tylkoPR ? cel.galaz : nastepne?.galaz) ?? '-'}`);
  wyjscie.push(`${!moje ? 'zajmij' : moje.zywe ? 'moje' : 'wygaslo'} ${cel?.zadanie.id ?? '-'}`);
  // Z `--zajmij` tylko to, co sesja zajmuje; bez niego cały obraz.
  const naprawy = opcje.zajmij ? (cel?.rodzaj === 'naprawa' ? [cel] : []) : doNaprawy;
  if (naprawy.length > 0) {
    wyjscie.push('Najpierw napraw PR zadań z czerwoną kontrolą albo konfliktem (ta sama gałąź, bez nowego PR):');
    for (const n of naprawy.slice(0, NAJWIECEJ_POZYCJI)) wyjscie.push(`  - ${n.zadanie.id} (PR #${n.numer}): ${n.powody.join(', ')}`);
    if (naprawy.length > NAJWIECEJ_POZYCJI) wyjscie.push(`  - i ${naprawy.length - NAJWIECEJ_POZYCJI} więcej`);
  }
  if (cel?.rodzaj === 'dopilnuj') wyjscie.push(`Twój PR #${cel.numer} (${cel.zadanie.id}) ma jeszcze kontrole w toku: dopilnuj ich, zanim weźmiesz następne zadanie.`);
  if (zajete.length > 0) {
    const opis = zajete.slice(0, NAJWIECEJ_POZYCJI).map((x) => `${x.zadanie.id} (do ${godzina(x.wazneDo)})`).join(', ');
    wyjscie.push(`Zajęte przez inne sesje: ${opis}${zajete.length > NAJWIECEJ_POZYCJI ? ' i więcej' : ''}.`);
  }
  if (czekajace.length > 0) {
    const opis = czekajace
      .slice(0, NAJWIECEJ_POZYCJI)
      .map((c) => `${c.zadanie.id} (#${c.numer}${c.scalony ? ', scalony, czeka na planistę' : ''})`)
      .join(', ');
    wyjscie.push(`Mają już PR, nie bierz ich drugi raz: ${opis}${czekajace.length > NAJWIECEJ_POZYCJI ? ' i więcej' : ''}.`);
  }
  if (nastepne && !tylkoPR) {
    const z = nastepne.zadanie;
    const opis = linia(z.opis);
    wyjscie.push('Następne zadanie z docs/budowa/zadania.json:', `  ${z.id}: ${linia(z.tytul)}`);
    // Przed opisem i kryteriami: `start-sesji.sh` pokazuje tylko pierwsze 40 linii.
    const zamiast = nastepne.zapasowe ? ` i weź ${nastepne.zapasowe.id}` : '';
    const jak = nastepne.zapasowe && opcje.zajmij ? ` (bash scripts/start-sesji.sh --zajmij${[...opcje.pomin, z.id].map((id) => ` --pomin ${id}`).join('')})` : '';
    for (const { id, numer } of nastepne.scaloneZaleznosci)
      wyjscie.push(
        `  Zależność ${id} (#${numer}) jest scalona, ale planista jeszcze jej nie oznaczył: przeczytaj docs/budowa/postep/${id}.md. Gdy została tam praca, której to zadanie potrzebuje, nie zaczynaj go, napisz to w raporcie${zamiast}${jak}.`,
      );
    if (opis) wyjscie.push(`  Opis: ${opis}`);
    if (z.kryteria.length) wyjscie.push('  Kryteria:', ...z.kryteria.map((k) => `    - ${linia(k)}`));
  }
  console.log(wyjscie.join('\n'));
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
