import { describe, expect, it } from 'vitest';

import type { PytanieTelefonu } from '@/lib/api/mobile/kontrakt-ksiegi';
import { gotowaOdpowiedz, polaWidoczne, wartosciStartowe, zadanieOdpowiedzi } from '../../mobile/src/lib/pytania-ksiegi';

/** Z-074: aplikacja rysuje pola z opisu serwera, więc nowe pytanie z tych samych rodzajów pól nie wymaga jej zmiany. */
const okres: PytanieTelefonu = {
  rodzaj: 'okres_uslugi', dotyczy: 'faktura', dotyczyId: 'f1', tytul: 'Faktura FV/1', tresc: 'Za jaki okres?', odpowiedz: null, odpowiedzTekst: null,
  pola: [
    { klucz: 'okres', rodzaj: 'wybor', etykieta: 'Okres', opcje: [{ wartosc: 'inny', nazwa: 'Za inny okres' }, { wartosc: 'nie', nazwa: 'To nie jest usługa za okres' }] },
    { klucz: 'od', kluczDo: 'do', rodzaj: 'okres', etykieta: 'Okres usługi', gdy: { klucz: 'okres', wartosc: 'inny' } },
  ],
};
const przyszle: PytanieTelefonu = {
  ...okres, rodzaj: 'przyszle_pytanie', dotyczy: 'miesiac', dotyczyId: '2027-02',
  pola: [{ klucz: 'dzien', rodzaj: 'dzien', etykieta: 'Dzień' }, { klucz: 'kwota', rodzaj: 'kwota', etykieta: 'Kwota' }, { klucz: 'numer', rodzaj: 'tekst', etykieta: 'Numer kasy', maks: 20 }],
};

describe('pola pytania w aplikacji', () => {
  it('pole zależne widać i wysyła się tylko przy właściwym wyborze', () => {
    const start = wartosciStartowe(okres, '2027-02');
    expect(start).toEqual({ okres: '', od: '2027-02-01', do: '2027-02-28' });
    expect([polaWidoczne(okres, start).map((p) => p.klucz), gotowaOdpowiedz(okres, start)]).toEqual([['okres'], false]);
    const nie = { ...start, okres: 'nie' };
    expect([gotowaOdpowiedz(okres, nie), zadanieOdpowiedzi(okres, '2027-02', nie)]).toEqual([true, { miesiac: '2027-02', rodzaj: 'okres_uslugi', dotyczy: 'faktura', dotyczyId: 'f1', odpowiedz: { okres: 'nie' } }]);
    const inny = { ...start, okres: 'inny' };
    expect(polaWidoczne(okres, inny).map((p) => p.klucz)).toEqual(['okres', 'od']);
    expect(zadanieOdpowiedzi(okres, '2027-02', inny).odpowiedz).toEqual({ okres: 'inny', od: '2027-02-01', do: '2027-02-28' });
  });

  it('okres z pliku KSeF jest punktem startu, żeby zapis bez zmiany dni nie podał innego', () => {
    const zPliku = { ...okres, pola: okres.pola.map((p) => (p.rodzaj === 'okres' ? { ...p, domyslnie: { od: '2027-01-01', do: '2027-03-31' } } : p)) };
    expect(wartosciStartowe(zPliku, '2027-02')).toEqual({ okres: '', od: '2027-01-01', do: '2027-03-31' });
  });

  it('zmiana odpowiedzi zaczyna od zapisanej', () => {
    const odpowiedz = { okres: 'inny', od: '2027-01-01', do: '2027-03-31' };
    expect(wartosciStartowe({ ...okres, odpowiedz }, '2027-03')).toEqual(odpowiedz);
  });

  it('dzień, kwota i krótki tekst: pytanie, którego ta wersja nie zna z nazwy, też daje odpowiedź', () => {
    const start = wartosciStartowe(przyszle, '2027-02');
    expect([start, gotowaOdpowiedz(przyszle, start)]).toEqual([{ dzien: '2027-02-01', kwota: '', numer: '' }, false]);
    expect(zadanieOdpowiedzi(przyszle, '2027-02', { ...start, kwota: ' 12,50 ', numer: 'EAZ 1' })).toMatchObject({ rodzaj: 'przyszle_pytanie', dotyczy: 'miesiac', odpowiedz: { dzien: '2027-02-01', kwota: '12,50', numer: 'EAZ 1' } });
  });
});
