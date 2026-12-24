/**
 * Zdjęcie kosztu, które Android oddaje po zamknięciu aplikacji (Z-061,
 * usterka AN7 z `docs/mobile/OBCHOD-ANDROID-2026-12-22.md`).
 *
 * Gdy klient jest w aparacie albo w galerii, Android może zamknąć aplikację.
 * Zdjęcie czeka wtedy w systemie (`ImagePicker.getPendingResultAsync`), ale nie
 * mówi, na czyim koncie i w której firmie je zrobiono. Dlatego przed otwarciem
 * aparatu zapisujemy konto, firmę, czas i klucz zdjęcia, a po starcie
 * `rozstrzygnij` porównuje zapis z tym, kto i w jakiej firmie teraz pracuje.
 *
 * Jeden koszt ze zdjęcia pilnują trzy rzeczy: system oddaje wynik raz, `wez`
 * oddaje zdjęcie raz, a klucz powstaje przed otwarciem aparatu, więc serwer
 * rozpozna to samo zdjęcie wysłane drugi raz (`Idempotency-Key`).
 *
 * Na iPhonie system nie oddaje takiego wyniku: nic nie zapisujemy ani nie
 * czytamy. Bez React Native, importy względne: ten plik czytają testy strony
 * (`tests/unit/mobile-przerwane-zdjecie.test.ts`). Podpięcie pod telefon jest
 * w `stan/przerwane-zdjecie.tsx`.
 */
import { czyscPrzyKoncuSesji } from '../../stan/czyszczenie';
import { kluczZapisu } from '../faktura/wystawienie';

/** Nazwa zapisu w ustawieniach telefonu (pęk kluczy). */
export const ZAPIS_PRZERWANEGO = 'przerwane-zdjecie';
export const WAZNOSC_ZAPISU_MS = 24 * 60 * 60 * 1000;

/** Konto i firma, w której klient dodaje wydatek. */
export type Kto = { konto: string; firma: string };
export type ZapisZdjecia = Kto & { czas: number; klucz: string };

type ZdjecieSystemu = { uri: string; fileName?: string | null; mimeType?: string };
/** Wspólny kształt `ImagePickerResult` i `ImagePickerErrorResult` z `expo-image-picker`. */
export type WynikSystemu = { canceled?: boolean; assets?: ZdjecieSystemu[] | null; code?: string; message?: string };

type Plik = { uri: string; nazwa: string; typ: string };
/** Zdjęcie do wysłania w firmie, w której je zrobiono. */
export type OdebraneZdjecie = { plik: Plik; klucz: string; firma: string };

export type Decyzja = ({ rodzaj: 'dodaj' } & OdebraneZdjecie) | { rodzaj: 'inna-firma'; firma: string } | { rodzaj: 'nic' };

const NIC: Decyzja = { rodzaj: 'nic' };

/** Zdjęcie z wyniku systemu jako plik do wysłania; `null` po anulowaniu i po błędzie. */
export function plikZWyniku(wynik: WynikSystemu | null): Plik | null {
  const zdjecie = wynik?.canceled ? undefined : wynik?.assets?.[0];
  return zdjecie ? { uri: zdjecie.uri, nazwa: zdjecie.fileName ?? 'zdjecie.jpg', typ: zdjecie.mimeType ?? 'image/jpeg' } : null;
}

/** Zapis tego konta z ostatnich 24 godzin. Czas z przyszłości (przestawiony zegar) też nie jest ważny. */
function wazny(zapis: ZapisZdjecia, kto: Kto, teraz: number): boolean {
  return zapis.konto === kto.konto && Math.abs(teraz - zapis.czas) <= WAZNOSC_ZAPISU_MS;
}

/** Co zrobić z wynikiem, który czekał w systemie. Inna firma: nic nie wysyłamy, mówimy, gdzie zdjęcie zrobiono. */
export function rozstrzygnij(zapis: ZapisZdjecia | null, wynik: WynikSystemu | null, kto: Kto, teraz: number): Decyzja {
  const plik = plikZWyniku(wynik);
  if (!zapis || !plik || !wazny(zapis, kto, teraz)) return NIC;
  if (zapis.firma !== kto.firma) return { rodzaj: 'inna-firma', firma: zapis.firma };
  return { rodzaj: 'dodaj', plik, klucz: zapis.klucz, firma: zapis.firma };
}

function zapisZTekstu(tekst: string): ZapisZdjecia | null {
  try {
    const z = JSON.parse(tekst) as Partial<ZapisZdjecia> | null;
    const napisy = [z?.konto, z?.firma, z?.klucz].every((x) => typeof x === 'string' && x !== '');
    return napisy && Number.isFinite(z?.czas) ? (z as ZapisZdjecia) : null;
  } catch {
    return null;
  }
}

type Telefon = {
  android: boolean;
  /** Ustawienia telefonu (`lib/supabase.ts`). */
  pek: {
    wczytaj: (klucz: string) => Promise<string | null>;
    zapisz: (klucz: string, wartosc: string) => Promise<void>;
    usun: (klucz: string) => Promise<void>;
  };
  /** `ImagePicker.getPendingResultAsync`: oddaje wynik raz, potem `null`. */
  oczekujacy: () => Promise<WynikSystemu | null>;
  teraz?: () => number;
  klucz?: () => string;
};

export function utworzZdjeciaSystemu({ android, pek, oczekujacy, teraz = Date.now, klucz = () => kluczZapisu() }: Telefon) {
  let odebrane: OdebraneZdjecie | null = null;
  /** Rośnie przy końcu sesji i przy otwarciu aparatu: odbieranie zaczęte wcześniej nic już nie oddaje ani nie usuwa. */
  let pokolenie = 0;
  const usunZapis = () => pek.usun(ZAPIS_PRZERWANEGO).catch(() => undefined);

  czyscPrzyKoncuSesji(() => {
    pokolenie++;
    odebrane = null;
    if (android) void usunZapis();
  });

  return {
    /**
     * Otwiera aparat albo galerię. Na Androidzie zapis powstaje przed otwarciem
     * i znika po powrocie, także po anulowaniu i po błędzie. Kłopot z zapisem
     * nie zatrzymuje aparatu.
     */
    async otworz<W>(kto: Kto | null, otwieranie: () => Promise<W>): Promise<{ wynik: W; klucz: string }> {
      const kluczZdjecia = klucz();
      if (!android) return { wynik: await otwieranie(), klucz: kluczZdjecia };
      pokolenie++;
      // Wyrzuca zdjęcie, którego nikt nie odebrał (np. zrobione przed wylogowaniem). Inaczej powrót
      // na wierzch oddałby je pod nowym zapisem: na innym koncie, w innej firmie i z kluczem nowego zdjęcia.
      await oczekujacy().catch(() => null);
      // Stary zapis nie może opisać nowego zdjęcia (inna firma), gdy nowego nie da się zapisać.
      if (!kto) await usunZapis();
      else await pek.zapisz(ZAPIS_PRZERWANEGO, JSON.stringify({ ...kto, czas: teraz(), klucz: kluczZdjecia } satisfies ZapisZdjecia)).catch(usunZapis);
      try {
        return { wynik: await otwieranie(), klucz: kluczZdjecia };
      } finally {
        await usunZapis();
      }
    },

    /** Pyta system o zdjęcie sprzed zamknięcia aplikacji. Zdjęcie do dodania czeka potem na `wez`. */
    async odbierz(kto: Kto): Promise<Decyzja> {
      if (!android) return NIC;
      const moje = pokolenie;
      const tekst = await pek.wczytaj(ZAPIS_PRZERWANEGO).catch(() => null);
      if (tekst === null || pokolenie !== moje) return NIC;
      const zapis = zapisZTekstu(tekst);
      if (!zapis || !wazny(zapis, kto, teraz())) {
        await usunZapis();
        return NIC;
      }
      const wynik = await oczekujacy().catch((): WynikSystemu => ({ code: 'nieodczytany' }));
      // Bez wyniku zapis zostaje: klient może być jeszcze w aparacie albo system odda zdjęcie za chwilę.
      if (!wynik || pokolenie !== moje) return NIC;
      await usunZapis();
      if (pokolenie !== moje) return NIC;
      const decyzja = rozstrzygnij(zapis, wynik, kto, teraz());
      if (decyzja.rodzaj === 'dodaj') odebrane = { plik: decyzja.plik, klucz: decyzja.klucz, firma: decyzja.firma };
      return decyzja;
    },

    /** Odebrane zdjęcie dla ekranu „Dodaj wydatek”: raz, potem `null`. */
    wez(): OdebraneZdjecie | null {
      const z = odebrane;
      odebrane = null;
      return z;
    },
  };
}
