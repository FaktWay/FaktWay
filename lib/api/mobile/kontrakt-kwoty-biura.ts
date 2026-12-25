/**
 * Kontrakt „Do zapłaty” w firmie z biurem rachunkowym (Z-046):
 * `GET /api/mobile/v1/biuro/kwoty` i `POST /api/mobile/v1/biuro/kwoty/{id}/zaplata`.
 * Czyta go też aplikacja przez Metro (`mobile/src/lib/api/kontrakt-kwoty-biura.ts`),
 * więc plik nie ma importów (pilnuje `tests/unit/mobile-api-kwoty-biura.test.ts`).
 *
 * Kwoty zatwierdziło i wysłało biuro; serwer niczego tu nie liczy. Kwoty w groszach,
 * liczby całkowite (`…Gr`), terminy RRRR-MM-DD. Pola `…O` to znaczniki ISO w UTC:
 * dzień do pokazania bierze się z czasu polskiego.
 */

/** Składka z kwotą od biura. */
export interface KwotaOdBiura {
  stan: 'kwota';
  /** Do `POST /biuro/kwoty/{id}/zaplata`. Po nowej wersji od biura jest inny. */
  id: string;
  rodzaj: 'zus_spoleczne' | 'zdrowotna';
  nazwa: string;
  kwotaGr: number;
  termin: string;
  /** Kiedy klient oznaczył tę kwotę jako zapłaconą; `null`: niezapłacona. */
  zaplaconoO: string | null;
  /** Dane do przelewu: zdanie strony z rachunkiem ZUS, a przy wyłączonym module księgowości samo wskazanie PUE ZUS. */
  przelew: string;
  /**
   * Biuro zmieniło kwotę po zapłacie: ostatnia wcześniejsza kwota oznaczona jako zapłacona,
   * tylko gdy różni się od obecnej. Różnicy serwer nie podaje: o dopłatę albo zwrot klient pyta biuro.
   */
  poprzednia: { kwotaGr: number; zaplaconoO: string } | null;
  /**
   * Ostatnia wcześniej wysłana kwota, gdy różni się od obecnej (Z-139), także bez oznaczonej zapłaty (`zaplaconoO: null`):
   * klient mógł ją zapłacić w banku. Nie ma tego pola w firmie, której biuro już nie prowadzi.
   */
  wczesniejsza?: { kwotaGr: number; wyslanoO: string; zaplaconoO: string | null };
}

/** Podatek, który biuro liczy w swoim programie: nigdy nie ma kwoty ani terminu. */
export interface PodatekPoliczyBiuro {
  stan: 'policzy_biuro';
  rodzaj: 'podatek_dochodowy' | 'vat';
  nazwa: string;
}

interface MiesiacOdBiura {
  biuro: { nazwa: string };
  /** RRRR-MM. */
  miesiac: string;
  /** `false` dla członka, księgowej i pracownika biura (także we własnej firmie): kwoty bez przycisku. */
  mozeOznaczycZaplate: boolean;
}

/** Biuro jeszcze nie wysłało kwot za ten miesiąc: żadnej liczby. */
export interface KwotyBiuraCzekaja extends MiesiacOdBiura {
  stan: 'czeka';
  pozycje: PodatekPoliczyBiuro[];
}

/** Miesiąc wcześniejszy niż pokazany, w którym zostało coś do zapłaty (Z-139). */
export interface WczesniejszyMiesiac {
  /** RRRR-MM. */
  miesiac: string;
  /** Suma niezapłaconych kwot tego miesiąca, zawsze większa od zera. Kwot z różnych miesięcy się nie dodaje. */
  doZaplatyGr: number;
  /** Najbliższy termin niezapłaconych kwot. */
  termin: string;
  /**
   * Czy biuro wysłało wcześniej inną kwotę niż niezapłacona dziś. `po_zaplacie`: klient oznaczył poprzednią jako
   * zapłaconą, więc o dopłatę albo zwrot pyta biuro. `bez_oznaczenia`: nie oznaczył żadnej, a mógł zapłacić w banku.
   */
  zmiana: 'po_zaplacie' | 'bez_oznaczenia' | null;
}

/** Ostatnia wysłana wersja kwot. */
export interface KwotyBiuraWyslane extends MiesiacOdBiura {
  stan: 'wyslane';
  zatwierdzono: {
    o: string;
    /** `false`: zatwierdziło je poprzednie biuro firmy, więc `biuro.nazwa` nie jest nazwą zatwierdzającego. */
    przezObecneBiuro: boolean;
  };
  /** Najpierw składki, potem podatki. */
  pozycje: (KwotaOdBiura | PodatekPoliczyBiuro)[];
  /** Od najstarszego, z miesięcy, które aplikacja umie otworzyć (12 ostatnich). Brak pola: nie ma żadnego. */
  wczesniejsze?: WczesniejszyMiesiac[];
}

/**
 * Spółka z biurem: składek dla niej FaktWay nie liczy, więc biuro kwot tu nie wysyła
 * i nie ma na co czekać. Ekran pokazuje samo `zdanie`; nie ma w nim żadnej liczby ani miesiąca.
 */
export interface KwotyBiuraSpolki {
  biuro: { nazwa: string };
  stan: 'spolka';
  zdanie: string;
}

/** Kwoty, które biuro wysłało, zanim przestało prowadzić firmę (Z-119): tylko do odczytu, oznaczenia zapłaty nie da się już zmienić. */
export interface KwotyPoBiurze {
  /** RRRR-MM. */
  miesiac: string;
  zatwierdzonoO: string;
  /** Same składki, społeczne przed zdrowotną. */
  pozycje: KwotaOdBiura[];
}

/** Firma bez biura (albo wyłączony panel biura). */
export interface FirmaBezBiura {
  biuro: null;
  /** Jest tylko w firmie, której biuro wysłało kwoty za ten miesiąc; bez `miesiac` w adresie to najnowszy wysłany. */
  wyslane?: KwotyPoBiurze;
}

export type KwotyBiuraOdpowiedz = FirmaBezBiura | KwotyBiuraSpolki | KwotyBiuraCzekaja | KwotyBiuraWyslane;

/** Treść `POST /biuro/kwoty/{id}/zaplata`; `false` cofa oznaczenie. */
export interface ZaplataKwotyBiuraZadanie {
  zaplacone: boolean;
}

/** Ten sam stan wysłany drugi raz też daje 200, a data zapłaty zostaje pierwsza. */
export interface ZaplataKwotyBiuraOdpowiedz {
  zaplacone: boolean;
}
