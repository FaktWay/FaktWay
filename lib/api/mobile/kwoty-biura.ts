import 'server-only';

import type { NextResponse } from 'next/server';
import { z } from 'zod';

import type { MobileCaller } from '@/lib/api/mobile/auth';
import type {
  FirmaBezBiura,
  KwotaOdBiura,
  KwotyBiuraOdpowiedz,
  PodatekPoliczyBiuro,
  WczesniejszyMiesiac,
  ZaplataKwotyBiuraOdpowiedz,
} from '@/lib/api/mobile/kontrakt-kwoty-biura';
import { MobileUpstreamError, mobileError, mobileJson } from '@/lib/api/mobile/responses';
import { readJsonBody } from '@/lib/api/mobile/tresc';
import { czytajBiuroKlienta, czytajRodzajKlienta, type BiuroKlienta } from '@/lib/biuro/biuro-klienta';
import {
  czyMozeOznaczycZaplate,
  czytajKwote,
  czytajPoprzednioZaplacone,
  czytajWczesniejWyslane,
  czytajWyslaneKwoty,
  czytajWyslaneMiesiace,
  oznaczKwoteZaplacona,
  type BiuroKwotaRow,
  type Odmowa,
} from '@/lib/biuro/kwoty-zapis';
import { shiftMonth } from '@/lib/expenses/month';
import { getGlobalFlagForExecution } from '@/lib/feature-flags/global-flags';
import { todayInWarsaw } from '@/lib/format/warsaw-date';
import { czytajWersjeProfilu } from '@/lib/ksiegowosc/profil';
import { daneDoPrzelewu } from '@/lib/ksiegowosc/przelew';
import { NAZWY_ROZLICZEN } from '@/lib/ksiegowosc/ten-miesiac';
import { czyKsiegowoscWlaczona } from '@/lib/ksiegowosc/wylacznik';
import { isUuid } from '@/lib/supabase/active-org';

/**
 * Kwoty od biura w aplikacji klienta (Z-046). Trasa oddaje to, co biuro zatwierdziło
 * i wysłało (`biuro_kwoty`, 00245), i niczego nie liczy: zmiana faktur albo ustawień
 * podatkowych po wysłaniu nie rusza kwot ani terminów. Z ustawień firmy pochodzi
 * tylko numer rachunku składkowego w zdaniu o przelewie.
 *
 * Klient bazy z tokenem telefonu (RLS). Awaria odczytu to 503, nigdy „firma bez biura”
 * ani „biuro nic nie wysłało”: aplikacja pokazałaby wtedy własne wyliczenie.
 *
 * Ponowienie: GET tylko czyta, a zapłata ustawia ten sam stan i zostawia pierwszą datę.
 */

const MIESIAC = /^20\d{2}-(0[1-9]|1[0-2])$/;
const MAX_BODY_BYTES = 1_000;
const NIE_MA = 'Tej kwoty nie ma już na liście. Odśwież „Ten miesiąc”.';

const PODATKI: PodatekPoliczyBiuro[] = [
  { stan: 'policzy_biuro', rodzaj: 'podatek_dochodowy', nazwa: 'Podatek dochodowy' },
  { stan: 'policzy_biuro', rodzaj: 'vat', nazwa: NAZWY_ROZLICZEN.vat },
];

function orgOf(caller: MobileCaller): NonNullable<MobileCaller['org']> {
  if (!caller.org) throw new Error('Trasa kwot biura bez firmy (org: required)');
  return caller.org;
}

/** Wynik odczytu albo 503. Szczegóły zapisał już moduł, który czytał. */
function udany<T extends { ok: true }>(wynik: T | Odmowa, kontekst: string): T {
  if (!wynik.ok) throw new MobileUpstreamError(`${kontekst}: ${wynik.powod}`);
  return wynik;
}

async function biuroFirmy(caller: MobileCaller): Promise<BiuroKlienta | null> {
  try {
    return await czytajBiuroKlienta(caller.db, orgOf(caller).tenantId);
  } catch {
    throw new MobileUpstreamError('biuro.firma');
  }
}

async function panelBiuraWlaczony(): Promise<boolean> {
  try {
    return await getGlobalFlagForExecution('biuroEnabled');
  } catch {
    throw new MobileUpstreamError('biuro.flaga');
  }
}

/** Spółce biuro kwot nie wysyła (`ulozPlan`), więc „czeka” nigdy by się nie skończyło (Z-109). */
const ZDANIE_SPOLKI = 'Kwoty do zapłaty za spółkę biuro podaje poza aplikacją.';

async function czySpolka(caller: MobileCaller): Promise<boolean> {
  try {
    return (await czytajRodzajKlienta(caller.db, orgOf(caller).tenantId)) === 'spolka';
  } catch {
    throw new MobileUpstreamError('biuro.rodzaj');
  }
}

/** Moduł księgowości wyłączony: firma nie ma ustawień podatkowych, więc zdanie do nich nie odsyła. */
const RACHUNEK_BEZ_MODULU = 'Numer rachunku składkowego jest w PUE ZUS.';

/**
 * Zdanie o rachunku składkowym, wspólne dla obu składek. Numer to najnowszy zapisany,
 * a nie z ustawień miesiąca kwot: płatnik ma jeden, a klient mógł go wpisać w ustawieniach
 * od późniejszego miesiąca. Ustawienia podatkowe to dane modułu, więc czyta się je tylko
 * przy włączonym module (NZ-WYL-01); kwoty biura mają własną flagę.
 */
async function przelewSkladek(caller: MobileCaller, miesiac: string): Promise<string> {
  const { tenantId } = orgOf(caller);
  try {
    if (!(await czyKsiegowoscWlaczona(caller.db, tenantId, 'ustawienia')).wlaczony) return RACHUNEK_BEZ_MODULU;
    const nrs = (await czytajWersjeProfilu(caller.db, tenantId)).findLast((w) => w.nrsZus)?.nrsZus ?? null;
    // NIP, mikrorachunek i forma (tu dowolna) dotyczą tylko podatków.
    return daneDoPrzelewu('zus_spoleczne', miesiac, null, null, nrs, 'ryczalt');
  } catch {
    throw new MobileUpstreamError('biuro.kwoty.rachunek');
  }
}

/**
 * Wysłane składki jednej wersji miesiąca, z danymi do przelewu i poprzednią zapłaconą kwotą.
 * `zWczesniejsza`: także z ostatnią wcześniej wysłaną; po odejściu biura nie ma kogo o nią zapytać.
 */
async function skladkiOdBiura(caller: MobileCaller, kwoty: readonly BiuroKwotaRow[], miesiac: string, zWczesniejsza: boolean): Promise<KwotaOdBiura[]> {
  const { wersja } = kwoty[0];
  const [{ zaplaty }, { kwoty: wczesniejsze }, przelew] = await Promise.all([
    czytajPoprzednioZaplacone(caller.db, miesiac, wersja).then((w) => udany(w, 'biuro.kwoty.poprzednie')),
    zWczesniejsza ? czytajWczesniejWyslane(caller.db, miesiac, wersja).then((w) => udany(w, 'biuro.kwoty.wczesniejsza')) : { kwoty: [] },
    przelewSkladek(caller, miesiac),
  ]);
  return kwoty.map((k): KwotaOdBiura => {
    const poprzednia = zaplaty.find((z) => z.rodzaj === k.rodzaj);
    const wczesniejsza = wczesniejsze.find((w) => w.rodzaj === k.rodzaj);
    return {
      stan: 'kwota',
      id: k.id,
      rodzaj: k.rodzaj,
      nazwa: NAZWY_ROZLICZEN[k.rodzaj],
      kwotaGr: k.kwota_gr,
      termin: k.termin,
      zaplaconoO: k.zaplacono_o,
      przelew,
      poprzednia: poprzednia ? { kwotaGr: poprzednia.kwota_gr, zaplaconoO: poprzednia.zaplacono_o } : null,
      ...(wczesniejsza && { wczesniejsza: { kwotaGr: wczesniejsza.kwota_gr, wyslanoO: wczesniejsza.wyslano_o, zaplaconoO: wczesniejsza.zaplacono_o } }),
    };
  });
}

/** Tyle miesięcy, z bieżącym, ma menu aplikacji (`miesiaceKwot` w `mobile/src/lib/kwoty-biura.ts`). */
const MIESIECY_W_APLIKACJI = 12;

/**
 * Miesiące wcześniejsze niż pokazany, w których ostatnia wysłana wersja ma niezapłaconą kwotę (Z-139).
 * Bez nich „Składki zapłacone” za ostatni miesiąc zasłaniałyby niezapłacony albo poprawiony wcześniejszy.
 */
async function wczesniejszeMiesiace(caller: MobileCaller, pokazany: string): Promise<WczesniejszyMiesiac[]> {
  const najstarszy = shiftMonth(todayInWarsaw().slice(0, 7), 1 - MIESIECY_W_APLIKACJI);
  if (pokazany <= najstarszy) return [];
  const { miesiace } = udany(await czytajWyslaneMiesiace(caller.db, orgOf(caller).tenantId, najstarszy, pokazany), 'biuro.kwoty.wczesniejsze-miesiace');
  const niezaplacone = miesiace.map((kwoty) => kwoty.filter((k) => k.zaplacono_o === null && k.kwota_gr > 0)).filter((kwoty) => kwoty.length > 0);
  return Promise.all(
    niezaplacone.map(async (kwoty): Promise<WczesniejszyMiesiac> => {
      const miesiac = kwoty[0].miesiac.slice(0, 7);
      const { wersja } = kwoty[0];
      const [{ zaplaty }, { kwoty: inne }] = await Promise.all([
        czytajPoprzednioZaplacone(caller.db, miesiac, wersja).then((w) => udany(w, 'biuro.kwoty.wczesniejsze-zaplaty')),
        czytajWczesniejWyslane(caller.db, miesiac, wersja).then((w) => udany(w, 'biuro.kwoty.wczesniejsze-kwoty')),
      ]);
      // Zmiana kwoty już zapłaconej się nie liczy: do zapłaty zostały tylko `kwoty`.
      const dotyczy = (zmiany: readonly { rodzaj: string }[]) => kwoty.some((k) => zmiany.some((z) => z.rodzaj === k.rodzaj));
      return {
        miesiac,
        doZaplatyGr: kwoty.reduce((suma, k) => suma + k.kwota_gr, 0),
        termin: kwoty.map((k) => k.termin).sort()[0],
        zmiana: dotyczy(zaplaty) ? 'po_zaplacie' : dotyczy(inne) ? 'bez_oznaczenia' : null,
      };
    }),
  );
}

/**
 * Firma bez biura (Z-119). Kwoty wysłane, zanim biuro odeszło, zostają w `biuro_kwoty`, a RLS dalej je
 * pokazuje, więc klient widzi je do odczytu. Przy wyłączonym panelu biura nie widać ich tak jak w firmie z biurem.
 */
async function firmaBezBiura(caller: MobileCaller, wybrany: string | null): Promise<FirmaBezBiura> {
  if (!(await panelBiuraWlaczony())) return { biuro: null };
  const { kwoty } = udany(await czytajWyslaneKwoty(caller.db, orgOf(caller).tenantId, wybrany ?? undefined), 'biuro.kwoty.dawne');
  const pierwsza = kwoty[0];
  if (!pierwsza) return { biuro: null };
  const miesiac = pierwsza.miesiac.slice(0, 7);
  return { biuro: null, wyslane: { miesiac, zatwierdzonoO: pierwsza.zatwierdzono_o, pozycje: await skladkiOdBiura(caller, kwoty, miesiac, false) } };
}

/** `GET /api/mobile/v1/biuro/kwoty?miesiac=RRRR-MM`. */
export async function officeAmountsForMobile(caller: MobileCaller, request: Request): Promise<NextResponse> {
  const { db, headers } = caller;
  const { tenantId, role } = orgOf(caller);
  const wybrany = new URL(request.url).searchParams.get('miesiac');
  if (wybrany !== null && !MIESIAC.test(wybrany)) {
    return mobileError(400, 'invalid_request', 'Podaj miesiąc w postaci RRRR-MM.', headers);
  }

  const odpowiedz = (tresc: KwotyBiuraOdpowiedz) => mobileJson(tresc, 200, headers);
  const biuro = await biuroFirmy(caller);
  if (!biuro) return odpowiedz(await firmaBezBiura(caller, wybrany));
  if (await czySpolka(caller)) return odpowiedz({ biuro: { nazwa: biuro.nazwa }, stan: 'spolka', zdanie: ZDANIE_SPOLKI });

  const [{ kwoty }, { moze }] = await Promise.all([
    czytajWyslaneKwoty(db, tenantId, wybrany ?? undefined).then((w) => udany(w, 'biuro.kwoty')),
    czyMozeOznaczycZaplate(db, tenantId, role).then((w) => udany(w, 'biuro.kwoty.prawo')),
  ]);
  const wspolne = { biuro: { nazwa: biuro.nazwa }, mozeOznaczycZaplate: moze };

  const pierwsza = kwoty[0];
  if (!pierwsza) {
    const miesiac = wybrany ?? shiftMonth(todayInWarsaw().slice(0, 7), -1);
    return odpowiedz({ ...wspolne, miesiac, stan: 'czeka', pozycje: PODATKI });
  }

  const miesiac = pierwsza.miesiac.slice(0, 7);
  const [skladki, wczesniejsze] = await Promise.all([skladkiOdBiura(caller, kwoty, miesiac, true), wczesniejszeMiesiace(caller, miesiac)]);
  return odpowiedz({
    ...wspolne,
    miesiac,
    stan: 'wyslane',
    zatwierdzono: { o: pierwsza.zatwierdzono_o, przezObecneBiuro: pierwsza.biuro_id === biuro.biuroId },
    pozycje: [...skladki, ...PODATKI],
    ...(wczesniejsze.length > 0 && { wczesniejsze }),
  });
}

const zaplataSchema = z.object({ zaplacone: z.boolean() }).strict();

/** `POST /api/mobile/v1/biuro/kwoty/{id}/zaplata`. */
export async function officeAmountPaymentFromMobile(caller: MobileCaller, id: string, request: Request): Promise<NextResponse> {
  const { db, headers } = caller;
  const nieMa = () => mobileError(404, 'not_found', NIE_MA, headers);
  if (!isUuid(id)) return nieMa();
  const raw = await readJsonBody(request, headers, { maxBytes: MAX_BODY_BYTES, tooLarge: 'Treść jest za długa.' });
  if (!raw.ok) return raw.response;
  const parsed = zaplataSchema.safeParse(raw.value);
  if (!parsed.success) return mobileError(400, 'invalid_request', 'Treść żądania nie pasuje do kontraktu. Zaktualizuj aplikację FaktWay.', headers);

  // Po odejściu biura kwoty są tylko do odczytu (Z-119), a dla spółki GET nie pokazuje żadnej.
  if (!(await biuroFirmy(caller)) || (await czySpolka(caller))) return nieMa();
  // Funkcja bazy przy braku kwoty i przy braku prawa oddaje ten sam kod, więc najpierw odczyt przez RLS.
  const { kwota } = udany(await czytajKwote(db, orgOf(caller).tenantId, id), 'biuro.kwota');
  if (!kwota) return nieMa();

  const wynik = await oznaczKwoteZaplacona(db, kwota.id, parsed.data.zaplacone);
  if (!wynik.ok && wynik.powod === 'brak_dostepu') {
    return mobileError(403, 'forbidden', 'Zapłatę oznacza właściciel albo administrator firmy, a nie pracownik jej biura.', headers);
  }
  if (!wynik.ok && wynik.powod === 'nowsza_wersja') {
    return mobileError(409, 'amounts_changed', 'Biuro właśnie wysłało poprawione kwoty. Odśwież „Ten miesiąc” i sprawdź je jeszcze raz.', headers);
  }
  udany(wynik, 'biuro.kwota.zaplata');
  const odpowiedz: ZaplataKwotyBiuraOdpowiedz = { zaplacone: parsed.data.zaplacone };
  return mobileJson(odpowiedz, 200, headers);
}
