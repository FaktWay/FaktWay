/**
 * Reset danych biura demo (Z-041): firmy, dokumenty, pytania i stany miesiąca wracają
 * do zestawu początkowego. Nazwa i logo biura oraz konta logowania zostają, a z magazynu
 * znikają dawne pliki logo (Z-055).
 *
 * To samo robi skrypt `scripts/demo/biuro-demo.ts`; wspólny rdzeń leży w `lib/demo/biuro/`.
 * Rdzeń najpierw usuwa, a potem wpisuje wiersze o stałych identyfikatorach, więc przebieg
 * po przerwanym zaczyna od zera i kończy się pełnym zestawem, bez duplikatów.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

/* eslint-disable no-restricted-imports -- jedyne miejsce w aplikacji, które przywraca biuro demo; do ekranów dane stąd nie trafiają */
import { BIURO_ID, FIRMY_DEMO, NR_KLIENTA } from '@/lib/demo/biuro/dane';
import { miesiacDemo, srodowiskoDemo, zapiszDokumenty } from '@/lib/demo/biuro/dokumenty';
import { jestKonto, KONTA, przywrocFirmy, wierszBiura } from '@/lib/demo/biuro/zalozenie';
/* eslint-enable no-restricted-imports */
import { czyKsiegowoscWlaczona } from '@/lib/ksiegowosc/wylacznik';
import { isBypassAllowedEnv } from '@/lib/security/environment';
import { listaLogBiura, usunLogoBiura } from '@/lib/storage/logo-biura';
import { createAdminClient } from '@/lib/supabase/admin';

import { withJobsTransaction } from '../enqueue';
import { NonRetriableError } from '../errors';

export interface WynikResetu {
  miesiac: string;
  faktury: number;
  koszty: number;
  pytania: number;
}

const bladMagazynu = (e: unknown) =>
  console.error('[biuro] dawne logo demo zostało w magazynie:', e instanceof Error ? e.message : 'nieznany błąd');

/** Osobno na listę i na całe usuwanie. Sam klient magazynu czeka w workerze do 3 razy po minucie na każde polecenie. */
const LIMIT_MAGAZYNU_MS = 5_000;

async function wLimicie<T>(praca: Promise<T>, ms: number): Promise<T> {
  let zegar: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, odrzuc) => {
    zegar = setTimeout(() => odrzuc(new Error('magazyn nie odpowiada')), ms);
  });
  try {
    return await Promise.race([praca, limit]);
  } finally {
    clearTimeout(zegar);
  }
}

/** Logo sprzed resetu. Błąd albo cisza magazynu to pusta lista: dane wracają, a pliki sprząta następny reset. */
async function logaPrzedResetem(): Promise<string[]> {
  try {
    return await wLimicie(listaLogBiura(BIURO_ID), LIMIT_MAGAZYNU_MS);
  } catch (e) {
    bladMagazynu(e);
    return [];
  }
}

/**
 * Usuwa pliki logo sprzed resetu poza bieżącym. Błąd albo cisza magazynu nie psuje resetu: dane są
 * już przywrócone, a resztę plików usunie następny. Wskaźnik czytamy przed każdym usunięciem, bo ktoś
 * może właśnie zapisywać logo: trasa najpierw wysyła plik, a dopiero potem zmienia wskaźnik.
 * Zostaje ułamek sekundy między odczytem a usunięciem: gdyby wskaźnik zmienił się właśnie wtedy
 * (wgranie zaczęte przed resetem albo zapis nazwy, który klucz logo czyta z bazy tuż przed zapisem,
 * a nie z formularza), biuro demo straciłoby logo. Ekran to pokazuje, a wyjściem jest ponowne wgranie.
 */
async function usunDawneLoga(admin: SupabaseClient, dawne: readonly string[]): Promise<void> {
  const koniec = Date.now() + LIMIT_MAGAZYNU_MS;
  try {
    for (const klucz of dawne) {
      const biuro = await wierszBiura(admin);
      if (biuro?.demo !== true) return;
      if (klucz !== biuro.logo_storage_key) await wLimicie(usunLogoBiura(klucz, BIURO_ID), koniec - Date.now());
    }
  } catch (e) {
    bladMagazynu(e);
  }
}

export async function runBiuroDemoReset(dane: { miesiac?: string }): Promise<WynikResetu> {
  // Serwer bez oznaczenia środowiska liczy się jak produkcja, tak samo jak na ekranie „Dane demo” (`biuroDemo`).
  if (!isBypassAllowedEnv()) throw new NonRetriableError('Reset danych demo nie działa na produkcji. Niczego nie usuwam.');
  const miesiac = miesiacDemo(dane.miesiac);
  const srodowisko = srodowiskoDemo();

  // Transakcja trzyma tylko blokadę, a dane idą osobnym klientem. Kolejka puszcza jedno zadanie naraz, ale zadanie
  // uznane za porzucone pg-boss daje drugi raz, choć pierwszy przebieg może jeszcze pisać. Blokada znika razem z połączeniem.
  // Zerwane połączenie to najwyżej błąd na ekranie przy pełnym zestawie: następny reset i tak zaczyna od zera.
  return withJobsTransaction(async (tx) => {
    const { rows } = await tx.executeSql("SELECT pg_try_advisory_xact_lock(hashtext('biuro-demo-reset:przebieg')) AS wolne");
    if ((rows as Array<{ wolne: boolean }>)[0]?.wolne !== true) {
      throw new NonRetriableError('Poprzedni reset danych demo jeszcze trwa. Tego nie zaczynam.');
    }

    const admin = createAdminClient() as unknown as SupabaseClient;
    const biuro = await wierszBiura(admin);
    if (biuro?.demo !== true) throw new NonRetriableError('Nie ma biura demo albo nie ma ono znacznika demo. Niczego nie usuwam.');
    for (const konto of KONTA) {
      if (!(await jestKonto(admin, konto))) {
        throw new NonRetriableError(`Brakuje konta „${konto.nazwa}”. Niczego nie usuwam. Załóż biuro demo skryptem (docs/runbooks/biuro-demo.md).`);
      }
    }

    // Przy zatrzymanym module żadna działalność nie byłaby „gotowa”. Brak flagi samej firmy nie szkodzi: reset ją włącza.
    const ksiegowosc = await czyKsiegowoscWlaczona(admin, FIRMY_DEMO[NR_KLIENTA]!.id, 'ten_miesiac');
    if (!ksiegowosc.wlaczony && ksiegowosc.rozstrzygnela !== 'firma') {
      throw new NonRetriableError(`${ksiegowosc.notatka} Stany firm demo byłyby wtedy inne niż na pokazie. Niczego nie usuwam.`);
    }

    // Firmy mają stałe, zmyślone identyfikatory (`FIRMY_DEMO`), więc prawdziwa firma nie może się wśród nich znaleźć.
    // Lista sprzed zmian: logo wgrane w trakcie resetu na nią nie trafia, więc zostaje.
    const dawneLoga = await logaPrzedResetem();
    await przywrocFirmy(admin);
    const zapisane = await zapiszDokumenty(admin, miesiac, srodowisko);
    await usunDawneLoga(admin, dawneLoga);
    return { miesiac, ...zapisane };
  });
}
