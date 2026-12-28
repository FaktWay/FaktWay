# Decyzje agenta zamiast księgowej i prawnika, 28.11.2026; do potwierdzenia przed włączeniem u klientów

> **Skąd ten plik.** Bartosz 28.11.2026 polecił: gdy decyzja wymaga księgowej albo
> prawnika, ma ją rozważyć i podjąć agent. Ten plik zamyka dziesięć spraw, które
> blokowały kolejne kroki planu kompletnej aplikacji i planu „zero zgubionych
> faktur”. Kontynuuje [`DECYZJE-2026-11-25.md`](DECYZJE-2026-11-25.md) (ten sam
> układ: decyzja, dlaczego, pewność, co wdrożyć).
>
> **Jak czytać pewność.** Wysoka: wynika z kodu, schematu w repo albo z przepisu
> przytoczonego w decyzjach z 25.11. Średnia albo niska: decyzja zapadła, ale
> funkcja zostaje za wyłącznikiem albo wstrzymaniem, a przed włączeniem u klientów
> potwierdza ją człowiek (przy każdej pozycji jest napisane kto i co).
>
> **Uczciwa granica.** Tekstów ustaw i rozporządzeń nie czytano ponownie 28.11
> (decyzja o oszczędzaniu limitu). Co jest z decyzji z 25.11 albo z repo, ma
> odnośnik. Co jest „z pamięci, do potwierdzenia”, tak jest oznaczone i nie wolno
> tego wpisać do rejestru przepisów (`filtr/przepisy`) bez odczytu źródła.
> W podatkach przy niskiej pewności wybrano wariant, który odmawia z wyjściem
> (fail-closed), a nie zgaduje.
>
> **Czego ten plik nie robi.** Nie zmienia kodu, migracji ani rejestru przepisów.
> Nie zastępuje podpisu księgowej ani opinii prawnika tam, gdzie wymaga ich brama
> modułu księgowości.

## Spis wyborów

| Kod | Sprawa | Wybór (jedno zdanie) | Pewność |
|---|---|---|---|
| D71-agent | C6: okres VAT w JPK_V7M | Okres wg daty sprzedaży (P_6), brak daty = wystawienie; sprzedaż w późniejszym miesiącu niż wystawienie, metoda kasowa i data niejasna = odmowa z wyjściem; FP i korekty po swoich regułach | średnia |
| D72-agent | go-live D1: faktury TEST po przejściu na PROD | Zostają w bazie, oznaczone „TEST”, poza księgami, eksportami, przypomnieniami i zaległościami (bez usuwania i bez zmiany `ksef_environment`) | średnia |
| D73-agent | go-live D2: QR i znak wodny | Ze środowiska faktury, nie z bieżącego `KSEF_ENV`; brak środowiska przy przyjętej fakturze = PDF bez QR z adnotacją | wysoka |
| D74-agent | C5 (S18, S19) | Uznać za zrobione na poziomie, który jest bezpieczny; „reszta liczy się dalej” w JPK i KPiR świadomie odrzucona; zostaje jeden test i wpis w planie | średnia |
| D75-agent | C4: zdjęcie KOR_HOLD i ROZ_HOLD | Dwa kroki: teraz ROZ tylko poza produkcją (żeby dało się próbować na KSeF TEST), na produkcji oba hamulce zostają do spełnienia listy warunków; bez migracji | niska co do PROD, wysoka co do TEST |
| D76-agent | TP (RP-JPK-TP-01) | Zostaje jak zrobione (#998): `<TP>1</TP>` z flagi człowieka albo pliku KSeF; do poprawienia tylko odnośnik do przepisu po odczycie źródła | średnia |
| D23-agent | D23: usunięcie wpisu spoza KSeF | Zostaje jak zrobione (usunięcie zawsze możliwe, ostrzeżenie o miesiącach, audyt z kwotami); warunek: polityka DELETE dla `origin='outside_ksef'` przed włączeniem | średnia |
| D24-agent | D24: tekst dla klienta | Zmienić ostatnie zdanie: bez „Od 1 stycznia 2027 r.”, bo obowiązek KSeF zaczął się dla wielu firm wcześniej | średnia |
| D25-agent | D25: odczyt PDF, przechowanie, CSV | Zostaje, z jednym dodatkiem: cel przetwarzania Anthropic w `lib/legal/subprocessors.ts` obejmuje faktury sprzedaży, zanim odczyt zostanie włączony | średnia |
| D40-agent | D40: przechowywanie | Zostaje D40 (rok wystawienia + 10 lat dla klientów); dla własnych faktur FaktWay: koniec roku wystawienia + 6 lat jako stały, zachowawczy termin | średnia |

Numery migracji z paczki (C6 00226, F1 00227, C5 00228, C4 00229): żaden z tych
kroków ich nie potrzebuje (uzasadnienie przy każdej decyzji), więc numery zostają
wolne dla innych prac.

---

### D71-agent. C6: okres VAT w JPK_V7M

**Stan.** `lib/exports/data-fetcher.ts` (`fetchInvoiceRows`) wybiera sprzedaż po
`issue_date`. Faktura ze sprzedażą z 30.10 wystawiona 3.11 trafia do pliku za
listopad. Generator już wpisuje `DataSprzedazy`, gdy różni się od
`DataWystawienia` (`jpk-v7m-generator.ts`), a kolumna `invoices.sale_date` istnieje
od migracji 00004 (import z KSeF zapisuje ją od C5b; zaliczka i korekta mają
`NULL`). Eksport JPK_V7M dla klientów jest wstrzymany
(`lib/exports/suspended-formats.ts`), więc reguła nie dotyka dziś żadnej firmy.

**Opcje.**

1. Zostawić datę wystawienia. Prosto, ale błędnie dla każdej faktury wystawionej
   w innym miesiącu niż sprzedaż (a to termin z art. 106i ust. 1: do 15. dnia
   miesiąca po sprzedaży, więc zdarza się co miesiąc).
2. Okres wg daty sprzedaży z odmową tam, gdzie okres zależy od czegoś, czego
   program nie zna.
3. Pełne wyliczenie daty powstania obowiązku podatkowego (art. 19a z wszystkimi
   wyjątkami: usługi ciągłe, budowlane, zaliczki, WDT, import usług, metoda
   kasowa). Za duże i ryzykowne bez księgowej.
4. Okres wg daty zapłaty. Poprawne tylko dla metody kasowej, błędne dla reszty.

**Wybór: opcja 2.** Jeden moduł (`lib/exports/okres-vat.ts`, funkcja
`okresVatSprzedazy`), z którego korzysta wybór faktur w `data-fetcher` i generator.
Reguły:

1. Zwykła faktura (`regular`), FaktWay albo import: miesiąc daty sprzedaży
   (`sale_date`, `P_6`). Brak `sale_date` oznacza sprzedaż w dniu wystawienia
   (art. 106e ust. 1 pkt 6, z pamięci), więc miesiąc `issue_date`.
2. Miesiąc sprzedaży wcześniejszy niż miesiąc wystawienia (przypadek z planu,
   30.10 i 3.11): faktura należy do pliku za miesiąc sprzedaży (art. 19a ust. 1,
   z pamięci). Jeśli plik za ten miesiąc został już wysłany z FaktWay, tekst dla
   klienta mówi to wprost: „Faktura X ma sprzedaż w październiku, więc należy do
   JPK za październik, który był już wysłany; wymaga to korekty tego pliku”
   (korektę składa podatnik, art. 81 § 1 Ordynacji, jak w D23).
3. Miesiąc sprzedaży późniejszy niż miesiąc wystawienia (faktura przed
   dostawą): **odmowa z wyjściem**, bo okres zależy od zapłaty przed dostawą
   (zaliczka, art. 19a ust. 8, z pamięci) i od wyjątków, których program nie zna.
   Wyjście: „przygotuj ten miesiąc z księgową albo zmień datę sprzedaży, jeśli
   jest błędna”; operator widzi numer faktury.
4. Metoda kasowa (`P_16 = 1` na fakturze): odmowa z numerem faktury. Okres
   zależy od daty zapłaty (art. 21, z pamięci), której FaktWay w tym miejscu nie
   rozstrzyga. KPiR i CSV dalej działają.
5. Data sprzedaży niejasna (`importedSaleDateUnclear`, czyli import z `OkresFa`
   bez jednej daty): odmowa z numerem, wyjście jak wyżej.
6. Faktura do paragonu (FP): bez zmian, okres wystawienia (art. 109 ust. 3d,
   już opisane w `receiptInvoiceRow`).
7. Zaliczka (ZAL, `sale_date NULL`): bez zmian, okres wystawienia. Znana luka:
   zaliczka wystawiona w miesiącu po zapłacie powinna iść do miesiąca zapłaty
   (art. 19a ust. 8 i art. 106i ust. 2, z pamięci). Dopóki formularz zaliczki nie
   zbiera daty otrzymania zapłaty, ten przypadek jest pytaniem do księgowej (niżej),
   a eksport JPK_V7M nie może zostać odwieszony firmom, które wystawiają zaliczki.
8. Korekta: bez zmian w C6, okres według D35 (zmniejszająca: miesiąc wysłania
   korekty do KSeF; zwiększająca: miesiąc przyczyny, więc dopóki nie ma pola
   przyczyny, ostrzeżenie z D35).
9. Zakupy: bez zmian w C6. Prawo do odliczenia powstaje najwcześniej w okresie
   otrzymania faktury (art. 86 ust. 10 i 10b, z pamięci); dla faktur z KSeF data
   otrzymania to dzień nadania numeru KSeF, zwykle dzień wystawienia. Osobna
   reguła, osobne pytanie do księgowej (niżej).

PIT i KPiR mają inną regułę (przychód w dniu dostawy, ale nie później niż
w dniu wystawienia lub zapłaty, art. 14 ust. 1c ustawy o PIT, patrz RP-DATA-01),
więc funkcja okresu VAT nie może zastąpić dat w KPiR.

**Dlaczego.** Plik JPK_V7M ma być zgodny z deklaracją za okres, w którym powstał
obowiązek podatkowy. Dla zwykłej sprzedaży to dzień dostawy, więc najczęstszy
błąd (późna faktura) naprawia reguła 2. Tam, gdzie wyjątki z art. 19a mogą
przesunąć okres, a program nie ma danych, odmowa z wyjściem jest bezpieczniejsza
niż pomyłka w deklaracji: zła kwota podatku w złym miesiącu to zaległość z
odsetkami (M8 planu zero).

**Ryzyko.** Odmowa przy fakturze przed dostawą i przy metodzie kasowej zablokuje
plik firmie, która tak fakturuje; dlatego eksport zostaje wstrzymany do
potwierdzenia, a komunikat nazywa fakturę i mówi, co zrobić. Reguła 2 zmienia
zawartość pliku za miesiąc, który ktoś mógł już złożyć poza FaktWay.

**Pewność.** Średnia. Zasada ogólna (obowiązek w dniu dostawy, ewidencja wg okresu
obowiązku) jest wysoka; numery przepisów wyjątków „z pamięci, do potwierdzenia”.

**Co musi potwierdzić księgowa PRZED odwieszeniem JPK_V7M u klientów (złote
przypadki do testu):**

1. Sprzedaż 30.10, faktura 3.11: ewidencja za październik, `DataWystawienia`
   3.11, `DataSprzedazy` 30.10.
2. Sprzedaż 5.11, faktura 28.10, niezapłacona: czy odmowa jest właściwa, czy
   ewidencja za listopad; jak ujmuje się taką fakturę, gdy zapłata wpłynęła
   w październiku.
3. Zaliczka wystawiona w miesiącu po wpłacie: który miesiąc.
4. Faktura z metodą kasową: potwierdzenie odmowy (albo wzór miesiąca).
5. Zakup: faktura sprzedawcy z 30.10, numer KSeF z 3.11: który miesiąc.
6. Usługa ciągła z `OkresFa`: który miesiąc (potwierdzenie odmowy).

**Co wdrożyć.** `lib/exports/okres-vat.ts` (czysta funkcja, bez bazy), użyta
w `fetchInvoiceRows` (zapytanie po dacie sprzedaży z zapasem miesiąca wstecz
i przed, potem filtr funkcją) i w generatorze; czerwony test z planem:
JPK za październik z fakturą 30.10 / 3.11 oraz po jednym teście na regułę
3, 4, 5, 6. Karta zmiany prawnej R1, wpis RP w `filtr/przepisy` (pewność
średnia) dopiero po odczycie źródła; wymaga `zgoda:wiedza-prawna`. Migracji nie
trzeba.

---

### D72-agent. Go-live D1: co z fakturami przyjętymi na TEST po przejściu firmy na PROD

**Stan.** Produkcja FaktWay działa na KSeF TEST (`KSEF_ENV=test`), więc żadna
faktura FaktWay nie jest jeszcze fakturą w KSeF produkcyjnym (decyzje z 25.11,
nagłówek). Po przełączeniu KPiR, eksporty i Księgowość JDG odmawiają okresu
z przyjętą fakturą z TEST, a przypomnienia o płatności do nabywców z faktur TEST
dalej wychodzą (`docs/runbooks/go-live-ksef-prod.md`, §1 D1 i §2.2).
`ksef_environment` na fakturze ustawia tylko rola `postgres` (00117).

**Opcje.**

1. Zostawić bez oznaczenia. Odmowy i przypomnienia o fakturach, które nie są
   fakturami: odrzucone.
2. Zostawić w bazie i oznaczyć „TEST”: poza księgami, eksportami, zaległościami
   i przypomnieniami, z widocznym komunikatem.
3. Przenieść do osobnej tabeli albo zmienić `ksef_environment`: wymaga migracji
   z `UPDATE` na wierszach i ręki roli `postgres`; zgoda Bartosza, ryzyko utraty
   śladu.
4. Usunąć faktury TEST: nieodwracalne, sprzeczne z zasadą ostrożności przy danych
   fakturowych; odrzucone.

**Wybór: opcja 2.** Źródłem prawdy jest istniejąca kolumna `ksef_environment`,
bez nowej kolumny i bez migracji (numer 00227 zostaje wolny). Zasady:

1. Faktura z `ksef_environment = 'test'` (i `demo`) nie wchodzi do KPiR,
   ewidencji, eksportów (JPK_FA, CSV, V7M), Księgowości JDG, portalu księgowej,
   zaległości ani harmonogramu przypomnień. Zamiast odmowy całego okresu
   (dziś „Nie udało się wczytać KPiR”) widok liczy PROD i pokazuje jedno zdanie:
   „W tym miesiącu jest N faktur testowych (KSeF TEST). Nie są fakturami i nie
   liczą się w księgach.”
2. Lista faktur ma filtr i znacznik „TEST”; szczegóły i PDF mówią to samo (D73).
3. Faktura bez zapisanego środowiska (`NULL`) przy statusie przyjętej dalej
   zatrzymuje widok z komunikatem i ścieżką operatora (fail-closed; to jedyny
   przypadek, który nadal odmawia).
4. Przypomnienia o płatności faktur TEST wstrzymane (F1-f).
5. Numeracja: numery zużyte na TEST zostają zużyte; nowa seria na PROD nie
   powtarza numeru z TEST w tym samym roku (do potwierdzenia, niżej).

**Dlaczego.** Dokument z KSeF TEST nie ma skutków prawnych (środowisko testowe MF,
D49 z decyzji 25.11), więc nie wolno go liczyć w podatkach ani wysyłać do jego
nabywcy jako wezwania do zapłaty. Odmowa całego miesiąca blokuje firmie legalne
faktury PROD z tego samego miesiąca. Oznaczenie zachowuje ślad i nic nie niszczy.

**Ryzyko.** Klient może sądzić, że faktura z TEST została „wystawiona”. Łagodzi to
komunikat D6 przed oknem (runbook) i znacznik „TEST”. Pominięcie faktury TEST w
księgach jest bezpieczne tylko dlatego, że jest oznaczone w widoku.

**Pewność.** Średnia (techniczna wysoka; skutek prawny TEST i numeracja do
potwierdzenia).

**Co potwierdza człowiek przed przełączeniem na PROD.** Bartosz: komunikat D6
wysłany. Księgowa albo prawnik: (a) faktury z KSeF TEST nie wymagają ujęcia
w księgach (ani korekty); (b) numeracja po przejściu na PROD zachowuje ciągłość
(art. 106e ust. 1 pkt 2 wymaga kolejnego numeru, z pamięci; luka po numerach TEST
ma być dopuszczalna, a powtórzenie numeru nie). Do czasu potwierdzenia okno
przełączenia się nie odbywa.

**Co wdrożyć.** F1-b, F1-d, F1-e, F1-f z runbooka (§5) jako osobne małe PR:
filtr środowiska w `lib/reports/kpir-data.ts`, `lib/exports/data-fetcher.ts`,
`lib/ksiegowosc/*-dane.ts`, `lib/reminders/scheduler.ts`, widoki zaległości;
komunikat zamiast wyjątku na pulpicie; blokada eksportu jako błąd bez ponowienia
(F1-e). Test na bazie dla każdego widoku z fakturą TEST i PROD w tym samym
miesiącu. Aktualizacja runbooka §1 (D1: „oznaczone”) i §2.2.

---

### D73-agent. Go-live D2: QR i znak wodny w PDF faktury z TEST

**Stan.** `lib/pdf/invoice-pdf.ts` bierze znak wodny „WERSJA TESTOWA” z
`process.env.KSEF_ENV` (`testWatermark`), a kod QR z `ksefEnvForQr()` (też
`KSEF_ENV`). Po przełączeniu faktura z TEST dostaje kod QR do weryfikacji PROD
i traci znak wodny.

**Opcje.** (a) Środowisko bieżące (stan dziś). (b) Środowisko faktury
(`invoices.ksef_environment`). (c) Środowisko faktury, a gdy brak, odmowa
wydania PDF.

**Wybór: (b) z (c) tylko dla przyjętej faktury bez środowiska.** QR i znak wodny
ze środowiska faktury. Faktura z TEST po przełączeniu: QR do weryfikacji TEST
(albo bez QR) i znak „WERSJA TESTOWA”. Przyjęta faktura bez zapisanego środowiska:
PDF bez QR i z adnotacją „środowisko KSeF nieustalone”, plus wpis dla operatora.
Klucz zapisanego PDF zależy od treści QR (`pdf-storage.ts`), więc stary plik
z pamięci nie wróci.

**Dlaczego.** PDF faktury testowej wyglądający jak prawdziwa to ryzyko, które
runbook opisuje wprost („PDF faktury testowej wygląda jak prawdziwa faktura”).
Weryfikacja QR faktury z TEST na adresie PROD nie znajdzie dokumentu.

**Ryzyko.** Niskie; jedyna zmiana to odczyt środowiska z wiersza zamiast ze
zmiennej. Zadbać o to, żeby ścieżki wydania PDF (strona, mail, telefon, ZIP) brały
tę samą funkcję.

**Pewność.** Wysoka.

**Co wdrożyć.** F1-a: parametr `environment` w funkcjach QR i znaku wodnego
(`invoice-pdf.ts`, `qr-verification.ts`), test na dwóch fakturach (TEST i PROD)
przy `KSEF_ENV=production`. Migracji nie trzeba. Nie wymaga człowieka przed
włączeniem.

---

### D74-agent. C5 (S18, S19): eksport i pulpit odporne na jeden dokument

**Stan (ustalone czytaniem kodu 28.11, bez uruchamiania testów).**

- S19 (pulpit): strona `app/(dashboard)/dashboard/page.tsx` składa się z siedmiu
  slotów, które „nie odrzucają”: błąd loadera kończy się kartą błędu jednego
  slotu, reszta pulpitu się rysuje (komentarz przy `Promise.all`; testy
  `tests/unit/pulpit-jeden-odczyt.test.tsx` i pokrewne).
- S18 (eksport): odmowa dokumentu ma w treści numer faktury (`exports-generate.ts`,
  linie z komentarzami W9, krok 1.2, F12-E2b, FZ-022; klasy
  `JpkDocumentNotSupportedError` i pochodne). Eksport jednego formatu odmawia,
  inne formaty (KPiR, CSV) działają dalej (`import-stawki-vat.md`, „Co widzi klient”).

**Opcje.**

1. Uznać oba za zrobione, nic nie zmieniać.
2. Zrobić, żeby JPK i KPiR pomijały dokument z błędem i liczyły resztę, z listą
   pominiętych.
3. Uznać za zrobione i dodać jeden test oraz wpis w planie, że „reszta liczy się
   dalej” jest świadomie odrzucona.

**Wybór: opcja 3.** Opcja 2 jest niebezpieczna: JPK_V7M albo KPiR bez jednego
dokumentu to zaniżony podatek albo przychód, czyli błąd w deklaracji, który
wygląda jak poprawny plik. Pominięcie byłoby cichym błędem R1. Odmowa z numerem
faktury i wyjściem (protokół napraw, punkt 4) jest tu właściwym zachowaniem.
Zakres C5: (a) test, że jedna faktura z nieobsługiwanym stanem odmawia JPK z jej
numerem, a KPiR i CSV za ten okres się generują; (b) test pulpitu: jeden slot
z błędem odczytu nie wyłącza pozostałych (jeśli takiego testu jeszcze nie ma);
(c) wiersz w planie zero: „C5 zamknięte, S18 z odmową z nazwą dokumentu, S19 karta
błędu; pominięcie dokumentu odrzucone (M8)”.

**Ryzyko.** Klient przy jednej wadliwej fakturze nie dostaje pliku JPK; dostaje
numer faktury i wyjście. To zamierzone.

**Pewność.** Średnia: czytano kod, nie uruchamiano testów; czytelnik sprawdza,
czy test z punktu (a) już istnieje, zanim doda drugi.

**Co potwierdza człowiek.** Nic przed włączeniem (nie zmienia zachowania). Migracji
nie trzeba (numer 00228 wolny).

---

### D75-agent. C4: zdjęcie KOR_HOLD i ROZ_HOLD

**Stan.** `lib/ksef/kind-holds.ts`: korekta wstrzymana tylko przy `production`
(`isCorrectionHeldForEnv`), faktura rozliczająca (`final`) **we wszystkich
środowiskach**, zaliczka tylko przy nieznanym środowisku. W main są C1, C2 część
S6 (#926) i C3 (#931, #941); S7 i S8 z C2 czekają w #1003. H1b (automatyczna
próba każdego rodzaju na KSeF TEST) nie istnieje, a ROZ nigdy nie wyszła z
FaktWay na KSeF TEST, bo hamulec obejmuje też TEST. Runbook `hamulce-ksef.md`:
zdjęcie to jedna zmiana w kodzie, nie flaga.

**Opcje.**

1. Zdjąć oba hamulce wszędzie teraz. Bez dowodu z KSeF TEST i przy #1003 w
   kolejce: odrzucone.
2. Nie ruszać do dnia przełączenia na PROD. Bezpieczne, ale blokuje próbę ROZ na
   TEST, więc dowodu nigdy nie będzie.
3. Dwa kroki: C4-a ROZ tylko poza produkcją (TEST i demo), PROD zostaje
   wstrzymany; C4-b zdjęcie obu hamulców na PROD dopiero po liście warunków.
4. Zdjąć za wyłącznikiem per rodzaj. Nowy wyłącznik to kolejny stan do pilnowania,
   a runbook świadomie go odrzucił.

**Wybór: opcja 3.**

C4-a (teraz, bezpieczne): `isKindHeldForEnv('final', env)` zwraca `true` tylko dla
`production` i `null`; analogicznie `roz-submission-hold.ts`, kolejkowanie
(`ksef-submit-enqueue.ts`) i `submit-invoice-full.ts`, wszystkie razem, w jednym
PR, z testami czterech miejsc. Na KSeF TEST ROZ nie ma skutków prawnych, a bez
tego nie da się zebrać dowodu.

C4-b (przed przełączeniem na PROD, osobny PR, tylko gdy wszystkie warunki
spełnione):

1. #1003 (C2: sprzedawca korekty z serwera) scalony i wdrożony.
2. H1b: korekta pierwsza, druga (łańcuch), 440 i 450 oraz ROZ z jedną i z dwiema
   zaliczkami, w tym wielostawkowa, przyjęte na KSeF TEST z UPO; strażnik 0.
3. Księgowa: 10 faktur z KSeF TEST (G5) obejmujących korektę i ROZ potwierdza
   kwoty.
4. Wiersze `failed KOR_HOLD` i `ROZ_HOLD_RECONCILE` z wcześniejszych dni:
   **nie wznawiać automatycznie.** Klient dostaje „szkic, usuń, wystaw od nowa”
   (builder ponowień i tak odmawia po dacie wystawienia, decyzja b), a operator
   procedurę z runbooka. Cron I7 dalej wznawia tylko `KSEF_PAUSED`.
5. Teksty razem ze zdjęciem: `korHold`, `rozHold`, `kindHeld`
   (`ksef-send-policy.ts`), `KOR_HOLD_JOB_MESSAGE`, `ROZ_RECONCILIATION_MESSAGE`.
   Katalog 00131 (`client_message`): **bez migracji.** Poprawka tego tekstu to
   `UPDATE` na wierszach, który kontrola migracji odrzuca, a aplikacja tego
   komunikatu nie czyta; zostaje do zmiany przez Bartosza, jeśli kiedyś będzie
   potrzebna (numer 00229 wolny).
6. Pierwszy dzień na PROD: wyłącznik wszystkich wysyłek wg runbooka go-live
   (D7), pierwsza korekta i ROZ wysyła Bartosz sam z kontrolą UPO, dopiero potem
   zdjęcie wyłącznika.
7. Zapis `special_data` tylko przez serwer (00137), sprawdzony testem na bazie.

**Dlaczego.** Hamulec chroni przed wysłaniem do KSeF produkcyjnego dokumentu,
którego się nie odwołuje: błędna korekta albo ROZ to prawdziwa faktura z błędną
kwotą. Skoro produkcja jest dziś na TEST, trzymanie hamulców na PROD nic nie
kosztuje do dnia przełączenia, a zdjęcie na TEST daje dowód.

**Ryzyko.** C4-a zmienia cztery miejsca naraz; pominięcie jednego zostawia ROZ
wstrzymaną bez komunikatu (blokada bez wyjścia). Test musi sprawdzać wszystkie
cztery. C4-b przy braku któregoś warunku nie może się odbyć.

**Pewność.** Wysoka dla C4-a. Niska dla C4-b do czasu dowodu z TEST, dlatego
fail-closed.

**Co potwierdza człowiek.** Księgowa: kwoty z G5 dla korekty i ROZ. Bartosz:
okno i pierwsze faktury na PROD. Prawnik: nic dodatkowego poza planem zero (B1/B2).

---

### D76-agent. TP: oznaczenie powiązań w JPK_V7M (RP-JPK-TP-01, #998)

**Stan.** #998 dodaje `<TP>1</TP>` w wierszu sprzedaży po GTU, gdy faktura ma
`ksefMarkers.tp` (z pliku KSeF albo od człowieka przy wpisie spoza KSeF). Pole `TP`
istnieje w XSD JPK_V7M(3) w repo (`lib/exports/schemas/jpk-v7m3/schemat.xsd`, w
grupie oznaczeń po GTU, razem z SW, EE, TT_WNT, TT_D, MR_T, MR_UZ, I_42, I_63).
Wpis w rejestrze ma średnią pewność, bo treść § 10 ust. 4 rozporządzenia
przytoczono z pamięci.

**Opcje.** (a) Zostawić jak w #998. (b) Odmawiać faktury z TP (poprzednie
zachowanie): blokuje JPK firmom z powiązaniami. (c) FaktWay sam ocenia powiązania:
odrzucone, to ocena prawna (D8 planu księgowości).

**Wybór: (a).** TP wpisuje tylko flaga człowieka albo z pliku; FaktWay nie ocenia
powiązań. Dwie poprawki do zrobienia w osobnym kroku: (1) odnośnik do przepisu
w rejestrze po odczycie źródła (od 1.02.2026 obowiązuje rozporządzenie
w brzmieniu z Dz.U. 2025 poz. 1800, a D19 cytuje je jako § 10 ust. 5 dla BFK, więc
numer ustępu dla TP może być inny niż „§ 10 ust. 4” z rozporządzenia z 2019 r.);
(2) kolejność elementów: w XSD `TP` stoi po `SW` i `EE`, więc jeśli kiedyś pojawi
się SW lub EE, generator musi zachować kolejność schematu (test XSD już to łapie).

**Dlaczego.** Pominięcie oznaczenia przy fakturach z powiązaniami to błąd w
JPK; wykazanie go z flagi jest bezpieczne, bo schemat je dopuszcza, a flaga jest
decyzją podatnika.

**Ryzyko.** Zły odnośnik do przepisu w rejestrze (nie w kodzie). Flaga ustawiona
przez pomyłkę klienta daje zbędne oznaczenie.

**Pewność.** Średnia.

**Co potwierdza księgowa przed odwieszeniem JPK_V7M.** Że oznaczenie TP przy
transakcjach między podmiotami powiązanymi (art. 32 ust. 2 pkt 1 ustawy o VAT, z
pamięci) idzie do wiersza sprzedaży właśnie tak (`<TP>1</TP>`) i że pomoc dla
klienta przy polu mówi, że flagę ustawia on.

---

### D23-agent. Usunięcie i poprawka wpisu spoza KSeF

**Stan (kod).** `usunFakturaSpozaKsef` (`lib/import/outside-ksef-zapis.ts`) usuwa
wiersz, a do `audit_logs` zapisuje numer, datę wystawienia, kwoty, dzień usunięcia
i miesiące wymagające korekty (`monthsNeedingCorrection`); rola owner albo admin;
wyłącznik `outsideKsefImportEnabled` domyślnie wyłączony.

**Opcje.** (a) Zostawić D23. (b) Usunięcie miękkie (ukrycie, dane zostają w
bazie do końca okresu przechowywania). (c) Blokada usunięcia po wysłaniu JPK.

**Wybór: (a).** Wpis jest kopią dokumentu klienta, więc musi się dać poprawić;
blokada (c) zostawiłaby błąd bez wyjścia (protokół napraw, punkt 4); korektę
deklaracji składa podatnik (art. 81 § 1 Ordynacji, z decyzji z 25.11), FaktWay
ostrzega. Usunięcie miękkie (b) komplikuje wszystkie widoki i eksporty, a ślad
zapewnia audyt z kwotami, który istnieje. Metadane audytu nie zawierają nabywcy
(minimalizacja danych), co zostaje.

**Ryzyko.** Klient usunie fakturę, która była jedynym zapisem; audyt zachowuje
numer i kwoty na okres retencji audytu.

**Pewność.** Średnia.

**Warunki przed włączeniem funkcji klientom.** (1) Polityka DELETE dla
`origin = 'outside_ksef'` sprawdzona testem RLS (uwaga czytelników #990 i #991);
(2) odmowa wysłania maila z takim wpisem; (3) księgowa potwierdza tekst
ostrzeżenia o miesiącach.

---

### D24-agent. Tekst dla klienta przy wpisie spoza KSeF

**Stan (kod).** `lib/import/outside-ksef-teksty.ts`, `SPOZA_KSEF_OPIS` kończy się
zdaniem „Od 1 stycznia 2027 r. faktury dla firm wystawia się w KSeF.”

**Problem.** Zdanie sugeruje, że przed 2027 r. faktury poza KSeF są zawsze
w porządku. Decyzja D19 z 25.11 sama cytuje zestawienie MF: firmy, których
obowiązek KSeF zaczął się 1.04.2026, miały dostawy w lutym i marcu 2026 poza KSeF,
a od kwietnia 2026 obowiązek obejmuje większość firm (terminy 1.02.2026,
1.04.2026 i 1.01.2027 z nowelizacji ustawy o VAT, z pamięci, do potwierdzenia
przez prawnika). Klient z obowiązkiem od kwietnia mógłby zrozumieć, że wpisanie
faktury z maja „poza KSeF” jest w porządku.

**Opcje.** (a) Zostawić. (b) Podać oba terminy w tekście. (c) Usunąć zdanie
o terminach i powiedzieć, że ocena obowiązku należy do klienta.

**Wybór: (c).** Nowy tekst:

„Faktura dodana tutaj trafia tylko do historii FaktWay: liczy się w KPiR albo
w ewidencji przychodów, w JPK_V7M i na Pulpicie. FaktWay jej nie wystawia i nie
wysyła do KSeF. Czy dla tej sprzedaży faktura musiała być wystawiona w KSeF,
zależy od Twojej firmy i daty sprzedaży; FaktWay tego nie ocenia.”

**Dlaczego.** Tekst dalej mówi tylko, co robi aplikacja (D8 planu księgowości),
a nie podaje daty, która dla części firm jest nieprawdziwa. Bez porady i bez
trybu rozkazującego.

**Ryzyko.** Strażnik obietnic i test tekstu na sztywno trzeba zaktualizować razem
(`SPOZA_KSEF_OPIS` w testach).

**Pewność.** Średnia.

**Co potwierdza prawnik przed włączeniem.** Treść nowego zdania i że nie jest
poradą. Kod: zmiana stałej, testów i pomocy (`lib/help/*`) w osobnym PR (R2).

---

### D25-agent. Odczyt PDF faktury sprzedaży, przechowanie pliku, CSV

**Stan (kod).** `lib/import/outside-ksef-pdf-odczyt.ts` wysyła PDF do modelu
Anthropic (`getAnthropic`, ten sam limit dzienny i miesięczny co odczyt kosztów,
`checkTenantAiBudget`); wynik tylko wypełnia formularz, zapisuje człowiek. Trasa
`/api/uploads/faktura-pdf` sprawdza wyłącznik przed odczytem i zapisem. CSV „wlicz
do ksiąg” (`wliczCsvDoKsiegAction`) istnieje.

**Znalezisko.** Na liście podprocesorów (`lib/legal/subprocessors.ts`) cel
Anthropic to „odczyt danych ze zdjęć i plików dokumentów kosztowych (OCR),
propozycja kolumny KPiR, odpowiedzi asystenta w czacie pomocy”. Faktura sprzedaży
zawiera dane nabywcy, czyli osoby trzeciej; cel „dokumenty kosztowe” jej nie
obejmuje, a lista jest źródłem polityki prywatności i umowy powierzenia.

**Opcje.** (a) Zostawić D25 bez zmian. (b) Zostawić D25 i rozszerzyć opis celu
przed włączeniem. (c) Wyłączyć odczyt PDF sprzedaży, zostawić tylko ręczny wpis.

**Wybór: (b).** Decyzja D25 (odczyt tak, PDF zostaje z okresem jak dane faktury,
CSV osobno) stoi. Dodatek: przed włączeniem odczytu PDF klientom (1) cel Anthropic
w `subprocessors.ts` obejmuje „faktury sprzedaży wpisywane spoza KSeF”, (2)
rejestr czynności przetwarzania (`docs/prawne/rejestr-czynnosci-przetwarzania.md`)
i `procedura-zmiany-podprocesora.md` dostają ten sam zapis (zmiana celu u
istniejącego podprocesora, art. 28 ust. 2 RODO, z pamięci), (3) klient widzi przy
wgraniu, że plik trafia do przetworzenia przez dostawcę AI i zostanie zapisany.

**Dlaczego.** Zmiana celu przetwarzania danych osób trzecich u podprocesora
powinna być opisana tam, gdzie klient ją znajdzie. Odczyt maszynowy dalej nie
decyduje o kwotach w księgach (człowiek zapisuje).

**Ryzyko.** Niezgodność polityki z faktycznym przetwarzaniem. Odczyt jest za
wyłącznikiem, więc nic nie wychodzi do klientów.

**Pewność.** Średnia.

**Co potwierdza prawnik przed włączeniem odczytu.** Że rozszerzenie celu
wystarcza (albo wymaga powiadomienia klientów według umowy powierzenia, § 6) i
tekst komunikatu przy wgraniu.

---

### D40-agent. Okres przechowywania faktur

**Stan (kod).** `lib/retention/terminy.ts`: 10 lat od dnia wystawienia
(`LATA_PRZECHOWYWANIA_FAKTUR = 10`), po 2 latach XML trafia do archiwum, usunięcie
8 lat po archiwizacji. D40 z 25.11 decyduje: faktury klientów 10 lat od końca roku
wystawienia (art. 112aa ustawy o VAT i zasada KSeF, z decyzji z 25.11), mail 90
dni przed usunięciem; faktury FaktWay za abonament do przedawnienia zobowiązań
FaktWay (art. 70 § 1 Ordynacji), „co do zasady 5 lat od końca roku”. D40 nie jest
jeszcze wdrożone, a pierwszy termin usunięcia wypada po 2034 r.

**Opcje dla faktur klientów.** (a) Zostawić dzisiejsze „10 lat od dnia
wystawienia”. (b) D40: 10 lat od końca roku wystawienia. (c) Dłużej (np. 11 lat).

**Wybór dla klientów: (b), jak w D40.** Różnica to do roku dłużej, równa terminowi
KSeF, więc nigdy krócej niż system państwowy; (a) mogłoby skasować fakturę przed
końcem terminu KSeF; (c) przeczy ograniczeniu przechowywania (art. 5 ust. 1 lit. e
RODO).

**Opcje dla własnych faktur FaktWay.** (a) „Co do zasady 5 lat od końca roku”
liczone indywidualnie od terminu płatności podatku. (b) Stały termin: koniec roku
wystawienia plus 6 lat. (c) 10 lat jak u klientów.

**Wybór dla FaktWay: (b).** Termin indywidualny wymagałby danych o terminie
płatności podatku i bywa przedłużany (zawieszenie lub przerwanie biegu
przedawnienia, z pamięci); stały zachowawczy termin (rok wystawienia + 6 lat)
pokrywa wystawienie w grudniu, jest prosty do przetestowania i zgodny z zasadą
niekrótszego przechowywania niż wymaga przepis, a niedłuższego niż wymaga cel.
Odrzucone (c): przechowywanie własnych faktur 10 lat nie ma uzasadnienia celem.

**Ryzyko.** Termin dla FaktWay może wymagać wydłużenia, jeśli prawnik uzna, że
FaktWay (spółka) podlega też art. 74 ustawy o rachunkowości (z pamięci: 5 lat od
początku roku następującego po roku obrotowym, co mieści się w 6 latach od końca
roku wystawienia).

**Pewność.** Średnia.

**Co potwierdza prawnik przed zmianą regulaminu i polityki prywatności.** Oba
terminy i treść regulaminu (także w trakcie umowy). Kod (`terminy.ts`, mail 90
dni, link do eksportu) dopiero po potwierdzeniu, bo przed 2034 r. nic się nie
usuwa; zmiana nie ma terminu twardego.

---

## Co zostaje po tych decyzjach (kolejność dla koordynatora)

1. Bez czekania na człowieka, od razu: C4-a (ROZ poza produkcją), F1-a (D73),
   F1-b, F1-d, F1-e, F1-f (D72), C5 (D74), `okres-vat.ts` z testami (D71, eksport
   JPK_V7M i tak wstrzymany).
2. Za wyłącznikiem lub wstrzymaniem do potwierdzenia: JPK_V7M (księgowa: złote
   przypadki z D71 i TP), wpisy spoza KSeF (księgowa D23, prawnik D24 i D25),
   przełączenie na PROD (księgowa i prawnik: D72, Bartosz: komunikat D6 i okno).
3. Po spełnieniu listy z D75: C4-b przed przełączeniem na PROD.
4. Po potwierdzeniu prawnika: D40 w regulaminie, potem kod retencji.

Nowe pytania dla ludzi (do `PYTANIA-DO-KSIEGOWEJ` i prawnika, jedno zdanie każde):
okres zaliczki wystawionej po miesiącu wpłaty (D71); okres zakupu przy fakturze
z datą późniejszego nadania numeru KSeF (D71); ciągłość numeracji po faktach
z TEST (D72); numer ustępu rozporządzenia dla TP po 1.02.2026 (D76); zmiana celu
Anthropic u klientów (D25).
