import { existsSync, readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Z-004: nazwa i logo biura klienta. Atrapą jest tylko odpowiedź bazy
 * i magazynu plików; kto co widzi, sprawdza na prawdziwej bazie
 * `tests/rls-biuro.test.ts`.
 */

const mocks = vi.hoisted(() => ({ flaga: vi.fn(), wyslij: vi.fn() }));

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({ select: () => ({ eq: (_kolumna: string, flaga: string) => ({ maybeSingle: () => mocks.flaga(flaga) }) }) }),
  }),
}));
vi.mock('@/lib/storage/r2-client', () => ({
  getR2Client: () => ({ send: mocks.wyslij }),
  getR2Config: () => ({ bucketName: 'testowy' }),
}));

import { czytajBiuroKlienta } from '@/lib/biuro/biuro-klienta';
import { LOGO_OBJECT_MAX_BYTES } from '@/lib/storage/logo';
import { czytajLogoBiura, czyKluczLogoBiura } from '@/lib/storage/logo-biura';

const FIRMA = '00246246-0000-4000-8000-000000000001';
const BIURO = '00246246-0000-4000-8000-00000000000a';
const INNE_BIURO = '00246246-0000-4000-8000-00000000000b';
const PLIK = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f.png';
const LOGO = `biura/${BIURO}/logo/${PLIK}`;
const WIERSZ = { biuro_id: BIURO, nazwa: 'Biuro testowe', logo_storage_key: LOGO as string | null };

const OBCE_KLUCZE: [string, string][] = [
  ['katalog innego biura', `biura/${INNE_BIURO}/logo/${PLIK}`],
  ['katalog firmy', `tenants/${FIRMA}/logo/${PLIK}`],
  ['wyjście z katalogu', `biura/${BIURO}/logo/../../${INNE_BIURO}/logo/${PLIK}`],
  ['podkatalog', `biura/${BIURO}/logo/x/${PLIK}`],
  ['inny plik tego biura', `biura/${BIURO}/umowa/${PLIK}`],
  ['inne rozszerzenie', `biura/${BIURO}/logo/${PLIK.replace('.png', '.svg')}`],
  ['znak nowej linii na końcu', `${LOGO}\n`],
];

const rpc = vi.fn();
const db = { rpc };
let ostrzezenie: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  for (const m of [rpc, mocks.flaga, mocks.wyslij]) m.mockReset();
  mocks.flaga.mockResolvedValue({ data: { enabled: true }, error: null });
  rpc.mockResolvedValue({ data: [WIERSZ], error: null });
  ostrzezenie = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => ostrzezenie.mockRestore());

describe('czytajBiuroKlienta', () => {
  it('firma w biurze i włączona flaga: nazwa i klucz logo, pytanie o tę jedną firmę', async () => {
    await expect(czytajBiuroKlienta(db, FIRMA)).resolves.toEqual({ biuroId: BIURO, nazwa: 'Biuro testowe', logoKlucz: LOGO });
    expect(mocks.flaga).toHaveBeenCalledWith('biuroEnabled');
    expect(rpc.mock.calls).toEqual([['biuro_klienta', { p_tenant: FIRMA }]]);
  });

  it('biuro bez logo: nazwa i null', async () => {
    rpc.mockResolvedValue({ data: [{ ...WIERSZ, logo_storage_key: null }], error: null });
    await expect(czytajBiuroKlienta(db, FIRMA)).resolves.toEqual({ biuroId: BIURO, nazwa: 'Biuro testowe', logoKlucz: null });
    expect(ostrzezenie).not.toHaveBeenCalled();
  });

  it('firma bez biura: null', async () => {
    rpc.mockResolvedValue({ data: [], error: null });
    await expect(czytajBiuroKlienta(db, FIRMA)).resolves.toBeNull();
  });

  it.each([
    ['wyłączona', { enabled: false }],
    ['bez wiersza', null],
  ])('flaga %s: null bez pytania o biuro', async (_opis, data) => {
    mocks.flaga.mockResolvedValue({ data, error: null });
    await expect(czytajBiuroKlienta(db, FIRMA)).resolves.toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('błąd odczytu bazy jest zgłoszony', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'baza nie odpowiada' } });
    await expect(czytajBiuroKlienta(db, FIRMA)).rejects.toThrow('Nie udało się odczytać biura firmy');
  });

  it('błąd odczytu flagi jest zgłoszony', async () => {
    mocks.flaga.mockResolvedValue({ data: null, error: { message: 'baza nie odpowiada' } });
    await expect(czytajBiuroKlienta(db, FIRMA)).rejects.toThrow('wyłącznika');
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([
    ['null zamiast listy', null],
    ['dwa wiersze', [WIERSZ, WIERSZ]],
    ['wiersz bez nazwy', [{ ...WIERSZ, nazwa: null }]],
    ['wiersz bez biura', [{ ...WIERSZ, biuro_id: undefined }]],
  ])('odpowiedź bazy w złym kształcie to błąd: %s', async (_opis, data) => {
    rpc.mockResolvedValue({ data, error: null });
    await expect(czytajBiuroKlienta(db, FIRMA)).rejects.toThrow('Nie udało się odczytać biura firmy');
  });

  it.each(OBCE_KLUCZE)('klucz logo spoza katalogu biura (%s) nie wychodzi dalej, nazwa zostaje', async (_opis, klucz) => {
    rpc.mockResolvedValue({ data: [{ ...WIERSZ, logo_storage_key: klucz }], error: null });
    await expect(czytajBiuroKlienta(db, FIRMA)).resolves.toEqual({ biuroId: BIURO, nazwa: 'Biuro testowe', logoKlucz: null });
    expect(ostrzezenie).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(ostrzezenie.mock.calls)).not.toContain(JSON.stringify(klucz).slice(1, -1));
  });
});

describe('czytajLogoBiura', () => {
  const plik = (bajty: Buffer, dlugosc = bajty.length) => ({
    ContentLength: dlugosc,
    Body: { transformToByteArray: async () => new Uint8Array(bajty) },
  });

  it('oddaje plik spod klucza tego biura', async () => {
    mocks.wyslij.mockResolvedValue(plik(Buffer.from('PNG-logo')));
    await expect(czytajLogoBiura(LOGO, BIURO)).resolves.toEqual(Buffer.from('PNG-logo'));
    expect(mocks.wyslij.mock.calls.map(([polecenie]) => polecenie.input)).toEqual([{ Bucket: 'testowy', Key: LOGO }]);
  });

  it('brak logo daje null bez zapytania do magazynu', async () => {
    await expect(czytajLogoBiura(null, BIURO)).resolves.toBeNull();
    expect(mocks.wyslij).not.toHaveBeenCalled();
  });

  it.each(OBCE_KLUCZE)('odrzuca klucz bez zapytania do magazynu: %s', async (_opis, klucz) => {
    expect(czyKluczLogoBiura(klucz, BIURO)).toBe(false);
    await expect(czytajLogoBiura(klucz, BIURO)).rejects.toThrow('Storage key is not a logo of this office');
    expect(mocks.wyslij).not.toHaveBeenCalled();
  });

  it('zły identyfikator biura odrzuca każdy klucz', () => {
    expect(czyKluczLogoBiura(`biura/../logo/${PLIK}`, '..')).toBe(false);
    expect(czyKluczLogoBiura(LOGO, BIURO)).toBe(true);
  });

  it('brak pliku w magazynie to null, a awaria magazynu to błąd', async () => {
    mocks.wyslij.mockRejectedValueOnce(Object.assign(new Error('brak'), { name: 'NoSuchKey' }));
    await expect(czytajLogoBiura(LOGO, BIURO)).resolves.toBeNull();
    mocks.wyslij.mockRejectedValueOnce(new Error('magazyn nie odpowiada'));
    await expect(czytajLogoBiura(LOGO, BIURO)).rejects.toThrow('magazyn nie odpowiada');
  });

  it('za duży plik to błąd, także gdy magazyn nie podał rozmiaru', async () => {
    mocks.wyslij.mockResolvedValueOnce(plik(Buffer.from('x'), LOGO_OBJECT_MAX_BYTES + 1));
    await expect(czytajLogoBiura(LOGO, BIURO)).rejects.toThrow('larger than allowed');
    mocks.wyslij.mockResolvedValueOnce(plik(Buffer.alloc(LOGO_OBJECT_MAX_BYTES + 1), 0));
    await expect(czytajLogoBiura(LOGO, BIURO)).rejects.toThrow('larger than allowed');
  });
});

describe('00246: treść migracji', () => {
  const PLIK_SQL = 'supabase/migrations/00246_biuro_klienta.sql';
  const kod = existsSync(PLIK_SQL) ? readFileSync(PLIK_SQL, 'utf8').replace(/--.*$/gm, '') : '';

  it('funkcja filtruje po firmie z argumentu i wymaga członkostwa albo roli serwisowej', () => {
    expect(kod).toMatch(/SECURITY DEFINER\s+SET search_path = ''/);
    expect(kod).toMatch(
      /WHERE k\.tenant_id = p_tenant\s+AND \(public\.is_member_of\(p_tenant\) OR auth\.role\(\) = 'service_role'\)/,
    );
  });

  it('wołają ją tylko zalogowani i zadania w tle', () => {
    expect(kod).toContain('REVOKE ALL ON FUNCTION public.biuro_klienta(UUID) FROM PUBLIC, anon, authenticated, service_role;');
    expect(kod.match(/GRANT [^;]*;/g)).toEqual([
      'GRANT EXECUTE ON FUNCTION public.biuro_klienta(UUID) TO authenticated, service_role;',
    ]);
  });
});
