import { beforeEach, describe, expect, it, vi } from 'vitest';

import { czytajPytanieOKorekte, miesiacZapisu } from '@/lib/ksiegowosc/pytanie-korekty';

/** Z-076: które pytanie z odczytu roku trafia na stronę korekty. Sam odczyt: `korekta-przyczyna-miesiac`. */

const m = vi.hoisted(() => ({ rok: vi.fn() }));
vi.mock('@/lib/ksiegowosc/ewidencja-dane', () => ({ czytajFakturyRoku: m.rok }));

const CLIENT = {} as never;
const pytanie = (rodzaj: string, dotyczyId: string, z: object = {}) => ({ rodzaj, dotyczy: 'faktura', dotyczyId, faktura: { numer: dotyczyId, dataWystawienia: '2028-02-10', dataSprzedazy: null }, miesiace: ['2027-01', '2028-02'], ...z });
const strona = (id: string, dataWystawienia = '2028-02-10') => czytajPytanieOKorekte(CLIENT, 'firma-1', { id, dataWystawienia });

describe('pytanie na stronie korekty', () => {
  beforeEach(() => void m.rok.mockReset().mockResolvedValue({ ok: true, pytania: [pytanie('okres_uslugi', 'kor-1'), pytanie('korekta', 'kor-2'), pytanie('korekta', 'kor-1')] }));

  it('bierze pytanie o tę korektę, a nie o inną ani o okres tego samego dokumentu', async () => {
    expect(await strona('kor-1')).toEqual(pytanie('korekta', 'kor-1'));
    expect(await strona('kor-2')).toEqual(pytanie('korekta', 'kor-2'));
    expect(await strona('kor-3')).toBeNull();
  });

  it('czyta rok wystawienia korekty: jej pytanie stoi zawsze także w miesiącu wystawienia, choć sprzedaż jest z innego roku', async () => {
    const p = await strona('kor-1');
    expect(m.rok).toHaveBeenCalledExactlyOnceWith(CLIENT, 'firma-1', 2028, { kurs: expect.any(Function) });
    expect(p && 'miesiace' in p && miesiacZapisu(p)).toBe('2028-02');
  });

  it('data bez roku i korekta sprzed modułu: bez odczytu i bez pytania', async () => {
    for (const data of ['', 'brak', '2025-12-31']) expect(await strona('kor-1', data), data).toBeNull();
    expect(m.rok).not.toHaveBeenCalled();
  });

  it('nieudany odczyt: zdanie z rokiem, bez powodu z odczytu', async () => {
    m.rok.mockResolvedValue({ ok: false, komunikat: 'Nie możemy ustalić okresu korekty KOR/9' });
    expect(await strona('kor-1')).toEqual({ komunikat: 'Powód widać w Księgowości, w roku 2028.' });
  });
});
