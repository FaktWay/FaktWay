/**
 * Co się zmieniło w dokumentach miesiąca po jego zatwierdzeniu (Z-149). Funkcje czyste. Potrzebne, gdy składkę zdrowotną
 * wpisało biuro: jego kwota sama się nie zmieni, gdy dojdzie koszt albo faktura, więc porównujemy same dokumenty.
 *
 * Porównujemy z listą zapisaną przy zatwierdzeniu (00287). Miesiąc bez niej zatwierdzono wcześniej: liczą się
 * w nim tylko dokumenty utworzone po zatwierdzeniu.
 */

import { z } from 'zod';

import type { KosztKlienta, SprzedazMiesiaca } from '@/lib/biuro/miesiac-klienta-dane';
import { shiftMonth } from '@/lib/expenses/month';
import { formatMoneyPlain } from '@/lib/flo/money';
import { formatIsoDatePl } from '@/lib/format/iso-date';
import { countLabel, plural, type PluralForms } from '@/lib/i18n/plural';

const zapisany = z.object({ id: z.string(), kwota_gr: z.number().nullable(), waluta: z.string().nullable() });
const listaSchema = z.object({ zatwierdzono_o: z.string(), koszty: z.array(zapisany), sprzedaz: z.array(zapisany.omit({ waluta: true })) });

export type DokumentyDoZapisu = Omit<z.infer<typeof listaSchema>, 'zatwierdzono_o'>;
/** `null`: miesiąc zatwierdzono bez listy. `nieczytelne`: lista jest, ale nie wiemy, co w niej stoi. */
export type ZapisaneDokumenty = DokumentyDoZapisu | 'nieczytelne' | null;

type Dokumenty = { koszty: readonly KosztKlienta[]; faktury: SprzedazMiesiaca['faktury'] };

/** Dokumenty z tego samego odczytu co kwoty i skrót ekranu. */
export function dokumentyDoZapisu({ koszty, faktury }: Dokumenty): DokumentyDoZapisu {
  return {
    koszty: koszty.map((k) => ({ id: k.id, kwota_gr: k.bruttoGr, waluta: k.waluta })),
    sprzedaz: faktury.map((f) => ({ id: f.id, kwota_gr: f.nettoGr })),
  };
}

/** Lista z innego zatwierdzenia (miesiąc zatwierdziło potem poprzednie wydanie aplikacji, które listy nie zapisuje) się nie liczy. */
export function czytajZapisaneDokumenty(lista: unknown, zatwierdzonoO: string): ZapisaneDokumenty {
  if (lista === null || lista === undefined) return null;
  const wynik = listaSchema.safeParse(lista);
  if (!wynik.success) return 'nieczytelne';
  return Date.parse(wynik.data.zatwierdzono_o) === Date.parse(zatwierdzonoO) ? { koszty: wynik.data.koszty, sprzedaz: wynik.data.sprzedaz } : null;
}

type Rodzaj = 'koszt' | 'faktura';
type Stan = 'doszedl' | 'zmieniony' | 'ubyl';
export interface ZmianaDokumentu {
  klucz: string;
  rodzaj: Rodzaj;
  stan: Stan;
  tytul: string;
  /** Kwota, a przy zmienionym „było …, jest …”. */
  kwota: string;
  /** `null`: dokument ubył z miesiąca. Zapisana lista ma tylko id i kwotę, więc nie wiemy, czy jeszcze istnieje. */
  link: string | null;
}

type Kwota = { kwotaGr: number | null; waluta: string | null };
type Dokument = Kwota & { id: string; utworzono: string; tytul: string; link: string; kopie: (Kwota & { id: string; utworzono: string })[] };
type Zapisany = Kwota & { id: string };

const taSama = (a: Kwota, b: Kwota) => a.kwotaGr === b.kwotaGr && a.waluta === b.waluta;

/** Dokument na 0 zł, np. korekta danych nabywcy, nie zmienia kwot (tak samo w `wyjatki.ts`). */
const bezZnaczenia = (d: Kwota) => d.kwotaGr === 0;

/** „599,92 zł”; bez kwoty i bez znanej waluty mówi to wprost. */
export function kwotaSlownie({ kwotaGr, waluta }: Kwota): string {
  if (kwotaGr === null) return 'bez czytelnej kwoty';
  return waluta ? formatMoneyPlain(kwotaGr / 100, waluta) : `${formatMoneyPlain(kwotaGr / 100, 'PLN').replace(/ zł$/, '')} w nieustalonej walucie`;
}

/** Kopia ze zdjęcia połączona z kosztem z KSeF to ten sam dokument, więc na tę samą kwotę niczego nie zmienia. */
function porownaj(rodzaj: Rodzaj, teraz: readonly Dokument[], zapisane: readonly Zapisany[]): ZmianaDokumentu[] {
  const zostaly = new Map(zapisane.map((d) => [d.id, d]));
  const zmiany = teraz.flatMap((d): ZmianaDokumentu[] => {
    const wlasny = zostaly.get(d.id);
    const zKopii = d.kopie.flatMap((k) => zostaly.get(k.id) ?? []);
    const przedtem = wlasny ?? zKopii.find((k) => taSama(k, d)) ?? zKopii[0];
    for (const z of [przedtem, ...zKopii.filter((k) => taSama(k, d))]) if (z) zostaly.delete(z.id);
    if (przedtem ? taSama(przedtem, d) : bezZnaczenia(d)) return [];
    return [zmiana(rodzaj, d, przedtem)];
  });
  const ubyle = [...zostaly.values()].filter((d) => !bezZnaczenia(d)).map((d): ZmianaDokumentu => ({
    klucz: `${rodzaj}:${d.id}`, rodzaj, stan: 'ubyl', tytul: rodzaj === 'koszt' ? 'Koszt, którego nie ma już w tym miesiącu' : 'Faktura, której nie ma już w tym miesiącu', kwota: kwotaSlownie(d), link: null,
  }));
  return [...zmiany, ...ubyle];
}

const zmiana = (rodzaj: Rodzaj, d: Dokument, przedtem?: Kwota): ZmianaDokumentu => ({
  klucz: `${rodzaj}:${d.id}`, rodzaj, stan: przedtem ? 'zmieniony' : 'doszedl', tytul: d.tytul,
  kwota: przedtem ? `było ${kwotaSlownie(przedtem)}, jest ${kwotaSlownie(d)}` : kwotaSlownie(d), link: d.link,
});

/** Nieczytelna data utworzenia liczy się jak nowy dokument: lepiej sprawdzić raz za dużo. */
function utworzonePo(rodzaj: Rodzaj, teraz: readonly Dokument[], zatwierdzonoO: string): ZmianaDokumentu[] {
  const bylo = (utworzono: string) => Date.parse(utworzono) <= Date.parse(zatwierdzonoO);
  return teraz.filter((d) => !bezZnaczenia(d) && !bylo(d.utworzono) && !d.kopie.some((k) => bylo(k.utworzono) && taSama(k, d))).map((d) => zmiana(rodzaj, d));
}

/** `zapisane` bez `nieczytelne`: o tym mówi już wołający. */
export function zmianyDokumentow({ koszty, faktury }: Dokumenty, zapisane: DokumentyDoZapisu | null, zatwierdzonoO: string): ZmianaDokumentu[] {
  const kwotaKosztu = (k: Pick<KosztKlienta, 'id' | 'utworzono' | 'bruttoGr' | 'waluta'>) => ({ id: k.id, utworzono: k.utworzono, kwotaGr: k.bruttoGr, waluta: k.waluta });
  const terazKoszty = koszty.map((k): Dokument => ({
    ...kwotaKosztu(k), kopie: k.kopie.map(kwotaKosztu), tytul: `${k.dostawca}, koszt z ${formatIsoDatePl(k.dataWystawienia)}`, link: `/expenses/${k.id}`,
  }));
  // Netto faktury jest zawsze w złotych, a `null` to faktura bez znanej kwoty w złotych.
  const terazFaktury = faktury.map((f): Dokument => ({
    id: f.id, utworzono: f.utworzono, kwotaGr: f.nettoGr, waluta: 'PLN', kopie: [], tytul: `Faktura sprzedaży ${f.numer} z ${formatIsoDatePl(f.dataWystawienia)}`, link: `/invoices/${f.id}`,
  }));
  if (zapisane === null) return [...utworzonePo('koszt', terazKoszty, zatwierdzonoO), ...utworzonePo('faktura', terazFaktury, zatwierdzonoO)];
  return [
    ...porownaj('koszt', terazKoszty, zapisane.koszty.map((d) => ({ id: d.id, kwotaGr: d.kwota_gr, waluta: d.waluta }))),
    ...porownaj('faktura', terazFaktury, zapisane.sprzedaz.map((d) => ({ id: d.id, kwotaGr: d.kwota_gr, waluta: 'PLN' }))),
  ];
}

/**
 * Czy zatwierdzony miesiąc ze zdrowotną z programu biura czeka przez dokumenty na ponowne zatwierdzenie, tak jak mówi jego strona (Z-174).
 * `faktury: null`: sprzedaży z tego miesiąca nie odczytano, więc porównujemy same koszty.
 */
export function dokumentyInneNizZatwierdzone(koszty: readonly KosztKlienta[], faktury: SprzedazMiesiaca['faktury'] | null, lista: unknown, zatwierdzonoO: string): boolean {
  const zapisane = czytajZapisaneDokumenty(lista, zatwierdzonoO);
  if (zapisane === 'nieczytelne') return true;
  return zmianyDokumentow({ koszty, faktury: faktury ?? [] }, zapisane && faktury === null ? { ...zapisane, sprzedaz: [] } : zapisane, zatwierdzonoO).length > 0;
}

// ─── Granica porównania ─────────────────────────────────────────

/** Miesiąc z przyimkiem: „z listopada”, „w październiku”. */
const MIESIACE: readonly (readonly [z: string, w: string])[] = [
  ['ze stycznia', 'w styczniu'], ['z lutego', 'w lutym'], ['z marca', 'w marcu'], ['z kwietnia', 'w kwietniu'],
  ['z maja', 'w maju'], ['z czerwca', 'w czerwcu'], ['z lipca', 'w lipcu'], ['z sierpnia', 'w sierpniu'],
  ['z września', 'we wrześniu'], ['z października', 'w październiku'], ['z listopada', 'w listopadzie'], ['z grudnia', 'w grudniu'],
];
const odmiana = (miesiac: string, przypadek: 0 | 1) => `${MIESIACE[Number(miesiac.slice(5, 7)) - 1]![przypadek]} ${miesiac.slice(0, 4)}`;

/**
 * Dokument z innego miesiąca nie daje powodu (kryterium 3 zadania Z-149), a przy skali i podatku liniowym składkę zdrowotną
 * liczy się od dochodu z poprzedniego miesiąca (RP-ZDR-DOCHOD-01). Formy firmy bez modułu nie znamy, więc zdania stoją przy każdym
 * zatwierdzonym miesiącu ze zdrowotną z programu biura, zanim jeszcze coś dojdzie.
 */
export const granicaPorownania = (miesiac: string): string =>
  `O zmianach mówimy tylko w dokumentach ${odmiana(miesiac, 0)}. Zmiana ${odmiana(shiftMonth(miesiac, -1), 1)} może zmienić składkę zdrowotną liczoną od dochodu.`;

// ─── Zdanie ─────────────────────────────────────────────────────

const NAZWY: Record<Rodzaj, PluralForms> = {
  koszt: ['koszt', 'koszty', 'kosztów'],
  faktura: ['faktura sprzedaży', 'faktury sprzedaży', 'faktur sprzedaży'],
};
const CZASOWNIKI: Record<Stan, Record<Rodzaj, PluralForms>> = {
  doszedl: { koszt: ['doszedł', 'doszły', 'doszło'], faktura: ['doszła', 'doszły', 'doszło'] },
  zmieniony: { koszt: ['zmienił się', 'zmieniły się', 'zmieniło się'], faktura: ['zmieniła się', 'zmieniły się', 'zmieniło się'] },
  ubyl: { koszt: ['ubył', 'ubyły', 'ubyło'], faktura: ['ubyła', 'ubyły', 'ubyło'] },
};
/** Tyle kwot stoi w zdaniu; reszta jest na liście na stronie klienta. */
const KWOT_W_ZDANIU = 3;

function ile(rodzaj: Rodzaj, zmiany: readonly ZmianaDokumentu[]): string {
  const reszta = zmiany.length - KWOT_W_ZDANIU;
  const kwoty = zmiany.slice(0, KWOT_W_ZDANIU).map((z) => z.kwota).join(zmiany[0]!.stan === 'zmieniony' ? '; ' : ', ');
  return `${countLabel(zmiany.length, NAZWY[rodzaj])} (${kwoty}${reszta > 0 ? ` i ${countLabel(reszta, ['inna', 'inne', 'innych'])}` : ''})`;
}

/** Jeden powód na miesiąc, nie na dokument. Lista nie może być pusta. */
export function powodZeZmian(zmiany: readonly ZmianaDokumentu[]): string {
  const zdania = (['doszedl', 'zmieniony', 'ubyl'] as const).flatMap((stan) => {
    const czesci = (['koszt', 'faktura'] as const).flatMap((rodzaj) => {
      const te = zmiany.filter((z) => z.stan === stan && z.rodzaj === rodzaj);
      return te.length > 0 ? [{ rodzaj, te }] : [];
    });
    if (czesci.length === 0) return [];
    const czasownik = plural(czesci[0]!.te.length, CZASOWNIKI[stan][czesci[0]!.rodzaj]);
    return [`${czasownik} ${czesci.map((c) => ile(c.rodzaj, c.te)).join(' i ')}.`];
  });
  const [pierwsze, ...dalsze] = zdania;
  return [`Po zatwierdzeniu ${pierwsze}`, ...dalsze.map((d) => `${d[0]!.toUpperCase()}${d.slice(1)}`), 'Sprawdź kwoty w swoim programie.'].join(' ');
}
