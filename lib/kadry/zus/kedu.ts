import { walidujPesel } from '@/lib/kadry/dane-osobowe';
import { odmowaZus, type Deklaracja, type OdmowaZus } from './deklaracja';
import { DLUGOSC_NIP, NAGLOWEK_XML, brakujacySchematZus, type ParametryZus } from './parametry';

/**
 * Plik RCA i DRA dla e-Płatnika (plan kadr i płac, K5). UWAGA: schematu XSD ZUS
 * nie ma w repo, więc nazwy elementów poniżej to SZKIELET FaktWay, nie
 * zweryfikowany KEDU. Dlatego plik wydaje się dopiero, gdy rejestr ma
 * przestrzeń nazw, wersję i kod tytułu ORAZ podpis porównania z wczytaniem
 * w e-Płatniku (`brakujacySchematZus`); do tego czasu klient dostaje policzone
 * kwoty i prośbę o wpis ręczny. Po dodaniu XSD: mapowanie elementów w tym
 * pliku i test walidacji schematem w tym samym PR.
 *
 * Dane osobowe (imię, nazwisko, PESEL) trafiają tylko do tekstu pliku;
 * ten moduł niczego nie loguje ani nie zapisuje.
 */

export interface DanePlatnika {
  nip: string;
  nazwa: string;
}

export interface DaneUbezpieczonego {
  imie: string;
  nazwisko: string;
  pesel: string | null;
}

const SETNA = 100;

export function zloty(gr: number): string {
  const z = Math.floor(gr / SETNA);
  const g = String(gr % SETNA).padStart(2, '0');
  return `${z}.${g}`;
}

export function ucieknij(t: string): string {
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export type WynikKedu = { ok: true; xml: string } | { ok: false; odmowa: OdmowaZus };

export function zbudujKedu(
  d: Deklaracja,
  platnik: DanePlatnika,
  ubezpieczeni: Readonly<Record<string, DaneUbezpieczonego>>,
  zus: ParametryZus,
): WynikKedu {
  const brak = brakujacySchematZus(zus);
  if (brak) return { ok: false, odmowa: odmowaZus(brak === 'brak_schematu' ? 'brak_schematu' : 'niesprawdzony_schemat') };
  if (!platnik.nip || !/^\d+$/.test(platnik.nip) || platnik.nip.length !== DLUGOSC_NIP || !platnik.nazwa.trim()) return { ok: false, odmowa: odmowaZus('dane_platnika') };

  const osoby: string[] = [];
  let numer = 1;
  for (const o of d.rca) {
    const dane = ubezpieczeni[o.osobaId];
    if (!dane || !dane.pesel || !walidujPesel(dane.pesel)) return { ok: false, odmowa: odmowaZus('brak_pesel') };
    numer += 1;
    osoby.push(
      [
        `    <RCA id_dokumentu="${numer}" okres="${d.okres}" rodzaj="${d.rodzaj}">`,
        `      <Ubezpieczony><Imie>${ucieknij(dane.imie)}</Imie><Nazwisko>${ucieknij(dane.nazwisko)}</Nazwisko><Pesel>${dane.pesel}</Pesel></Ubezpieczony>`,
        `      <KodTytulu>${ucieknij(zus.kedu.kodTytuluZlecenieJedyny as string)}</KodTytulu>`,
        `      <PodstawaSpoleczne>${zloty(o.podstawaSpolecznaGr)}</PodstawaSpoleczne>`,
        `      <PodstawaZdrowotne>${zloty(o.podstawaZdrowotnejGr)}</PodstawaZdrowotne>`,
        `      <FinansowaneUbezpieczony><Emerytalne>${zloty(o.ubezpieczony.emerytalnaGr)}</Emerytalne><Rentowe>${zloty(o.ubezpieczony.rentowaGr)}</Rentowe><Chorobowe>${zloty(o.ubezpieczony.chorobowaGr)}</Chorobowe><Zdrowotne>${zloty(o.ubezpieczony.zdrowotnaGr)}</Zdrowotne></FinansowaneUbezpieczony>`,
        `      <FinansowanePlatnik><Emerytalne>${zloty(o.platnik.emerytalnaGr)}</Emerytalne><Rentowe>${zloty(o.platnik.rentowaGr)}</Rentowe><Wypadkowe>${zloty(o.platnik.wypadkowaGr)}</Wypadkowe><FunduszPracy>${zloty(o.platnik.funduszPracyGr)}</FunduszPracy><FGSP>${zloty(o.platnik.fgspGr)}</FGSP></FinansowanePlatnik>`,
        '    </RCA>',
      ].join('\n'),
    );
  }

  const xml = [
    NAGLOWEK_XML,
    `<KEDU xmlns="${ucieknij(zus.kedu.przestrzenNazw as string)}" wersja_schematu="${ucieknij(zus.kedu.wersjaSchematu as string)}">`,
    '  <Deklaracje>',
    `    <DRA id_dokumentu="1" okres="${d.okres}" rodzaj="${d.rodzaj}">`,
    `      <Platnik><Nip>${platnik.nip}</Nip><Nazwa>${ucieknij(platnik.nazwa)}</Nazwa></Platnik>`,
    `      <LiczbaUbezpieczonych>${d.dra.liczbaUbezpieczonych}</LiczbaUbezpieczonych>`,
    `      <FinansowaneUbezpieczeni>${zloty(d.dra.ubezpieczeniGr)}</FinansowaneUbezpieczeni>`,
    `      <FinansowanePlatnik>${zloty(d.dra.platnikGr)}</FinansowanePlatnik>`,
    `      <DoZaplaty>${zloty(d.dra.doZaplatyGr)}</DoZaplaty>`,
    '    </DRA>',
    ...osoby,
    '  </Deklaracje>',
    '</KEDU>',
    '',
  ].join('\n');
  return { ok: true, xml };
}
