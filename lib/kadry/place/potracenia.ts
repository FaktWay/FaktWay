import type { ParametryPlac } from './parametry';
import { procentWDol, sufit } from './arytmetyka';
import type { Potracenie, PotraceniePotracone, RodzajPotracenia } from './typy';

/**
 * Potrącenia z wynagrodzenia (K10, Kodeks pracy art. 87, 871, 91 i 108; z
 * pamięci, do potwierdzenia przez księgową kadrową, sekcja potrąceń w rejestrze
 * ma `sprawdzila: null` do czasu podpisu).
 *
 * Kolejność: alimenty, potrącenia egzekucyjne, zaliczki pieniężne, kary
 * porządkowe. Limit łączny: przy alimentach jeden limit, bez alimentów drugi
 * (oba z rejestru, liczone od netto po składkach i zaliczce). Poza alimentami
 * po potrąceniach zostaje kwota wolna (proporcjonalna do etatu, zaokrąglona
 * w górę). Kary mają własny limit sumaryczny (1/3 netto); pytanie do księgowej: czy dodać limit kar do jednodniowego wynagrodzenia i ograniczenie miesięczne (art. 108 KP), kodu na to nie ma. Limity zaokrąglane w dół.
 * Część, której nie wolno potrącić, nie znika: wraca w `niepotraconoGr`, żeby
 * klient widział, ile zostało do rozliczenia.
 */
const KOLEJNOSC: readonly RodzajPotracenia[] = ['alimenty', 'egzekucja', 'zaliczka_pieniezna', 'kara_porzadkowa'];

export function zastosujPotracenia(
  nettoGr: number,
  potracenia: readonly Potracenie[],
  parametry: ParametryPlac,
  etat: { licznik: number; mianownik: number },
): { pozycje: PotraceniePotracone[]; razemGr: number } {
  if (potracenia.length === 0) return { pozycje: [], razemGr: 0 };
  const l = parametry.potracenia.liczby;
  const wart = (n: number | null): number => {
    if (n === null) throw new Error('Brak parametru potrąceń mimo kontroli rejestru');
    return n;
  };
  const maAlimenty = potracenia.some((p) => p.rodzaj === 'alimenty');
  const limitRazem = procentWDol(nettoGr, wart(maAlimenty ? l.limitAlimenty.wartosc : l.limitInne.wartosc));
  // Art. 87 §3: należności inne niż alimenty łącznie nie więcej niż połowa netto,
  // a razem z alimentami najwyżej limit łączny (3/5). Limit „inne” obowiązuje
  // także przy alimentach.
  const limitInne = procentWDol(nettoGr, wart(l.limitInne.wartosc));
  const limitKar = procentWDol(nettoGr, wart(l.limitKary.wartosc));
  const wolna = sufit(wart(l.kwotaWolna.wartosc) * etat.licznik, etat.mianownik);

  const posortowane = [...potracenia].sort((a, b) => KOLEJNOSC.indexOf(a.rodzaj) - KOLEJNOSC.indexOf(b.rodzaj));
  let razem = 0;
  let kary = 0;
  let inne = 0;
  const pozycje: PotraceniePotracone[] = [];
  for (const p of posortowane) {
    let miejsce = Math.max(0, limitRazem - razem);
    if (p.rodzaj !== 'alimenty') {
      miejsce = Math.min(miejsce, Math.max(0, limitInne - inne), Math.max(0, nettoGr - razem - wolna));
    }
    if (p.rodzaj === 'kara_porzadkowa') miejsce = Math.min(miejsce, Math.max(0, limitKar - kary));
    const potraconoGr = Math.min(p.kwotaGr, miejsce);
    razem += potraconoGr;
    if (p.rodzaj !== 'alimenty') inne += potraconoGr;
    if (p.rodzaj === 'kara_porzadkowa') kary += potraconoGr;
    pozycje.push({ rodzaj: p.rodzaj, zadanoGr: p.kwotaGr, potraconoGr, niepotraconoGr: p.kwotaGr - potraconoGr });
  }
  return { pozycje, razemGr: razem };
}
