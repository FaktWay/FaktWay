#!/usr/bin/env node
// Raport dnia o 7:00 na Telegram (docs/runbooks/raport-dnia.md, zadanie D4 z docs/budowa/etap-0.md).
//
// Co weszło do main w 24 h, co stoi i dlaczego, nocny pełny zestaw E2E i STOP, nowe
// błędy z Sentry, zużycie limitu, karty, pytania do właściciela. Krótko,
// prostym językiem, zwykły tekst. Awaria jednego źródła daje w jego sekcji
// „brak danych: <powód>”, reszta raportu idzie dalej. Wysyła przez
// scripts/nocny/telegram.mjs (NOCNY_TELEGRAM_TOKEN, TELEGRAM_CHAT_IDS); bez
// nich wypisuje raport do dziennika i kończy kodem 0 z ostrzeżeniem.
// GitHub tylko przez REST (`gh api`, w Actions token z GH_TOKEN).
// Tokenów nie wypisuje nigdzie.
//
// Użycie:
//   node scripts/nocny/raport-dnia.mjs --podglad    raport na ekran, bez wysyłki i bez bramki godziny
//   node scripts/nocny/raport-dnia.mjs              wysyła tylko o 7:00 w Warszawie (harmonogram ma dwa crony UTC)
//   node scripts/nocny/raport-dnia.mjs --zawsze     wysyła o każdej porze (ręczne uruchomienie)
//   opcja --repo właściciel/nazwa (domyślnie GITHUB_REPOSITORY albo FaktWay/FaktWay)

import { pathToFileURL } from 'node:url';

import { wyrzuceniaZKomentarzy } from '../ci/automat-scalania.mjs';
import { ETYKIETA_SCAL, lista, najnowszePrzebiegi, utworzApi, wszystkieStrony } from './bramka-scalenia.mjs';
import { glowna as telegram, ukryjToken } from './telegram.mjs';

export const GODZINA_RAPORTU = 7;
const NAJWYZEJ_WESZLO = 8;
const NAJWYZEJ_SPRAWDZANYCH_PR = 60;
/**
 * Kontrole, które czerwienieją m.in. bez etykiet zgody od właściciela. Straż pada też z innych
 * powodów (karta, czerwony test R1, osłabiona mapa), a jej powód jest tylko w dzienniku przebiegu,
 * więc raport pisze „czerwone tylko kontrole zgód” i prosi o sprawdzenie, nie o nadanie etykiet.
 */
export const KONTROLE_ZGOD = ['Filtr: straż', 'Agent guard'];
const CZERWONE = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);
const SEKRETY = ['GH_TOKEN', 'GITHUB_TOKEN', 'SENTRY_AUTH_TOKEN', 'NOCNY_TELEGRAM_TOKEN'];

const zegarWarszawy = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Warsaw', hour: '2-digit', hourCycle: 'h23' });
const dataWarszawy = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit' });

export const godzinaWarszawy = (data) => Number(zegarWarszawy.format(data));
export const czasNaRaport = (data) => godzinaWarszawy(data) === GODZINA_RAPORTU;

/**
 * Chwila z harmonogramu („M H * * *”, UTC) w dniu `teraz`. Bramka liczy godzinę
 * z niej, nie z chwili startu: cron 05:00 UTC opóźniony zimą o ponad godzinę
 * nie wyśle raportu drugi raz obok crona 06:00 UTC.
 */
export function czasZCronu(cron, teraz) {
  const pola = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(String(cron ?? '').trim());
  if (!pola) return null;
  const chwila = new Date(Date.UTC(teraz.getUTCFullYear(), teraz.getUTCMonth(), teraz.getUTCDate(), Number(pola[2]), Number(pola[1])));
  return chwila > teraz ? new Date(chwila.getTime() - 24 * 3600 * 1000) : chwila;
}

export function skroc(tekst, ile = 60) {
  const jedna = String(tekst ?? '').replace(/\s+/g, ' ').trim();
  return jedna.length > ile ? `${jedna.slice(0, ile - 1).trimEnd()}…` : jedna;
}

const numery = (oceny) => lista(oceny.map((o) => `#${o.numer}`), 10);

// ---------------------------------------------------------------------------
// Sekcje (czyste funkcje: dane wchodzą, tekst wychodzi)

export function sekcjaWeszlo(prs) {
  if (prs.length === 0) return 'Co weszło (24 h): nic';
  const linie = prs.slice(0, NAJWYZEJ_WESZLO).map((pr) => `#${pr.number} ${skroc(pr.title)}`);
  if (prs.length > NAJWYZEJ_WESZLO) linie.push(`i ${prs.length - NAJWYZEJ_WESZLO} więcej`);
  return [`Co weszło (24 h): ${prs.length}`, ...linie].join('\n');
}

/**
 * Dlaczego otwarty PR stoi: pierwszy powód w kolejności ważności.
 * @param {{ pr: any, przebiegi: any[], recenzje: any[], komentarze?: any[] }} dane
 */
export function powodPostoju({ pr, przebiegi, recenzje, komentarze = [] }) {
  const numer = pr.number;
  if ((pr.labels ?? []).some((e) => e.name === 'wstrzymaj')) return { numer, rodzaj: 'wstrzymane' };
  if (pr.mergeable === false || pr.mergeable_state === 'dirty') return { numer, rodzaj: 'konflikt' };
  const ostatniaOsoby = new Map();
  for (const r of [...(recenzje ?? [])].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))) {
    if (r.state !== 'COMMENTED') ostatniaOsoby.set(r.user?.login, r.state);
  }
  if ([...ostatniaOsoby.values()].includes('CHANGES_REQUESTED')) return { numer, rodzaj: 'poprawki' };
  const najnowsze = [...najnowszePrzebiegi(przebiegi).values()];
  const czerwone = najnowsze.filter((p) => p.status === 'completed' && CZERWONE.has(p.conclusion)).map((p) => p.name);
  const inne = czerwone.filter((nazwa) => !KONTROLE_ZGOD.includes(nazwa));
  if (inne.length > 0) return { numer, rodzaj: 'czerwone', kontrole: inne };
  if (czerwone.length > 0) return { numer, rodzaj: 'zgody' };
  if (najnowsze.length === 0) return { numer, rodzaj: 'nie ruszyły' };
  if (najnowsze.some((p) => p.status !== 'completed')) return { numer, rodzaj: 'w toku' };
  // Kolejka wyrzuciła PR na tym commicie (znacznik w komentarzu automatu scalania), a `scal` na nim nie ma:
  // drugie wyrzucenie, ręczne wyjęcie albo maszyneria, więc automat sam go nie wpisze (docs/runbooks/scalanie-pr.md).
  const { razy } = wyrzuceniaZKomentarzy(komentarze, pr.head?.sha);
  if (razy > 0 && !(pr.labels ?? []).some((e) => e.name === ETYKIETA_SCAL)) return { numer, rodzaj: 'wyrzucone', razy };
  return { numer, rodzaj: 'gotowe' };
}

const GRUPY_POSTOJU = [
  ['wstrzymane', 'wstrzymane etykietą'],
  ['konflikt', 'konflikt z main'],
  ['poprawki', 'prośba o poprawki'],
  ['czerwone', 'czerwone kontrole'],
  ['zgody', 'czerwone tylko kontrole zgód (straż, Agent guard)'],
  ['w toku', 'kontrole w toku'],
  ['nie ruszyły', 'kontrole jeszcze nie ruszyły'],
  ['wyrzucone', 'wypadły z kolejki scalania i nie wróciły (powód w komentarzu PR)'],
  ['gotowe', 'zielone, czekają na scalenie'],
];

/** `wszystkich`: liczba otwartych PR, gdy sprawdzono tylko część z nich. */
export function sekcjaStoi(oceny, wszystkich = oceny.length) {
  if (wszystkich === 0) return 'Co stoi: nic';
  const linie = [`Co stoi: ${wszystkich}${wszystkich > oceny.length ? ` (sprawdzone ${oceny.length})` : ''}`];
  for (const [rodzaj, opis] of GRUPY_POSTOJU) {
    const grupa = oceny.filter((o) => o.rodzaj === rodzaj);
    if (rodzaj !== 'czerwone') {
      if (grupa.length > 0) linie.push(`${opis}: ${numery(grupa)}`);
      continue;
    }
    // Czerwone według pierwszej czerwonej kontroli: najwyżej 3 linie, reszta razem.
    const wedlugKontroli = new Map();
    for (const o of grupa) wedlugKontroli.set(o.kontrole[0], [...(wedlugKontroli.get(o.kontrole[0]) ?? []), o]);
    const grupy = [...wedlugKontroli].sort((a, b) => b[1].length - a[1].length);
    for (const [kontrola, prs] of grupy.slice(0, 3)) linie.push(`${opis} „${skroc(kontrola, 40)}”: ${numery(prs)}`);
    const reszta = grupy.slice(3).flatMap(([, prs]) => prs);
    if (reszta.length > 0) linie.push(`${opis}, inne: ${numery(reszta)}`);
  }
  return linie.join('\n');
}

export function sekcjaSrodowisko(stop) {
  if (stop == null) return 'STOP na main: nie';
  const pierwsza = String(stop).split('\n').map((l) => l.trim()).find(Boolean) ?? 'bez opisu';
  return `STOP na main: tak, ${skroc(pierwsza, 120)}`;
}

/**
 * Nocny pełny zestaw E2E (C1): ostatni przebieg z 24 h, liczby z adnotacji joba testów
 * (bez niej tylko wynik joba), błąd joba „Zapis STOP” i otwarty PR z gałęzi stop/*.
 * @param {{ przebieg: { status: string, html_url: string } | null,
 *   wynik?: { status: string, failed: number, total: number } | null,
 *   zestaw?: string | null, zapisStop?: string | null, prStop: number[] }} dane
 */
export function sekcjaNoc({ przebieg, wynik = null, zestaw = null, zapisStop = null, prStop }) {
  const naglowek = 'Nocny pełny zestaw E2E';
  if (!przebieg) return `${naglowek}: brak przebiegu w 24 h`;
  const link = skroc(przebieg.html_url, 120);
  let stan;
  if (przebieg.status !== 'completed') stan = 'w toku';
  else if (wynik) {
    const zielony = wynik.status === 'zielony';
    const liczby = zielony ? `${wynik.total} testów` : wynik.total > 0 ? `${wynik.failed} z ${wynik.total} testów` : 'testy nie ruszyły';
    stan = `${zielony ? 'zielony' : 'czerwony'}, ${liczby}`;
  } else stan = zestaw === 'success' ? 'zielony' : 'czerwony';
  const linie = [`${naglowek}: ${stan}, ${link}`];
  if (zapisStop === 'failure') linie.push('Zapis STOP: błąd, PR z plikiem STOP nie powstał (szczegóły w przebiegu)');
  if (prStop.length > 0) linie.push(`PR zapisu STOP czeka: ${lista(prStop.map((n) => `#${n}`), 5)}`);
  return linie.join('\n');
}

export function sekcjaSentry(problemy) {
  if (problemy == null) return 'Nowe błędy z Sentry: brak dostępu (sekret do dodania)';
  if (problemy.length === 0) return 'Nowe błędy z Sentry: brak';
  const top = [...problemy].sort((a, b) => Number(b.count) - Number(a.count)).slice(0, 3);
  const ile = problemy.length >= 100 ? '100 lub więcej' : String(problemy.length);
  return [`Nowe błędy z Sentry: ${ile}`, ...top.map((p) => `${skroc(p.title)} (${p.count} razy)`)].join('\n');
}

export const sekcjaLimit = (limit) => `Zużycie limitu: ${limit ? skroc(limit, 100) : 'brak danych'}`;

export function sekcjaKarty(karty) {
  if (karty == null) return 'Karty: brak dostępu do repo kart';
  return `Karty: ${karty.czekaNaKsiegowa} czeka na księgową AI, ${karty.zatwierdzone} zatwierdzonych dla strażnika wzorców`;
}

export function sekcjaPytania({ pytania, oceny }) {
  const linie = pytania
    .filter((p) => !p.pull_request)
    .slice(0, 3)
    .map((p) => `#${p.number} ${skroc(p.title)}`);
  const prZPytaniem = pytania.filter((p) => p.pull_request).map((p) => ({ numer: p.number }));
  if (prZPytaniem.length > 0) linie.push(`PR z pytaniem: ${numery(prZPytaniem)}`);
  const zgody = oceny.filter((o) => o.rodzaj === 'zgody');
  if (zgody.length > 0) linie.push(`sprawdź, czy czekają na Twoje etykiety: ${numery(zgody)}`);
  return linie.length === 0 ? 'Pytania do właściciela: brak' : ['Pytania do właściciela:', ...linie].join('\n');
}

/** Cały raport. `wyniki`: dla każdego źródła { ok: true, dane } albo { ok: false, powod }. */
export function zbudujRaport({ teraz, wyniki }) {
  const sekcja = (klucz, naglowek, rysuj) => {
    const wynik = wyniki[klucz];
    return wynik?.ok ? rysuj(wynik.dane) : `${naglowek}: brak danych: ${skroc(wynik?.powod ?? 'brak źródła', 80)}`;
  };
  const oceny = wyniki.stoi?.ok ? wyniki.stoi.dane.oceny : [];
  return [
    `FaktWay, raport dnia ${dataWarszawy.format(teraz)}`,
    sekcja('weszlo', 'Co weszło (24 h)', sekcjaWeszlo),
    sekcja('stoi', 'Co stoi', ({ oceny: o, wszystkich }) => sekcjaStoi(o, wszystkich)),
    [
      sekcja('noc', 'Nocny pełny zestaw E2E', sekcjaNoc),
      sekcja('srodowisko', 'STOP na main', sekcjaSrodowisko),
      sekcja('sentry', 'Nowe błędy z Sentry', sekcjaSentry),
      sekcja('limit', 'Zużycie limitu', sekcjaLimit),
      sekcja('karty', 'Karty', sekcjaKarty),
    ].join('\n'),
    sekcja('pytania', 'Pytania do właściciela', (pytania) => sekcjaPytania({ pytania, oceny })),
  ].join('\n\n');
}

// ---------------------------------------------------------------------------
// Źródła

async function weszlo({ api, repo, teraz }) {
  // Okno kończy się w chwili z harmonogramu (`teraz` z glowna), więc okna kolejnych dni stykają się mimo opóźnień.
  const od = teraz.getTime() - 24 * 3600 * 1000;
  // Lista po dacie zmiany: kolejne strony, dopóki ostatni PR na stronie zmienił się w ostatniej dobie.
  const zamkniete = [];
  for (let strona = 1; strona <= 10; strona++) {
    const partia = await api(`repos/${repo}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=${strona}`);
    zamkniete.push(...partia);
    if (partia.length < 100 || Date.parse(partia.at(-1).updated_at) < od) break;
  }
  return zamkniete
    .filter((pr) => pr.merged_at && Date.parse(pr.merged_at) >= od && Date.parse(pr.merged_at) < teraz.getTime())
    .sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at));
}

async function stoi({ api, repo }) {
  const otwarte = (await wszystkieStrony(api, `repos/${repo}/pulls?state=open&base=main`)).filter((pr) => !pr.draft);
  const oceny = [];
  for (const krotki of otwarte.slice(0, NAJWYZEJ_SPRAWDZANYCH_PR)) {
    const pr = await api(`repos/${repo}/pulls/${krotki.number}`);
    const przebiegi = await wszystkieStrony(api, `repos/${repo}/commits/${pr.head.sha}/check-runs`, 'check_runs');
    const recenzje = await wszystkieStrony(api, `repos/${repo}/pulls/${krotki.number}/reviews`);
    const komentarze = await wszystkieStrony(api, `repos/${repo}/issues/${krotki.number}/comments`);
    oceny.push(powodPostoju({ pr, przebiegi, recenzje, komentarze }));
  }
  return { oceny, wszystkich: otwarte.length };
}

async function srodowisko({ api, repo }) {
  const plik = await api(`repos/${repo}/contents/STOP?ref=main`, { dopusc404: true });
  return plik ? Buffer.from(plik.content ?? '', 'base64').toString('utf8') : null;
}

// Nazwy jobów z .github/workflows/e2e-noc.yml (tests/unit/ci-e2e-noc.test.ts pilnuje zgodności).
export const JOB_TESTOW = 'E2E: pełny zestaw (noc)';
export const JOB_ZAPISU_STOP = 'Zapis STOP';

async function noc({ api, repo, teraz }) {
  const od = teraz.getTime() - 24 * 3600 * 1000;
  const { workflow_runs: przebiegi = [] } = await api(`repos/${repo}/actions/workflows/e2e-noc.yml/runs?branch=main&per_page=30`);
  const przebieg = przebiegi
    .filter((p) => ['schedule', 'workflow_dispatch'].includes(p.event) && Date.parse(p.created_at) >= od && Date.parse(p.created_at) < teraz.getTime())
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  let wynik = null;
  let zestaw = null;
  let zapisStop = null;
  if (przebieg?.status === 'completed') {
    const { jobs = [] } = await api(`repos/${repo}/actions/runs/${przebieg.id}/jobs?per_page=20`);
    const testy = jobs.find((j) => j.name === JOB_TESTOW);
    zestaw = testy?.conclusion ?? null;
    zapisStop = jobs.find((j) => j.name === JOB_ZAPISU_STOP)?.conclusion ?? null;
    if (testy) {
      const adnotacja = (await api(`repos/${repo}/check-runs/${testy.id}/annotations?per_page=50`)).find((a) => a.title === 'e2e-noc-wynik');
      try {
        const dane = adnotacja ? JSON.parse(adnotacja.message) : null;
        if (dane && ['zielony', 'czerwony'].includes(dane.status)) wynik = { status: dane.status, failed: Number(dane.failed) || 0, total: Number(dane.total) || 0 };
      } catch {
        wynik = null;
      }
    }
  }
  const prStop = (await wszystkieStrony(api, `repos/${repo}/pulls?state=open&base=main`))
    .filter((pr) => String(pr.head?.ref ?? '').startsWith('stop/') && pr.head?.repo?.full_name === repo)
    .map((pr) => pr.number);
  return { przebieg: przebieg ? { status: przebieg.status, html_url: przebieg.html_url } : null, wynik, zestaw, zapisStop, prStop };
}

/** Problemy Sentry widziane pierwszy raz w ostatnich 24 h (API tylko do odczytu). Bez konfiguracji: null. */
async function sentry({ env, fetch }) {
  const { SENTRY_AUTH_TOKEN: token, SENTRY_ORG: org, SENTRY_PROJECT: projekt } = env;
  if (!token || !org || !projekt) return null;
  const baza = (env.SENTRY_URL || 'https://sentry.io').replace(/\/+$/, '');
  const zapytanie = new URLSearchParams({ query: 'is:unresolved firstSeen:-24h', statsPeriod: '24h', limit: '100' });
  const odpowiedz = await fetch(`${baza}/api/0/projects/${encodeURIComponent(org)}/${encodeURIComponent(projekt)}/issues/?${zapytanie}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!odpowiedz.ok) throw new Error(`Sentry HTTP ${odpowiedz.status}`);
  return odpowiedz.json();
}

// Zużycia limitu planu Claude nie da się odczytać z GitHub Actions: zmienna repo RAPORT_LIMIT (tekst) albo „brak danych”.
const limit = async ({ env }) => String(env.RAPORT_LIMIT ?? '').trim() || null;

// U8: karty księgowej AI leżą w prywatnym repo FaktWay/ksiegowa. Liczy je osobny job `karty`
// (środowisko `ksiegowa`, scripts/nocny/karty-ksiegowej.mjs) i oddaje tu same liczby przez
// KARTY_CZEKA i KARTY_ZATWIERDZONE. Brak albo nie-liczba: null („brak dostępu”).
const LICZBA = /^\d{1,6}$/;
const karty = async ({ env }) => {
  const czeka = String(env.KARTY_CZEKA ?? '').trim();
  const zatwierdzone = String(env.KARTY_ZATWIERDZONE ?? '').trim();
  if (!LICZBA.test(czeka) || !LICZBA.test(zatwierdzone)) return null;
  return { czekaNaKsiegowa: Number(czeka), zatwierdzone: Number(zatwierdzone) };
};

async function pytania({ api, repo }) {
  return api(`repos/${repo}/issues?state=open&labels=question&per_page=20`);
}

const ZRODLA = { weszlo, stoi, noc, srodowisko, sentry, limit, karty, pytania };

/**
 * Każde źródło osobno; błąd jednego daje { ok: false, powod } tylko w jego sekcji.
 * @typedef {(adres: string, opcje: { headers: Record<string, string>, signal?: AbortSignal })
 *   => Promise<{ ok: boolean, status: number, json: () => Promise<unknown> }>} FetchSentry
 * @param {{ api: Function, repo: string, env: Record<string, string | undefined>, fetch?: FetchSentry, teraz: Date }} opcje
 * @returns {Promise<Record<string, { ok: boolean, dane?: unknown, powod?: string }>>}
 */
export async function zbierz({ api, repo, env, fetch = globalThis.fetch, teraz }) {
  const wyniki = {};
  for (const [klucz, zrodlo] of Object.entries(ZRODLA)) {
    try {
      wyniki[klucz] = { ok: true, dane: await zrodlo({ api, repo, env, fetch, teraz }) };
    } catch (blad) {
      const opis = blad instanceof Error ? blad.message : String(blad);
      wyniki[klucz] = { ok: false, powod: ukryjSekrety(opis.split('\n')[0], env) };
    }
  }
  return wyniki;
}

export function ukryjSekrety(tekst, env) {
  let wynik = String(tekst);
  for (const nazwa of SEKRETY) {
    const wartosc = String(env[nazwa] ?? '').trim();
    if (wartosc.length >= 8) wynik = ukryjToken(wynik, wartosc);
  }
  return wynik.replace(/\b(gh[pousr]_[A-Za-z0-9]{8,}|github_pat_\w{8,}|sntry[su]_[A-Za-z0-9_=]{8,}|\d{6,}:[A-Za-z0-9_-]{20,})/g, '[token]');
}

export async function glowna(argv, zaleznosci = {}) {
  const {
    env = process.env,
    api = utworzApi(),
    fetch = globalThis.fetch,
    teraz = new Date(),
    wypisz = (tekst) => console.log(tekst),
    bledy = (tekst) => console.error(tekst),
    wyslijTelegram = telegram,
  } = zaleznosci;
  const podglad = argv.includes('--podglad');
  const indeksRepo = argv.indexOf('--repo');
  const repo = indeksRepo >= 0 ? argv[indeksRepo + 1] : env.GITHUB_REPOSITORY || 'FaktWay/FaktWay';
  const chwila = czasZCronu(env.ZAPLANOWANY_CRON, teraz) ?? teraz;
  if (!podglad && !argv.includes('--zawsze') && !czasNaRaport(chwila)) {
    wypisz(`Nie pora na raport: w Warszawie godzina ${godzinaWarszawy(chwila)} (z harmonogramu albo zegara), raport idzie o ${GODZINA_RAPORTU}.`);
    return 0;
  }
  // Raport liczy dobę do chwili z harmonogramu (bez crona: do teraz).
  const tekst = ukryjSekrety(zbudujRaport({ teraz: chwila, wyniki: await zbierz({ api, repo, env, fetch, teraz: chwila }) }), env);
  const opcje = { wejscie: tekst, env, wypisz: (t) => wypisz(ukryjSekrety(t, env)), bledy: (t) => bledy(ukryjSekrety(t, env)) };
  if (podglad) return wyslijTelegram(['--podglad'], opcje);
  if (!String(env.NOCNY_TELEGRAM_TOKEN ?? '').trim() || !String(env.TELEGRAM_CHAT_IDS ?? '').trim()) {
    const uwaga = 'Brak NOCNY_TELEGRAM_TOKEN albo TELEGRAM_CHAT_IDS: raport tylko w dzienniku (docs/runbooks/raport-dnia.md).';
    bledy(env.GITHUB_ACTIONS ? `::warning::${uwaga}` : uwaga);
    await wyslijTelegram(['--podglad'], opcje);
    return 0;
  }
  return wyslijTelegram([], opcje);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  glowna(process.argv.slice(2))
    .then((kod) => {
      process.exitCode = kod;
    })
    .catch((blad) => {
      console.error(`raport-dnia: ${ukryjSekrety(blad instanceof Error ? blad.message : 'nieznany błąd', process.env)}`);
      process.exitCode = 1;
    });
}
