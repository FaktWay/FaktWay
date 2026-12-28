// lib/jobs/runners/biuro-month-package.ts
// Paczka miesiąca biura (Z-181, migracja 00298): dokumenty zatwierdzonych klientów w jednym pliku ZIP.
//
// Klienci idą po kolei, a ekran czyta z `biuro_paczki_klienci`, ilu jest gotowych. Plik powstaje w pamięci, więc klient,
// który nie mieści się w limicie, zaczyna następny plik i nigdy nie jest podzielony. Zlecenia i pobrania pilnuje baza
// (00298); kolejkę rejestruje dopiero następny PR, razem z ekranem, który wysyła to zadanie.
//
// Ponowienie od zera (worker pg-boss wykonuje cały handler ponownie):
//   1. `czeka` → `trwa` warunkiem na stan; zlecenie skończone albo zamknięte nie składa się drugi raz;
//   2. klucz pliku trafia do `pliki`, zanim plik powstanie, a rozmiar po jego zapisaniu. Plik z rozmiarem jest skończony
//      i zostaje; plik bez rozmiaru składa się od nowa pod tym samym kluczem, z klientami wziętymi w tej samej kolejności;
//   3. `trwa` → `gotowa` warunkiem na stan.
// Na ostatniej próbie klient z nieznanym błędem wypada z powodem, żeby jeden nie zatrzymywał wszystkich na zawsze. Gdy nie
// działa baza albo magazyn, i tak padnie następny zapis.
// Dostęp osoby do firmy sprawdza baza przed każdą firmą (`biuro_paczka_dostep`), a pobranie jeszcze raz.

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

import { ARCHIVE_MAX_SOURCE_BYTES, ArchiveTooLargeError, safePart, type LaidOutDocuments } from '@/lib/archiwum/paczka';
import type { BiuroKlientRow } from '@/lib/biuro/db-types';
import { czytajWyslaneKwoty, type BiuroKwotaRow } from '@/lib/biuro/kwoty-zapis';
import { BLAD_KLIENTA, pogrupujBraki, powodBleduKlienta, ulozKlienta } from '@/lib/biuro/paczka-klienta';
import { kluczPliku, nazwaPliku, type KlientPaczkiRow, type PaczkaRow, type PlikPaczki } from '@/lib/biuro/paczka-miesiaca';
import { zestawienieXlsx, type WierszZestawienia } from '@/lib/biuro/paczka-zestawienie';
import { packageZip, type PackagedFile } from '@/lib/exports/zip-packager';
import type { JobContext } from '@/lib/jobs/registry';
import { readAllByIdInList } from '@/lib/pagination/in-list';
import { deleteOfficePackageFile, uploadOfficePackageFile } from '@/lib/storage/r2';
import { createAdminClient } from '@/lib/supabase/admin';

import { NonRetriableError } from '../errors';

/** Ile razy zadanie zaczyna od nowa; ta sama liczba stoi w rejestrze (`package-c.ts`). */
export const PONOWIEN_PACZKI = 2;

const BLAD_PACZKI = 'Nie udało się przygotować paczki. Zleć ją ponownie albo napisz do nas.';
const NIKT_NIE_WSZEDL = 'Do paczki nie wszedł żaden klient.';
const BRAK_DOSTEPU = 'Osoba, która zleciła paczkę, nie ma już dostępu do tej firmy.';

/** Dane zdarzenia `biuro/month-package.requested`. */
export const paczkaZadaniaSchema = z.object({ paczkaId: z.string().uuid('paczkaId musi być UUID') });

const db = () => createAdminClient() as unknown as SupabaseClient;

interface Firma {
  nazwa: string;
  nip: string;
  rodzaj: BiuroKlientRow['rodzaj'];
  folder: string;
}

async function czytajPaczke(client: SupabaseClient, id: string): Promise<PaczkaRow> {
  const { data, error } = await client.from('biuro_paczki').select('*').eq('id', id).maybeSingle();
  if (error) throw new Error(`biuro_paczki: ${error.message}`);
  if (!data) throw new NonRetriableError(`Zlecenie paczki ${id} nie istnieje`);
  return data as PaczkaRow;
}

/** Zapis tylko w zleceniu, które trwa: zamknięte w międzyczasie nie dostaje już plików ani gotowości. */
async function zmienPaczke(client: SupabaseClient, id: string, z: PaczkaRow['stan'][], zmiana: Partial<PaczkaRow>): Promise<void> {
  const { data, error } = await client.from('biuro_paczki').update(zmiana).eq('id', id).in('stan', z).select('id').maybeSingle();
  if (error) throw new Error(`biuro_paczki: ${error.message}`);
  if (!data) throw new NonRetriableError('Zlecenie paczki zmieniło stan w trakcie składania');
}

async function czytajKlientow(client: SupabaseClient, paczkaId: string): Promise<KlientPaczkiRow[]> {
  const wiersze = await readAllByIdInList<KlientPaczkiRow>('biuro_paczki_klienci', [paczkaId], (ids, afterId, limit) => {
    let q = client.from('biuro_paczki_klienci').select('*').in('paczka_id', ids);
    if (afterId) q = q.gt('id', afterId);
    return q.order('id', { ascending: true }).limit(limit);
  });
  return wiersze.sort((a, b) => a.lp - b.lp);
}

/** Zapis w bazie i w wierszu w pamięci, z którego powstaje zestawienie. */
async function zmienKlienta(client: SupabaseClient, k: KlientPaczkiRow, zmiana: Partial<KlientPaczkiRow>): Promise<void> {
  const { error } = await client.from('biuro_paczki_klienci').update(zmiana).eq('id', k.id);
  if (error) throw new Error(`biuro_paczki_klienci: ${error.message}`);
  Object.assign(k, zmiana);
}

/** Nazwa, NIP i folder każdej firmy. Dwie firmy o tej samej nazwie i NIP mają w nazwie folderu numer z listy. */
async function czytajFirmy(client: SupabaseClient, biuroId: string, klienci: readonly KlientPaczkiRow[]): Promise<Map<string, Firma>> {
  const ids = klienci.flatMap((k) => (k.tenant_id === null ? [] : [k.tenant_id]));
  const [firmy, rodzaje] = await Promise.all([
    readAllByIdInList<{ id: string; name: string | null; nip: string | null }>('tenants', ids, (values, afterId, limit) => {
      let q = client.from('tenants').select('id, name, nip').in('id', values);
      if (afterId) q = q.gt('id', afterId);
      return q.order('id', { ascending: true }).limit(limit);
    }),
    readAllByIdInList<Pick<BiuroKlientRow, 'id' | 'tenant_id' | 'rodzaj'>>('biuro_klienci', ids, (values, afterId, limit) => {
      let q = client.from('biuro_klienci').select('id, tenant_id, rodzaj').eq('biuro_id', biuroId).in('tenant_id', values);
      if (afterId) q = q.gt('id', afterId);
      return q.order('id', { ascending: true }).limit(limit);
    }),
  ]);
  const nazwaFolderu = (f: { name: string | null; nip: string | null }) => `${safePart(f.name, 'Firma')}_${safePart(f.nip, 'bez-NIP')}`;
  const ile = new Map<string, number>();
  for (const f of firmy) ile.set(nazwaFolderu(f).toLowerCase(), (ile.get(nazwaFolderu(f).toLowerCase()) ?? 0) + 1);
  const rodzaj = new Map(rodzaje.map((r) => [r.tenant_id, r.rodzaj]));
  const lp = new Map(klienci.map((k) => [k.tenant_id, k.lp]));
  return new Map(
    firmy.map((f) => {
      const folder = nazwaFolderu(f);
      return [f.id, {
        nazwa: f.name ?? 'Firma bez nazwy', nip: f.nip ?? '', rodzaj: rodzaj.get(f.id) ?? 'dzialalnosc',
        folder: ile.get(folder.toLowerCase()) === 1 ? folder : `${folder}_${lp.get(f.id)}`,
      }];
    }),
  );
}

async function maDostep(client: SupabaseClient, paczkaId: string, tenantId: string): Promise<boolean> {
  const { data, error } = await client.rpc('biuro_paczka_dostep', { p_paczka: paczkaId, p_tenant: tenantId });
  if (error || typeof data !== 'boolean') throw new Error(`biuro_paczka_dostep: ${error?.message ?? 'odpowiedź nie jest prawdą ani fałszem'}`);
  return data;
}

async function zestawienie(client: SupabaseClient, miesiac: string, klienci: readonly KlientPaczkiRow[], firmy: ReadonlyMap<string, Firma>, nr: number): Promise<PackagedFile> {
  const wiersze: WierszZestawienia[] = [];
  for (const k of klienci) {
    // Bez dostępu nie ma też nazwy ani kwot: plik czyta osoba, która go straciła. Także przy stanie `blad` z `zabierz`.
    const firma = k.tenant_id === null || k.powod === BRAK_DOSTEPU ? undefined : firmy.get(k.tenant_id);
    if (!firma) {
      wiersze.push({ nazwa: 'Klient bez dostępu', nip: '', rodzaj: 'dzialalnosc', stan: 'bez_dostepu', powod: BRAK_DOSTEPU, folder: '', plik: null, dokumentow: null, braki: [], kwoty: [] });
      continue;
    }
    // Ostatnia wersja, którą klient dostał, także gdy wysłało ją poprzednie biuro: tyle samo widzi to biuro na liście
    // „Klienci” przez RLS (00245, „wszystkie wersje swojego klienta”). Zestawienie i lista mają mówić to samo.
    let kwoty: BiuroKwotaRow[] = [];
    if (firma.rodzaj === 'dzialalnosc') {
      const wyslane = await czytajWyslaneKwoty(client, k.tenant_id!, miesiac);
      if (!wyslane.ok) throw new Error('biuro_kwoty: nie udało się odczytać wysłanych kwot');
      kwoty = wyslane.kwoty;
    }
    wiersze.push({ ...firma, stan: k.stan, powod: k.powod, plik: k.plik, dokumentow: k.dokumentow, braki: k.braki, kwoty });
  }
  return { filename: 'zestawienie.xlsx', content: await zestawienieXlsx(wiersze, nr) };
}

/**
 * Runner joba (worker pg-boss).
 * Rejestracja pg-boss: następny PR (lib/jobs/handlers/package-c.ts, kolejka biuro.month-package.requested).
 */
export async function runBiuroMonthPackage(eventData: { paczkaId: string }, { logger, attempt }: JobContext, limitBajtow = ARCHIVE_MAX_SOURCE_BYTES) {
  const dane = paczkaZadaniaSchema.safeParse(eventData);
  if (!dane.success) throw new NonRetriableError('Zły identyfikator zlecenia paczki');
  const { paczkaId } = dane.data;
  const client = db();
  const paczka = await czytajPaczke(client, paczkaId);
  if (paczka.stan === 'gotowa' || paczka.stan === 'blad') {
    logger.info('Zlecenie paczki biura zakończone, bez składania', { paczkaId, stan: paczka.stan });
    return { skipped: paczka.stan };
  }
  const biuroId = paczka.biuro_id;
  if (biuroId === null) throw new NonRetriableError('Biuro ze zlecenia paczki już nie istnieje');
  await zmienPaczke(client, paczkaId, ['czeka', 'trwa'], { stan: 'trwa' });

  const miesiac = paczka.miesiac.slice(0, 7);
  const pliki = paczka.pliki.filter((p) => p.rozmiar !== null);
  const klienci = await czytajKlientow(client, paczkaId);
  const firmy = await czytajFirmy(client, biuroId, klienci);
  /**
   * Zanim powstał pierwszy plik, takiej firmy w paczce po prostu nie ma. Później stoi już z nazwą i kwotami w zestawieniu
   * skończonego pliku, więc dostaje stan, przy którym baza odmówi pobrania.
   */
  const zabierz = (k: KlientPaczkiRow) => zmienKlienta(client, k, { stan: pliki.length === 0 ? 'bez_dostepu' : 'blad', powod: BRAK_DOSTEPU });
  for (const k of klienci) {
    // Klienci pliku, którego poprzednia próba nie dokończyła, idą od nowa.
    if (k.stan === 'gotowy' && !pliki.some((p) => p.nr === k.plik)) await zmienKlienta(client, k, { stan: 'czeka', plik: null, dokumentow: null, braki: [] });
    if (k.stan === 'pominiety' && !(k.tenant_id !== null && (await maDostep(client, paczkaId, k.tenant_id)))) {
      await zabierz(k);
    }
  }

  let foldery: PackagedFile[] = [];
  let bajty = 0;
  const zamknijPlik = async () => {
    const nr = pliki.length + 1;
    const nazwa = nazwaPliku(miesiac, nr);
    // Opisani są tylko klienci sprzed pierwszego, który jeszcze czeka: dalsi, np. pominięci, nie mówią nic o nim samym.
    const czeka = klienci.find((k) => k.stan === 'czeka');
    const plik: PlikPaczki = { nr, klucz: kluczPliku(biuroId, paczkaId, nazwa), nazwa, rozmiar: null, doLp: czeka ? czeka.lp - 1 : (klienci.at(-1)?.lp ?? 0) };
    await zmienPaczke(client, paczkaId, ['trwa'], { pliki: [...pliki, plik] });
    const zip = await packageZip([await zestawienie(client, miesiac, klienci, firmy, nr), ...foldery]);
    await uploadOfficePackageFile(plik.klucz, paczkaId, zip);
    pliki.push({ ...plik, rozmiar: zip.length });
    try {
      await zmienPaczke(client, paczkaId, ['trwa'], { pliki });
    } catch (e) {
      // Zlecenie zamknięto w trakcie, więc sprzątanie mogło już przejść: zapisany przed chwilą plik zostałby na zawsze.
      // Gotowego pliku (drugi worker skończył wcześniej) nie ruszamy.
      if (e instanceof NonRetriableError && (await czytajPaczke(client, paczkaId)).stan === 'blad') await deleteOfficePackageFile(plik.klucz, paczkaId);
      throw e;
    }
    foldery = [];
    bajty = 0;
  };

  for (const k of klienci) {
    if (k.stan !== 'czeka') continue;
    const tenantId = k.tenant_id;
    const firma = tenantId === null ? undefined : firmy.get(tenantId);
    if (tenantId === null || !firma || !(await maDostep(client, paczkaId, tenantId))) {
      await zabierz(k);
      continue;
    }
    const uloz = (limit: number) => ulozKlienta(client, paczkaId, { tenantId, rodzaj: firma.rodzaj }, miesiac, limit);
    let ulozone: LaidOutDocuments;
    try {
      try {
        ulozone = await uloz(limitBajtow - bajty);
      } catch (e) {
        if (!(e instanceof ArchiveTooLargeError) || bajty === 0) throw e;
        await zamknijPlik();
        ulozone = await uloz(limitBajtow);
      }
    } catch (e) {
      const powod = powodBleduKlienta(e) ?? (attempt >= PONOWIEN_PACZKI ? BLAD_KLIENTA : null);
      logger.error(powod === null ? 'Paczka biura: awaria przy kliencie, ponawiam' : 'Klient wypadł z paczki biura', { paczkaId, tenantId, error: e instanceof Error ? e.message : String(e) });
      if (powod === null) throw e;
      await zmienKlienta(client, k, { stan: 'blad', powod });
      continue;
    }
    foldery.push(...ulozone.files.map((f) => ({ filename: `${firma.folder}/${f.filename}`, content: f.content })));
    bajty += ulozone.files.reduce((suma, f) => suma + f.content.length, 0);
    await zmienKlienta(client, k, { stan: 'gotowy', plik: pliki.length + 1, dokumentow: ulozone.documentsCount, braki: pogrupujBraki(ulozone.missing) });
  }

  // Klient, który wypadł po zamknięciu ostatniego pliku, też musi stać w zestawieniu, także gdy wypadł w poprzedniej próbie.
  const ostatni = pliki.at(-1);
  const nieopisani = ostatni !== undefined && klienci.some((k) => k.lp > ostatni.doLp && (k.stan === 'blad' || k.stan === 'bez_dostepu'));
  if (foldery.length > 0 || nieopisani) await zamknijPlik();
  // Chwilę końca i 24 godziny na pobranie wpisuje baza (`trigger_biuro_paczki_koniec`, 00298).
  if (pliki.length === 0) {
    await zmienPaczke(client, paczkaId, ['trwa'], { stan: 'blad', blad: NIKT_NIE_WSZEDL });
    return { skipped: 'blad' as const };
  }
  await zmienPaczke(client, paczkaId, ['trwa'], { stan: 'gotowa', pliki });
  logger.info('Paczka biura gotowa', { paczkaId, pliki: pliki.length, klienci: klienci.filter((k) => k.stan === 'gotowy').length });
  return { success: true as const };
}

/** Po wyczerpaniu prób: zlecenie „nieudane”, tylko z aktywnego stanu. Zapisane już pliki usuwa sprzątanie. */
export async function onBiuroMonthPackageExhausted(_failure: Error, data: { paczkaId: string }): Promise<void> {
  const { error } = await db()
    .from('biuro_paczki')
    .update({ stan: 'blad', blad: BLAD_PACZKI })
    .eq('id', data.paczkaId)
    .in('stan', ['czeka', 'trwa']);
  if (error) throw new Error(`biuro_paczki: ${error.message}`);
}
