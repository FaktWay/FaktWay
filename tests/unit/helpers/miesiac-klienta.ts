import type { BiuroKontrolaJpkRow } from '@/lib/biuro/kontrola-jpk-zapis';
import type { DaneKlienta, KosztKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import type { BiuroMiesiacRow } from '@/lib/biuro/stan-miesiaca-db';
import type { WyliczenieKlienta, ZaliczkiBezDnia } from '@/lib/biuro/kwoty-miesiaca';
import type { PrzychodOdStycznia } from '@/lib/biuro/przychod-od-stycznia';
import type { DaneMiesiaca } from '@/lib/ksiegowosc/ten-miesiac-dane';

/** Dane ekranu „Miesiąc klienta” za listopad 2026 do testów listy kontrolnej i wyjątków (Z-029). */
export const id = (n: number) => `00290290-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const koszt = (n: number, o: Partial<KosztKlienta> = {}): KosztKlienta => ({
  id: id(n), dataWystawienia: '2026-11-10', dostawca: 'Hurtownia Testowa', nip: '5252241585', bruttoGr: 12_300, waluta: 'PLN', opisany: true,
  utworzono: '2026-11-10T10:00:00Z', kopie: [], ...o,
});

export const zapis = (o: Partial<BiuroMiesiacRow> = {}): BiuroMiesiacRow => ({
  id: id(900), biuro_id: id(901), tenant_id: id(1), miesiac: '2026-11-01', dokumenty_komplet_o: null, dokumenty_komplet_kto: null,
  sprawdzone_wyjatki: [], zatwierdzono_o: null, zatwierdzil: null, kwoty_wyslano_o: null, zatwierdzone_dokumenty: null, created_at: '2026-12-01T10:00:00Z', ...o,
});

export const BEZ_ZALICZEK: ZaliczkiBezDnia = { stan: 'odczytane', niesprawdzone: [] };
/** Wynik modułu bez czekających zaliczek (Z-125) i z przychodem od stycznia (Z-121), domyślnie znanym: w tych testach biuro prowadzi firmę cały rok. */
export const zeStanemPrzychodu = (dane: DaneMiesiaca, przychodOdStycznia: PrzychodOdStycznia = { stan: 'znany' }): WyliczenieKlienta => (dane.ok ? { ...dane, przychodOdStycznia, zaliczkiBezDnia: BEZ_ZALICZEK } : dane);
/** Wiersz `biuro_klienci` firmy, którą biuro prowadzi od dawna. */
export const powiazanie = (biuro_id: string, tenant_id = id(1), created_at = '2025-06-01T10:00:00Z') => ({ id: `powiazanie-${tenant_id}`, biuro_id, tenant_id, rodzaj: 'dzialalnosc', created_at, auta: [] });

/** Zapisana kontrola JPK bez różnic: 3 z 3 zgodne. */
export const kontrola = (o: Partial<BiuroKontrolaJpkRow> = {}): BiuroKontrolaJpkRow => ({
  faktur: 3, zgodnych: 3, bledow: 0, niezgodnych_kwot: 0, do_sprawdzenia: 0, informacji: 0, wierszy_do_sprawdzenia: 0, faktur_miesiaca: 3, plik_sha256: 'a'.repeat(64),
  miesiac: '2026-11-01', kiedy: '2026-12-01T23:30:00Z', tryb: 'ocena', kto: id(2), tenant_id: id(1), biuro_id: id(901), id: id(920), ...o,
});

const TERMIN = { rodzaj: 'zus', nominalny: '2026-12-20', faktyczny: '2026-12-21', przesuniety: true };
export const SKLADKI = [
  { ok: true, rodzaj: 'zus_spoleczne', kwotaGr: 42_086, spoleczneBezFpGr: 42_086, termin: TERMIN, wejscia: {}, wejsciaHash: 'a' },
  { ok: true, rodzaj: 'zdrowotna', kwotaGr: 49_835, termin: TERMIN, wejscia: {}, wejsciaHash: 'b' },
];
/** Ryczałt z przychodem od stycznia pod pierwszym progiem: przy innym składka zdrowotna klienta biura ma „brak” (Z-102). */
export const WYNIK_RYCZALTU = { miesiac: '2026-11', profil: { forma: 'ryczalt' }, zdrowotna: { przychodNarastajacoGr: 3_000_000 } };
export const wyliczenie = (pozycje: unknown[] = SKLADKI, wynik: unknown = WYNIK_RYCZALTU) =>
  zeStanemPrzychodu({ ok: true, wynik, pozycje, parametryWersja: 'w', rozliczenia: [], zaplatyReczne: [] } as unknown as DaneMiesiaca);

export const ok = <T>(dane: T) => ({ ok: true as const, dane });
export const blad = (komunikat: string) => ({ ok: false as const, komunikat });

/** Miesiąc bez uwag; test zmienia jedną część. */
export const dane = (o: Partial<DaneKlienta> = {}): DaneKlienta => ({
  miesiac: '2026-11',
  rodzaj: 'dzialalnosc',
  biuroId: id(901),
  firma: ok({ nazwa: 'Klient Testowy', ksefPodlaczony: true, certyfikatWygaslO: null }),
  forma: ok('ryczalt' as const),
  koszty: ok({ miesiac: [koszt(1), koszt(2)], historia: [koszt(3, { dataWystawienia: '2026-10-05', bruttoGr: 24_600 })] }),
  sprzedaz: ok({ miesiac: { liczba: 3, nettoGr: 300_000, bezKwoty: 0, nieprzyjete: 0 }, poprzedni: { liczba: 2, nettoGr: 250_000, bezKwoty: 0, nieprzyjete: 0 }, faktury: [], korektyBezPrzyczyny: [], bezPrzyjeciaWRoku: [] }),
  pytania: ok([]),
  nieWiem: ok([]),
  bezKosztu: ok([]),
  bank: ok({ czekaja: 0, rozliczone: 4, czekajaKomplet: true, rozliczoneKomplet: true }),
  wyliczenie: ok(wyliczenie()),
  kwotyBiura: ok([]),
  zapis: ok(zapis({ zatwierdzono_o: '2026-12-05T10:00:00Z' })),
  zatwierdzone: ok(null),
  kompletCofniety: ok(false),
  kontrolaJpk: ok({ wynik: kontrola(), doszlo: 0 }),
  wyslane: ok([]),
  wczesniejZaplacone: ok([]),
  klientMaKonto: ok(true),
  ...o,
});
