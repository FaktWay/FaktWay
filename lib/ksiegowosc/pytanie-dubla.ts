/**
 * Pytanie „czy to ten sam dokument” dla telefonu (Z-077, R-0029-v4 i R-0070-v4), w kontrakcie pytań z Z-074.
 * Kiedy pytać, rozstrzyga `lib/expenses/jeden-koszt-dokumentu.ts`; tu są treść, dozwolone odpowiedzi i to, który koszt
 * odpowiedź wyłącza. Zapis: `pytanie-dubla-zapis.ts`. Klient biura też dostaje to pytanie: od kosztów zależy składka
 * zdrowotna. Treść bez nazwy sprzedawcy i bez trybu rozkazującego.
 */

import type { PytanieTelefonu } from '@/lib/api/mobile/kontrakt-ksiegi';
import { kluczPary, opisKosztu, RODZAJ_DUBLA, type KosztZId, type ParaKosztow } from '@/lib/expenses/jeden-koszt-dokumentu';
import { formatPlMoney } from '@/lib/format/pl';
import { toGrosze } from '@/lib/xml/invoice-calculator';

/** `ten_sam`: zostaje koszt z KSeF, a bez niego niższa kwota; `ten_sam_wyzsza`: klient potwierdził wyższą kwotę z dokumentu. */
export type OdpowiedzDubla = 'ten_sam' | 'ten_sam_wyzsza' | 'rozne';

const grosze = (w: KosztZId) => toGrosze(Number(w.gross_amount ?? 0));
const zl = (w: KosztZId) => `${formatPlMoney(Number(w.gross_amount ?? 0))} zł`;

/** Koszt, przy którym odpowiedź wyłącza „Uwzględnij w KPiR”; `null`: liczą się oba. */
export const kosztDoWylaczenia = (p: ParaKosztow, o: OdpowiedzDubla): KosztZId | null => (o === 'rozne' ? null : o === 'ten_sam' ? p.drugi : p.zostaje);

/** Kwoty brutto w groszach, które klient widział przy tej odpowiedzi; `null`: liczą się oba koszty. */
export function kwotyOdpowiedzi(p: ParaKosztow, o: OdpowiedzDubla): { zostaje: number; wylaczany: number } | null {
  const wylaczany = kosztDoWylaczenia(p, o);
  return wylaczany && { zostaje: grosze(wylaczany === p.drugi ? p.zostaje : p.drugi), wylaczany: grosze(wylaczany) };
}

/**
 * Odpowiedzi na pytanie o parę. Wyższą kwotę potwierdza się tylko bez kosztu z KSeF i tylko, gdy kwoty są różne. Przy
 * „ten sam dokument” obie kwoty w groszach (zostaje, wyłączany) są w wartości i idą do `dubel_kosztu_zapisz` (00269),
 * które porównuje je z bazą: odpowiedź na kwotę, którą ktoś w międzyczasie zmienił, nie przejdzie.
 */
export function odpowiedziDubla(p: ParaKosztow): { wartosc: string; dokument: OdpowiedzDubla; nazwa: string }[] {
  const rozneKwoty = !p.zKsef && zl(p.zostaje) !== zl(p.drugi);
  const wartosc = (dokument: OdpowiedzDubla) => {
    const k = kwotyOdpowiedzi(p, dokument);
    return k ? `${dokument}:${k.zostaje}:${k.wylaczany}` : dokument;
  };
  const tenSam = p.paragony ? 'Ta sama kasa, to jeden paragon' : 'Ten sam dokument';
  return [
    { wartosc: wartosc('ten_sam'), dokument: 'ten_sam', nazwa: `${tenSam}: liczy się ${p.zKsef ? 'koszt z KSeF' : rozneKwoty ? zl(p.zostaje) : 'jeden koszt'}` },
    ...(rozneKwoty ? [{ wartosc: wartosc('ten_sam_wyzsza'), dokument: 'ten_sam_wyzsza' as const, nazwa: `${tenSam}, a jest na nim ${zl(p.drugi)}` }] : []),
    { wartosc: 'rozne', dokument: 'rozne', nazwa: p.paragony ? 'Dwie różne kasy: liczą się oba paragony' : 'Dwa różne dokumenty: liczą się oba' },
  ];
}

/**
 * Pytania ekranu miesiąca. Para bez odpowiedzi zatrzymuje cały odczyt (KPiR cały rok), więc stoi przy każdym jego
 * miesiącu; para z odpowiedzią tylko przy miesiącach swoich kosztów, żeby odpowiedź dało się zmienić.
 */
export function pytaniaDubla(pary: readonly ParaKosztow[] | undefined, miesiac: string): PytanieTelefonu[] {
  return [...(pary ?? [])]
    .filter((p) => !p.rozne || [p.zostaje, p.drugi].some((w) => (w.issue_date ?? '').startsWith(miesiac)))
    .sort((a, b) => Number(a.rozne) - Number(b.rozne))
    .map((p) => {
      const opcje = odpowiedziDubla(p).map(({ wartosc, nazwa }) => ({ wartosc, nazwa }));
      return {
        rodzaj: RODZAJ_DUBLA,
        dotyczy: 'koszt',
        dotyczyId: kluczPary(p.zostaje.id, p.drugi.id),
        tytul: p.paragony ? `Dwa paragony ${(p.zostaje.document_number ?? '').trim()}` : 'Dwa podobne koszty',
        tresc:
          `W kosztach są ${opisKosztu(p.zostaje)} i ${opisKosztu(p.drugi)}. ` +
          (p.paragony
            ? 'Czy na obu paragonach jest ten sam numer kasy (numer unikatowy)? Ta sama kasa to jeden paragon odczytany dwa razy.'
            : 'Czy to ten sam dokument, tylko z numerem zapisanym inaczej?') +
          // Warunkowo, bo KPiR nie czyta wysyłek JPK. Czy plik był wysłany, mówi po odpowiedzi ekran VAT (`zmianaPoWyslaniu`).
          ' Gdy JPK_V7M za miesiąc tych kosztów jest już wysłany, a odpowiedź zmieni kwoty, następny plik będzie korektą.',
        pola: [{ klucz: 'dokument', rodzaj: 'wybor', etykieta: p.paragony ? 'Numer kasy' : 'Dokument', opcje }],
        odpowiedz: p.rozne ? { dokument: 'rozne' } : null,
        odpowiedzTekst: p.rozne ? opcje.at(-1)!.nazwa : null,
      };
    });
}
