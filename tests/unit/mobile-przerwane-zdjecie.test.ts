/**
 * Zdjęcie kosztu zrobione, gdy Android zamknął aplikację w tle (zadanie Z-061,
 * usterka AN7 z docs/mobile/OBCHOD-ANDROID-2026-12-22.md, obszar R1).
 *
 * Czerwone przed zmianą: nie było `mobile/src/lib/wydatek/przerwane-zdjecie.ts`,
 * a `koszty/dodaj.tsx` nigdy nie pytał systemu o taki wynik, więc zdjęcie ginęło.
 *
 * Telefon udaje tu `telefon()`: pęk kluczy przeżywa „start od nowa”, a wynik
 * czekający w systemie znika po pierwszym odczycie, jak w `ImagePickerModule.kt`
 * (`pendingMediaPickingResult = null`).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  rozstrzygnij,
  utworzZdjeciaSystemu,
  WAZNOSC_ZAPISU_MS,
  ZAPIS_PRZERWANEGO,
  type WynikSystemu,
  type ZapisZdjecia,
} from '../../mobile/src/lib/wydatek/przerwane-zdjecie';
import { wyczyscMagazyny } from '../../mobile/src/stan/czyszczenie';

const TERAZ = Date.UTC(2026, 11, 24, 10, 0, 0);
const KTO = { konto: 'konto-1', firma: 'firma-1' };
const ZAPIS: ZapisZdjecia = { ...KTO, czas: TERAZ - 60_000, klucz: 'klucz-1' };
const ZE_ZDJECIEM: WynikSystemu = { canceled: false, assets: [{ uri: 'file:///cache/paragon.jpg', fileName: 'paragon.jpg', mimeType: 'image/jpeg' }] };
const PLIK = { uri: 'file:///cache/paragon.jpg', nazwa: 'paragon.jpg', typ: 'image/jpeg' };

describe('rozstrzygnij: co zrobić z wynikiem, który czekał w systemie', () => {
  it('zdjęcie i zapis tego samego konta i firmy: zdjęcie do dodania z kluczem i firmą z zapisu', () => {
    expect(rozstrzygnij(ZAPIS, ZE_ZDJECIEM, KTO, TERAZ)).toEqual({ rodzaj: 'dodaj', plik: PLIK, klucz: 'klucz-1', firma: 'firma-1' });
  });

  it('zdjęcie bez nazwy i typu od systemu dostaje takie jak przy zwykłym powrocie z aparatu', () => {
    const wynik: WynikSystemu = { canceled: false, assets: [{ uri: 'file:///a', fileName: null }] };
    expect(rozstrzygnij(ZAPIS, wynik, KTO, TERAZ)).toMatchObject({ plik: { uri: 'file:///a', nazwa: 'zdjecie.jpg', typ: 'image/jpeg' } });
  });

  it('inna firma: nic do dodania, tylko firma, w której zdjęcie zrobiono', () => {
    expect(rozstrzygnij(ZAPIS, ZE_ZDJECIEM, { ...KTO, firma: 'firma-2' }, TERAZ)).toEqual({ rodzaj: 'inna-firma', firma: 'firma-1' });
  });

  it.each<[string, ZapisZdjecia | null, WynikSystemu | null, typeof KTO]>([
    ['inne konto', ZAPIS, ZE_ZDJECIEM, { ...KTO, konto: 'konto-2' }],
    ['inne konto i inna firma', ZAPIS, ZE_ZDJECIEM, { konto: 'konto-2', firma: 'firma-2' }],
    ['zapis starszy niż 24 godziny', { ...ZAPIS, czas: TERAZ - WAZNOSC_ZAPISU_MS - 1 }, ZE_ZDJECIEM, KTO],
    ['zapis z przyszłości (przestawiony zegar)', { ...ZAPIS, czas: TERAZ + WAZNOSC_ZAPISU_MS + 1 }, ZE_ZDJECIEM, KTO],
    ['brak zapisu', null, ZE_ZDJECIEM, KTO],
    ['anulowanie', ZAPIS, { canceled: true, assets: null }, KTO],
    ['anulowanie w innej firmie', ZAPIS, { canceled: true, assets: null }, { ...KTO, firma: 'firma-2' }],
    ['błąd', ZAPIS, { code: 'ERR', message: 'x' }, KTO],
    ['brak wyniku', ZAPIS, null, KTO],
    ['brak wyniku w innej firmie', ZAPIS, null, { ...KTO, firma: 'firma-2' }],
  ])('%s: cisza', (_nazwa, zapis, wynik, kto) => {
    expect(rozstrzygnij(zapis, wynik, kto, TERAZ)).toEqual({ rodzaj: 'nic' });
  });

  it('zapis ważny jest równo 24 godziny', () => {
    expect(WAZNOSC_ZAPISU_MS).toBe(24 * 60 * 60 * 1000);
    expect(rozstrzygnij({ ...ZAPIS, czas: TERAZ - WAZNOSC_ZAPISU_MS }, ZE_ZDJECIEM, KTO, TERAZ).rodzaj).toBe('dodaj');
  });
});

/** Telefon: `start()` to nowe uruchomienie aplikacji, dysk i system zostają. */
function telefon({ android = true }: { android?: boolean } = {}) {
  const dysk = new Map<string, string>();
  const system = { czeka: null as WynikSystemu | null };
  const zegar = { teraz: TERAZ };
  let numer = 0;
  const pek = {
    wczytaj: vi.fn(async (k: string) => dysk.get(k) ?? null),
    zapisz: vi.fn(async (k: string, w: string) => void dysk.set(k, w)),
    usun: vi.fn(async (k: string) => void dysk.delete(k)),
  };
  const oczekujacy = vi.fn(async () => {
    const w = system.czeka;
    system.czeka = null;
    return w;
  });
  const start = () => utworzZdjeciaSystemu({ android, pek, oczekujacy, teraz: () => zegar.teraz, klucz: () => `klucz-${++numer}` });
  /** Klient jest w aparacie, a system zamyka aplikację: obietnica nigdy nie wraca, wynik zostaje w systemie. */
  const zamknietaWAparacie = async (wynik: WynikSystemu | null, kto: typeof KTO | null = KTO) => {
    let otwarty = () => {};
    const wAparacie = new Promise<void>((ok) => (otwarty = ok));
    void start().otworz(kto, () => {
      otwarty();
      return new Promise<WynikSystemu>(() => {});
    });
    await wAparacie;
    system.czeka = wynik;
  };
  return { dysk, system, zegar, pek, oczekujacy, start, zamknietaWAparacie };
}

describe('zdjęcie po zamknięciu aplikacji przez system', () => {
  it('po ponownym starcie wraca raz, z kluczem zapisanym przed otwarciem aparatu', async () => {
    const t = telefon();
    await t.zamknietaWAparacie(ZE_ZDJECIEM);
    const zapisane = JSON.parse(t.dysk.get(ZAPIS_PRZERWANEGO)!) as ZapisZdjecia;
    expect(zapisane).toEqual({ ...KTO, czas: TERAZ, klucz: 'klucz-1' });

    const po = t.start();
    expect(await po.odbierz(KTO)).toMatchObject({ rodzaj: 'dodaj', klucz: 'klucz-1' });
    expect(po.wez()).toEqual({ plik: PLIK, klucz: 'klucz-1', firma: 'firma-1' });
    expect(t.dysk.size).toBe(0);
  });

  it('ponowne otwarcie ekranu, powrót do aplikacji i kolejny start nie dają drugiego zdjęcia', async () => {
    const t = telefon();
    await t.zamknietaWAparacie(ZE_ZDJECIEM);
    const po = t.start();
    await po.odbierz(KTO);
    expect(po.wez()).not.toBeNull();

    expect(po.wez()).toBeNull();
    expect(await po.odbierz(KTO)).toEqual({ rodzaj: 'nic' });
    expect(po.wez()).toBeNull();
    const jeszczeRaz = t.start();
    expect(await jeszczeRaz.odbierz(KTO)).toEqual({ rodzaj: 'nic' });
    expect(jeszczeRaz.wez()).toBeNull();
  });

  it('dwa pytania naraz (start i powrót na wierzch) dają jedno zdjęcie', async () => {
    const t = telefon();
    await t.zamknietaWAparacie(ZE_ZDJECIEM);
    const po = t.start();
    const wyniki = await Promise.all([po.odbierz(KTO), po.odbierz(KTO)]);
    expect(wyniki.map((w) => w.rodzaj).sort()).toEqual(['dodaj', 'nic']);
    expect(po.wez()).not.toBeNull();
    expect(po.wez()).toBeNull();
  });

  it('gdy pęk kluczy nie usunie zapisu, drugi start dalej nie ma czego wysłać, a klucz jest ten sam', async () => {
    const t = telefon();
    await t.zamknietaWAparacie(ZE_ZDJECIEM);
    t.pek.usun.mockRejectedValue(new Error('pęk kluczy'));
    expect(await t.start().odbierz(KTO)).toMatchObject({ rodzaj: 'dodaj', klucz: 'klucz-1' });
    expect(await t.start().odbierz(KTO)).toEqual({ rodzaj: 'nic' });
    // Nawet gdyby system oddał to samo zdjęcie drugi raz, serwer rozpozna je po kluczu.
    t.system.czeka = ZE_ZDJECIEM;
    expect(await t.start().odbierz(KTO)).toMatchObject({ rodzaj: 'dodaj', klucz: 'klucz-1' });
  });

  it('inna firma: nic do wzięcia, zapis znika, a powrót do pierwszej firmy też nic nie wysyła', async () => {
    const t = telefon();
    await t.zamknietaWAparacie(ZE_ZDJECIEM);
    const po = t.start();
    expect(await po.odbierz({ ...KTO, firma: 'firma-2' })).toEqual({ rodzaj: 'inna-firma', firma: 'firma-1' });
    expect(po.wez()).toBeNull();
    expect(t.dysk.size).toBe(0);
    expect(await po.odbierz(KTO)).toEqual({ rodzaj: 'nic' });
  });

  it('inne konto: cisza, zapis znika', async () => {
    const t = telefon();
    await t.zamknietaWAparacie(ZE_ZDJECIEM);
    const po = t.start();
    expect(await po.odbierz({ ...KTO, konto: 'konto-2' })).toEqual({ rodzaj: 'nic' });
    expect(po.wez()).toBeNull();
    expect(t.dysk.size).toBe(0);
  });

  /**
   * Zapis zniknął, ale zdjęcie dalej czeka w systemie. Gdy następny klient
   * otworzy aparat, powrót na wierzch pyta system, zanim aparat odda swoje
   * zdjęcie: stare nie może wejść pod nowy zapis (inne konto, firma i klucz).
   */
  it.each<[string, (po: ReturnType<ReturnType<typeof telefon>['start']>) => Promise<unknown> | void]>([
    ['po wylogowaniu', () => wyczyscMagazyny()],
    ['po odrzuceniu na innym koncie', (po) => po.odbierz({ konto: 'konto-2', firma: 'firma-2' })],
    ['po otwarciu galerii bez firmy', (po) => po.otworz(null, async () => ({ canceled: true, assets: null }))],
    ['gdy nikt go wcześniej nie odebrał', () => {}],
  ])('stare zdjęcie nie wraca przy następnym otwarciu aparatu: %s', async (_nazwa, wczesniej) => {
    const t = telefon();
    await t.zamknietaWAparacie(ZE_ZDJECIEM);
    const po = t.start();
    await wczesniej(po);
    const drugi = { konto: 'konto-2', firma: 'firma-2' };
    const swoje: WynikSystemu = { canceled: false, assets: [{ uri: 'file:///cache/drugie.jpg' }] };
    const powrot = await po.otworz(drugi, async () => {
      expect(await po.odbierz(drugi)).toEqual({ rodzaj: 'nic' });
      return swoje;
    });
    expect(powrot.wynik).toBe(swoje);
    expect(po.wez()).toBeNull();
  });

  it('otwarcie aparatu w trakcie odbierania nie traci nowego zapisu i nie miesza zdjęć', async () => {
    const t = telefon();
    await t.zamknietaWAparacie(null);
    const po = t.start();
    let oddaj: ((w: WynikSystemu) => void) | undefined;
    t.oczekujacy.mockImplementationOnce(() => new Promise((ok) => (oddaj = ok)));
    const odbieranie = po.odbierz(KTO);
    await vi.waitFor(() => expect(oddaj).toBeDefined());
    await po.otworz(KTO, async () => {
      oddaj!(ZE_ZDJECIEM);
      expect(await odbieranie).toEqual({ rodzaj: 'nic' });
      expect(t.dysk.size).toBe(1);
      return { canceled: true, assets: null };
    });
    expect(po.wez()).toBeNull();
  });

  it('zapis po 24 godzinach znika przy starcie', async () => {
    const t = telefon();
    await t.zamknietaWAparacie(ZE_ZDJECIEM);
    t.zegar.teraz += WAZNOSC_ZAPISU_MS + 1;
    expect(await t.start().odbierz(KTO)).toEqual({ rodzaj: 'nic' });
    expect(t.dysk.size).toBe(0);
  });

  it('system jeszcze nie ma wyniku: zapis czeka, następne pytanie oddaje zdjęcie', async () => {
    const t = telefon();
    await t.zamknietaWAparacie(null);
    const po = t.start();
    expect(await po.odbierz(KTO)).toEqual({ rodzaj: 'nic' });
    expect(t.dysk.size).toBe(1);
    t.system.czeka = ZE_ZDJECIEM;
    expect((await po.odbierz(KTO)).rodzaj).toBe('dodaj');
  });

  it('błąd odczytu wyniku i uszkodzony zapis są ciche i sprzątają po sobie', async () => {
    const t = telefon();
    await t.zamknietaWAparacie(null);
    t.oczekujacy.mockRejectedValueOnce(new Error('plik zniknął'));
    expect(await t.start().odbierz(KTO)).toEqual({ rodzaj: 'nic' });
    expect(t.dysk.size).toBe(0);

    for (const zly of ['{', 'null', '{"konto":"konto-1"}', JSON.stringify({ ...ZAPIS, czas: 'wczoraj' })]) {
      t.dysk.set(ZAPIS_PRZERWANEGO, zly);
      t.system.czeka = ZE_ZDJECIEM;
      expect(await t.start().odbierz(KTO)).toEqual({ rodzaj: 'nic' });
      expect(t.dysk.size).toBe(0);
    }
  });
});

describe('zapis znika', () => {
  it('po zwykłym powrocie z aparatu: ze zdjęciem, po anulowaniu i po błędzie', async () => {
    const t = telefon();
    const z = t.start();
    const zDyskiem = (wynik: () => Promise<WynikSystemu>) => async () => {
      // Zapis jest na dysku, zanim otworzy się aparat.
      expect(t.dysk.size).toBe(1);
      return wynik();
    };
    expect(await z.otworz(KTO, zDyskiem(async () => ZE_ZDJECIEM))).toEqual({ wynik: ZE_ZDJECIEM, klucz: 'klucz-1' });
    expect(t.dysk.size).toBe(0);
    expect(await z.otworz(KTO, zDyskiem(async () => ({ canceled: true, assets: null })))).toEqual({ wynik: { canceled: true, assets: null }, klucz: 'klucz-2' });
    expect(t.dysk.size).toBe(0);
    await expect(z.otworz(KTO, zDyskiem(async () => Promise.reject(new Error('brak aparatu'))))).rejects.toThrow('brak aparatu');
    expect(t.dysk.size).toBe(0);
    // Zwykły powrót nie zostawia nic do odebrania.
    expect(await t.start().odbierz(KTO)).toEqual({ rodzaj: 'nic' });
  });

  it('po wylogowaniu, razem ze zdjęciem odebranym, ale jeszcze niewziętym', async () => {
    const t = telefon();
    await t.zamknietaWAparacie(ZE_ZDJECIEM);
    wyczyscMagazyny();
    await vi.waitFor(() => expect(t.dysk.size).toBe(0));
    expect(await t.start().odbierz(KTO)).toEqual({ rodzaj: 'nic' });

    const drugi = telefon();
    await drugi.zamknietaWAparacie(ZE_ZDJECIEM);
    const po = drugi.start();
    expect((await po.odbierz(KTO)).rodzaj).toBe('dodaj');
    wyczyscMagazyny();
    expect(po.wez()).toBeNull();
  });

  it('wylogowanie w trakcie odbierania: zdjęcie nie czeka na następne konto', async () => {
    const t = telefon();
    await t.zamknietaWAparacie(ZE_ZDJECIEM);
    const po = t.start();
    t.oczekujacy.mockImplementationOnce(async () => {
      wyczyscMagazyny();
      return ZE_ZDJECIEM;
    });
    expect(await po.odbierz(KTO)).toEqual({ rodzaj: 'nic' });
    expect(po.wez()).toBeNull();
  });

  it('bez konta albo firmy i gdy pęk kluczy odmawia zapisu: aparat działa, stary zapis nie zostaje', async () => {
    const t = telefon();
    t.dysk.set(ZAPIS_PRZERWANEGO, JSON.stringify(ZAPIS));
    expect((await t.start().otworz(null, async () => ZE_ZDJECIEM)).wynik).toEqual(ZE_ZDJECIEM);
    expect(t.pek.zapisz).not.toHaveBeenCalled();
    expect(t.dysk.size).toBe(0);

    t.dysk.set(ZAPIS_PRZERWANEGO, JSON.stringify(ZAPIS));
    t.pek.zapisz.mockRejectedValueOnce(new Error('pęk kluczy'));
    const wAparacie = async () => {
      expect(t.dysk.size).toBe(0);
      return ZE_ZDJECIEM;
    };
    expect((await t.start().otworz(KTO, wAparacie)).wynik).toEqual(ZE_ZDJECIEM);
  });
});

describe('iPhone bez zmian', () => {
  it('nic nie zapisuje, nie czyta i nie usuwa, a systemu nie pyta', async () => {
    const t = telefon({ android: false });
    t.system.czeka = ZE_ZDJECIEM;
    const z = t.start();
    expect((await z.otworz(KTO, async () => ZE_ZDJECIEM)).wynik).toEqual(ZE_ZDJECIEM);
    expect(await z.odbierz(KTO)).toEqual({ rodzaj: 'nic' });
    wyczyscMagazyny();
    expect(z.wez()).toBeNull();
    for (const f of [t.pek.wczytaj, t.pek.zapisz, t.pek.usun, t.oczekujacy]) expect(f).not.toHaveBeenCalled();
  });
});

/** Ekranów React Native test strony nie uruchomi: pilnuje, że nikt nie otwiera aparatu ani galerii z pominięciem zapisu. */
describe('podpięcie w aplikacji', () => {
  const SRC = join(__dirname, '../../mobile/src');
  const czytaj = (p: string) => readFileSync(join(SRC, p), 'utf8');

  it('każde otwarcie aparatu i galerii idzie przez zdjeciaSystemu.otworz', () => {
    const pliki = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((p) => /\.tsx?$/.test(p));
    const otwarcia = pliki.flatMap((p) => czytaj(p).split('\n').filter((l) => /ImagePicker\.launch\w+Async\(/.test(l)));
    expect(otwarcia).toHaveLength(2);
    for (const l of otwarcia) expect(l).toMatch(/zdjeciaSystemu\.otworz\(kto, \(\) => ImagePicker\.launch/);
  });

  it('zakładki odbierają zdjęcie, a „Dodaj wydatek” bierze je raz', () => {
    expect(czytaj('app/(zakladki)/_layout.tsx')).toContain('<PrzerwaneZdjecie />');
    const dodaj = czytaj('app/(zakladki)/koszty/dodaj.tsx');
    expect(dodaj.match(/zdjeciaSystemu\.wez\(\)/g)).toHaveLength(1);
    // Klucz i firma zdjęcia idą dalej: od nich zależy jeden koszt we właściwej firmie.
    expect(dodaj).toContain('wybierz(z.plik, z.klucz, z.firma)');
    expect(dodaj.match(/wybierz\(zdjecie, powrot\.klucz\)/g)).toHaveLength(2);
    expect(dodaj).toContain('wgrajDokument(p, klucz.current, firma)');
  });

  it('zapis i odbieranie włącza tylko Android', () => {
    expect(czytaj('stan/przerwane-zdjecie.tsx')).toContain("android: Platform.OS === 'android',");
  });
});
