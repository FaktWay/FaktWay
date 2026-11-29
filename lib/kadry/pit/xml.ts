import { walidujPesel } from '@/lib/kadry/dane-osobowe';
import { zloty, ucieknij } from '@/lib/kadry/zus/kedu';
import { DLUGOSC_NIP, NAGLOWEK_XML } from '@/lib/kadry/zus/parametry';
import { odmowaPit, type DokumentyRoczne, type OdmowaPit, type Pit11, type SumyPit } from './roczne';
import { DLUGOSC_KODU_URZEDU, brakujacySchematPit, type ParametryPit } from './parametry';

/**
 * Pliki PIT-11 i PIT-4R (plan kadr i płac, K6). UWAGA: schematów XSD
 * Ministerstwa Finansów nie ma w repo, więc nazwy elementów poniżej to
 * SZKIELET FaktWay, nie zweryfikowany schemat. Dlatego plik wydaje się
 * dopiero, gdy rejestr ma przestrzeń nazw i wersję danego dokumentu ORAZ
 * podpis porównania z bramką e-Deklaracji (`brakujacySchematPit`); do tego
 * czasu klient dostaje policzone kwoty i prośbę o wpis ręczny. Po dodaniu
 * XSD: mapowanie elementów w tym pliku i test walidacji schematem w tym
 * samym PR (plan: „walidacja XSD”).
 *
 * Dane osobowe (imię, nazwisko, PESEL) trafiają tylko do tekstu PIT-11;
 * PIT-4R ich nie ma. Ten moduł niczego nie loguje ani nie zapisuje.
 */

export interface DanePlatnikaPit {
  nip: string;
  nazwa: string;
  /** Kod urzędu skarbowego płatnika, same cyfry. */
  kodUrzedu: string;
}

export interface DanePodatnika {
  imie: string;
  nazwisko: string;
  pesel: string | null;
}

export type WynikXml = { ok: true; xml: string } | { ok: false; odmowa: OdmowaPit };

function platnikPoprawny(p: DanePlatnikaPit): boolean {
  const cyfry = (t: string, dl: number) => /^\d+$/.test(t) && t.length === dl;
  return cyfry(p.nip ?? '', DLUGOSC_NIP) && cyfry(p.kodUrzedu ?? '', DLUGOSC_KODU_URZEDU) && Boolean(p.nazwa?.trim());
}

function platnikXml(p: DanePlatnikaPit): string {
  return `  <Platnik><Nip>${p.nip}</Nip><Nazwa>${ucieknij(p.nazwa)}</Nazwa><KodUrzedu>${p.kodUrzedu}</KodUrzedu></Platnik>`;
}

function sumyXml(s: SumyPit): string {
  return [
    `<Przychod>${zloty(s.przychodGr)}</Przychod>`,
    `<Koszty>${zloty(s.kosztyGr)}</Koszty>`,
    `<Dochod>${zloty(s.dochodGr)}</Dochod>`,
    `<SkladkiSpoleczne>${zloty(s.skladkiSpoleczneGr)}</SkladkiSpoleczne>`,
    `<SkladkaZdrowotna>${zloty(s.skladkaZdrowotnaGr)}</SkladkaZdrowotna>`,
    `<Zaliczka>${zloty(s.zaliczkaGr)}</Zaliczka>`,
  ].join('');
}

export function zbudujPit11(d: DokumentyRoczne, osoba: Pit11, platnik: DanePlatnikaPit, podatnik: DanePodatnika | undefined, rejestr: Readonly<Record<number, ParametryPit>>): WynikXml {
  const brak = brakujacySchematPit(rejestr, d.rok, 'pit11');
  if (brak) return { ok: false, odmowa: odmowaPit(brak) };
  if (!platnikPoprawny(platnik)) return { ok: false, odmowa: odmowaPit('dane_platnika') };
  if (!podatnik || !podatnik.pesel || !walidujPesel(podatnik.pesel)) return { ok: false, odmowa: odmowaPit('brak_pesel') };
  const schemat = rejestr[d.rok].pit11;
  const xml = [
    NAGLOWEK_XML,
    `<Pit11 xmlns="${ucieknij(schemat.przestrzenNazw as string)}" wersja_schematu="${ucieknij(schemat.wersjaSchematu as string)}" rok="${d.rok}" rodzaj="${d.rodzaj}">`,
    platnikXml(platnik),
    `  <Podatnik><Imie>${ucieknij(podatnik.imie)}</Imie><Nazwisko>${ucieknij(podatnik.nazwisko)}</Nazwisko><Pesel>${podatnik.pesel}</Pesel></Podatnik>`,
    ...osoba.tytuly.map((t) => `  <Tytul umowa="${t.typUmowy}">${sumyXml(t)}</Tytul>`),
    `  <Razem>${sumyXml(osoba.razem)}</Razem>`,
    '</Pit11>',
    '',
  ].join('\n');
  return { ok: true, xml };
}

export function zbudujPit4r(d: DokumentyRoczne, platnik: DanePlatnikaPit, rejestr: Readonly<Record<number, ParametryPit>>): WynikXml {
  const brak = brakujacySchematPit(rejestr, d.rok, 'pit4r');
  if (brak) return { ok: false, odmowa: odmowaPit(brak) };
  if (!platnikPoprawny(platnik)) return { ok: false, odmowa: odmowaPit('dane_platnika') };
  const schemat = rejestr[d.rok].pit4r;
  const r = d.pit4r;
  const xml = [
    NAGLOWEK_XML,
    `<Pit4r xmlns="${ucieknij(schemat.przestrzenNazw as string)}" wersja_schematu="${ucieknij(schemat.wersjaSchematu as string)}" rok="${d.rok}" rodzaj="${d.rodzaj}">`,
    platnikXml(platnik),
    `  <LiczbaPodatnikow>${r.liczbaPodatnikow}</LiczbaPodatnikow>`,
    `  <Przychod>${zloty(r.przychodGr)}</Przychod>`,
    '  <ZaliczkiMiesiace>',
    ...r.zaliczkiMiesiaceGr.map((gr, i) => `    <Miesiac numer="${i + 1}">${zloty(gr)}</Miesiac>`),
    '  </ZaliczkiMiesiace>',
    `  <ZaliczkiWgUmowy><Zlecenie>${zloty(r.zaliczkiWgUmowyGr.zlecenie)}</Zlecenie><Dzielo>${zloty(r.zaliczkiWgUmowyGr.dzielo)}</Dzielo></ZaliczkiWgUmowy>`,
    `  <ZaliczkiRazem>${zloty(r.zaliczkiRazemGr)}</ZaliczkiRazem>`,
    '</Pit4r>',
    '',
  ].join('\n');
  return { ok: true, xml };
}
