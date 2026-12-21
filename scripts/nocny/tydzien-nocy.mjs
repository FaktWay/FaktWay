// Limit nocy w tygodniu i przydział limitu (zadanie D5 etapu 0, docs/budowa/etap-0.md;
// docs/runbooks/nocny-zespol.md, sekcje 1, 2 i „Powrót nocy (D5)”).
//
// Noc pracuje tylko na koncie właściciela: najwyżej 3 noce w tygodniu (od poniedziałku do
// niedzieli, czas polski) i najwyżej 20 % tygodniowego limitu konta. Bramka nie widzi licznika
// konta (claude.ai go nie udostępnia), więc 20 % pilnuje przez przydział minut na noc:
// `NOCNY_LIMIT_MINUT` ze środowiska sesji jest obowiązkowy, a 3 noce razy przydział razy
// zmierzone zużycie na godzinę nie mogą przekroczyć 20 %.
//
// Noc liczy się, gdy w danym dniu (data w Warszawie z chwili utworzenia) jest:
//   - komentarz dziennika (zgłoszenie z etykietą `nocny:dziennik`) zaczynający się od
//     „## Noc” (raport nocy albo wpis startu z `--start`), od współpracownika repo;
//   - PR z gałęzi `agent/nocny-*` z tego repozytorium.
// Dzisiejszy dzień nie liczy się do limitu (to ta sama noc). Gdy czegoś nie da się policzyć
// (brak dziennika, błąd GitHuba, zła data), wynik to STOP, nigdy zero.

export const ETYKIETA_DZIENNIKA = 'nocny:dziennik';
export const PREFIKS_GALEZI_NOCY = 'agent/nocny-';
export const NOCY_W_TYGODNIU = 3;
export const LIMIT_TYGODNIA_PROCENT = 20;
/** Pomiar z 14.11.2026 (instrukcja, sekcja 1): godzina pracy nocy to ok. 2,4 % tygodnia. */
export const PROCENT_NA_GODZINE = 2.4;
export const ZMIENNA_MINUT = 'NOCNY_LIMIT_MINUT';
/** Największy przydział, przy którym 3 noce mieszczą się w 20 % (166 minut). */
export const MAKS_MINUT = Math.floor(((LIMIT_TYGODNIA_PROCENT / NOCY_W_TYGODNIU) * 60) / PROCENT_NA_GODZINE);
/** Komentarz dziennika, który oznacza noc. */
export const ZNACZNIK_NOCY = /^##\s+Noc\b/;
/** Autorzy, których wpisy w dzienniku się liczą (jak w instrukcji, sekcja 3, krok 0). */
export const AUTORZY_DZIENNIKA = ['OWNER', 'MEMBER', 'COLLABORATOR'];

const STREFA = 'Europe/Warsaw';
const DZIEN_MS = 24 * 60 * 60 * 1000;
const MAKS_STRON_PR = 10;
const FORMAT_DATY = new Intl.DateTimeFormat('en-CA', { timeZone: STREFA, year: 'numeric', month: '2-digit', day: '2-digit' });

/** Data (RRRR-MM-DD) w Warszawie dla chwili. Zła chwila to błąd, nie pominięcie. */
export function dataWarszawy(chwila) {
  const czas = chwila instanceof Date ? chwila : new Date(chwila ?? Number.NaN);
  if (Number.isNaN(czas.getTime())) throw new Error(`zła data: ${String(chwila).slice(0, 40)}`);
  return FORMAT_DATY.format(czas);
}

function przesunDate(data, dni) {
  const [rok, miesiac, dzien] = data.split('-').map(Number);
  return new Date(Date.UTC(rok, miesiac - 1, dzien) + dni * DZIEN_MS).toISOString().slice(0, 10);
}

/** Tydzień od poniedziałku do niedzieli (czas polski), w którym jest chwila `teraz`. */
export function tydzienWarszawy(teraz) {
  const dzis = dataWarszawy(teraz);
  const [rok, miesiac, dzien] = dzis.split('-').map(Number);
  const odPoniedzialku = (new Date(Date.UTC(rok, miesiac - 1, dzien)).getUTCDay() + 6) % 7;
  const od = przesunDate(dzis, -odPoniedzialku);
  return { dzis, od, do: przesunDate(od, 6) };
}

/** Przydział minut na noc ze środowiska. Brak albo za dużo to odmowa. */
export function sprawdzPrzydzial(env) {
  const tekst = String(env?.[ZMIENNA_MINUT] ?? '').trim();
  if (!tekst) {
    return {
      ok: false,
      powod: `brak ${ZMIENNA_MINUT} w środowisku sesji: bez przydziału minut bramka nie pilnuje ${LIMIT_TYGODNIA_PROCENT} % tygodnia (instrukcja, „Powrót nocy (D5)”)`,
    };
  }
  const minuty = /^\d+$/.test(tekst) ? Number(tekst) : Number.NaN;
  if (!Number.isInteger(minuty) || minuty < 1) return { ok: false, powod: `${ZMIENNA_MINUT}=${tekst.slice(0, 20)} to nie liczba minut` };
  if (minuty > MAKS_MINUT) {
    return {
      ok: false,
      powod: `${ZMIENNA_MINUT}=${minuty} to więcej niż ${MAKS_MINUT} minut: ${NOCY_W_TYGODNIU} noce przekroczyłyby ${LIMIT_TYGODNIA_PROCENT} % tygodnia`,
    };
  }
  return { ok: true, minuty, procentNaNoc: Math.round(((minuty * PROCENT_NA_GODZINE) / 60) * 10) / 10 };
}

/** Numer jedynego otwartego dziennika nocy. Zero albo kilka to błąd (nie wiadomo, gdzie liczyć). */
export async function znajdzDziennik({ api, repo }) {
  const lista = await api(`repos/${repo}/issues?state=open&labels=${encodeURIComponent(ETYKIETA_DZIENNIKA)}&per_page=10`);
  if (!Array.isArray(lista)) throw new Error('GitHub nie zwrócił listy zgłoszeń: dziennika nocy nie da się znaleźć');
  const zgloszenia = lista.filter((zgloszenie) => !zgloszenie.pull_request);
  if (zgloszenia.length !== 1) {
    throw new Error(
      `otwartych zgłoszeń z etykietą ${ETYKIETA_DZIENNIKA} jest ${zgloszenia.length}, a ma być jedno: bez dziennika bramka nie policzy nocy w tygodniu`,
    );
  }
  return zgloszenia[0].number;
}

/** Daty nocy (RRRR-MM-DD, czas polski) w tygodniu `tydzien`, z dziennika i z PR nocy. */
export async function noceTygodnia({ api, repo, dziennik, tydzien }) {
  const noce = new Set();
  const wTygodniu = (data) => data >= tydzien.od && data <= tydzien.do;
  // `since` filtruje po dacie zmiany, więc dzień zapasu i właściwy filtr po dacie utworzenia niżej.
  const od = new Date(Date.parse(`${tydzien.od}T00:00:00Z`) - DZIEN_MS).toISOString();
  for (let strona = 1; ; strona++) {
    if (strona > 30) throw new Error('za dużo komentarzy w dzienniku: nocy nie da się policzyć');
    const partia = await api(`repos/${repo}/issues/${dziennik}/comments?since=${od}&per_page=100&page=${strona}`);
    if (!Array.isArray(partia)) throw new Error('GitHub nie zwrócił komentarzy dziennika: nocy nie da się policzyć');
    for (const komentarz of partia) {
      // Tylko współpracownicy: obcy w publicznym repo nie zablokuje tygodnia fałszywym wpisem.
      if (!AUTORZY_DZIENNIKA.includes(komentarz.author_association)) continue;
      if (!ZNACZNIK_NOCY.test(String(komentarz.body ?? '').trim())) continue;
      const data = dataWarszawy(komentarz.created_at);
      if (wTygodniu(data)) noce.add(data);
    }
    if (partia.length < 100) break;
  }
  // PR od najnowszych; koniec, gdy strona sięga przed poniedziałek.
  for (let strona = 1; ; strona++) {
    if (strona > MAKS_STRON_PR) throw new Error('za dużo PR w tym tygodniu: nocy nie da się policzyć');
    const partia = await api(`repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=100&page=${strona}`);
    if (!Array.isArray(partia)) throw new Error('GitHub nie zwrócił listy PR: nocy nie da się policzyć');
    let starszy = false;
    for (const pr of partia) {
      const data = dataWarszawy(pr.created_at);
      if (data < tydzien.od) starszy = true;
      const wlasny = pr.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase();
      if (wlasny && pr.head?.ref?.startsWith(PREFIKS_GALEZI_NOCY) && wTygodniu(data)) noce.add(data);
    }
    if (starszy || partia.length < 100) break;
  }
  return [...noce].sort();
}

/**
 * Czy dziś wolno pracować nocy: przydział minut i limit nocy w tygodniu. `start`: nowa noc
 * (instrukcja, sekcja 3, krok 0), więc dzień, w którym noc już była, też jest odmową
 * (drugie „Run now” tego samego dnia to druga noc).
 * @param {{ api: (sciezka: string, opcje?: object) => Promise<any>, repo: string, teraz?: Date, env?: Record<string, string | undefined>, start?: boolean }} opcje
 * @returns {Promise<{ dozwolona: boolean, powod?: string, opis?: string, dziennik?: number, tydzien: object, noce: string[] }>}
 */
export async function sprawdzTydzien({ api, repo, teraz = new Date(), env = process.env, start = false }) {
  const tydzien = tydzienWarszawy(teraz);
  const przydzial = sprawdzPrzydzial(env);
  if (!przydzial.ok) return { dozwolona: false, powod: przydzial.powod, tydzien, noce: [] };
  const dziennik = await znajdzDziennik({ api, repo });
  const noce = await noceTygodnia({ api, repo, dziennik, tydzien });
  const inne = noce.filter((data) => data !== tydzien.dzis);
  const zakres = `od ${tydzien.od} do ${tydzien.do}, czas polski`;
  if (start && noce.includes(tydzien.dzis)) {
    return {
      dozwolona: false,
      powod: `noc ${tydzien.dzis} już ruszyła (wpis w dzienniku #${dziennik} albo PR nocy z tego dnia): druga noc tego samego dnia nie rusza`,
      dziennik,
      tydzien,
      noce,
    };
  }
  if (inne.length >= NOCY_W_TYGODNIU) {
    return {
      dozwolona: false,
      powod: `w tym tygodniu (${zakres}) były już ${inne.length} noce (${inne.join(', ')}), a wolno ${NOCY_W_TYGODNIU}: następna noc dopiero w poniedziałek`,
      dziennik,
      tydzien,
      noce,
    };
  }
  return {
    dozwolona: true,
    opis: `noc ${inne.length + 1} z ${NOCY_W_TYGODNIU} w tygodniu (${zakres}), przydział ${przydzial.minuty} minut (szacunek ${String(przydzial.procentNaNoc).replace('.', ',')} % tygodnia)`,
    minuty: przydzial.minuty,
    dziennik,
    tydzien,
    noce,
  };
}
