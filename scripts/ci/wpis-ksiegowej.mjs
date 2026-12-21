#!/usr/bin/env node
// „Wpis księgowej AI” (B2 etapu 0, docs/budowa/etap-0.md; runbook
// docs/runbooks/wpis-ksiegowej.md). PR, który zmienia wiedzę prawną (lista
// WIEDZA ze straży filtra), musi przyjść z gałęzi wzorce/* w tym repo i mieć
// w manifeście filtr/wzorce/manifest.json nowy wpis dla każdego zmienionego,
// dodanego, przeniesionego albo usuniętego pliku wiedzy. Wpis wskazuje regułę
// w prywatnym repo FaktWay/ksiegowa: numer, wersję, commit i SHA-256 pliku
// rejestr/R-NNNN-vN.json przy tym commicie. Reguła się liczy, gdy commit jest
// osiągalny z main, skrót się zgadza, numer i wersja w pliku zgadzają się
// z nazwą, status to „zatwierdzona”, oba klucze dały „zgoda” w różnych
// sesjach i nic jej nie zastąpiło.
//
// Usunięcie pliku wiedzy też wymaga nowego wpisu (reguły, która uzasadnia
// usunięcie): wycięcie wiedzy to też zmiana wiedzy. Każda zmiana potrzebuje
// nowego rozstrzygnięcia: para (reguła, wersja) użyta już gdziekolwiek
// w manifeście main nie liczy się drugi raz, a manifest jest tylko do
// dopisywania (wpis z main nie znika i się nie zmienia). Reguła na main
// księgowej musi być wciąż ta sama (ten sam skrót, bez wersji N+1), więc
// rozstrzygnięcie zastąpione po przypiętym commicie już nie przechodzi.
//
// Workflow .github/workflows/wpis-ksiegowej.yml (pull_request_target) uruchamia
// ten skrypt z main. Kod z PR nie jest pobierany ani uruchamiany: lista plików
// i manifest przychodzą przez API jako dane. Repo jest publiczne, więc log
// zawiera tylko numer reguły, wersję, skrót commitu, ścieżkę i wynik z listy
// zamkniętych kategorii (status i decyzja kluczy tylko ze znanych wartości,
// inne jako „nieznany”); nigdy treść, tytuł, uzasadnienia, sesje ani inne
// napisy z pliku reguły, ani treść odpowiedzi API.
//
// Kod wyjścia: 0 dobrze albo „nie dotyczy”, 1 PR zatrzymany albo błąd.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { pasujeDoWzorca } from '../filtr/mapa.mjs';
import { GALAZ_ZGODY, WIEDZA, ZGODA_WIEDZY } from '../filtr/straz.mjs';

export const SCIEZKA_MANIFESTU = 'filtr/wzorce/manifest.json';
export const REPO_KSIEGOWEJ = 'FaktWay/ksiegowa';
const GALAZ = GALAZ_ZGODY[ZGODA_WIEDZY] ?? 'wzorce/';
const MAKS_POZYCJI = 100;
const MAKS_MANIFESTU = 1_000_000;
const MAKS_BLEDOW = 20;
const STATUSY = ['zatwierdzona', 'nie-rozstrzygam', 'zastapiona', 'w-trakcie'];
const DECYZJE = ['zgoda', 'sprzeciw', 'oczekuje'];

const widoczne = (tekst) => String(tekst).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?');
const pusty = (x) => x === null || x === undefined || x === '';

/** Ścieżki wiedzy, których dotyka PR: nowa nazwa i poprzednia (przeniesienie, kopia), bez powtórzeń. */
export function sciezkiWiedzy(pliki) {
  const wynik = new Set();
  for (const p of pliki) {
    for (const s of [p.filename, p.previous_filename]) {
      if (typeof s === 'string' && WIEDZA.some((w) => pasujeDoWzorca(w, s))) wynik.add(s);
    }
  }
  return [...wynik].sort();
}

/** Manifest z tekstu: { manifest, bledy }. Układ: { wersja: 1, pliki: { ścieżka: [{ regula, wersja, commit, sha256 }] } }. */
export function czytajManifest(tekst) {
  if (String(tekst).length > MAKS_MANIFESTU) return { manifest: null, bledy: [`manifest za duży (ponad ${MAKS_MANIFESTU} znaków)`] };
  let m;
  try {
    m = JSON.parse(tekst);
  } catch {
    return { manifest: null, bledy: ['manifest nie jest poprawnym JSON'] };
  }
  const bledy = [];
  if (m?.wersja !== 1) bledy.push('manifest: pole „wersja” musi być 1');
  if (!m || typeof m.pliki !== 'object' || m.pliki === null || Array.isArray(m.pliki)) {
    return { manifest: null, bledy: [...bledy, 'manifest: pole „pliki” musi być obiektem ścieżka → lista wpisów'] };
  }
  for (const [sciezka, wpisy] of Object.entries(m.pliki)) {
    if (sciezka.split('/').some((c) => c === '' || c === '.' || c === '..') || !WIEDZA.some((w) => pasujeDoWzorca(w, sciezka))) {
      bledy.push(`manifest: ${widoczne(sciezka)}: klucz musi być ścieżką pliku wiedzy z listy WIEDZA`);
      continue;
    }
    if (!Array.isArray(wpisy)) {
      bledy.push(`manifest: ${widoczne(sciezka)}: wpisy muszą być listą`);
      continue;
    }
    wpisy.forEach((w, i) => {
      const dobry =
        /^R-\d{4,}$/.test(w?.regula ?? '') &&
        Number.isInteger(w?.wersja) &&
        w.wersja >= 1 &&
        /^[0-9a-f]{40}$/.test(w?.commit ?? '') &&
        /^[0-9a-f]{64}$/.test(w?.sha256 ?? '');
      if (!dobry) bledy.push(`manifest: ${widoczne(sciezka)}, wpis ${i + 1}: potrzebne regula (R-NNNN), wersja (liczba), commit (40 znaków hex) i sha256 (64 znaki hex)`);
    });
  }
  const widoczneBledy = bledy.length > MAKS_BLEDOW ? [...bledy.slice(0, MAKS_BLEDOW), `… i jeszcze ${bledy.length - MAKS_BLEDOW} błędów manifestu`] : bledy;
  return { manifest: bledy.length ? null : m, bledy: widoczneBledy };
}

const klucz = (w) => `${w.regula}|${w.wersja}|${w.commit}|${w.sha256}`;

/** Wpisy głowy PR, których nie ma przy tej samej ścieżce w manifeście main. */
export function nowePozycje(glowa, main) {
  const wynik = [];
  for (const [sciezka, wpisy] of Object.entries(glowa.pliki)) {
    const stare = new Set((main && Object.hasOwn(main.pliki, sciezka) ? main.pliki[sciezka] : []).map(klucz));
    for (const w of wpisy) if (!stare.has(klucz(w))) wynik.push({ ...w, sciezka });
  }
  return wynik;
}

const liczba = (x, prefiks) => {
  const m = new RegExp(`^(?:${prefiks})?0*(\\d+)$`).exec(String(x ?? ''));
  return m ? Number(m[1]) : NaN;
};
const znany = (wartosc, lista, brak, nieznany) => (pusty(wartosc) ? brak : lista.includes(wartosc) ? wartosc : nieznany);

const sesja = (s) => (typeof s === 'string' ? s.normalize('NFKC').replace(/[\p{Cf}\s]/gu, '').toLowerCase() : '');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/**
 * Ocena jednego wpisu: { ok, wiersz }. `bajty`: plik reguły przy commicie (null = brak);
 * `naMain`: ten plik na main księgowej (null = brak; undefined = nie sprawdzano);
 * `nastepna`: na main jest plik wersji N+1. W wierszu nigdy wartości z pliku spoza znanych list.
 */
export function ocenRegule(wpis, { osiagalny, bajty, naMain, nastepna = false }) {
  const naglowek = `${wpis.regula} v${wpis.wersja} (commit ${wpis.commit.slice(0, 7)})`;
  const nie = (powody) => ({ ok: false, wiersz: `${naglowek}: NIE: ${powody.join('; ')}` });
  if (!osiagalny) return nie(['commit nieosiągalny z main FaktWay/ksiegowa']);
  if (!bajty) return nie([`brak pliku rejestr/${wpis.regula}-v${wpis.wersja}.json przy tym commicie`]);
  const powody = [];
  if (sha256(bajty) !== wpis.sha256) powody.push('skrót niezgodny z manifestem');
  if (naMain !== undefined && (!naMain || sha256(naMain) !== wpis.sha256)) powody.push('na main FaktWay/ksiegowa plik reguły jest inny albo usunięty (zmieniona albo zastąpiona po tym commicie)');
  if (nastepna) powody.push(`na main FaktWay/ksiegowa jest nowsza wersja v${wpis.wersja + 1}`);
  let r;
  try {
    r = JSON.parse(Buffer.from(bajty).toString('utf8'));
  } catch {
    return nie([...powody, 'plik reguły nie jest poprawnym JSON']);
  }
  if (liczba(r?.numer, 'R-') !== liczba(wpis.regula, 'R-') || liczba(r?.wersja, 'v') !== wpis.wersja) powody.push('numer albo wersja w pliku niezgodne z nazwą pliku');
  if (r?.status !== 'zatwierdzona') powody.push(`status: ${znany(r?.status, STATUSY, 'brak', 'nieznany')}`);
  const [k1, k2] = [r?.klucz_1, r?.klucz_2];
  if (k1?.decyzja !== 'zgoda') powody.push(`klucz 1: ${znany(k1?.decyzja, DECYZJE, 'brak', 'nieznana')}`);
  if (k2?.decyzja !== 'zgoda') powody.push(`klucz 2: ${znany(k2?.decyzja, DECYZJE, 'brak', 'nieznana')}`);
  const sesje = [sesja(k1?.sesja), sesja(k2?.sesja)];
  if (sesje.some((s) => s === '')) powody.push('brak sesji klucza');
  else if (sesje[0] === sesje[1]) powody.push('oba klucze to ta sama sesja');
  if (!pusty(r?.zastapiona_przez)) powody.push('reguła zastąpiona nowszą wersją');
  return powody.length ? nie(powody) : { ok: true, wiersz: `${naglowek}: zatwierdzona, dwa klucze, skrót zgodny` };
}

// ── GitHub API (fetch wstrzykiwany w testach) ───────────────────────────

function klient(fetchFn, token) {
  return async (sciezka, { surowe = false, opis = 'zapytanie' } = {}) => {
    const res = await fetchFn(`https://api.github.com${sciezka}`, {
      headers: {
        Accept: surowe ? 'application/vnd.github.raw' : 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (res.status === 404) return null;
    // Bez treści odpowiedzi: przy prywatnym repo mogłaby coś zdradzić.
    if (!res.ok) throw new Error(`GitHub API ${res.status} (${opis})`);
    if (surowe) return Buffer.from(await res.arrayBuffer());
    try {
      return await res.json();
    } catch {
      throw new Error(`GitHub API: odpowiedź nie jest JSON (${opis})`);
    }
  };
}

/** Cała ocena PR: { ok, linie }. */
export async function sprawdz({ repo, numer, glowa, token, tokenKsiegowej, fetch: fetchFn = fetch }) {
  const gh = klient(fetchFn, token);
  const pr = await gh(`/repos/${repo}/pulls/${numer}`, { opis: 'PR' });
  if (!pr) throw new Error('GitHub API 404 (PR)');
  const pliki = [];
  for (let strona = 1; ; strona++) {
    const czesc = (await gh(`/repos/${repo}/pulls/${numer}/files?per_page=100&page=${strona}`, { opis: 'lista plików PR' })) ?? [];
    pliki.push(...czesc);
    if (czesc.length < 100) break;
  }
  const stop = (bledy, wiersze = []) => ({
    ok: false,
    linie: [
      'Wpis księgowej AI: PR ZATRZYMANY.',
      ...bledy.map((b) => `- ${b}`),
      ...(wiersze.length ? ['', 'Reguły:', ...wiersze.map((w) => `  ${w}`)] : []),
      '',
      'Co zrobić: docs/runbooks/wpis-ksiegowej.md. Wiedzę prawną zmienia tylko strażnik wzorców na gałęzi wzorce/*, z nowym wpisem w filtr/wzorce/manifest.json dla każdego pliku wiedzy.',
    ],
  });
  // Lista plików musi należeć do tej samej głowy co zdarzenie: PR czytany przed i po liście.
  const prPo = await gh(`/repos/${repo}/pulls/${numer}`, { opis: 'PR' });
  if ((glowa && pr.head?.sha !== glowa) || prPo?.head?.sha !== pr.head?.sha) return stop(['głowa PR zmieniła się w trakcie oceny; oceni ją następny przebieg']);
  if (pr.changed_files > pliki.length) return stop([`API obcięło listę plików (${pliki.length} z ${pr.changed_files}); podziel PR`]);
  const wiedza = sciezkiWiedzy(pliki);
  if (wiedza.length === 0) return { ok: true, linie: ['Wpis księgowej AI: nie dotyczy (PR nie zmienia wiedzy prawnej).'] };

  const bledy = [];
  if (pr.base?.ref !== 'main') bledy.push(`oceniam tylko PR do main, a baza to ${widoczne(pr.base?.ref)}`);
  const galaz = pr.head?.repo?.full_name === repo ? pr.head?.ref : undefined;
  if (typeof galaz !== 'string' || !galaz.startsWith(GALAZ) || galaz.length <= GALAZ.length) {
    bledy.push(`wiedza prawna zmienia się tylko PR z gałęzi ${GALAZ}* w tym repo (nie z forka)`);
  }
  if (bledy.length) return stop(bledy);

  const tekstGlowy = await gh(`/repos/${repo}/contents/${SCIEZKA_MANIFESTU}?ref=${pr.head.sha}`, { surowe: true, opis: 'manifest z głowy PR' });
  if (!tekstGlowy) return stop([`brak manifestu ${SCIEZKA_MANIFESTU} na głowie PR`]);
  const { manifest, bledy: bledyManifestu } = czytajManifest(tekstGlowy.toString('utf8'));
  if (!manifest) return stop(bledyManifestu);
  const tekstMain = await gh(`/repos/${repo}/contents/${SCIEZKA_MANIFESTU}?ref=main`, { surowe: true, opis: 'manifest z main' });
  const main = tekstMain ? czytajManifest(tekstMain.toString('utf8')).manifest : null;
  if (tekstMain && !main) return stop(['manifest w main jest uszkodzony; napraw go najpierw osobnym PR wzorce/*']);

  const usuniete = main ? nowePozycje(main, manifest) : [];
  if (usuniete.length) {
    return stop([`manifest jest tylko do dopisywania; wpis z main usunięty albo zmieniony:\n${usuniete.map((w) => `    ${w.regula} v${w.wersja} [${widoczne(w.sciezka)}]`).join('\n')}`]);
  }
  const nowe = nowePozycje(manifest, main);
  const uzyteWMain = new Set(Object.values(main?.pliki ?? {}).flat().map((w) => `${w.regula}|${w.wersja}`));
  const ponowne = [...new Set(nowe.filter((w) => uzyteWMain.has(`${w.regula}|${w.wersja}`)).map((w) => `${w.regula} v${w.wersja}`))];
  if (ponowne.length) return stop(ponowne.map((r) => `${r} już użyta w manifeście main; każda zmiana wiedzy potrzebuje nowej wersji reguły`));
  const brakujace = wiedza.filter((s) => s !== SCIEZKA_MANIFESTU && !nowe.some((w) => w.sciezka === s));
  if (brakujace.length) return stop([`pliki wiedzy bez nowego wpisu w manifeście (wpis z main nie wystarcza):\n${brakujace.map((s) => `    ${widoczne(s)}`).join('\n')}`]);
  // Sam manifest bez nowych wpisów (inny układ tekstu, te same wpisy) nie zmienia wiedzy.
  if (nowe.length === 0) return { ok: true, linie: ['Wpis księgowej AI: dobrze (manifest bez nowych wpisów, wiedza bez zmian).'] };
  if (nowe.length > MAKS_POZYCJI) return stop([`za dużo nowych wpisów (${nowe.length} > ${MAKS_POZYCJI}); podziel PR`]);
  if (!tokenKsiegowej) {
    return stop(['brak tokenu do odczytu FaktWay/ksiegowa (sekret KSIEGOWA_ODCZYT_TOKEN w środowisku „ksiegowa”); właściciel dodaje go według docs/runbooks/wpis-ksiegowej.md, potem uruchom kontrolę ponownie']);
  }

  const ks = klient(fetchFn, tokenKsiegowej);
  // 404 na samo repo: token bez dostępu (fine-grained daje 404, nie 403).
  if (!(await ks(`/repos/${REPO_KSIEGOWEJ}`, { opis: 'repo księgowej' }))) {
    return stop(['token nie widzi FaktWay/ksiegowa (wygasł albo nie ma tego repo); właściciel wymienia KSIEGOWA_ODCZYT_TOKEN według docs/runbooks/wpis-ksiegowej.md']);
  }
  const pobrane = new Map();
  const naMain = new Map();
  const wiersze = [];
  let ok = true;
  for (const w of nowe) {
    const k = `${w.regula}|${w.wersja}|${w.commit}`;
    if (!pobrane.has(k)) {
      const opis = `${w.regula} v${w.wersja}`;
      const porownanie = await ks(`/repos/${REPO_KSIEGOWEJ}/compare/${w.commit}...main?per_page=1`, { opis: `porównanie commitu ${opis}` });
      const osiagalny = ['ahead', 'identical'].includes(porownanie?.status);
      const bajty = osiagalny ? await ks(`/repos/${REPO_KSIEGOWEJ}/contents/rejestr/${w.regula}-v${w.wersja}.json?ref=${w.commit}`, { surowe: true, opis: `plik reguły ${opis}` }) : null;
      pobrane.set(k, { osiagalny, bajty });
    }
    const r = `${w.regula}|${w.wersja}`;
    if (!naMain.has(r)) {
      const opis = `${w.regula} v${w.wersja} na main`;
      const plik = (v) => `/repos/${REPO_KSIEGOWEJ}/contents/rejestr/${w.regula}-v${v}.json?ref=main`;
      naMain.set(r, { naMain: await ks(plik(w.wersja), { surowe: true, opis }), nastepna: (await ks(plik(w.wersja + 1), { surowe: true, opis })) !== null });
    }
    const wynik = ocenRegule(w, { ...pobrane.get(k), ...naMain.get(r) });
    ok &&= wynik.ok;
    const wiersz = `${wynik.wiersz} [${widoczne(w.sciezka)}]`;
    if (!wiersze.includes(wiersz)) wiersze.push(wiersz);
  }
  if (!ok) return stop(['co najmniej jedna nowa reguła się nie liczy'], wiersze);
  return { ok: true, linie: ['Wpis księgowej AI: dobrze.', '', 'Reguły:', ...wiersze.map((w) => `  ${w}`)] };
}

async function main() {
  const zdarzenie = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const numer = zdarzenie.pull_request?.number;
  if (!numer) throw new Error('brak numeru PR w zdarzeniu');
  const wynik = await sprawdz({
    repo: zdarzenie.repository.full_name,
    numer,
    glowa: zdarzenie.pull_request.head?.sha,
    token: process.env.GITHUB_TOKEN,
    tokenKsiegowej: process.env.KSIEGOWA_TOKEN,
  });
  const tekst = wynik.linie.join('\n');
  console.log(tekst);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${tekst}\n`);
  if (!wynik.ok) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((blad) => {
    console.error(`Wpis księgowej AI: błąd: ${blad instanceof Error ? blad.message : 'nieznany'}. Uruchom kontrolę ponownie; przy powtórce zob. docs/runbooks/wpis-ksiegowej.md.`);
    process.exitCode = 1;
  });
}
