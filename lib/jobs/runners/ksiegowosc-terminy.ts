/**
 * `cron.ksiegowosc-terminy` (plan księgowości JDG, K5, sekcja 9): codziennie
 * o 08:00 przypomina firmom w pilotażu o terminach ryczałtu albo zaliczki
 * PIT i składek ZUS,
 * 5 i 1 dzień przed terminem, jeśli rozliczenie nie ma oznaczonej zapłaty
 * albo (D32) najnowsza zapłacona wersja wyliczona ma brak w bieżących danych.
 * Push do właściciela i administratora (Z-129), mail do właściciela i wpis w dzwonku (00188).
 *
 * Idempotencja: `tax_notifications` (etap `termin-N:RRRR-MM-DD`), wpis przed
 * wysyłką; mail ma klucz idempotencji Resend z tym samym etapem. Ponowienie
 * od zera pomija przypomnienia „sent”; błąd jednej firmy nie zatrzymuje
 * pozostałych, a zadanie kończy się błędem, żeby kolejka je ponowiła.
 *
 * VAT 0 zł: przypomnienie o JPK_V7M tym samym etapem i kluczem co reszta
 * (jedno `tax_notifications` na dzień terminu), więc ponowienie go nie dubluje.
 *
 * O ryczałcie przypomina się firmie na ryczałcie (K4), o zaliczce PIT firmie
 * na skali albo liniowym (K7); o składkach ZUS każdej; o VAT (25., K7.1)
 * płatnikowi VAT, gdy obszar `vat` jest puszczony w kodzie.
 *
 * W miesiącu, który prowadzi biuro, o składkach rozstrzygają kwoty wysłane
 * przez biuro i zapłata oznaczona w aplikacji (Z-112), także wtedy, gdy biuro
 * już odeszło (Z-132). Gdy biuro zmieniło kwotę, którą klient już zapłacił,
 * przypomnienie mówi o zmianie, a nie o braku zapłaty (Z-161).
 *
 * Do firm z modułem dochodzą działalności, które prowadzi biuro (Z-138). Gdy
 * moduł nic u nich nie liczy (wyłączony albo bez ustawień podatkowych),
 * przypomnienie dotyczy tylko niezapłaconych składek z wysłanych kwot.
 *
 * Rejestracja pg-boss: lib/jobs/handlers/package-b.ts
 */

import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';

import { publishAppNotification } from '@/lib/app-notifications/publish';
import { zglosAlarmy } from '@/lib/bezpieczniki/alarm';
import { sprawdzPrzypomnienie } from '@/lib/bezpieczniki/przypomnienia';
import { czytajWyslaneWersje } from '@/lib/biuro/kwoty-zapis';
import { dzialalnosciZBiurem, dzialalnoscZBiurem, miesiacProwadziBiuro } from '@/lib/biuro/widok-kwot';
import { taxDeadlineNotification } from '@/lib/app-notifications/texts';
import { sendTerminRozliczeniaEmail } from '@/lib/email/send';
import { monthRange } from '@/lib/expenses/month';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import type { JobContext } from '@/lib/jobs/registry';
import { firmyWPilotazu, wlasciciel, zajmij, zamknij } from '@/lib/ksiegowosc/powiadomienia';
import { czytajWersjeProfilu, wersjaNa, type WersjaProfilu } from '@/lib/ksiegowosc/profil';
import { isSubjectiveVatExemption, readTenantVatExemption } from '@/lib/invoices/vat-exemption';
import { grupyFormy, niezaplacone, RODZAJE_GRUPY, terminyNaDzis, trescTerminu, type Grupa, type KwotyOdBiura, type PozycjaPrzypomnienia, type TerminNaDzis } from '@/lib/ksiegowosc/przypomnienia';
import { BLAD_ODCZYTU_ROZLICZEN, czytajRozliczenia, czytajTenMiesiac, type Rozliczenie } from '@/lib/ksiegowosc/ten-miesiac-dane';
import { BLAD_ODCZYTU_VAT } from '@/lib/ksiegowosc/vat-dane';
import { srodowiskoMf } from '@/lib/ksiegowosc/wysylka-jpk/certyfikaty';
import { czytajWysylki, nadwyzkaPrzyjetej } from '@/lib/ksiegowosc/wysylka-jpk/zapis';
import { czyKsiegowoscWlaczona, statusObszaru } from '@/lib/ksiegowosc/wylacznik';
import { adresWFirmie, ODBIORCY_KSIEGOWOSCI, tagKsiegowosci, tytulZFirma } from '@/lib/push/odbiorcy';
import { sendPushToTenant } from '@/lib/push/sender';
import { createAdminClient } from '@/lib/supabase/admin';

import type { WynikFirmy } from './ksiegowosc-miesiac';

/**
 * F11-B5: czy MF przyjął JPK_V7M za miesiąc, wysłany z FaktWay w tym
 * środowisku. Fail-closed po stronie przypomnienia: błąd odczytu = „nie”
 * (lepiej przypomnienie za dużo niż pominięty plik), z wpisem w Sentry.
 */
async function jpkPrzyjete(admin: SupabaseClient, tenantId: string, miesiac: string): Promise<boolean> {
  const srodowisko = srodowiskoMf();
  if (!srodowisko) return false;
  try {
    const wysylki = await czytajWysylki(admin, tenantId, [`${miesiac}-01`]);
    return nadwyzkaPrzyjetej(wysylki, `${miesiac}-01`, srodowisko) !== null;
  } catch (e) {
    Sentry.captureException(e, { tags: { area: 'ksiegowosc.terminy' }, extra: { tenantId, miesiac, krok: 'jpk-przyjete' } });
    return false;
  }
}

/**
 * Z-112: co klient dostał od biura w miesiącu, który ono prowadzi; `undefined`: miesiąc bez biura. Nieudany odczyt rzuca
 * (kolejka ponawia), a w ostatniej próbie idzie do Sentry i przypomnienie wychodzi bez zdania o zapłacie: ze zdaniem, że
 * kwotę podaje biuro, albo z samym terminem (`nieznane`), gdy nie wiadomo nawet, czy miesiąc prowadzi biuro.
 */
async function kwotyOdBiura(
  admin: SupabaseClient,
  tenantId: string,
  t: TerminNaDzis,
  grupy: readonly Grupa[],
  ostatniaProba: boolean,
): Promise<KwotyOdBiura | 'nieznane' | undefined> {
  let prowadziBiuro: Awaited<ReturnType<typeof miesiacProwadziBiuro>> = false;
  const wynikKwot = (wyslane: KwotyOdBiura['wyslane'], wczesniejsze: KwotyOdBiura['wczesniejsze'] = []): KwotyOdBiura =>
    prowadziBiuro === 'dawne-biuro' ? { wyslane, wczesniejsze, dawne: true } : { wyslane, wczesniejsze };
  try {
    prowadziBiuro = await miesiacProwadziBiuro(tenantId, t.miesiac);
    if (!prowadziBiuro) return undefined;
    // Biuro wysyła same składki, więc w dniu samego VAT nie ma czego czytać. Klient serwisowy omija RLS, ale odczyt filtruje firmę,
    // miesiąc i `wyslano_o`, więc to ta sama ostatnia wysłana wersja, którą klient ma w aplikacji, także po zmianie biura (00245).
    if (!grupy.includes('zus')) return wynikKwot([]);
    const wynik = await czytajWyslaneWersje(admin, tenantId, t.miesiac);
    if (!wynik.ok) throw new Error(`Nie udało się odczytać kwot biura firmy ${tenantId} za ${t.miesiac}`);
    return wynikKwot(wynik.kwoty, wynik.wczesniejsze);
  } catch (e) {
    if (!ostatniaProba) throw e;
    Sentry.captureException(e, {
      tags: { area: 'ksiegowosc.terminy' },
      extra: { tenantId, miesiac: t.miesiac, etap: t.etap, krok: 'kwoty-biura-ostatnia-proba' },
    });
    return prowadziBiuro ? wynikKwot([]) : 'nieznane';
  }
}

/**
 * Z-138: klient biura, u którego moduł nic nie liczy (`modul`: czy jest włączony, a brakuje tylko ustawień). Wymienia same
 * składki z ostatniej wysłanej wersji, bo bez wyliczenia nie wiadomo, czy firma ma do zapłaty coś jeszcze; przed wysłaniem
 * milczy. Nieudany odczyt rzuca (kolejka ponawia). W ostatniej próbie idzie do Sentry i przypomnienie wychodzi bez zdania
 * o zapłacie, a gdy nie wiadomo nawet, czy to działalność z biurem, nie wychodzi: firma mogłaby nie mieć tych składek.
 *
 * O to, czy miesiąc prowadzi biuro, nie pyta: wysłać można tylko kwoty miesiąca, który biuro zatwierdziło. Globalny stop
 * modułu tej drogi nie zatrzymuje, bo to kwoty biura, a nie wyliczenie; zatrzymuje ją flaga `biuroEnabled`, którą sprawdza
 * `dzialalnoscZBiurem`, zanim cokolwiek przeczyta.
 */
async function przypomnijOKwotachBiura(
  admin: SupabaseClient,
  tenantId: string,
  t: TerminNaDzis,
  { modul, ostatniaProba }: { modul: boolean; ostatniaProba: boolean },
): Promise<WynikFirmy> {
  if (!t.grupy.includes('zus')) return 'pominiete';
  let zBiurem = false;
  let pozycje: PozycjaPrzypomnienia[] = RODZAJE_GRUPY.zus.map((rodzaj) => ({ rodzaj, kwotaGr: null }));
  try {
    zBiurem = await dzialalnoscZBiurem(tenantId);
    if (!zBiurem) return 'pominiete';
    const wynik = await czytajWyslaneWersje(admin, tenantId, t.miesiac);
    if (!wynik.ok) throw new Error(`Nie udało się odczytać kwot biura firmy ${tenantId} za ${t.miesiac}`);
    const doZaplaty = (rozliczenia: readonly Rozliczenie[]) =>
      niezaplacone({ grupy: ['zus'], rozliczenia, pozycje: null, profil: null, biuro: { wyslane: wynik.kwoty, wczesniejsze: wynik.wczesniejsze } });
    pozycje = doZaplaty([]);
    // Zapłata wpisana ręcznie w „Ten miesiąc” liczy się jak w Z-112; przy wyłączonym module jego danych się nie czyta (NZ-WYL-01).
    if (modul && pozycje.length > 0) {
      // Odczyt oddaje też zapłaty za wcześniejsze miesiące, a te nie spłacają bieżącej składki.
      pozycje = doZaplaty((await czytajRozliczenia(admin, tenantId, t.miesiac)).filter((r) => r.miesiac === t.miesiac));
    }
  } catch (e) {
    if (!ostatniaProba) throw e;
    Sentry.captureException(e, {
      tags: { area: 'ksiegowosc.terminy' },
      extra: { tenantId, miesiac: t.miesiac, etap: t.etap, krok: 'kwoty-biura-ostatnia-proba' },
    });
    if (!zBiurem) return 'pominiete';
    // Bez `zmiana`: zdanie o zmianie po zapłacie też mówi o zapłacie.
    pozycje = pozycje.map(({ rodzaj }) => ({ rodzaj, kwotaGr: null, zdanie: 'biuro' }));
  }
  return wyslijPrzypomnienie(admin, tenantId, t, { pozycje, prowadziBiuro: true, ostatniaProba });
}

/** Ponowienia zadania (rejestracja w `lib/jobs/handlers/package-b.ts`); ostatnia próba ma `attempt` równe tej liczbie. */
export const PONOWIENIA_TERMINOW = 4;

export async function przypomnijOTerminie(
  admin: SupabaseClient,
  tenantId: string,
  t: TerminNaDzis,
  opcje: { ostatniaProba?: boolean } = {},
): Promise<WynikFirmy> {
  const modul = (await czyKsiegowoscWlaczona(admin, tenantId, 'terminy')).wlaczony;
  const profil = modul ? wersjaNa(await czytajWersjeProfilu(admin, tenantId), monthRange(t.miesiac).to) : null;
  if (!profil) return przypomnijOKwotachBiura(admin, tenantId, t, { modul, ostatniaProba: opcje.ostatniaProba === true });
  // Ryczałt albo zaliczka PIT (skala, liniowy, K7) według formy; składki zawsze;
  // VAT (K7.1) tylko płatnikowi VAT. Zwolnienie czytamy tylko w dniu przypomnienia o VAT.
  const wedlugFormy = grupyFormy(t.grupy, profil.forma);
  const bezVat =
    wedlugFormy.includes('vat') &&
    (!statusObszaru('vat').wlaczony || isSubjectiveVatExemption(await readTenantVatExemption(admin, tenantId)));
  const grupy = bezVat ? wedlugFormy.filter((g) => g !== 'vat') : wedlugFormy;
  if (grupy.length === 0) return 'pominiete';

  const dane = await czytajTenMiesiac(admin, tenantId, t.miesiac, { dlaPrzypomnienia: true });
  // D63 (FZ-030): błąd odczytu (rozliczenia, profil, ewidencja, KPiR) to ponowienie zadania, nie przypomnienie bez
  // kwoty ani „bez oznaczonej zapłaty”: baza nie odpowiedziała, więc nie wiadomo, co jest zapłacone ani ile wynosi
  // kwota. Odmowa z przyczyną w danych (brak ustawień, dubel kosztu, D7, wyłącznik) zostaje miesiącem bez kwot, bez
  // ponowienia. Wyjście: ostatnia próba idzie dalej (miesiąc bez kwot, bez zdania po zapłacie), z wpisem w Sentry.
  const bladOdczytu = (!dane.ok && (dane.bladOdczytu === true || dane.braki.includes(BLAD_ODCZYTU_ROZLICZEN)));
  if (bladOdczytu && !opcje.ostatniaProba) throw new Error(`Nie udało się odczytać rozliczeń firmy ${tenantId} za ${t.miesiac}`);
  if (bladOdczytu) {
    Sentry.captureException(new Error(`Błąd odczytu rozliczeń firmy ${tenantId} za ${t.miesiac} po ponowieniach (ostatnia próba)`), {
      tags: { area: 'ksiegowosc.terminy' },
      extra: { tenantId, miesiac: t.miesiac, etap: t.etap, krok: 'odczyt-ostatnia-proba' },
    });
  }
  // Styczeń: KPiR roku poprzedniego się nie odczytała, więc składka zdrowotna ma brak (miesiąc liczy się dalej).
  const bladZdrowotnej = grupy.includes('zus') && dane.ok && dane.bladOdczytuPoprzedniego === true;
  if (bladZdrowotnej && !opcje.ostatniaProba) throw new Error(`Nie udało się odczytać KPiR poprzedniego roku firmy ${tenantId} za ${t.miesiac}`);
  if (bladZdrowotnej) {
    Sentry.captureException(new Error(`Błąd odczytu KPiR poprzedniego roku firmy ${tenantId} za ${t.miesiac} po ponowieniach (ostatnia próba)`), {
      tags: { area: 'ksiegowosc.terminy' },
      extra: { tenantId, miesiac: t.miesiac, etap: t.etap, krok: 'kpir-poprzedni-ostatnia-proba' },
    });
  }
  const bladVat = grupy.includes('vat') && dane.ok && dane.pozycje.some((p) => p.rodzaj === 'vat' && !p.ok && p.brak === BLAD_ODCZYTU_VAT);
  if (bladVat && !opcje.ostatniaProba) throw new Error(`Nie udało się odczytać danych VAT firmy ${tenantId} za ${t.miesiac}`);
  if (bladVat) {
    Sentry.captureException(new Error(`Błąd odczytu danych VAT firmy ${tenantId} za ${t.miesiac} po ponowieniach (ostatnia próba)`), {
      tags: { area: 'ksiegowosc.terminy' },
      extra: { tenantId, miesiac: t.miesiac, etap: t.etap, krok: 'vat-ostatnia-proba' },
    });
  }
  // RP-PRZYP-01: nieczytelne rozliczenia to nie „nic nie zapłacono”. Po ostatniej próbie nie wysyłamy zdania „Bez oznaczonej
  // zapłaty”, tylko pomijamy przypomnienie (wpis w Sentry wyżej); klient ma stronę „Ten miesiąc”.
  if (bladOdczytu && !dane.ok && dane.bladOdczytuRozliczen === true) return 'pominiete';
  // Z-018: klient dostaje pozycje także w miesiącu bez żadnej kwoty (błąd odczytu VAT, brak VAT w firmie z biurem), żeby
  // zobaczyć VAT z powodem. Dla przypomnienia to dalej miesiąc, który się nie liczy: `pozycje: null`, w każdej grupie.
  const bezKwot = !dane.ok || dane.vatBiura === null || dane.pozycje.some((p) => p.rodzaj === 'vat' && !p.ok && p.brak === BLAD_ODCZYTU_VAT);
  const biuro = await kwotyOdBiura(admin, tenantId, t, grupy, opcje.ostatniaProba === true);
  const wejscie = {
    grupy,
    rozliczenia: dane.rozliczenia,
    pozycje: bezKwot ? null : dane.pozycje,
    profil,
    brakSkladekSpolecznych: dane.brakSkladekSpolecznych === true,
    vatBiura: dane.ok ? dane.vatBiura : undefined,
    biuro,
  };
  let pozycje = niezaplacone(wejscie);
  // F11-B5: VAT 0 zł przypomina o JPK_V7M, o ile MF nie przyjął już pliku z FaktWay za ten miesiąc.
  // D64 pkt 2: to samo w miesiącu bez kwot (`pozycje: null`), gdzie VAT idzie bez kwoty (`kwotaGr: null`), a ostatnia
  // wersja ma 0 zł; Z-018: także VAT, który liczy biuro. Wysyłki czytamy tylko wtedy, gdy jest taka pozycja; błąd odczytu to `false` (fail-closed: przypomnienie).
  const vat = wejscie.vatBiura;
  const mozeZero = vat === undefined ? wejscie.pozycje === null : vat === null || (vat.ok && vat.kwotaGr === 0);
  const vatZero = (p: PozycjaPrzypomnienia) => p.rodzaj === 'vat' && (p.kwotaGr === 0 || (p.kwotaGr === null && mozeZero));
  // Z-112: pozycje sprzed zdań miesiąca biura, bo te nie mają już kwoty 0.
  if (niezaplacone({ ...wejscie, biuro: undefined }).some(vatZero) && (await jpkPrzyjete(admin, tenantId, t.miesiac))) {
    pozycje = niezaplacone({ ...wejscie, jpkPrzyjete: true });
  }
  if (bladVat) pozycje = pozycje.filter((p) => !(p.rodzaj === 'vat' && p.poZaplacie));
  if (bladZdrowotnej) pozycje = pozycje.filter((p) => !(p.rodzaj === 'zdrowotna' && p.poZaplacie));
  return wyslijPrzypomnienie(admin, tenantId, t, {
    pozycje,
    forma: dane.ok ? dane.wynik.profil.forma : profil.forma,
    // Po odejściu biura zapłaty nie oznacza się już na telefonie (Z-119), więc mail i push prowadzą do „Ten miesiąc” (Z-132).
    prowadziBiuro: biuro === undefined ? false : biuro === 'nieznane' ? biuro : biuro.dawne ? 'dawne-biuro' : true,
    ostatniaProba: opcje.ostatniaProba === true,
  });
}

/** Strażnik, wpis `tax_notifications`, mail, push i dzwonek: wspólne dla obu dróg, więc termin ma jedno przypomnienie. */
async function wyslijPrzypomnienie(
  admin: SupabaseClient,
  tenantId: string,
  t: TerminNaDzis,
  w: { pozycje: PozycjaPrzypomnienia[]; forma?: WersjaProfilu['forma']; prowadziBiuro: boolean | 'dawne-biuro' | 'nieznane'; ostatniaProba: boolean },
): Promise<WynikFirmy> {
  if (w.pozycje.length === 0) return 'pominiete';

  // Strażnik przypomnień (żelazny filtr F13 część 5): kwota z zatwierdzonej wersji
  // i termin z kalendarza poza strażnikiem „Ten miesiąc”. Zła kwota: przypomnienie
  // bez niej; zły termin: bez przypomnienia. Alarm FILTR-RT-PRZ w Sentry, przed
  // wpisem `tax_notifications`, więc wstrzymane przypomnienie nie jest „sent”.
  const kontrola = sprawdzPrzypomnienie({ miesiac: t.miesiac, termin: t.termin.faktyczny, pozycje: w.pozycje });
  if (kontrola.alarmy.length > 0) zglosAlarmy(kontrola.alarmy, { tenantId, straznik: 'przypomnienia' });
  if (!kontrola.wyslac) return 'pominiete';

  if ((await zajmij(admin, tenantId, t.miesiac, t.etap)) === 'duplikat') return 'duplikaty';
  const tresc = trescTerminu({ miesiac: t.miesiac, termin: t.termin, dni: t.dni, pozycje: kontrola.pozycje, forma: w.forma, miesiacBiura: w.prowadziBiuro === true });
  const trescMaila = w.prowadziBiuro === true ? { miesiacBiura: true as const } : w.prowadziBiuro ? { bezZdaniaOZaplacie: true as const } : {};
  try {
    // Mail przed pushem: ma klucz idempotencji Resend, więc ponowienie po błędzie
    // pusha go nie zdubluje, a push wychodzi dopiero, gdy reszta się udała.
    const odbiorca = await wlasciciel(admin, tenantId, { ostatniaProba: w.ostatniaProba });
    const mail = odbiorca
      ? await sendTerminRozliczeniaEmail(
          odbiorca.email,
          { tytul: tytulZFirma(tresc.tytul, odbiorca.firma), tresc: tresc.tresc, adres: adresWFirmie(tresc.adres, tenantId, odbiorca.wieleFirm), ...trescMaila },
          { userId: odbiorca.userId, idempotencyKey: `ksiegowosc/${tenantId}/${t.miesiac}/${t.etap}` },
        )
      : null;
    const push = await sendPushToTenant(tenantId, 'ksiegowosc', {
      title: tresc.tytul,
      body: tresc.tresc,
      url: tresc.adres,
      tag: tagKsiegowosci(tenantId, t.miesiac, t.etap),
    }, ODBIORCY_KSIEGOWOSCI);
    await zamknij(admin, tenantId, t.miesiac, t.etap, {
      status: 'sent',
      wynik: { push: push.sent, mail: mail?.sent ?? false, ...(mail && !mail.sent ? { mailPowod: mail.reason ?? null } : {}) },
    });
  } catch (e) {
    await zamknij(admin, tenantId, t.miesiac, t.etap, { status: 'failed', blad: e instanceof Error ? e.message : String(e) }).catch(() => undefined);
    throw e;
  }
  // Dzwonek (plan kompletnej aplikacji, krok 8.1, część 2, 00188): to samo
  // przypomnienie w aplikacji, po udanej wysyłce. Fail-open: błąd zapisu idzie
  // do logu i Sentry, przypomnienie zostaje „sent” i nie jest ponawiane.
  // Ponowienie od zera kończy się wyżej jako duplikat (`zajmij`), a ten sam
  // klucz (rozliczenie i etap) i tak nie doda drugiego wpisu (UNIQUE).
  await publishAppNotification(
    taxDeadlineNotification({ tenantId, miesiac: t.miesiac, etap: t.etap, tytul: tresc.tytul, tresc: tresc.tresc, adres: tresc.adres }),
    { db: admin },
  );
  return 'wyslane';
}

export async function runKsiegowoscTerminy({ step, logger, attempt }: JobContext) {
  const ostatniaProba = attempt >= PONOWIENIA_TERMINOW;
  const dzis = todayInWarsaw();
  const plan = terminyNaDzis(dzis);
  if (plan.length === 0) return { dzis, terminy: 0 };

  const admin = createAdminClient() as unknown as SupabaseClient;
  let firmy = await step.run('firmy-w-pilotazu', () => firmyWPilotazu(admin));
  const licznik: Record<WynikFirmy, number> = { wyslane: 0, pominiete: 0, duplikaty: 0 };
  let doPonowienia = 0;
  // Z-138: firma z obu list jest raz. Nieudany odczyt klientów biur nie zatrzymuje firm z modułem, tylko ponawia zadanie.
  if (plan.some((t) => t.grupy.includes('zus'))) {
    try {
      firmy = [...new Set([...firmy, ...(await step.run('klienci-biur', () => dzialalnosciZBiurem()))])];
    } catch (e) {
      doPonowienia++;
      Sentry.captureException(e, { tags: { area: 'ksiegowosc.terminy' }, extra: { krok: 'klienci-biur' } });
    }
  }
  for (const tenantId of firmy) {
    for (const t of plan) {
      try {
        licznik[await step.run(`${t.etap}-${t.miesiac}-${tenantId}`, () => przypomnijOTerminie(admin, tenantId, t, { ostatniaProba }))]++;
      } catch (e) {
        doPonowienia++;
        Sentry.captureException(e, { tags: { area: 'ksiegowosc.terminy' }, extra: { tenantId, miesiac: t.miesiac, etap: t.etap } });
      }
    }
  }

  logger.info('ksiegowosc-terminy', { dzis, terminy: plan.length, firmy: firmy.length, ...licznik, doPonowienia });
  if (doPonowienia > 0) throw new Error(`ksiegowosc-terminy: ${doPonowienia} przypomnień do ponowienia`);
  return { dzis, terminy: plan.length, firmy: firmy.length, ...licznik };
}
