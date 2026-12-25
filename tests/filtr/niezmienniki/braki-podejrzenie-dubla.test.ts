import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { komunikatPodejrzenia, podejrzanePary, zdublowanyDokument, type KosztZId } from '@/lib/expenses/jeden-koszt-dokumentu';
import { kwotyOdpowiedzi, odpowiedziDubla, pytaniaDubla } from '@/lib/ksiegowosc/pytanie-dubla';

/**
 * Z-077 (R-0029-v4, R-0070-v4): NZ-TRESC-04 dla braku i pytania o dwa podobne koszty (wyrażenia jak
 * w `braki-dubel.test.ts`) i niezmiennik rozpoznania: podobna para nigdy nie przechodzi po cichu.
 */

const ZAKAZANE = /(?<![\p{L}])(?:zapłać\p{L}*|musisz|musicie|powinieneś|powinnaś|powinniście|należy(?!\s+do\s+[^\d\s])|zalecamy|radzimy|wybierz\p{L}*|opłaca się|lepiej|najkorzystniej\p{L}*|oszczędzisz|zaoszczędzisz)(?![\p{L}])/iu;
const ROZKAZUJACE = /(?<![\p{L}])(?:uzupełnij|sprawdź|dodaj|wpisz|zmień|kliknij|przejdź|otwórz|zostaw|wyłącz|włącz|przygotuj|napisz|zapisz|skontaktuj|pamiętaj|ustaw|podaj|złóż|prześlij|wyślij|popraw|zaznacz)(?![\p{L}])/iu;

const koszt = (id: string, o: Partial<KosztZId> = {}): KosztZId => ({
  id, seller_nip: '5260001246', seller_name: 'Jan Przykładowy', document_number: 'FV 7/2027', issue_date: '2027-02-05', source: 'ocr_photo',
  ksef_invoice_id: null, document_type: 'invoice', ocr_extracted_data: null, gross_amount: 123, ...o,
});
const zKsef = koszt('k', { source: 'ksef_inbox', ksef_invoice_id: 'f', document_number: 'FV/7/2027' });
const paragon = (id: string, gross_amount: number) => koszt(id, { document_type: 'receipt', document_number: '0123', gross_amount });
const PARY = [
  podejrzanePary([koszt('a'), zKsef]),
  podejrzanePary([koszt('a'), koszt('b', { source: 'manual', document_number: 'FV-7-2027', gross_amount: 150 })]),
  podejrzanePary([paragon('a', 61.5), paragon('b', 73.8), paragon('c', 80)]),
];

describe('NZ-TRESC-04: dwa koszty, które wyglądają na ten sam dokument', () => {
  it('brak: nazwa w pierwszym zdaniu, skutek dla kosztów i VAT, wyjście, bez trybu rozkazującego i nazwy sprzedawcy', () => {
    for (const pary of PARY) {
      const tekst = komunikatPodejrzenia(pary);
      expect(tekst.split(/\.\s+(?=[\p{Lu}„])/u)[0]).toMatch(/koszty.*dokument/u);
      expect(tekst).toMatch(/kosztów tego okresu nie liczymy.*VAT/u);
      expect(tekst).toContain('„Uwzględnij w KPiR”');
      expect(tekst).not.toMatch(/Przykładowy|[—–]/u);
      expect(ZAKAZANE.exec(tekst) ?? ROZKAZUJACE.exec(tekst)).toBeNull();
    }
    expect(komunikatPodejrzenia(PARY[2]!)).toContain('Takich par w tym okresie jest 3.');
  });

  it('pytanie i odpowiedzi: bez trybu rozkazującego i nazwy sprzedawcy, a przy paragonach z numerem kasy', () => {
    for (const p of PARY.flatMap((pary) => pytaniaDubla(pary, '2027-02'))) {
      const tekst = JSON.stringify(p);
      expect(tekst).not.toMatch(/Przykładowy|[—–]/u);
      expect(ZAKAZANE.exec(tekst) ?? ROZKAZUJACE.exec(tekst)).toBeNull();
      expect(p.tresc.includes('numer kasy')).toBe(p.tytul.startsWith('Dwa paragony'));
    }
    expect(PARY.map((pary) => odpowiedziDubla(pary[0]!).length)).toEqual([2, 3, 3]);
  });

  it('„ten sam dokument” niesie w wartości obie kwoty, które widać w pytaniu, więc baza odrzuci odpowiedź na inną kwotę', () => {
    expect(PARY.map((pary) => odpowiedziDubla(pary[0]!).map((o) => o.wartosc))).toEqual([
      ['ten_sam:12300:12300', 'rozne'],
      ['ten_sam:12300:15000', 'ten_sam_wyzsza:15000:12300', 'rozne'],
      ['ten_sam:6150:7380', 'ten_sam_wyzsza:7380:6150', 'rozne'],
    ]);
    expect(kwotyOdpowiedzi(PARY[1]![0]!, 'ten_sam_wyzsza')).toEqual({ zostaje: 15000, wylaczany: 12300 });
    expect(kwotyOdpowiedzi(PARY[1]![0]!, 'rozne')).toBeNull();
  });
});

describe('Z-077: ta sama para numerów zapisana dowolnymi znakami', () => {
  it('zdjęcie i KSeF z tymi samymi literami i cyframi to zawsze pewny dubel albo podejrzenie, nigdy cisza', () => {
    const znaki = fc.array(fc.constantFrom('', ' ', '/', '-', '.', '_', '\\', ' / '), { minLength: 7, maxLength: 7 });
    fc.assert(
      fc.property(znaki, znaki, (a, b) => {
        const numer = (z: string[]) => [...'FV72027'].map((c, i) => c + z[i]).join('');
        const koszty = [koszt('a', { document_number: numer(a) }), { ...zKsef, document_number: numer(b) }];
        expect(Number(zdublowanyDokument(koszty) !== null) + podejrzanePary(koszty).length).toBe(1);
      }),
    );
  });
});
