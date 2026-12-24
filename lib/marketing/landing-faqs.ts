import { PRICE_PER_MONTH, TRIAL_DAYS } from '@/lib/billing/pricing';

/** FAQ strony głównej (marketing) — treść jak wcześniej w `FaqSection`. */
export const LANDING_FAQ_ITEMS: { q: string; a: string }[] = [
  {
    q: 'Co to jest KSeF i czy muszę go używać?',
    a: 'KSeF (Krajowy System e-Faktur) to państwowy system do wystawiania i odbierania faktur. Obowiązek wystawiania w nim faktur działa od 1 lutego 2026 dla firm, u których sprzedaż z podatkiem przekroczyła w 2024 r. 200 mln zł, a dla pozostałych podatników od 1 kwietnia 2026. Do 31 grudnia 2026 poza KSeF można wystawiać faktury, jeśli sprzedaż z podatkiem na takich fakturach nie przekracza w miesiącu 10 000 zł. Stałe wyjątki, np. faktury dla osób prywatnych, wymienia art. 106ga ust. 2 ustawy o VAT. To informacja ogólna, nie porada podatkowa.',
  },
  {
    q: 'Czy migracja z Fakturownia / inFakt jest skomplikowana?',
    a: 'Nie. Magiczny Import pobiera Twoją historię z KSeF (wszystkie faktury z ostatnich 2 lat) i z plików CSV / XML eksportowanych przez konkurencję. Cały proces zajmuje 5-10 minut. Bez ręcznego przepisywania.',
  },
  {
    q: 'Co dzieje się gdy MF/KSeF jest niedostępny?',
    a: 'Jeśli KSeF jest niedostępny, możesz zachować fakturę jako szkic. Szkic nie jest wystawioną fakturą i nie należy przekazywać go nabywcy. Produkcyjny Offline24 jest wstrzymany do czasu wdrożenia kodów QR zgodnych z wymaganiami MF. Po powrocie KSeF możesz ponowić wysyłkę szkicu.',
  },
  {
    q: 'Co się dzieje z moimi danymi po anulowaniu subskrypcji?',
    a: 'Eksport pełnych danych (wszystkie faktury PDF + JPK_FA + KPiR Excel + raw XML) dostępny w 30 dni po anulowaniu. Po 30 dniach dane są permanentnie usuwane. Hosting we Frankfurcie (UE), zgodnie z RODO.',
  },
  {
    q: 'Czy mogę dodać moją księgową?',
    a: 'Tak. Generujesz token portalu księgowego — księgowa wchodzi przez własny URL, pobiera JPK_FA / KPiR / faktury w wybranym formacie (Comarch Optima, Symfonia, Insert, Wapro Mag). Co-Pilot Księgowego automatycznie wysyła pakiet 25. każdego miesiąca.',
  },
  {
    q: 'OCR działa po polsku?',
    a: 'Tak — używamy modeli wizyjnych pod polskie faktury i paragony. Rozpoznaje polskie NIP-y, nazwy firm, formaty dat, stawki VAT (23/8/5/0/zw/oo). Confidence score dla każdego pola — wiesz, co wymaga sprawdzenia.',
  },
  {
    q: 'Jak działa okres próbny?',
    a: `${TRIAL_DAYS} dni za darmo, z pełnym dostępem. Kartę podajesz przy starcie subskrypcji, pierwsza płatność (${PRICE_PER_MONTH}) dopiero po ${TRIAL_DAYS} dniach. Zrezygnujesz wcześniej — nie płacisz nic. Subskrypcja jest miesięczna, bez umowy na rok.`,
  },
  {
    q: 'Mam niezaksięgowane 50 faktur sprzed lutego 2026 — co z nimi?',
    a: 'Wystawione przed obowiązkową datą KSeF zostają w dotychczasowym trybie. Zaakceptowane faktury kosztowe możesz importować przez Magiczny Import — trafią do KPiR zgodnie z zasadami księgowania.',
  },
];
