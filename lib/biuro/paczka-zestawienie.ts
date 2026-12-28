/**
 * `zestawienie.xlsx` na górze paczki miesiąca biura (Z-181): arkusz „Klienci”, czyli kto jest w paczce i jakie kwoty dostał,
 * i arkusz „Braki”. Żadnej kwoty nie liczy: bierze wysłane klientowi (`czytajWyslaneKwoty`).
 */

import ExcelJS from 'exceljs';

import type { BiuroKlientRow } from '@/lib/biuro/db-types';
import type { BiuroKwotaRow, RodzajKwoty } from '@/lib/biuro/kwoty-zapis';
import type { BrakKlienta, StanKlientaPaczki } from '@/lib/biuro/paczka-miesiaca';
import { formatIsoDatePl, formatTimestampDatePl } from '@/lib/format/iso-date';

export interface WierszZestawienia {
  nazwa: string;
  nip: string;
  rodzaj: BiuroKlientRow['rodzaj'];
  stan: StanKlientaPaczki;
  powod: string | null;
  folder: string;
  plik: number | null;
  dokumentow: number | null;
  braki: readonly BrakKlienta[];
  /** Ostatnia wysłana wersja; pusta, gdy biuro nic nie wysłało. */
  kwoty: readonly BiuroKwotaRow[];
}

const ZLOTE = '#,##0.00';
const SKLADKI: readonly { rodzaj: RodzajKwoty; nazwa: string }[] = [
  { rodzaj: 'zus_spoleczne', nazwa: 'ZUS społeczne' },
  { rodzaj: 'zdrowotna', nazwa: 'Składka zdrowotna' },
];

function wPaczce({ stan, plik }: WierszZestawienia, tenPlik: number): string {
  if (stan === 'gotowy') return plik === tenPlik ? 'tak' : `tak, w pliku nr ${plik}`;
  // Plik powstaje, zanim zadanie dojdzie do następnych klientów.
  return stan === 'czeka' ? 'w następnym pliku' : 'nie';
}

function kwotyKlienta(w: WierszZestawienia): (string | number)[] {
  return SKLADKI.flatMap(({ rodzaj }) => {
    const kwota = w.kwoty.find((k) => k.rodzaj === rodzaj);
    if (!kwota) return [w.stan === 'bez_dostepu' ? '' : w.rodzaj === 'spolka' ? 'nie dotyczy' : 'nie wysłano', '', ''];
    const zaplacono = kwota.zaplacono_o === null ? 'nie oznaczono' : formatTimestampDatePl(kwota.zaplacono_o);
    return [kwota.kwota_gr / 100, formatIsoDatePl(kwota.termin), zaplacono];
  });
}

function arkusz(skoroszyt: ExcelJS.Workbook, nazwa: string, kolumny: [naglowek: string, szerokosc: number][], wiersze: (string | number)[][]): ExcelJS.Worksheet {
  const a = skoroszyt.addWorksheet(nazwa, { views: [{ state: 'frozen', ySplit: 1 }] });
  a.columns = kolumny.map(([, width]) => ({ width }));
  const naglowki = a.addRow(kolumny.map(([naglowek]) => naglowek));
  naglowki.font = { bold: true };
  naglowki.alignment = { vertical: 'top', wrapText: true };
  for (const w of wiersze) a.addRow(w).alignment = { vertical: 'top', wrapText: true };
  a.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: kolumny.length } };
  return a;
}

/** `tenPlik`: numer pliku ZIP, w którym zestawienie leży. */
export async function zestawienieXlsx(wiersze: readonly WierszZestawienia[], tenPlik: number): Promise<Buffer> {
  const skoroszyt = new ExcelJS.Workbook();
  skoroszyt.creator = 'FaktWay';
  const klienci = arkusz(
    skoroszyt,
    'Klienci',
    [
      ['Firma', 36], ['NIP', 14], ['W paczce', 16], ['Folder', 36], ['Dlaczego nie', 50], ['Liczba dokumentów', 12],
      ...SKLADKI.flatMap(({ nazwa }): [string, number][] => [[`${nazwa}, zł`, 14], [`${nazwa}, termin`, 14], [`${nazwa}, zapłacono`, 16]]),
    ],
    wiersze.map((w) => [
      w.nazwa, w.nip, wPaczce(w, tenPlik), w.stan === 'gotowy' ? w.folder : '', w.powod ?? '', w.dokumentow ?? '', ...kwotyKlienta(w),
    ]),
  );
  for (const [i] of SKLADKI.entries()) klienci.getColumn(7 + i * 3).numFmt = ZLOTE;
  arkusz(
    skoroszyt,
    'Braki',
    [['Firma', 36], ['NIP', 14], ['Plik', 24], ['Powód', 90], ['Liczba', 10]],
    wiersze.flatMap((w) => [
      ...(w.stan === 'blad' ? [[w.nazwa, w.nip, 'cały folder klienta', w.powod ?? '', 1]] : []),
      ...w.braki.map((b) => [w.nazwa, w.nip, b.plik, b.powod, b.liczba]),
    ]),
  );
  return Buffer.from(await skoroszyt.xlsx.writeBuffer());
}
