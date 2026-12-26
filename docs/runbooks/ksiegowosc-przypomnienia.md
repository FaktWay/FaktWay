# Przypomnienia o terminach w module księgowości

Zadanie `cron.ksiegowosc-terminy` (`lib/jobs/runners/ksiegowosc-terminy.ts`)
codziennie o 08:00 wysyła przypomnienia 5 i 1 dzień przed terminem: push do
właściciela i administratora, mail do jednej z tych osób i wpis w dzwonku. Termin
z kalendarza (`lib/ksiegowosc/kalendarz.ts`) przy dniu wolnym przesuwa się na
następny dzień roboczy, więc przypomnienia o VAT (termin 25.) wychodzą zwykle
20. i 24., a np. przy terminie 27.04 dnia 22. i 26. Każdy etap ma swój dzień:
przypomnienie, którego nie wysłano w jego dniu, nie wraca następnego dnia.

Ponowienia: 4 (`PONOWIENIA_TERMINOW`, ok. 10 s, 30 s, 1 min i 5 min), potem
zadanie kończy się błędem. Wpis w `tax_notifications` (etap `termin-N:RRRR-MM-DD`)
chroni przed drugim przypomnieniem przy ponowieniu.

## Kto dostaje przypomnienie

- **Push:** każdy aktywny właściciel i administrator, bez pracowników biura, które prowadzi firmę (Z-129).
- **Mail:** jedna osoba. Najwcześniej dołączony właściciel spoza biura, a gdy takiego nie ma, najwcześniejszy
  administrator spoza biura (Z-154, `wlasciciel` w `lib/ksiegowosc/powiadomienia.ts`). Gdy po stronie klienta nikt
  nie ma konta, maila nie ma, a zadanie kończy się dobrze (`"mail": false` w `tax_notifications.wynik`). Nieudany
  odczyt osób z biura ponawia zadanie; w ostatniej próbie mail idzie do najwcześniejszego właściciela.
- **Adres:** osoba z więcej niż jedną aktywną firmą dostaje `/otworz-firme?firma=…&cel=…`. Strona przełącza firmę
  i przechodzi do celu. Osoba z jedną firmą dostaje sam cel. Dzwonek pokazuje tylko wybraną firmę, więc ma sam cel.

| Firma | O czym | Dokąd prowadzi |
|---|---|---|
| Moduł włączony i ustawienia podatkowe, miesiąca nie prowadzi biuro | podatek, składki i VAT według wyliczenia i oznaczonych zapłat | „Ten miesiąc” |
| Moduł włączony i ustawienia podatkowe, miesiąc prowadzi biuro | składki z kwot od biura, reszta w zdaniu „Kwotę podaje biuro” (Z-112) | push i dzwonek: Pulpit; mail bez przycisku, ze zdaniem o aplikacji na telefonie |
| Moduł włączony i ustawienia podatkowe, miesiąc rozliczyło biuro, które odeszło (Z-132) | jak wyżej, ale reszta w zdaniu „Rozliczenia za ten miesiąc przygotowało biuro…” | „Ten miesiąc”; mail bez zdania o oznaczaniu zapłaty |
| Działalność z biurem, której FaktWay nic nie liczy: moduł wyłączony w firmie albo globalnie (`killKsiegowosc`), albo brak ustawień podatkowych (Z-138) | tylko składki z ostatniej wysłanej wersji kwot, niezapłacone i większe niż 0 zł; o podatku i VAT nic | push i dzwonek: Pulpit; mail bez przycisku, ze zdaniem o aplikacji na telefonie |
| Ta sama działalność, zanim biuro wysłało kwoty | nie ma przypomnienia, bo nie wiadomo, czy firma ma co płacić | |
| Spółka z biurem bez wyliczenia, firma bez modułu odpięta od biura, firma bez modułu i bez biura | nie ma przypomnienia | |

Działalności z biurem (`biuro_klienci`) dochodzą do listy tylko przy włączonej
fladze `biuroEnabled`. Firma z obu list jest sprawdzana raz. Globalny stop modułu
nie zatrzymuje więc przypomnień o kwotach od biura; zatrzymuje je flaga
`biuroEnabled`. Push klient wyłącza przełącznikiem „Księgowość” w ustawieniach
powiadomień; widzi go firma z modułem i firma z biurem.

Znane ograniczenia (pytania do planisty w `docs/budowa/postep/Z-138.md`):

- Po wyłączeniu modułu w firmie zadanie nie czyta jego danych, więc nie zna zapłaty
  wpisanej wcześniej ręcznie w „Ten miesiąc”. Klient biura może wtedy dostać
  przypomnienie o zapłaconej składce, dopóki nie oznaczy zapłaty w aplikacji.
- Przełącznik „Księgowość” widzi też spółka z biurem, choć przypomnień o składkach
  nie dostaje.

## Błąd odczytu danych

| Co | Kiedy | Co się dzieje |
|---|---|---|
| Rozliczenia (`bladOdczytuRozliczen`, D63 z FZ-041, RP-PRZYP-01) | każdy termin | ponowienie; po ostatniej próbie przypomnienie tej firmy przepada (bez odczytu zapłat nie wiadomo, co jest zapłacone), w Sentry `krok: odczyt-ostatnia-proba` |
| Profil, ewidencja, KPiR bieżącego roku (`bladOdczytu`, D63) | każdy termin | ponowienie; ostatnia próba idzie dalej jak miesiąc bez kwot (przypomnienie bez kwoty, zapłaty są znane), w Sentry `krok: odczyt-ostatnia-proba` |
| KPiR roku poprzedniego, składka zdrowotna w styczniu (`bladOdczytuPoprzedniego`, D63) | termin ZUS za styczeń | ponowienie; ostatnia próba: zdrowotna bez kwoty i bez zdania po zapłacie, w Sentry `krok: kpir-poprzedni-ostatnia-proba` |
| „Wyliczone” (`cron.ksiegowosc-miesiac`, D63) | dni uruchomień crona | błąd odczytu (miesiąc, VAT, KPiR poprzedniego roku) to ponowienie; ostatnia próba wysyła bez pozycji z błędem albo pomija, w Sentry `krok: odczyt-ostatnia-proba` |
| Dane VAT (`BLAD_ODCZYTU_VAT`, D32 z FZ-030) | tylko w dniu przypomnienia o VAT | ponowienie; ostatnia próba idzie dalej jak przy braku: VAT bez oznaczonej zapłaty wychodzi bez kwoty („Bez oznaczonej zapłaty: VAT.”), a VAT oznaczony jako zapłacony nie dostaje przypomnienia (błąd odczytu to nie brak z danych); w Sentry błąd z `krok: vat-ostatnia-proba` |
| Miesiąc biura i kwoty wysłane przez biuro (`biuro_klienci`, `biuro_miesiace`, `biuro_kwoty`, flaga `biuroEnabled`, Z-112) | każdy termin | ponowienie; ostatnia próba bez zdania o zapłacie: „Kwotę podaje biuro: …”, a gdy nie wiadomo, czy miesiąc prowadzi biuro, „Rozliczenia z tym terminem: …”; w Sentry `krok: kwoty-biura-ostatnia-proba` |

U klienta biura, któremu FaktWay nic nie liczy (Z-138), jest tak samo, z dwiema
różnicami. Gdy w ostatniej próbie nie wiadomo nawet, czy to działalność z biurem,
przypomnienia nie ma (też `krok: kwoty-biura-ostatnia-proba`). Gdy nie uda się
odczytać całej listy klientów biur, firmy z modułem dostają swoje, zadanie się
ponawia, a w Sentry jest `krok: klienci-biur`; jeżeli lista nie wróci do ostatniej
próby, klienci biur bez modułu nie dostają przypomnienia z tego dnia.

W miesiącu, który prowadzi biuro, zdanie „Bez oznaczonej zapłaty” dotyczy tylko
składek z ostatniej wysłanej wersji kwot. Podatek, VAT i składki przed wysłaniem
stoją w zdaniu „Kwotę podaje biuro”, także w wierszach tabeli wyżej (Z-112).

O miesiąc biura zadanie pyta przy każdej firmie w pilotażu, więc awaria tych
tabel ponawia także przypomnienia firm bez biura. To celowe: bez odpowiedzi nie
wiadomo, czy zdanie o zapłacie byłoby prawdą. W ostatniej próbie taka firma
dostaje sam termin („Rozliczenia z tym terminem: …”).

Gdy biuro zmieniło kwotę składki, którą klient już dostał, treść mówi o zmianie, żeby
nikt nie zapłacił całości drugi raz (Z-161). Dotyczy to tylko wysłanych wersji i każdej
składki osobno:

| Poprzednia kwota | Co pisze przypomnienie |
|---|---|
| oznaczona jako zapłacona, w aplikacji albo ręcznie w „Ten miesiąc”, a nowa nie | „Biuro zmieniło kwotę po zapłacie: … O dopłatę albo zwrot można zapytać biuro.” Zdania „Bez oznaczonej zapłaty” o tej składce nie ma |
| nieoznaczona, nowa też nie | „Bez oznaczonej zapłaty: …”, a dalej „Biuro zmieniło kwotę: … Jeśli z banku wyszedł już przelew za poprzednią kwotę, o dopłatę albo zwrot można zapytać biuro.” |
| ta sama co nowa albo nigdy niewysłana | bez zdania o zmianie |

Kwot ani różnicy treść nie podaje. Po odejściu biura zostaje samo zdanie o zmianie, bo
nie ma kogo zapytać. Poprawka na 0,00 zł nie daje przypomnienia. Wcześniejsze wersje
czyta to samo zapytanie co ostatnią, więc błąd odczytu działa jak w tabeli wyżej:
w ostatniej próbie treść nie mówi ani o zapłacie, ani o zmianie.

Błąd odczytu VAT w inny dzień (np. 15. przed terminem ryczałtu i ZUS) niczego
nie zatrzymuje, bo przypomnienie VAT nie dotyczy.

## Co zrobić

1. Sentry, `area: ksiegowosc.terminy`: firma (`tenantId`), miesiąc, etap.
2. Przyczyna błędu VAT jest w Sentry z `area: ksiegowosc.vat` (ta sama firma
   i miesiąc; `lib/ksiegowosc/vat-dane.ts` i `lib/ksiegowosc/ten-miesiac-dane.ts`,
   `krok: czytaj-vat`). „Ten miesiąc” pokazuje tylko ogólny komunikat o błędzie
   odczytu. Stałe przyczyny spotykane w kodzie: korekta, której faktura
   pierwotna nie jest przyjęta w tym środowisku KSeF; worker bez `KSEF_ENV`;
   firma usunięta w trakcie zadania. Ten sam komunikat daje nieudane
   sprawdzenie, czy firma ma biuro: wpis ma `area: biuro.widok-kwot`,
   `krok: vat-firma-z-biurem` (`lib/biuro/widok-kwot.ts`). Wpis z tym samym
   `area` i `krok: miesiac-biura` dotyczy tylko ekranu „Ten miesiąc”: bez tego
   odczytu ekran nie pokazuje dawnych wersji rozliczeń, a wracają one przy
   następnym otwarciu. Danych nie trzeba naprawiać.
3. Po naprawie przyczyny przypomnienie z tego dnia samo nie wróci. Po etapie
   „5 dni przed” następny etap („1 dzień przed”) wyjdzie normalnie. Po etapie
   „1 dzień przed” następnego nie ma, a ręcznej wysyłki w repo nie ma: Bartosz
   decyduje, czy uprzedzić firmę inną drogą (jak przy PRZ-02 w
   [`filtr.md`](filtr.md)); firmę wskazuje `tenantId` z Sentry.
