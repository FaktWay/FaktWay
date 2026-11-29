import Link from 'next/link';
import { notFound } from 'next/navigation';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { buttonVariants } from '@/components/ui/button';
import { formatPlMoney } from '@/lib/format/pl';
import { groszeNaZloty } from '@/lib/kadry/kwoty-wejscie';
import type { Rachunek } from '@/lib/kadry/rachunek/typy';
import type { WejscieZapisane } from '@/lib/kadry/rachunki';
import { kadryDostepne } from '@/lib/kadry/wylacznik';
import { ActionAuthError, requireOrgRole } from '@/lib/supabase/auth-context';

import { PodsumowanieRachunku, RachunekFormularz, type DomyslneWartosci, type TrybFormularza, type UmowaOpcja } from './_components/rachunek-formularz';
import { ZatwierdzSzkic } from './_components/przyciski-rachunku';

export const dynamic = 'force-dynamic';

/**
 * Kadry i płace, krok K4: rachunki do umów zlecenia i o dzieło. Za wyłącznikiem
 * `kadryEnabled` (bez niego 404). Odczyt dla właściciela, administratora
 * i księgowej, zapis tylko dla właściciela i administratora. Kwot nie
 * liczy ta strona: pokazuje wyniki zapisane przez `lib/kadry/rachunki.ts`
 * (silnik K3), a odmowy z wyjściem trafiają do klienta w komunikacie.
 */

interface RachunekWiersz {
  id: string;
  osoba_id: string;
  umowa_id: string;
  status: 'szkic' | 'zatwierdzony';
  data_przychodu: string;
  koryguje_id: string | null;
  wejscie: WejscieZapisane;
  wynik: Rachunek;
}

const tak = (v: boolean | null): DomyslneWartosci['chorobowe'] => (v === null ? '' : v ? 'tak' : 'nie');

function domyslne(r: RachunekWiersz): DomyslneWartosci {
  const w = r.wejscie;
  const p = w.dotychczasPrzed;
  return {
    umowaId: r.umowa_id,
    dataWyplaty: w.dataWyplaty,
    dataPostawienia: w.dataPostawieniaDoDyspozycji ?? '',
    przychod: groszeNaZloty(w.przychodGr),
    wlasnyPracodawca: tak(w.naRzeczWlasnegoPracodawcy),
    chorobowe: tak(w.chorobowe),
    ulga: tak(w.ulgaDlaMlodych),
    podstawaInnego: w.podstawaInnegoTytuluGr === null ? '' : groszeNaZloty(w.podstawaInnegoTytuluGr),
    minuty: w.minuty ? String(w.minuty) : '',
    przed: [
      groszeNaZloty(p.podstawaLimituSpolecznychGr),
      groszeNaZloty(p.kosztyAutorskieGr),
      groszeNaZloty(p.podstawaZaliczkiGr),
      groszeNaZloty(p.przychodZwolnionyGr),
    ],
  };
}

const LIMIT_LISTY = 200;

export default async function RachunkiPage({ searchParams }: { searchParams: Promise<{ szkic?: string; korekta?: string }> }) {
  if (!(await kadryDostepne())) notFound();
  let ctx;
  try {
    ctx = await requireOrgRole(['owner', 'admin', 'accountant']);
  } catch (e) {
    if (e instanceof ActionAuthError) notFound();
    throw e;
  }
  const { szkic, korekta } = await searchParams;
  const mozeZapisywac = ctx.role === 'owner' || ctx.role === 'admin';

  const [osobyR, umowyR, rachunkiR] = await Promise.all([
    ctx.supabase.from('kadry_osoby').select('id, imie, nazwisko').eq('tenant_id', ctx.tenantId),
    ctx.supabase.from('kadry_umowy').select('id, osoba_id, typ, numer, data_od').eq('tenant_id', ctx.tenantId).order('data_od', { ascending: false }),
    ctx.supabase
      .from('kadry_rachunki')
      .select('id, osoba_id, umowa_id, status, data_przychodu, koryguje_id, wejscie, wynik')
      .eq('tenant_id', ctx.tenantId)
      .order('data_przychodu', { ascending: false })
      .limit(LIMIT_LISTY + 1),
  ]);
  if (osobyR.error || umowyR.error || rachunkiR.error) {
    return (
      <div className='mx-auto max-w-3xl space-y-4 p-4'>
        <h1 className='text-2xl font-semibold'>Rachunki do umów zlecenia i o dzieło</h1>
        <Alert variant='destructive'>
          <AlertTitle>Nie udało się wczytać rachunków</AlertTitle>
          <AlertDescription>Odśwież stronę za chwilę. Jeśli błąd wraca, napisz do wsparcia FaktWay.</AlertDescription>
        </Alert>
      </div>
    );
  }
  const osoby = new Map((osobyR.data ?? []).map((o) => [o.id as string, `${o.imie as string} ${o.nazwisko as string}`]));
  const umowy: UmowaOpcja[] = (umowyR.data ?? []).map((u) => ({
    id: u.id as string,
    etykieta: `${osoby.get(u.osoba_id as string) ?? 'Osoba'}, ${u.typ === 'dzielo' ? 'umowa o dzieło' : 'umowa zlecenia'}${u.numer ? ` ${u.numer as string}` : ''}`,
  }));
  const wszystkie = (rachunkiR.data ?? []) as unknown as RachunekWiersz[];
  const ucieta = wszystkie.length > LIMIT_LISTY;
  const rachunki = ucieta ? wszystkie.slice(0, LIMIT_LISTY) : wszystkie;
  // Zastąpiony jest tylko rachunek z zatwierdzoną korektą (tak liczy to program w sumach narastających);
  // korekta będąca szkicem nic jeszcze nie zastępuje, więc sumy nadal liczą pierwotny rachunek.
  const zastapione = new Set(rachunki.filter((r) => r.status === 'zatwierdzony').map((r) => r.koryguje_id).filter((x): x is string => x !== null));
  const maSzkicKorekty = new Set(rachunki.filter((r) => r.status === 'szkic').map((r) => r.koryguje_id).filter((x): x is string => x !== null));

  const doPrzeliczenia = szkic ? rachunki.find((r) => r.id === szkic && r.status === 'szkic') : undefined;
  const doKorekty = korekta ? rachunki.find((r) => r.id === korekta && r.status === 'zatwierdzony') : undefined;
  const edytowany = doPrzeliczenia ?? doKorekty;
  const tryb: TrybFormularza = doPrzeliczenia
    ? { rodzaj: 'przelicz', rachunekId: doPrzeliczenia.id }
    : doKorekty
      ? { rodzaj: 'korekta', korygowanyId: doKorekty.id }
      : { rodzaj: 'nowy' };

  return (
    <div className='mx-auto max-w-4xl space-y-6 p-4'>
      <div className='space-y-1'>
        <h1 className='text-2xl font-semibold'>Rachunki do umów zlecenia i o dzieło</h1>
        <p className='text-sm text-muted-foreground'>
          Rachunek najpierw jest szkicem, który można przeliczyć. Zatwierdzony rachunek jest niezmienny: poprawia się go korektą z odwołaniem do pierwotnego.
        </p>
      </div>

      {mozeZapisywac ? (
        <section className='space-y-3'>
          <h2 className='text-lg font-medium'>
            {tryb.rodzaj === 'korekta' ? 'Korekta rachunku' : tryb.rodzaj === 'przelicz' ? 'Przeliczenie szkicu' : 'Nowy rachunek'}
          </h2>
          {umowy.length === 0 ? (
            <Alert>
              <AlertTitle>Brak umów</AlertTitle>
              <AlertDescription>Najpierw dodaj zleceniobiorcę i jego umowę, potem policzysz rachunek.</AlertDescription>
            </Alert>
          ) : (
            <RachunekFormularz key={edytowany?.id ?? 'nowy'} umowy={umowy} tryb={tryb} domyslne={edytowany ? domyslne(edytowany) : undefined} />
          )}
        </section>
      ) : null}

      <section className='space-y-3'>
        <h2 className='text-lg font-medium'>Rachunki</h2>
        {ucieta ? (
          <p className='text-sm text-muted-foreground'>Pokazano ostatnie {LIMIT_LISTY} rachunków. Starsze są zapisane, ale ta lista ich nie wyświetla.</p>
        ) : null}
        {rachunki.length === 0 ? (
          <p className='text-sm text-muted-foreground'>Nie ma jeszcze żadnego rachunku.</p>
        ) : (
          <ul className='space-y-3'>
            {rachunki.map((r) => (
              <li key={r.id} className='space-y-2 rounded-md border p-3'>
                <div className='flex flex-wrap items-baseline justify-between gap-2'>
                  <p className='font-medium'>
                    {osoby.get(r.osoba_id) ?? 'Osoba'}, {r.data_przychodu}
                  </p>
                  <p className='text-sm text-muted-foreground'>
                    {r.status === 'szkic' ? 'Szkic' : zastapione.has(r.id) ? 'Zatwierdzony, zastąpiony korektą' : maSzkicKorekty.has(r.id) ? 'Zatwierdzony, ma szkic korekty' : r.koryguje_id ? 'Zatwierdzona korekta' : 'Zatwierdzony'}
                    {' · '}
                    do wypłaty {formatPlMoney(r.wynik.nettoGr / 100)} zł
                  </p>
                </div>
                <details>
                  <summary className='cursor-pointer text-sm text-muted-foreground'>Szczegóły</summary>
                  <div className='pt-2'>
                    <PodsumowanieRachunku rachunek={r.wynik} />
                  </div>
                </details>
                {mozeZapisywac ? (
                  <div className='flex flex-wrap items-start gap-2'>
                    {r.status === 'szkic' ? (
                      <>
                        <ZatwierdzSzkic rachunekId={r.id} />
                        <Link href={`/kadry/rachunki?szkic=${r.id}`} className={buttonVariants({ size: 'sm', variant: 'ghost' })}>
                          Przelicz
                        </Link>
                      </>
                    ) : zastapione.has(r.id) || maSzkicKorekty.has(r.id) ? null : (
                      <Link href={`/kadry/rachunki?korekta=${r.id}`} className={buttonVariants({ size: 'sm', variant: 'ghost' })}>
                        Popraw korektą
                      </Link>
                    )}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
