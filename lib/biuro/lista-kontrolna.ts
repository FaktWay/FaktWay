/**
 * Lista kontrolna miesiąca klienta (Z-029, Z-037): dziewięć wierszy, każdy ze
 * stanem i zdaniem z liczbami. Funkcja czysta na danych z `miesiac-klienta-dane.ts`.
 *
 * „brak” to brak danych albo błąd odczytu, nigdy zero ani „ok”.
 */

import { powodyBrakow } from '@/lib/biuro/kwoty-miesiaca';
import type { DaneKlienta, KosztKlienta } from '@/lib/biuro/miesiac-klienta-dane';
import { kosztyDoOpisania, PROGI } from '@/lib/biuro/wyjatki';
import { powodPonowienia, skladkiMiesiaca, skladkiZBiurem } from '@/lib/biuro/zatwierdzenie';
import { shiftMonth } from '@/lib/expenses/month';
import { formatPlnPlain } from '@/lib/flo/money';
import { formatIsoDatePl, formatTimestampDatePl } from '@/lib/format/iso-date';
import { countLabel, plural, type PluralForms } from '@/lib/i18n/plural';

export type IdWiersza = 'dokumenty' | 'pytania' | 'sprzedaz' | 'koszty' | 'bank' | 'zmiana' | 'kontrola_jpk' | 'wyliczenie' | 'zatwierdzenie';
export type StanWiersza = 'ok' | 'uwaga' | 'brak';

export interface WierszListy {
  id: IdWiersza;
  nazwa: string;
  stan: StanWiersza;
  zdanie: string;
}

type Ocena = [stan: StanWiersza, zdanie: string];

const DOKUMENTY: PluralForms = ['dokument', 'dokumenty', 'dokumentów'];
const FAKTURY: PluralForms = ['faktura', 'faktury', 'faktur'];
const KOSZTY: PluralForms = ['koszt', 'koszty', 'kosztów'];
const ZDJECIA_BEZ_UWAG: PluralForms = ['czytelne zdjęcie bez uwag', 'czytelne zdjęcia bez uwag', 'czytelnych zdjęć bez uwag'];
const PYTANIA: PluralForms = ['pytanie', 'pytania', 'pytań'];
const WPLYWY: PluralForms = ['wpływ', 'wpływy', 'wpływów'];

const WIERSZE: readonly [IdWiersza, string, (d: DaneKlienta) => Ocena][] = [
  ['dokumenty', 'Dokumenty', (d) => zNieprzyjetymi(nieprzyjete(d), dokumenty(d))],
  ['pytania', 'Pytania do klienta', pytania],
  ['sprzedaz', 'Sprzedaż', sprzedaz],
  ['koszty', 'Koszty', koszty],
  ['bank', 'Bank', bank],
  ['zmiana', 'Co się zmieniło', (d) => zNieprzyjetymi(nieprzyjete(d), zmiana(d))],
  ['kontrola_jpk', 'Z Twoim programem', kontrolaJpk],
  ['wyliczenie', 'Wyliczenie', wyliczenie],
  ['zatwierdzenie', 'Zatwierdzenie', zatwierdzenie],
];

export function listaKontrolna(dane: DaneKlienta): WierszListy[] {
  return WIERSZE.map(([id, nazwa, ocena]) => {
    const [stan, zdanie] = ocena(dane);
    return { id, nazwa, stan, zdanie };
  });
}

const nieprzyjete = (d: DaneKlienta) => (d.sprzedaz.ok ? d.sprzedaz.dane.miesiac.nieprzyjete : 0);

/** Faktura, która czeka na KSeF albo została odrzucona, nie może zniknąć z wiersza bez śladu. */
function zNieprzyjetymi(ile: number, [stan, zdanie]: Ocena): Ocena {
  return ile <= 0 ? [stan, zdanie] : [stan === 'ok' ? 'uwaga' : stan, `${zdanie} Nie liczymy ${countLabel(ile, ['faktury', 'faktur', 'faktur'])} bez przyjęcia w KSeF.`];
}

const zl = (gr: number) => formatPlnPlain(gr / 100);

/** Bez ani jednej znanej kwoty nie ma sumy, zamiast zera. */
function liczbaZSuma(liczba: number, formy: PluralForms, sumaGr: number, rodzaj: 'netto' | 'brutto', bezKwoty: number): string {
  const ile = countLabel(liczba, formy);
  if (bezKwoty === liczba) return `${ile} bez kwoty w złotych`;
  return `${ile} na ${zl(sumaGr)} ${rodzaj}${bezKwoty > 0 ? `, w tym ${bezKwoty} bez kwoty w złotych, poza sumą` : ''}`;
}

function dokumenty(d: DaneKlienta): Ocena {
  if (!d.zapis.ok) return ['brak', d.zapis.komunikat];
  if (!d.koszty.ok) return ['brak', d.koszty.komunikat];
  if (!d.sprzedaz.ok) return ['brak', d.sprzedaz.komunikat];
  const liczba = d.koszty.dane.miesiac.length + d.sprzedaz.dane.miesiac.liczba;
  const ile = countLabel(liczba, DOKUMENTY);
  const komplet = d.zapis.dane?.dokumenty_komplet_o;
  if (komplet) return ['ok', `${ile}, komplet oznaczony ${formatTimestampDatePl(komplet)}.`];
  if (d.rodzaj === 'dzialalnosc') {
    if (!d.firma.ok) return ['brak', d.firma.komunikat];
    if (d.firma.dane.ksefPodlaczony) return liczba > 0 ? ['ok', `${ile}, firma jest połączona z KSeF.`] : ['uwaga', '0 dokumentów, choć firma jest połączona z KSeF.'];
  }
  return liczba > 0 ? ['uwaga', `${ile}, komplet nieoznaczony.`] : ['brak', '0 dokumentów, komplet nieoznaczony.'];
}

function pytania(d: DaneKlienta): Ocena {
  if (!d.pytania.ok) return ['brak', d.pytania.komunikat];
  const lista = d.pytania.dane;
  if (lista.length === 0) return ['ok', '0 otwartych pytań z tego miesiąca.'];
  const najstarsze = lista.map((p) => p.utworzono).sort((a, b) => Date.parse(a) - Date.parse(b))[0]!;
  return ['uwaga', `${countLabel(lista.length, PYTANIA)} bez odpowiedzi, ${lista.length === 1 ? 'czeka' : 'najstarsze czeka'} od ${formatTimestampDatePl(najstarsze)}.`];
}

function sprzedaz(d: DaneKlienta): Ocena {
  if (!d.sprzedaz.ok) return ['brak', d.sprzedaz.komunikat];
  const { miesiac, bezPrzyjeciaWRoku } = d.sprzedaz.dane;
  const { liczba, nettoGr, bezKwoty } = miesiac;
  const ocena: Ocena =
    liczba === 0
      ? ['uwaga', '0 faktur sprzedaży wystawionych w tym miesiącu.']
      : [bezKwoty === 0 ? 'ok' : 'uwaga', `${liczbaZSuma(liczba, FAKTURY, nettoGr, 'netto', bezKwoty)}, po dacie wystawienia.`];
  // Lista roku idzie po dniu sprzedaży. Fakturę wystawioną teraz za sprzedaż z zeszłego roku, a u spółki każdą, dalej podajemy liczbą.
  const wymienione = bezPrzyjeciaWRoku.filter((f) => f.szkic === null && f.dataWystawienia.slice(0, 7) === d.miesiac).length;
  const [stan, zdanie] = zNieprzyjetymi(miesiac.nieprzyjete - wymienione, ocena);
  if (bezPrzyjeciaWRoku.length === 0) return [stan, zdanie];
  // Z-136: przy zdrowotnej z programu biura nie ma ich w „Do obejrzenia”, a w jego programie też może ich brakować. Dlatego wszystkie, bez skracania.
  const numery = bezPrzyjeciaWRoku.map((f) => `${f.numer} z ${formatIsoDatePl(f.dataWystawienia)}`).join(', ');
  return [stan === 'ok' ? 'uwaga' : stan, `${zdanie} Bez przyjęcia w KSeF od początku roku, więc poza sumą: ${numery}.`];
}

function sumaKosztow(lista: readonly KosztKlienta[]): { bruttoGr: number; bezKwoty: number } {
  const wZlotych = lista.flatMap((k) => (k.waluta === 'PLN' && k.bruttoGr !== null ? [k.bruttoGr] : []));
  return { bruttoGr: wZlotych.reduce((razem, k) => razem + k, 0), bezKwoty: lista.length - wZlotych.length };
}

function koszty(d: DaneKlienta): Ocena {
  if (!d.koszty.ok) return ['brak', d.koszty.komunikat];
  const lista = d.koszty.dane.miesiac;
  if (lista.length === 0) return ['uwaga', '0 kosztów w tym miesiącu.'];
  const { bruttoGr, bezKwoty } = sumaKosztow(lista);
  const czesci = [liczbaZSuma(lista.length, KOSZTY, bruttoGr, 'brutto', bezKwoty)];
  const nieopisane = lista.filter((k) => !k.opisany).length;
  if (!d.pytania.ok && nieopisane > 0) {
    return ['uwaga', `${czesci.join(', ')}, ${nieopisane} bez opisu. Nie wiemy, o ile z nich pytamy klienta: nie udało się odczytać pytań.`];
  }
  const pytamy = new Set(d.pytania.ok ? d.pytania.dane.flatMap((p) => p.kosztId ?? []) : []);
  const doOpisania = kosztyDoOpisania(lista, pytamy).length;
  if (nieopisane === 0) czesci.push('wszystkie opisane');
  const zdjecia = lista.filter((k) => !k.opisany && k.bezUwag && !pytamy.has(k.id)).length;
  if (zdjecia > 0) czesci.push(countLabel(zdjecia, ZDJECIA_BEZ_UWAG));
  if (doOpisania > 0) czesci.push(`${doOpisania} do opisania`);
  const czekaja = nieopisane - doOpisania - zdjecia;
  if (czekaja > 0) czesci.push(`${czekaja} ${plural(czekaja, ['czeka', 'czekają', 'czeka'])} na odpowiedź klienta`);
  return [nieopisane > zdjecia || bezKwoty > 0 ? 'uwaga' : 'ok', `${czesci.join(', ')}.`];
}

function bank(d: DaneKlienta): Ocena {
  if (!d.bank.ok) return ['brak', d.bank.komunikat];
  const { czekaja, rozliczone, czekajaKomplet, rozliczoneKomplet } = d.bank.dane;
  if (czekaja > 0) {
    return ['uwaga', `${czekajaKomplet ? '' : 'Co najmniej '}${countLabel(czekaja, WPLYWY)} z wyciągu ${plural(czekaja, ['czeka', 'czekają', 'czeka'])} na dopasowanie do faktury.`];
  }
  if (!czekajaKomplet) return ['uwaga', 'Na dopasowanie czeka za dużo wpływów, żeby sprawdzić tutaj ten miesiąc. Pełna lista jest na ekranie „Bank”.'];
  if (rozliczone > 0) return ['ok', `0 wpływów do dopasowania, ${rozliczoneKomplet ? '' : 'co najmniej '}${countLabel(rozliczone, WPLYWY)} z wyciągu ${plural(rozliczone, ['sprawdzony', 'sprawdzone', 'sprawdzonych'])}.`];
  return rozliczoneKomplet
    ? ['brak', '0 wpływów z wyciągu w tym miesiącu.']
    : ['uwaga', '0 wpływów do dopasowania. Nie wiemy, czy jest wyciąg za ten miesiąc: lista sprawdzonych wpływów sięga za krótko.'];
}

function zmiana(d: DaneKlienta): Ocena {
  if (!d.sprzedaz.ok) return ['brak', d.sprzedaz.komunikat];
  if (!d.koszty.ok) return ['brak', d.koszty.komunikat];
  const { miesiac, poprzedni } = d.sprzedaz.dane;
  const kosztyPoprzednie = d.koszty.dane.historia.filter((k) => k.dataWystawienia.slice(0, 7) === shiftMonth(d.miesiac, -1));
  if (poprzedni.liczba + kosztyPoprzednie.length === 0) return ['brak', 'Nie ma z czym porównać: 0 dokumentów w poprzednim miesiącu.'];
  const teraz = sumaKosztow(d.koszty.dane.miesiac);
  const przedtem = sumaKosztow(kosztyPoprzednie);
  const bezKwoty = [miesiac, poprzedni, teraz, przedtem].reduce((n, s) => n + s.bezKwoty, 0);
  if (bezKwoty > 0) return ['brak', `Sum nie porównujemy: ${countLabel(bezKwoty, DOKUMENTY)} bez kwoty w złotych.`];
  const zdanie = `Sprzedaż netto: ${porownanie(miesiac.nettoGr, poprzedni.nettoGr)}. Koszty brutto: ${porownanie(teraz.bruttoGr, przedtem.bruttoGr)}.`;
  const duza = duzaZmiana(miesiac.nettoGr, poprzedni.nettoGr) || duzaZmiana(teraz.bruttoGr, przedtem.bruttoGr);
  return [duza ? 'uwaga' : 'ok', zdanie];
}

function porownanie(teraz: number, przedtem: number): string {
  const roznica = teraz - przedtem;
  if (roznica === 0) return `${zl(teraz)}, tyle samo co miesiąc wcześniej`;
  return `${zl(teraz)}, o ${zl(Math.abs(roznica))} ${roznica > 0 ? 'więcej' : 'mniej'} niż miesiąc wcześniej`;
}

const duzaZmiana = (teraz: number, przedtem: number) => Math.abs(teraz - przedtem) * 100 > Math.abs(przedtem) * PROGI.duzaZmianaProc;

/** Dzień chwili z bazy w Polsce, np. „2 grudnia 2026”. */
const dzienSlownie = (chwila: string) =>
  new Intl.DateTimeFormat('pl-PL', { timeZone: 'Europe/Warsaw', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(chwila));

/** Ostatnia zapisana kontrola pliku JPK_V7M. Nie blokuje zatwierdzenia miesiąca (`przeszkody` jej nie czytają). */
function kontrolaJpk(d: DaneKlienta): Ocena {
  if (!d.kontrolaJpk.ok) return ['brak', d.kontrolaJpk.komunikat];
  if (d.kontrolaJpk.dane === null) return ['brak', 'Pliku JPK_V7M za ten miesiąc nikt jeszcze nie sprawdzał.'];
  const { wynik: w, doszlo } = d.kontrolaJpk.dane;
  const kiedy = `sprawdzono ${dzienSlownie(w.kiedy)}`;
  const zgodne = w.tryb === 'ocena' ? `${w.zgodnych} z ${w.faktur} zgodne` : `Bez różnic: ${w.zgodnych} z ${w.faktur}`;
  const zdania = [`${w.faktur === 0 ? 'Nie było faktur z KSeF do porównania' : zgodne}, ${kiedy}.`];
  const szczegoly = ([['błędy', w.bledow], ['niezgodne kwoty', w.niezgodnych_kwot], ['do sprawdzenia', w.do_sprawdzenia], ['wiersze pliku do sprawdzenia', w.wierszy_do_sprawdzenia], ['informacje', w.informacji]] as const)
    .flatMap(([co, ile]) => (ile > 0 ? [`${co}: ${ile}`] : []))
    .join(', ');
  if (szczegoly) zdania.push(`${szczegoly[0]!.toUpperCase()}${szczegoly.slice(1)}.`);
  // Spółkę i działalność sprawdza inna reguła i inaczej liczy faktury miesiąca, więc `doszlo` też nic by nie znaczyło.
  const innaRegula = (d.rodzaj === 'spolka') !== (w.tryb === 'ocena');
  if (innaRegula) zdania.push('Od tej kontroli zmienił się rodzaj klienta, wgraj plik jeszcze raz.');
  else if (doszlo === null) zdania.push('Nie udało się sprawdzić, czy po kontroli doszły faktury.');
  else if (doszlo > 0) zdania.push(`Po kontroli ${plural(doszlo, ['doszła', 'doszły', 'doszło'])} ${countLabel(doszlo, FAKTURY)}, wgraj plik jeszcze raz.`);
  else if (doszlo < 0) zdania.push('Po kontroli zmieniła się lista faktur tego miesiąca, wgraj plik jeszcze raz.');
  // Każda faktura musi być zgodna albo, w ocenie spółki, mieć samą informację. Zerowe liczby różnic to za mało.
  const bezRoznic = w.faktur > 0 && w.zgodnych + (w.tryb === 'ocena' ? w.informacji : 0) === w.faktur && w.wierszy_do_sprawdzenia === 0;
  return [bezRoznic && doszlo === 0 && !innaRegula ? 'ok' : 'uwaga', zdania.join(' ')];
}

function wyliczenie(d: DaneKlienta): Ocena {
  if (!d.wyliczenie.ok) return ['brak', d.wyliczenie.komunikat];
  if (d.wyliczenie.dane === null) return ['brak', 'Składek właściciela nie liczymy dla spółki.'];
  const skladki = skladkiMiesiaca(d);
  const policzone = skladki.filter((p) => p.stan === 'kwota').length;
  const zBiura = skladkiZBiurem(d).filter((s) => s.biuro !== null).length;
  const ile = `Policzone składki: ${policzone} z ${skladki.length}${zBiura > 0 ? `, w tym ${zBiura} z programu biura` : ''}.`;
  if (policzone === skladki.length) return ['ok', ile];
  return [policzone > 0 ? 'uwaga' : 'brak', `${ile} ${powodyBrakow(skladki).join(' ')}`];
}

function zatwierdzenie(d: DaneKlienta): Ocena {
  if (!d.zapis.ok) return ['brak', d.zapis.komunikat];
  const kiedy = d.zapis.dane?.zatwierdzono_o;
  if (!kiedy) return ['uwaga', 'Miesiąc nie jest jeszcze zatwierdzony.'];
  if (!d.zatwierdzone.ok) return ['brak', d.zatwierdzone.komunikat];
  const powod = powodPonowienia(d);
  return [powod === null ? 'ok' : 'uwaga', `Miesiąc zatwierdzony ${formatTimestampDatePl(kiedy)}.${powod === null ? '' : ` ${powod}`}`];
}
