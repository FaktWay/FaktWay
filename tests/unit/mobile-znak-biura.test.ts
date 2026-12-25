/**
 * Znak biura w aplikacji (Z-047): nazwa i logo z `GET /biuro` i `GET /biuro/logo`. Wariant, pobranie
 * obrazka i magazyn idą prawdziwym kodem telefonu (`lib/znak-biura.ts`, klient `lib/api/rdzen.ts`,
 * magazyn `lib/odczyty.ts`), atrapą jest tylko HTTP. Aplikacja jest w osobnym workspace i test strony
 * jej nie narysuje, więc podłączenie ekranów sprawdza źródło, a wygląd zrzuty w `docs/mobile/zrzuty/z-047/`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LOGO_CIEMNE_TLO_HEADER, type BiuroOdpowiedz } from '../../lib/api/mobile/kontrakt-biuro';
import { utworzKlienta, type Obraz, type Zaleznosci } from '../../mobile/src/lib/api/rdzen';
import { kluczOdczytu, pobierzOdczyt, wpisOdczytu } from '../../mobile/src/lib/odczyty';
import { kluczBiura, kluczLogo, odrzucLogo, pobierzLogo, rozmiarLogo, SCIEZKA_BIURA, SCIEZKA_LOGO, wpisLogo, zapiszWymiary, znakBiura, znakPodKwotami } from '../../mobile/src/lib/znak-biura';
import { wyczyscMagazyny } from '../../mobile/src/stan/czyszczenie';

const TOKEN = 'tajny-token-sesji';
const KONTO = 'konto-1';
const FIRMA = 'firma-1';
const DRUGA = 'firma-2';
const SKROT = 'a'.repeat(32);
const NAZWA = 'Biuro Rachunkowe Testowe';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

type Odp = { status: number; typ?: string; bajty?: Uint8Array; json?: unknown; ciemneTlo?: string };

/** Klient telefonu z prawdziwym składaniem adresu i nagłówków; `odpowiedzi` zastępują serwer. */
function telefon(...odpowiedzi: (Odp | Error)[]) {
  const pobierz = vi.fn(async (_adres: string, _opcje: { method: string; headers: Record<string, string> }) => {
    const o = odpowiedzi.shift();
    if (!o) throw new Error('za dużo żądań');
    if (o instanceof Error) throw o;
    return {
      ok: o.status < 300,
      status: o.status,
      headers: { get: (n: string) => (n === 'Content-Type' ? (o.typ ?? null) : n === LOGO_CIEMNE_TLO_HEADER ? (o.ciemneTlo ?? null) : null) },
      json: async () => o.json ?? null,
      arrayBuffer: async () => new Uint8Array(o.bajty ?? []).buffer as ArrayBuffer,
    };
  });
  const z: Zaleznosci = { adres: 'https://faktway.test', token: async () => ({ token: TOKEN }), odswiez: async () => 'koniec', pobierz };
  const zapytaj = utworzKlienta(z);
  return { pobierz, logo: (firma: string) => () => zapytaj<Obraz>(SCIEZKA_LOGO, { firma, obraz: true }), biuro: (firma: string) => () => zapytaj<unknown>(SCIEZKA_BIURA, { firma }) };
}

const obrazek: Odp = { status: 200, typ: 'image/png', bajty: PNG };
const klucz = kluczLogo(KONTO, FIRMA, SKROT);
const znak = (logo: string | null = SKROT) => znakBiura({ nazwa: NAZWA, logo }, logo === null ? undefined : kluczLogo(KONTO, FIRMA, logo));

beforeEach(() => wyczyscMagazyny());

describe('wariant znaku', () => {
  it('biuro z logo: w trakcie pobierania sama nazwa, potem nazwa i obrazek', async () => {
    expect(znak()).toEqual({ nazwa: NAZWA, logo: null });
    const trwa = pobierzLogo(klucz, telefon(obrazek).logo(FIRMA));
    expect(znak()).toEqual({ nazwa: NAZWA, logo: null });
    await trwa;
    const adres = `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`;
    // Bez wymiarów ekran obrazek dopiero mierzy i dalej pokazuje samą nazwę.
    expect(znak()).toEqual({ nazwa: NAZWA, logo: { klucz, adres, ciemneTlo: false, wymiary: null } });
    zapiszWymiary(klucz, { szer: 600, wys: 200 });
    expect(znak()).toEqual({ nazwa: NAZWA, logo: { klucz, adres, ciemneTlo: false, wymiary: { szer: 600, wys: 200 } } });
  });

  it('białe logo z przezroczystym tłem (nagłówek serwera) dostaje ciemną tabliczkę', async () => {
    await pobierzLogo(klucz, telefon({ ...obrazek, ciemneTlo: '1' }).logo(FIRMA));
    expect(znak()!.logo!.ciemneTlo).toBe(true);
    expect(readFileSync(join(__dirname, '../../mobile/src/komponenty/znak-biura.tsx'), 'utf8')).toContain('logo.ciemneTlo ? kolory.tabliczkaLogoCiemna : kolory.tabliczkaLogo');
  });

  it('biuro bez logo: sama nazwa', () => {
    expect(znak(null)).toEqual({ nazwa: NAZWA, logo: null });
  });

  it.each<[string, Odp | Error]>([
    ['brak internetu', new Error('sieć')],
    ['awaria serwera (503)', { status: 503 }],
    ['brak pliku (404)', { status: 404 }],
    ['zły plik (500)', { status: 500 }],
    ['odpowiedź, która nie jest obrazkiem', { status: 200, typ: 'text/html', bajty: PNG }],
    ['pusty plik', { status: 200, typ: 'image/png' }],
  ])('błąd obrazka: %s, sama nazwa', async (_nazwa, odp) => {
    await pobierzLogo(klucz, telefon(odp).logo(FIRMA));
    expect(wpisLogo(klucz)?.stan).toBe('blad');
    expect(znak()).toEqual({ nazwa: NAZWA, logo: null });
  });

  it('obrazek, którego telefon nie umie narysować albo zmierzyć: sama nazwa', async () => {
    await pobierzLogo(klucz, telefon(obrazek).logo(FIRMA));
    odrzucLogo(klucz);
    expect(znak()).toEqual({ nazwa: NAZWA, logo: null });

    wyczyscMagazyny();
    await pobierzLogo(klucz, telefon(obrazek).logo(FIRMA));
    zapiszWymiary(klucz, { szer: 0, wys: 200 });
    expect(znak()).toEqual({ nazwa: NAZWA, logo: null });
  });

  it('firma bez biura i zanim serwer odpowie: bez znaku', () => {
    expect(znakBiura(null, undefined)).toBeNull();
    expect(znakBiura(undefined, undefined)).toBeNull();
  });
});

describe('pobieranie obrazka', () => {
  it('token idzie w nagłówku razem z firmą, a adres żądania i adres obrazka go nie mają', async () => {
    const t = telefon(obrazek);
    await pobierzLogo(klucz, t.logo(FIRMA));
    const [adres, opcje] = t.pobierz.mock.calls[0]!;
    expect(adres).toBe('https://faktway.test/api/mobile/v1/biuro/logo');
    expect(opcje.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}`, 'X-Active-Org': FIRMA });
    expect(adres).not.toContain(TOKEN);
    expect(znak()!.logo!.adres).not.toContain(TOKEN);
    expect(klucz).not.toContain(TOKEN);
  });

  it('pobrane logo i logo w trakcie pobierania nie pobierają się drugi raz', async () => {
    const t = telefon(obrazek);
    await Promise.all([pobierzLogo(klucz, t.logo(FIRMA)), pobierzLogo(klucz, t.logo(FIRMA))]);
    await pobierzLogo(klucz, t.logo(FIRMA));
    expect(t.pobierz).toHaveBeenCalledTimes(1);
  });

  it('po awarii następne pytanie próbuje jeszcze raz, a po 404, 500 i złym obrazku już nie', async () => {
    for (const przejsciowy of [new Error('sieć'), { status: 503 }]) {
      wyczyscMagazyny();
      const t = telefon(przejsciowy, obrazek);
      await pobierzLogo(klucz, t.logo(FIRMA));
      await pobierzLogo(klucz, t.logo(FIRMA));
      expect(znak()!.logo).not.toBeNull();
    }
    for (const trwaly of [{ status: 404 }, { status: 500 }, { status: 200, typ: 'text/html', bajty: PNG }]) {
      wyczyscMagazyny();
      const t = telefon(trwaly, obrazek);
      await pobierzLogo(klucz, t.logo(FIRMA));
      await pobierzLogo(klucz, t.logo(FIRMA));
      expect(t.pobierz).toHaveBeenCalledTimes(1);
    }
  });

  it('nowe logo ma nowy skrót: stary obrazek znika od razu, a pobiera się nowy', async () => {
    await pobierzLogo(klucz, telefon(obrazek).logo(FIRMA));
    expect(znak('b'.repeat(32))).toEqual({ nazwa: NAZWA, logo: null });
  });

  it('koniec sesji czyści obrazki, także ten, który jeszcze się pobiera', async () => {
    await pobierzLogo(klucz, telefon(obrazek).logo(FIRMA));
    const drugi = kluczLogo(KONTO, DRUGA, SKROT);
    const trwa = pobierzLogo(drugi, telefon(obrazek).logo(DRUGA));
    wyczyscMagazyny();
    await trwa;
    expect(wpisLogo(klucz)).toBeUndefined();
    expect(wpisLogo(drugi)).toBeUndefined();
  });
});

describe('zmiana firmy', () => {
  /** Te same funkcje co w `useBiuro`: odczyt `biuro` firmy z klucza i `kluczBiura`. */
  const naEkranie = (firma: string) => {
    const biuro = (wpisOdczytu(kluczOdczytu(KONTO, firma, SCIEZKA_BIURA)).dane as BiuroOdpowiedz | undefined)?.biuro;
    return znakBiura(biuro, kluczBiura(KONTO, firma, biuro));
  };

  it('znak poprzedniego biura znika od razu, także gdy obie firmy mają to samo logo', async () => {
    const t = telefon({ status: 200, json: { biuro: { nazwa: NAZWA, logo: SKROT } } }, obrazek, { status: 200, json: { biuro: { nazwa: 'Inne Biuro Testowe', logo: SKROT } } }, { status: 200, json: { biuro: null } });
    await pobierzOdczyt({ konto: KONTO, firma: FIRMA, sciezka: SCIEZKA_BIURA }, t.biuro(FIRMA));
    await pobierzLogo(klucz, t.logo(FIRMA));
    expect(naEkranie(FIRMA)).toMatchObject({ nazwa: NAZWA, logo: { klucz } });

    // Zanim serwer odpowie o drugiej firmie, nie ma ani nazwy, ani logo.
    expect(naEkranie(DRUGA)).toBeNull();
    await pobierzOdczyt({ konto: KONTO, firma: DRUGA, sciezka: SCIEZKA_BIURA }, t.biuro(DRUGA));
    expect(naEkranie(DRUGA)).toEqual({ nazwa: 'Inne Biuro Testowe', logo: null });

    await pobierzOdczyt({ konto: KONTO, firma: 'firma-3', sciezka: SCIEZKA_BIURA }, t.biuro('firma-3'));
    expect(naEkranie('firma-3')).toBeNull();
  });

  it('odmowa po zmianie firmy nie zapisuje błędu: powrót do tej firmy pobiera od nowa', async () => {
    await pobierzLogo(klucz, async () => ({ ok: false, blad: { rodzaj: 'odmowa', status: 0, komunikat: 'Inna firma.' } }));
    expect(wpisLogo(klucz)).toBeUndefined();
  });
});

describe('znak pod kwotami', () => {
  it('tylko, gdy kwoty zatwierdziło to samo biuro, które podał odczyt biura', () => {
    expect(znakPodKwotami(znak(), NAZWA)).toEqual(znak());
    // Firma zmieniła biuro, a jeden z odczytów jest jeszcze stary: logo jednego nie staje pod kwotami drugiego.
    expect(znakPodKwotami(znak(), 'Inne Biuro Testowe')).toBeNull();
    expect(znakPodKwotami(znak(), null)).toBeNull();
    expect(znakPodKwotami(null, null)).toBeNull();
    expect(znakPodKwotami(null, NAZWA)).toBeNull();
  });
});

describe('rozmiar logo', () => {
  it('mieści się w miejscu bez zniekształcenia i bez powiększania ponad wysokość', () => {
    expect(rozmiarLogo({ szer: 600, wys: 200 }, { szer: 72, wys: 24 })).toEqual({ szer: 72, wys: 24 });
    expect(rozmiarLogo({ szer: 400, wys: 400 }, { szer: 72, wys: 24 })).toEqual({ szer: 24, wys: 24 });
    expect(rozmiarLogo({ szer: 2000, wys: 100 }, { szer: 72, wys: 24 })).toEqual({ szer: 72, wys: 4 });
  });
});

describe('podłączenie ekranów', () => {
  const plik = (sciezka: string) => readFileSync(join(__dirname, '../../mobile/src', sciezka), 'utf8');
  const ZNAK = plik('komponenty/znak-biura.tsx');
  const STAN = plik('stan/biuro.tsx');

  it('stan czyta `biuro` przez useOdczyt, a obrazek dla firmy z klucza', () => {
    expect(STAN).toContain('useOdczyt<BiuroOdpowiedz>(SCIEZKA_BIURA)');
    expect(STAN).toContain('kluczBiura(konto, firma, biuro)');
    expect(STAN).toContain('zapytaj<Obraz>(SCIEZKA_LOGO, { firmaEkranu: firma, obraz: true })');
  });

  it('obrazek nie trafia na dysk, a jego błąd zostawia samą nazwę', () => {
    expect(ZNAK).toContain('cachePolicy="memory"');
    expect(ZNAK).toContain('onError={() => odrzucLogo(logo.klucz)}');
    expect(ZNAK).not.toMatch(/https?:|headers|token/i);
  });

  it('po powrocie do aplikacji i przy pociągnięciu biuro odświeża się razem z pytaniami i kwotami', () => {
    for (const ekran of ['komponenty/kwoty-biura.tsx', 'app/(zakladki)/(pulpit)/pytania.tsx']) {
      expect(plik(ekran)).toContain('useSwiezyPoPowrocie(() => void biuro.odswiez(), ');
      expect(plik(ekran)).toMatch(/Promise\.all\(\[[^\]]*biuro\.odswiez\(\)\]\)/);
    }
  });

  it('znak jest na Pulpicie, w pytaniach, pod kwotami obecnego biura i w Więcej', () => {
    expect(plik('komponenty/pasek-marki.tsx')).toMatch(/\{biuro \? \([\s\S]*<ZnakBiura znak=\{biuro\} naGradiencie \/>/);
    expect(plik('komponenty/pulpit-konta.tsx')).toContain('biuro={biuro.znak}');
    expect(plik('app/(zakladki)/(pulpit)/pytania.tsx')).toContain('<ZnakBiura znak={biuro.znak} />');
    expect(plik('komponenty/ekran-odczytu.tsx')).toContain('{nadTrescia}');
    const kwoty = plik('komponenty/kwoty-biura.tsx');
    expect(kwoty).toContain('znakPodKwotami(biuro.znak, widok.odBiura)');
    expect(kwoty).toContain('<ZnakBiura znak={znak} />');
    expect(plik('app/(zakladki)/wiecej/index.tsx')).toContain("tytul: 'Twoje biuro', podtytul: biuro.znak.nazwa");
  });
});
