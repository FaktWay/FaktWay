/**
 * Pytania biura demo do klientów (Z-038): które firmy je dostają i ich zapis.
 *
 * Karty powstają tą samą drogą co w aplikacji: `payment.unknown` i `expense.vehicle`
 * przez `zapytajKlienta`, `expense.rule` i `expense.review` przez swoich budowniczych.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import type { FloDbClient } from '@/lib/flo/db-types';
import { buildExpenseReviewProposal } from '@/lib/flo/functions/expense-review';
import { buildRuleProposal } from '@/lib/flo/functions/expense-rules';
import { zapytajKlienta, type Pytanie } from '@/lib/flo/functions/pytanie-klienta';
import { setKindForTenant } from '@/lib/flo/kind-switch';
import { createProposal, type CreateProposalInput } from '@/lib/flo/proposals';
import type { FloProposalKind } from '@/types/flo';

import { FIRMY_DEMO, NR_KLIENTA } from './dane';
import type { DokumentyFirmy } from './dokumenty';

type WzorPytania =
  /** Pewność odczytu zdjęcia: niska daje kartę „słabo czytelne”, wysoka pytanie o nieznanego sprzedawcę. */
  | { rodzaj: 'expense.review'; pewnosc: number }
  /** „Zawsze tak?” o stałego dostawcę. */
  | { rodzaj: 'expense.rule' }
  | { rodzaj: 'expense.vehicle'; pojazdy: readonly string[] }
  | { rodzaj: 'payment.unknown'; kwotaGr: number; odbiorca: string | null };

const auta = (...pojazdy: string[]): WzorPytania => ({ rodzaj: 'expense.vehicle', pojazdy });
const przelew = (kwotaGr: number, odbiorca: string | null): WzorPytania => ({ rodzaj: 'payment.unknown', kwotaGr, odbiorca });

/** Pytania według numeru firmy w `FIRMY_DEMO`. Te firmy, i tylko te, są w stanie „czeka”. */
export const PYTANIA_FIRM: Readonly<Record<number, readonly WzorPytania[]>> = {
  1: [przelew(64_000, 'Jan Przykładowy')],
  [NR_KLIENTA]: [auta('Bus dostawczy', 'Auto osobowe'), przelew(230_000, 'Jan Przykładowy')],
  11: [przelew(35_000, null)],
  16: [auta('Furgonetka', 'Auto osobowe')],
  21: [{ rodzaj: 'expense.review', pewnosc: 0.93 }, przelew(120_000, 'Anna Zmyślona')],
  26: [auta('Auto dostawcze', 'Auto osobowe')],
  31: [auta('Bus chłodnia', 'Bus drugi', 'Auto osobowe')],
  36: [{ rodzaj: 'expense.review', pewnosc: 0.52 }, { rodzaj: 'expense.rule' }, przelew(48_000, 'Anna Zmyślona')],
  41: [przelew(90_000, 'Jan Przykładowy')],
};

/** Auta wpisane przez biuro (Z-137): te same nazwy, które firma ma w pytaniu, a w pozostałych firmach żadnych. */
export const autaFirmy = (nr: number): string[] => (PYTANIA_FIRM[nr] ?? []).flatMap((p) => (p.rodzaj === 'expense.vehicle' ? p.pojazdy : []));

export type PytanieDemo =
  | { rodzaj: 'expense.review'; kosztId: string; pewnosc: number }
  | { rodzaj: 'expense.rule'; dostawcaNip: string }
  | { rodzaj: 'expense.vehicle'; kosztId: string; pojazdy: readonly string[] }
  /** `operacjaId` nie ma wiersza w `payment_imports`: wypływu bez decyzji baza tam nie przyjmie (00196). */
  | { rodzaj: 'payment.unknown'; operacjaId: string; kwotaGr: number; odbiorca: string | null; data: string };

/** Karty żyją zwykle 30 dni; pokaz ma działać dłużej bez ponownego uruchamiania skryptu. */
const waznosc = () => new Date(Date.now() + 365 * 86_400_000);
const NARAZ = 10;
const FIRMY = FIRMY_DEMO.map((f) => f.id);

/** Zdanie o tym układzie pokazuje operatorowi `app/admin/biura/[id]/page.tsx` (Z-176). */
export const RODZAJE_PYTAN_DEMO: ReadonlyArray<{ kind: FloProposalKind; enabled: boolean; reason: string }> = [
  ...(['expense.review', 'expense.rule', 'expense.vehicle', 'payment.unknown'] as const).map((kind) => ({ kind, enabled: true, reason: 'Biuro demo: pytania do klientów' })),
  // Stali dostawcy demo spełniają regułę brakującej faktury. Jej karta też jest pytaniem (00254) i zmieniłaby stan „gotowy”.
  { kind: 'expense.missing', enabled: false, reason: 'Biuro demo: stałe stany miesiąca' },
];

async function poKilka<T>(lista: readonly T[], praca: (x: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < lista.length; i += NARAZ) await Promise.all(lista.slice(i, i + NARAZ).map(praca));
}

/** Karta o koszcie ze zdjęcia albo o stałej regule; pozostałe rodzaje stawia `zapytajKlienta`. */
function kartaKosztu(tenantId: string, pytanie: Extract<PytanieDemo, { rodzaj: 'expense.review' | 'expense.rule' }>, koszty: DokumentyFirmy['koszty']): CreateProposalInput {
  if (pytanie.rodzaj === 'expense.rule') {
    const dostawcy = koszty.filter((k) => k.seller_nip === pytanie.dostawcaNip);
    const [k] = dostawcy;
    const karta = k && buildRuleProposal({
      tenantId, sellerName: k.seller_name, sellerNip: k.seller_nip, categoryLabel: k.category_label, kpirColumn: k.kpir_column, amounts: dostawcy.map((x) => x.gross_amount),
    });
    if (!karta) throw new Error('Pytanie o stałą regułę wymaga dwóch kosztów tego samego dostawcy.');
    return karta;
  }
  const k = koszty.find((x) => x.id === pytanie.kosztId)!;
  return buildExpenseReviewProposal({
    tenantId,
    expenseId: k.id,
    facts: {
      sellerName: k.seller_name, sellerNip: k.seller_nip, netAmount: k.net_amount, vatAmount: k.vat_amount, grossAmount: k.gross_amount,
      issueDate: k.issue_date, confidence: pytanie.pewnosc, categoryLabel: k.category_label, amountCurrency: 'PLN',
    },
    history: { count: 0, medianGross: 0 },
    applied: { kpirColumn: k.kpir_column, categoryLabel: k.category_label },
  });
}

function doKlienta(p: Extract<PytanieDemo, { rodzaj: 'expense.vehicle' | 'payment.unknown' }>): Pytanie {
  return p.rodzaj === 'expense.vehicle'
    ? { rodzaj: p.rodzaj, expenseId: p.kosztId, pojazdy: p.pojazdy }
    : { rodzaj: p.rodzaj, operacjaId: p.operacjaId, kwotaGr: p.kwotaGr, waluta: 'PLN', odbiorca: p.odbiorca, data: p.data };
}

/**
 * Wpisuje auta, włącza rodzaje pytań i zadaje je. `zestawy` w kolejności `FIRMY_DEMO`, już po zapisie kosztów i po usunięciu
 * starych kart. Powiadomienie dostaje tylko firma z kontem klienta.
 */
export async function zadajPytania(
  admin: SupabaseClient,
  zestawy: ReadonlyArray<Pick<DokumentyFirmy, 'koszty' | 'pytania'>>,
  agentZatrzymany: () => Promise<boolean>,
): Promise<void> {
  const db = admin as unknown as FloDbClient;
  await poKilka(FIRMY.flatMap((tenantId) => RODZAJE_PYTAN_DEMO.map((r) => ({ tenantId, ...r }))), (r) => setKindForTenant(r, db));
  // Każdej firmie, bo na pokazie ktoś mógł zmienić nazwy. Prosto do tabeli: skrypt nie ma sesji pracownika biura.
  await poKilka(FIRMY_DEMO, async (f) => {
    const { error } = await admin.from('biuro_klienci').update({ auta: autaFirmy(FIRMY_DEMO.indexOf(f)) }).eq('tenant_id', f.id);
    if (error) throw new Error(`Zapis aut firmy „${f.nazwa}”: ${error.message}`);
  });

  await poKilka(zestawy.map((z, nr) => ({ ...z, nr })).filter((z) => z.pytania.length > 0), async ({ nr, koszty, pytania }) => {
    const { id: tenantId, nazwa } = FIRMY_DEMO[nr]!;
    const wyniki: string[] = [];
    const biura: Pytanie[] = [];
    for (const p of pytania) {
      if (p.rodzaj === 'expense.review' || p.rodzaj === 'expense.rule') {
        wyniki.push((await createProposal({ ...kartaKosztu(tenantId, p, koszty), expiresAt: waznosc() }, db, agentZatrzymany)).status);
      } else biura.push(doKlienta(p));
    }
    // Jedno wywołanie na firmę, więc klient dostaje jedno powiadomienie o wszystkich pytaniach.
    wyniki.push(...(await zapytajKlienta(tenantId, biura, { powiadom: nr === NR_KLIENTA })).map((w) => w.status));
    const zle = wyniki.filter((status) => status !== 'created' && status !== 'updated');
    if (zle.length > 0) throw new Error(`Pytania firmy „${nazwa}” nie powstały (${zle.join(', ')}). Uruchom skrypt ponownie.`);
  });

  const { error } = await admin.from('flo_proposals').update({ expires_at: waznosc().toISOString() }).in('tenant_id', FIRMY).eq('status', 'open');
  if (error) throw new Error(`Przedłużenie ważności pytań: ${error.message}`);
}
