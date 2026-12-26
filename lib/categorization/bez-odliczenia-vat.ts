/**
 * Usługi, od których VAT się nie odlicza (Z-156, R-0108-v1): art. 88 ust. 1 pkt 4 ustawy o VAT (Dz.U. 2026 poz. 1263)
 * wyłącza „usługi noclegowe i gastronomiczne”. Wyjątki, np. nocleg kupiony do odsprzedaży, zależą od działalności
 * nabywcy, której program z dokumentu nie zna, więc kwotę zmienia wtedy człowiek w polu „VAT do odliczenia”.
 *
 * Przepis wymienia tylko usługi noclegowe i gastronomiczne. Catering to osobny rodzaj usługi, którego w nim nie ma, i zadanie
 * Z-156 (`docs/budowa/zadania.json`, reguły zatwierdzone) wprost każe zostawić mu odliczenie, tak samo jak zakupom
 * spożywczym, sali, parkingowi i biletom. Jedzenie na wynos to dostawa towaru.
 *
 * Zabrać odliczenie komuś, komu się należy, jest gorzej niż nie rozpoznać noclegu. Dlatego słowo „hotel”, „nocleg” czy
 * „restauracja” liczy się tylko na początku nazwy albo pozycji („Baner NOCLEGI” i „Meble Hotel” to nie nocleg), a przy
 * wątpliwości wynik to `null`, czyli odliczenie takie jak przed Z-156 (`odliczenieNowegoKosztu`). Nazw „Cafe” i „Pub”
 * świadomie nie ma: tak samo nazywają się dostawcy kawy i przedsiębiorstwa usług budowlanych.
 *
 * Wynik jest jeden dla całego dokumentu i to jest decyzja z zadania Z-156: gdy obok noclegu stoi np. parking, program też wpisuje
 * 0,00 zł, a część do odliczenia podaje człowiek w polu „VAT do odliczenia”. Kwot z pozycji program nie dzieli.
 *
 * Moduł czysty: czytają go zadania w tle, serwer i formularze.
 */
import { toNocleg, ujednolic } from './heuristics';

export type UslugaBezOdliczenia = 'nocleg' | 'gastronomia';

export interface DokumentDoRozpoznania {
  sprzedawca: string | null | undefined;
  /** Nazwy pozycji; `null` albo pusta lista, gdy dokument ich nie ma. */
  pozycje?: readonly (string | null | undefined)[] | null;
}

/** Cały wyraz (albo zwrot) na początku tekstu. */
const naPoczatku = (przedtem: string, zwroty: readonly string[]) => new RegExp(`^${przedtem}(?:${zwroty.join('|')})(?![\\p{L}\\p{M}\\p{N}])`, 'u');
/** Początek dowolnego wyrazu, dalej dowolna końcówka; `!` na końcu zamyka wyraz. */
const gdziekolwiek = (rdzenie: readonly string[]) =>
  new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${rdzenie.map((r) => (r.endsWith('!') ? `${r.slice(0, -1)}(?![\\p{L}\\p{M}\\p{N}])` : r)).join('|')})`, 'u');

/** „Usługa” albo „Sprzedaż wg paragonu” nic nie mówi, więc rozstrzyga sprzedawca, jak bez pozycji. */
const NIC_NIE_MOWI = /^(?:pozycja|usług[ai]|sprzedaż|towar)$|^(?:(?:sprzedaż|faktura|usług[ai]|towar|zakup) )?(?:(?:do|wg|według|z|nr) )?paragon/u;

/** Zwierzę, opony i rośliny też mają swoje „hotele”. */
const NIE_DLA_LUDZI = gdziekolwiek([
  'zwierz', 'psa!', 'psów!', 'psy!', 'psi!', 'kota!', 'kotów!', 'koty!', 'koci!', 'koń!', 'koni[ae]?!', 'końsk', 'jeździec', 'stajni', 'czworonog', 'pupil', 'roślin', 'opon', 'weteryn', 'zoolog',
]);
/** W pozycji liczy się tylko, dla kogo jest nocleg: „Pokój 2-osobowy + pies” to dalej nocleg człowieka. */
const POZYCJA_NIE_DLA_LUDZI = /(?<!\p{L})(?:dla (?:\p{L}+ (?:i )?)?(?:zwierz|ps[aóy]|kot[aóy]|ko(?:ń|ni)|czworonog|pupil|roślin|opon)|(?:psi|koci|koński|zwierzęcy) )/u;
/** Rzecz albo usługa wokół noclegu i posiłku, także gdy pozycja od nich się zaczyna. */
const WOKOL = [
  'prowizj', 'pośredni', 'reklam', 'promocj', 'abonament', 'subskrypcj', 'licencj', 'oprogramow', 'ogłosz', 'portal', 'moduł', 'domen',
  'pozycjonow', 'baner', 'szyld', 'ulot', 'katalog', 'książk', 'ubezpiecz', 'wyposaż', 'dostaw', 'dow[oó]z', 'sprząta', 'pralni', 'prani', 'pościel', 'mebl',
  'szkoleni', 'doradz', 'konsult',
];
/** „noclegi-testowe.pl” to domena, a „Nocleg, rezerwacja z booking.com” dalej nocleg. */
const WOKOL_POSILKU = gdziekolwiek(WOKOL);
const WOKOL_NOCLEGU = new RegExp(`${WOKOL_POSILKU.source}|^nocleg[\\p{L}-]*\\.\\p{L}`, 'u');
/** Pozycja, która nie jest noclegiem, choć sprzedaje ją hotel albo ma „pokój” w nazwie. */
const INNA_POZYCJA = gdziekolwiek([
  ...WOKOL,
  // Jedzenie, które wychodzi z lokalu, i towar.
  '[ck]atering', '(?:na )?wynos', 'odbi[oó]r', 'gotow[aey]!', 'box', 'pudełk', 'opakowa', 'mrożon', 'słoik', 'konserw', 'ziarn', 'mielon', 'prezentow', 'upomink',
  '\\d+(?:[.,]\\d+)? ?(?:kg|dag)!', '(?:kaw|herbat)\\p{L}* (?:[^,;]{0,40} )?\\d+ ?g!',
  // Sala, impreza, samochód, bilet.
  'sal[aięe]!', 'przestrze', 'konferenc', 'spotka', 'coworking', 'ładowar', 'warsztat', 'parking', 'parkow', 'postojow', 'garaż', 'bilet', 'przejazd', 'przew[oó]z', 'transport', 'transfer',
  'taxi', 'samoch', 'rower', 'wypożycz', 'voucher', 'bon!', 'kart[ay] podarunk', 'masaż', 'basen', 'siłowni',
  // Najem, media, sprzęt i roboty.
  'najem', 'najmu', 'wynaj', 'dzierżaw', 'czynsz', 'lokal', 'energi', 'prąd', 'gaz!', 'ściek', 'refaktur', 'paliw', 'benzyn', 'olej', 'diesel', 'montaż', 'malowani',
  'remont', 'napraw', 'projekt', 'naczyni', 'zastaw[aęy]!', 'porcelan', 'sprzęt', 'urządze', 'ekspres', 'używan', 'krzes', 'klimatyz', 'instalac', 'wymian', 'ochron',
]);

/**
 * To samo dla rachunku z lokalu, ale węziej: „Kotlet mielony”, „Obiad w lokalu” i „Kolacja, spotkanie z klientem” to posiłki.
 * Sala, spotkanie i konferencja liczą się tylko na początku pozycji.
 */
const NIE_POSILEK = new RegExp([
  gdziekolwiek([
    ...WOKOL, '[ck]atering', '(?:na )?wynos', 'odbi[oó]r', 'box', 'pudełk', 'opakowa', 'mrożon', 'słoik', 'ziarn', '\\d+(?:[.,]\\d+)? ?(?:kg|dag)!',
    '(?:kaw|herbat)\\p{L}* (?:[^,;]{0,40} )?(?:mielon|\\d+ ?g(?!\\p{L}))', 'prezentow', 'upomink', 'voucher', 'bon!', 'kart[ay] podarunk', 'parking', 'bilet', 'przejazd', 'transport',
    'najem', 'najmu', 'wynaj', 'dzierżaw', 'czynsz', 'energi', 'prąd', 'gaz!', 'ściek', 'refaktur', 'paliw', 'benzyn', 'olej\\p{L}* napęd', 'diesel', 'montaż', 'remont',
    'napraw', 'projekt', 'naczyni', 'porcelan', 'sprzęt', 'urządze', 'ekspres\\p{L}* do', 'używan', 'krzes', 'klimatyz', 'instalac', 'wymian', 'ochron',
  ]).source,
  // „Usługa DJ” albo „Sprzedaż środka trwałego” od restauracji to nie posiłek.
  '^(?:usług|sprzedaż|sal[aięe](?!\\p{L})|rezerwacja sali|konferencj|spotkani|warsztat)',
].join('|'), 'u');
/** Opakowanie albo dowóz na rachunku z lokalu znaczy jedzenie na wynos, także przy zwykłych nazwach dań obok. */
const NA_WYNOS = gdziekolwiek(['(?:na )?wynos', 'opakowa', 'dow[oó]z', 'dostaw', 'odbi[oó]r osob']);

const ILE = '(?:\\d+ ?(?:x|szt\\.?)? ?)?';
const ZA = '(?:(?:opłata|zaliczka|korekta|rezerwacja|refaktura)(?: za| na)?:? )?';
const NOCLEG = naPoczatku(ILE + ZA, ['nocleg(?:i|u|ów)?', 'zakwaterowani[ea]', '(?:usługa|usługi|usług|usługę|usł\\.|doba|doby|dób) (?:noclegow\\p{L}*|hotelow\\p{L}*|hotelarsk\\p{L}*)']);
/** Poza hotelem „pokój” i „hotel” potrzebują doby, nocy albo liczby osób (`toNocleg`). */
const POKOJ_ALBO_HOTEL = naPoczatku(ILE + ZA, ['pokój', 'pokoje', 'pokoju', 'pokoi', 'hotel', 'pensjonat', 'pobyt', 'pobytu', '(?:jedno|dwu|trzy|cztero)osobow\\p{L}* pok\\p{L}*']);
const W_HOTELU = naPoczatku(ILE + ZA, ['pokój', 'pokoje', 'pokoju', 'pokoi', 'pobyt', 'pobytu', 'apartament', 'zakwaterowanie', 'doba', 'room', '(?:single|double|twin) room', 'accommodation', '(?:wynajem|najem) poko(?:ju|i)']);
const GASTRONOMIA = naPoczatku(ILE + ZA, ['(?:usługa|usługi|usług|usługę|usł\\.) (?:gastronomiczn\\p{L}*|restauracyjn\\p{L}*)']);
const CALA_POZYCJA = /^(?:restauracja|kawiarnia|konsumpcja)$/u;
const POSILEK = naPoczatku(ILE, ['obiad', 'kolacja', 'lunch', 'śniadanie']);

/** Skróty przed nazwą własną („F.H.U. Hotel Testowy”) i słowa, po których „hotel” dalej jest hotelem. */
const FIRMA = '[^\\p{L}\\p{N}]*(?:(?:p\\.?p?\\.?h\\.?u|f\\.?h\\.?u)\\.?[^\\p{L}\\p{N}]+)?';
const HOTEL = naPoczatku(`${FIRMA}(?:(?:grand|royal|city|park|boutique|palace|airport) )?`, [
  'hotel', 'hotele', 'hostel', 'motel', 'pensjonat', 'aparthotel', 'nocleg', 'noclegi', 'zajazd', 'agroturystyka',
]);
const LOKAL = naPoczatku(FIRMA, [
  'restauracja', 'restauracje', 'kawiarnia', 'pizzeria', 'bistro', 'karczma', 'oberża', 'tawerna', 'gospoda', 'naleśnikarnia',
  'pierogarnia', 'jadłodajnia', 'trattoria', 'kebab', 'sushi',
  // Sam „bar” bywa skrótem („BAR Sp. z o.o.”), a w środku nazwy lampą („LED Bar”) albo salonem („Nail Bar u Ani”).
  'bar (?:mleczny|kawowy|przekąskowy|sałatkowy|restauracyjny|bistro|u|pod|przy)', '(?:milk|snack|wine|cocktail|koktajl|tapas|lunch|salad) bar',
]);
/** Sprzedawca, który dostarcza hotelom i lokalom albo robi też coś innego. Restauracja mebli i dachów to konserwacja. */
const INNA_BRANZA = gdziekolwiek([
  'mebl', 'wyposaż', 'sprzęt', 'akcesor', 'urządze', 'maszyn', 'narzędz', 'serwis', 'service', 'supply', 'supplies', 'equipment', 'management', 'consult',
  'solution', 'software', 'soft!', 'tech!', 'technolog', 'oprogramow', 'informaty', 'internet', 'online', 'media!', 'portal', 'design', 'invest', 'system', 'szkole', 'konsult', 'doradz', 'marketing', 'reklam', 'projekt',
  'budow', 'instalac', 'remont', 'renowac', 'konserwac', 'zabytk', 'antyk', 'obraz[óuy]', 'dzieł', 'zegar', 'kamieni[ae]!', 'pianin', 'fortepian', 'instrument', 'rzeźb', 'książ', 'aut!', 'motocykl', 'witraż', 'dach[óuy]', 'drzwi', 'parkiet', 'karoser', 'silnik', 'pojazd', 'samoch',
  'nieruchomo', 'biurow', 'hurt', 'dystrybuc', 'produc', 'produk', 'składnik', 'sklep', 'delikates', 'spożyw', 'supermarket', 'minimarket', 'piekarni', 'cukierni',
  'wędlin', 'palarni', '[ck]atering', 'chemi', 'kosmety', 'linen', 'textil', 'tekstyl', 'pralni', 'sprząta', 'ochron', 'parking', 'paliw', 'wulkaniz', 'warsztat', 'taxi', 'przew[oó]z',
  'transport', 'booking',
]);

/** „Nocleg.pl” to portal z ogłoszeniami. */
const DOMENA = /\p{L}\.(?:pl|com|eu|net|travel)(?!\p{L})/u;
/** „Pokój ze śniadaniem i parkingiem”: dodatki po „z”, „i” oraz „+” nie zmieniają pokoju w coś innego. */
const bezDodatkow = (pozycja: string) => pozycja.replace(/^(?:wy)?najem /u, '').replace(/ (?:z|ze|i|oraz|\+|w cenie) .*$/u, '');

function rodzajSprzedawcy(nazwa: string): UslugaBezOdliczenia | null {
  if (DOMENA.test(nazwa) || INNA_BRANZA.test(nazwa) || NIE_DLA_LUDZI.test(nazwa)) return null;
  if (HOTEL.test(nazwa)) return 'nocleg';
  return LOKAL.test(nazwa) ? 'gastronomia' : null;
}

function rodzajPozycji(pozycja: string, rodzaj: UslugaBezOdliczenia | null, innaBranza: boolean): UslugaBezOdliczenia | null {
  if (NOCLEG.test(pozycja)) return WOKOL_NOCLEGU.test(bezDodatkow(pozycja)) ? null : 'nocleg';
  if (GASTRONOMIA.test(pozycja)) return /[ck]atering|wynos/u.test(pozycja) || WOKOL_POSILKU.test(pozycja) ? null : 'gastronomia';
  // Dalej liczą się słowa, które od zakładu renowacji, drukarni albo biurowca znaczą co innego.
  if (innaBranza) return null;
  if (CALA_POZYCJA.test(pozycja)) return 'gastronomia';
  if (rodzaj === 'nocleg' && W_HOTELU.test(pozycja) && !INNA_POZYCJA.test(bezDodatkow(pozycja))) return 'nocleg';
  // Sam „obiad” od sprzedawcy, który nie jest hotelem ani lokalem, bywa dietą pudełkową albo zakupem w sklepie.
  if (rodzaj === 'gastronomia' || (rodzaj === 'nocleg' && POSILEK.test(pozycja))) return NIE_POSILEK.test(pozycja) ? null : 'gastronomia';
  return POKOJ_ALBO_HOTEL.test(pozycja) && toNocleg(pozycja) && !INNA_POZYCJA.test(pozycja) ? 'nocleg' : null;
}

/** Nocleg albo gastronomia na dokumencie; `null`, gdy ich nie ma albo nie wiadomo. Wystarcza jedna taka pozycja. */
export function uslugaBezOdliczenia({ sprzedawca, pozycje }: DokumentDoRozpoznania): UslugaBezOdliczenia | null {
  const nazwa = ujednolic(sprzedawca);
  const rodzaj = rodzajSprzedawcy(nazwa);
  const nazwy = (pozycje ?? []).map(ujednolic).filter((p) => p !== '' && !NIC_NIE_MOWI.test(p));
  if (nazwy.length === 0) return rodzaj;
  if (NIE_DLA_LUDZI.test(nazwa)) return null;
  const wynos = rodzaj === 'gastronomia' && nazwy.some((p) => NA_WYNOS.test(p));
  for (const p of nazwy) {
    const wynik = POZYCJA_NIE_DLA_LUDZI.test(p) ? null : rodzajPozycji(p, wynos ? null : rodzaj, INNA_BRANZA.test(nazwa));
    if (wynik) return wynik;
  }
  return null;
}

/**
 * VAT do odliczenia nowego kosztu czynnego podatnika z dokumentu, który daje odliczenie: 0,00 zł od noclegu i gastronomii,
 * także na dokumencie mieszanym, a w każdym innym wypadku (`null`) cały VAT, jak przed Z-156. Kwotę zmienia potem człowiek.
 */
export const odliczenieNowegoKosztu = (vat: number, dokument: DokumentDoRozpoznania): number => (uslugaBezOdliczenia(dokument) !== null ? 0 : vat);
