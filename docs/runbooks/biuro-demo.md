# Biuro demo na bazie testowej

**Przed pokazem sprawdź dwie rzeczy:**

- **Kroki klienta wymagają telefonu albo symulatora z aplikacją FaktWay.** W przeglądarce pokażesz tylko panel biura. Bez aplikacji zacznij od kroku 6; w kroku 8 okno wymieni wtedy jedną działalność.
- **Pokaz rób najlepiej do 20. dnia miesiąca.** Potem mija termin składek za miesiąc demo i „Dziś” zaczyna się od zdania „Termin składek za … minął”.

Skrypt `scripts/demo/biuro-demo.ts` zakłada biuro „Biuro Demo”, konto biura z rolą `wlasciciel`,
dwa konta pracowników, konto jednego klienta i 60 firm: 25 działalności na ryczałcie, 20 na KPiR (12 skala, 8 liniowy) i 15 spółek.
Każda z trzech osób w biurze ma w każdej firmie rolę `accountant`, więc widać je w „Moi klienci”. Dane są zmyślone
i przy każdym uruchomieniu takie same.

Do firm skrypt dokłada dokumenty jednego miesiąca i mniejszą historię z trzech poprzednich. Domyślnie to ostatni
zakończony miesiąc, czyli ten, na którym otwiera się panel: w grudniu 2026 r. listopad, w styczniu 2027 r. grudzień.
Kwoty składek firm demo kończą się na marcu 2027 r., więc od maja 2027 r. skrypt zostaje na marcu i sam o tym pisze.
Na ekranach biura wychodzi z tego:

| Firmy | Stan w miesiącu demo |
|---|---|
| 31 działalności | gotowe do zatwierdzenia: mają obie składki i nic do obejrzenia |
| 9 działalności | czekają na odpowiedź klienta: od 1 do 3 pytań |
| 5 działalności | do decyzji biura: koszt od nowego dostawcy albo wyraźnie większy niż zwykle |
| 12 spółek | dokumenty oznaczone jako kompletne |
| 3 spółki | brakuje dokumentów |

Firmy prowadzą trzy osoby (Z-180): „Konto Demo” 20, „Zofia Przykładna” 20 i „Tadeusz Wzorek” 15, a 5 firm nie ma osoby.
Pokaz zaczyna się od widoku „Wszyscy”, więc zgadza się z tabelą. „Moi” ma na koncie biura 25 firm: 20 własnych i 5 bez osoby.

Firmy są oznaczone jako połączone z KSeF, ale nie mają danych logowania, więc nic się za nie z KSeF nie
łączy. Numery KSeF są zmyślone, a plików XML i zdjęć kosztów nie ma: pobranie
oryginału faktury demo się nie uda, a przy koszcie ze zdjęcia nie widać zdjęcia.
„Pobierz paczkę miesiąca” na „Klientach” daje więc listy faktur i kosztów, KPiR i zestawienie, a brakujące pliki XML, UPO, zdjęcia i wydruki PDF wymienia w arkuszu „Braki”. Pytania do klientów są ważne rok.
Cztery działalności mają wpisane auta i po jednym koszcie paliwa, o który skrypt już pyta, więc poranny przebieg nie dokłada pytań.

Składek, których FaktWay nie liczy, gotowym działalnościom brakuje, więc skrypt wpisuje je jako kwoty z programu biura:
zdrowotną przy skali i podatku liniowym, a społeczne wszystkim, dopóki stawki ZUS na ten rok nie mają podpisu księgowej.
Za miesiące 2027 r. wpisuje też zdrowotną przy ryczałcie, dopóki nie ma jej stawek na ten rok.
Przykład do pokazania to „Auto Serwis Gaźnikowo” (skala) ze składką zdrowotną 858,94 zł. Kwoty zdrowotnej są zmyślone.
Pozostałe działalności tych kwot nie mają: po sprawdzeniu kosztów biuro wpisuje je samo.

## Firma z kontem klienta

Całą drogę miesiąca pokazuje jedna działalność: „Remonty Gipsoria” (ryczałt, płatnik VAT, składki
preferencyjne). Konto `klient-demo@ksef-saas.test` jest jej właścicielem.

1. Klient ma dwa pytania: do którego auta jest paliwo za 284,60 zł i czym był przelew na 2 300,00 zł.
   Odpowiada na nie w aplikacji na telefon.
2. Po odpowiedziach biuro ma w tej firmie trzy pozycje do obejrzenia: koszt od nowego dostawcy, koszt o nietypowej kwocie i rachunek na 2 300,00 zł, którego klient jeszcze nie dodał.
   Odpowiedź „Nie wiem, zapytaj biuro” dokłada następny.
   Wszystkie dotyczą miesiąca demo. W bieżącym nie ma czego oglądać.
3. Po ich sprawdzeniu biuro zatwierdza miesiąc i wysyła kwoty, a klient je widzi. Kwoty składek są tylko wtedy,
   gdy sekcje składek w parametrach roku mają podpis księgowej albo kwotę wpisało biuro. Inaczej stoi tam „brak”
   z powodem, a biuro nie ma czego zatwierdzić ani wysłać.

Kwotę, której program nie poda, biuro może wpisać ze swojego programu i wtedy zatwierdza miesiąc bez czekania na podpis.
Tę drogę w panelu opisuje „Pokaz w panelu krok po kroku”, a przechodzi ją test `e2e/tests/10-biuro-demo.spec.ts`.

Tylko ta firma ma też dokumenty z bieżącego miesiąca, bo od niego zaczyna Pulpit aplikacji: dwie zapłacone sprzedaże i trzy
opisane koszty od stałych dostawców, z datami od 1. dnia miesiąca do dnia uruchomienia. Nie ma z nich pytań do klienta, a wpływów z wyciągu nie mają.
Gdy zacznie się nowy miesiąc, uruchom skrypt albo reset jeszcze raz, inaczej Pulpit znowu pokaże 0,00 zł.

Zapłacone faktury tej firmy z miesiąca demo i z historii mają wpływy z wyciągu na ekranie „Bank”. Przelewu z pytania na nim nie ma: wypływu
bez dokumentu aplikacja nie zapisuje.

Powiadomienie o pytaniach dostaje tylko ta firma i tylko wtedy, gdy przed uruchomieniem skryptu flaga `biuroEnabled` jest włączona.

## Pliki JPK_V7M do kontroli

Do ekranu „Kontrola JPK”. Skrypt zapisuje dwa pliki za miesiąc demo. Zgadzają się z dokumentami z tego samego uruchomienia:

| Opcja | Firma | Co pokaże kontrola |
|---|---|---|
| `--plik-jpk` | „Meblorytm sp. z o.o.”, 87 faktur | 86 zgodnych i jeden błąd: w pliku nie ma jednej faktury sprzedaży. Najpierw trzeba potwierdzić trzy grupy zdań |
| `--plik-jpk-klient` | „Remonty Gipsoria” | każda faktura jest w pliku z tą samą kwotą |

Plików nie wysyłaj do urzędu: firmy, osoba i kwoty są zmyślone.

## Zmienne

Skrypt czyta `.env.local`. Zmienna ustawiona w powłoce ma pierwszeństwo.

| Zmienna | Kiedy potrzebna |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | zakładanie, `--nazwa`, `--logo` |
| `KSEF_ENV` | dokumenty: `test` albo `demo`, to samo co w aplikacji na tej bazie. Przy innym środowisku aplikacja pokaże firmom dane przykładowe |
| `BIURO_DEMO_HASLO`, `BIURO_DEMO_HASLO_KLIENTA` | każde uruchomienie poza `--reset`: hasła kont `biuro-demo@ksef-saas.test` i `klient-demo@ksef-saas.test`. Konta pracowników `biuro-demo-2@ksef-saas.test` i `biuro-demo-3@ksef-saas.test` mają hasło konta biura. Skrypt haseł nie wypisuje. Nie zapisuj ich w repo |
| `DATABASE_URL` | `--reset` (połączenie Postgres z tą samą bazą) |
| `R2_*` | `--logo` i `--reset`, gdy biuro ma logo |

Baza musi mieć migracje do 00300. Biuro demo założone przed Z-180 nie ma kont pracowników, więc reset z ekranu odmówi
i poda, którego konta brakuje: uruchom raz skrypt.

## Polecenia

Założenie albo powrót do stanu początkowego, za ostatni zakończony miesiąc. Drugie uruchomienie niczego nie powiela, a przerwane dokańcza:

```bash
pnpm tsx scripts/demo/biuro-demo.ts
```

**To polecenie odtwarza dokumenty od zera.** Z 60 firm demo znikają wszystkie faktury, koszty, pytania,
odpowiedzi, zatwierdzenia i kwoty, także dodane ręcznie na pokazie, a wraca zestaw z tabeli wyżej.
Wraca też dostęp kont demo do firm, podział firm między osoby i widok „Wszyscy”. Znikają wpłaty, operacje bankowe, powiadomienia i reguły kosztów tych firm. Wracają połączenie z KSeF, profil podatkowy i włączone funkcje; inne profile i przełączniki tych firm znikają.
Gdy polecenie skończy się błędem w trakcie, część dokumentów może zniknąć: uruchom je jeszcze raz.
Po podłączeniu firmy demo do KSeF na pokazie zrób `--reset` i załóż biuro od nowa.
Uruchom je przed każdym pokazem. Firm dopisanych do biura ręcznie nie dotyka.

Inny miesiąc, zakończony i nie wcześniejszy niż kwiecień 2026 (daty się przesuwają, stany zostają te same):

```bash
pnpm tsx scripts/demo/biuro-demo.ts --miesiac 2026-10
```

Do tego pliki JPK_V7M (można podać jeden z nich). Foldery muszą istnieć, a dokumenty wracają do stanu początkowego:

```bash
pnpm tsx scripts/demo/biuro-demo.ts --plik-jpk ./spolka.xml --plik-jpk-klient ./klient.xml
```

Nazwa i logo (PNG albo JPEG do 2 MB). Zostają do następnej zmiany albo do resetu, a dokumentów to
polecenie nie zmienia, chyba że ma też `--miesiac` albo plik JPK:

```bash
pnpm tsx scripts/demo/biuro-demo.ts --nazwa "Biuro na pokaz" --logo ./logo.png
```

Usunięcie biura demo, wszystkich kont i firm razem z dokumentami:

```bash
pnpm tsx scripts/demo/biuro-demo.ts --reset
```

Gdy ktoś dopisał do biura demo inne firmy, reset odmawia i podaje ich nazwy. Z `--takze-dopisane`
usuwa też je, razem z ich danymi. Reset idzie w jednej transakcji: przy błędzie nic nie znika.

## Pokaz w panelu krok po kroku

Kolejność jest ta sama co w teście `e2e/tests/10-biuro-demo.spec.ts`. Kroki klienta są tu tylko nazwane,
a ze zrzutami opisuje je „Aplikacja klienta” niżej.

### Przygotowanie

1. Aplikacja, worker i Redis działają na bazie testowej (lokalnie `pnpm dev` i `pnpm worker:dev`). Bez workera nie działa
   reset z ekranu, a bez Redisa klient nie zaloguje się w telefonie.
   `pnpm dev` liczy stany 60 firm nawet minutę i przy tym gubi odczyty. Na pokaz używaj buildu produkcyjnego (kilka sekund).
2. Włącz obie flagi globalne na lokalnej bazie. Skrypt odmówi, gdy brakuje jej migracji z repo albo gdy zatrzymany jest
   agent, i poda powód. Panel widzi zmianę do minuty później:

   ```bash
   ./scripts/ops/panel-biura.sh wlacz --tak --lokalnie
   ```

   Po pokazie to samo z `wylacz`. Bez `--lokalnie` skrypt pracuje na produkcji ([`panel-biura.md`](panel-biura.md)), a tam na pokaz niczego się nie włącza.
3. Ustaw hasła kont (sekcja „Zmienne”) i załóż dane razem z plikiem JPK:

   ```bash
   pnpm tsx scripts/demo/biuro-demo.ts --plik-jpk ./spolka.xml
   ```

4. Zaloguj się w przeglądarce na `biuro-demo@ksef-saas.test`. Panel otwiera się na tym samym miesiącu, który wpisał skrypt.

### Kwoty według miesiąca demo

Kroki niżej podają listopad 2026. Przy innym miesiącu dokumenty i pytania są te same, a zmieniają się składki i termin:

| | listopad 2026 (pokaz w grudniu) | grudzień 2026 (pokaz w styczniu) | od stycznia do marca 2027 |
|---|---|---|---|
| Składki społeczne, krok 4 | 420,86 zł, liczy program | 420,86 zł, liczy program | 433,47 zł; dopóki stawki na 2027 r. nie mają podpisu księgowej, wpisz tę kwotę |
| Zdrowotna „Remonty Gipsoria” | 498,35 zł, liczy program | 498,35 zł, liczy program | „Brak kwoty”, dopóki nie ma stawek na 2027 r.: wpisz kwotę zmyśloną |
| Razem u klienta, krok A8 | 919,21 zł | 919,21 zł | zależy od wpisanej kwoty |
| Zdrowotna „Auto Serwis Gaźnikowo” | 858,94 zł | 858,94 zł | 858,94 zł |
| Termin | 21.12.2026 | 20.01.2027 | 22.02, 22.03 i 20.04.2027 |

### Kolejność ekranów

| Krok | Ekran | Co zrobić i co widać |
|---|---|---|
| 1 | telefon klienta | klient „Remonty Gipsoria” loguje się i odpowiada na dwa pytania |
| 2 | „Dziś” | 8 działalności czeka na odpowiedź, a 6 jest do decyzji biura (przed odpowiedziami: 9 i 5) |
| 3 | „Klienci”, „Remonty Gipsoria” | w „Odpowiedzi klienta” są obie odpowiedzi. W „Do obejrzenia” kliknij „Sprawdzone” przy nowym dostawcy, przy nietypowej kwocie i przy rachunku, którego klient nie dodał |
| 4 | ta sama strona, „Kwoty” | obie składki podał program: społeczne 420,86 zł i zdrowotną 498,35 zł. Za 2026 r. niczego nie wpisujesz. Za 2027 r. przy składce może stać „Brak kwoty”: wpisz kwotę z tabeli wyżej i kliknij „Zapisz” |
| 5 | ta sama strona, „Zatwierdzenie miesiąca” | na każde pytanie odpowiedz „Nie” i kliknij „Zatwierdź miesiąc” |
| 6 | „Klienci”, „Auto Serwis Gaźnikowo” | nie ma nic do obejrzenia, są obie kwoty: 420,86 zł z programu FaktWay i 858,94 zł, czyli zdrowotna z programu biura. Kliknij „Zatwierdź miesiąc”; gdy nad przyciskiem są pytania, najpierw odpowiedz „Nie” |
| 7 | „Klienci”, „Meblorytm sp. z o.o.”, link „Porównaj plik JPK_V7M z fakturami z KSeF” | wgraj `spolka.xml` i zaznacz trzy potwierdzenia: „86 z 87 zgodne; jednej faktury z KSeF nie ma w pliku”. „Zapisz wynik” wpisuje to na listę kontrolną |
| 8 | „Klienci”, „Wyślij klientom” | okno wymienia obie działalności z kwotami i terminem 21.12.2026. „Wyślij kwoty” wysyła. Konto klienta ma tylko pierwsza, więc przy drugiej okno pisze, że nikt ich jeszcze nie zobaczy |
| 9 | telefon klienta | klient widzi 420,86 zł i 498,35 zł z terminem i oznacza je jako zapłacone |
| 10 | „Statystyki” | napis „Liczby przykładowe” stoi nad liczbami |
| 11 | „Dane demo”, „Zresetuj dane demo” | wybierz miesiąc i potwierdź. Po „Dane przywrócone…” klient ma znowu dwa pytania i żadnych kwot |

### Gdy krok się nie uda

- **Nie ma linku „Panel biura”:** flaga `biuroEnabled` jest wyłączona (krok 2 przygotowania) albo serwer pamięta jeszcze poprzednią wartość. Odczekaj minutę i odśwież stronę.
- **Klient nie ma pytań w telefonie:** sprawdź flagi: `./scripts/ops/panel-biura.sh stan --lokalnie`. Gdy obie są włączone, ktoś już na nie odpowiedział: zrób reset.
- **Telefon odmawia logowania:** „chwilowo niedostępne” znaczy brak Redisa, „zbyt wiele prób” mija po 15 minutach bez następnej próby.
- **„Zatwierdź miesiąc” jest nieaktywne:** powody stoją nad przyciskiem: w „Nie można jeszcze zatwierdzić”, a pod tą listą także brak odpowiedzi na pytania i kwota wpisana w polu, której nikt nie zapisał.
- **Kontrola JPK pokazuje inne liczby:** plik jest z innego uruchomienia skryptu albo z innego miesiąca. Załóż dane i plik jeszcze raz poleceniem z przygotowania.
- **Okno wysyłki nie wymienia firmy albo podaje powód:** jej miesiąc nie jest zatwierdzony albo dane zmieniły się po zatwierdzeniu. Wróć do kroku 5 albo 6.
- **Reset trwa kilka minut albo kończy się błędem:** patrz „Reset w tle” niżej. Bez workera przywraca dane polecenie z przygotowania.
- **Cokolwiek innego:** reset i pokaz od kroku 1. Zaczyna się wtedy zawsze od tego samego stanu.

### Aplikacja klienta

Kroki klienta z tabeli wyżej (1, 9 i 11) w aplikacji na iPhone'a, na przemian z panelem. Zrzuty są z symulatora
iPhone 17e z 25 grudnia 2026 r., a zrzuty Pulpitu z 27 grudnia, dlatego terminy z 21 grudnia już na nich minęły.

#### Przygotowanie aplikacji

1. Aplikacja musi już być w symulatorze. Gdy jej nie ma, zbuduj ją według [`mobile/AGENTS.md`](../../mobile/AGENTS.md),
   zanim uruchomisz cokolwiek innego, i zamknij Xcode. Na Macu z 16 GB build w Xcode, build strony i start bazy idą po kolei, nigdy razem.
2. Potem „Przygotowanie” wyżej: baza, strona, worker, Redis i dane demo. Symulator włącz dopiero po zbudowaniu strony.
   Bez logo aplikacja pokazuje samą nazwę biura. Logo dodaje `--logo` (sekcja „Polecenia”). Reset z ekranu „Dane demo” go nie usuwa, a polecenie `--reset` tak.
3. Ustaw w powłoce albo w `mobile/.env.local` (poza gitem) trzy zmienne. Bez adresu i klucza bazy aplikacja działa na danych przykładowych zamiast demo.

   | Zmienna | Wartość |
   |---|---|
   | `EXPO_PUBLIC_API_URL` | adres strony z „Przygotowania” |
   | `EXPO_PUBLIC_SUPABASE_URL` | to samo co `NEXT_PUBLIC_SUPABASE_URL` strony |
   | `EXPO_PUBLIC_SUPABASE_ANON_KEY` | to samo co `NEXT_PUBLIC_SUPABASE_ANON_KEY` strony |

4. W katalogu `mobile/` uruchom serwer aplikacji, a potem otwórz FaktWay w symulatorze.
   Po zmianie zmiennych uruchom go od nowa, a FaktWay zamknij i otwórz jeszcze raz. Inny port niż 8081 opisuje `mobile/AGENTS.md`, „Pułapki”.

   ```bash
   pnpm start
   ```

#### Kolejność ekranów w aplikacji

**A1. Klient loguje się** na `klient-demo@ksef-saas.test` hasłem ze zmiennej `BIURO_DEMO_HASLO_KLIENTA`.
Gdy iPhone zapyta, czy zachować hasło, albo aplikacja zaproponuje Face ID, wybierz „Nie teraz”.

<img src="biuro-demo/01-logowanie.jpg" width="260" alt="Logowanie: e-mail konta demo i ukryte hasło">

**A2. Pulpit** ma na górze znak biura, a niżej „2 pytania od biura”. Po przewinięciu w dół, w „Nadchodzące”, stoi „Biuro jeszcze nie wysłało kwot za listopad 2026”.
Karta wyniku liczy bieżący miesiąc: sprzedaż 7850,00 zł, koszty 896,00 zł i wynik 6954,00 zł, zawsze te same.

<img src="biuro-demo/02-pulpit.jpg" width="260" alt="Pulpit z dwoma pytaniami"> <img src="biuro-demo/02-pulpit-ciemny.jpg" width="260" alt="Pulpit w trybie ciemnym">

Liczby miesiąca demo pokazują „Więcej”, „Analizy” po wybraniu listopada 2026 ikoną kalendarza: sprzedaż 21,6 tys. zł netto.

<img src="biuro-demo/03-analizy-listopad.jpg" width="260" alt="Analizy, sprzedaż za listopad 2026">

**A3. „Księgowość” przed wysłaniem kwot** mówi, że biuro ich jeszcze nie wysłało. Tak samo jest po zatwierdzeniu miesiąca, dopóki biuro nie kliknie „Wyślij kwoty”.

<img src="biuro-demo/04-przed-wyslaniem.jpg" width="260" alt="Księgowość bez kwot od biura">

**A4. Pierwsze pytanie.** Na Pulpicie dotknij „2 pytania od biura”. Przy paliwie za 284,60 zł wybierz „Bus dostawczy”.

<img src="biuro-demo/05-pytanie-auto.jpg" width="260" alt="Pytanie o auto"> <img src="biuro-demo/05-pytanie-auto-ciemny.jpg" width="260" alt="Pytanie o auto w trybie ciemnym">

**A5. Drugie pytanie** otwiera się samo. Przy przelewie na 2300,00 zł wybierz „Podwykonawca, mam rachunek”. Aplikacja poprosi o zdjęcie rachunku: dotknij „Gotowe”.

<img src="biuro-demo/06-pytanie-przelew.jpg" width="260" alt="Pytanie o przelew">

**A6. „Odpowiedzi zapisane”** (na zrzucie jest jeszcze dawny tytuł) znaczy, że obie odpowiedzi są zapisane. Dotknij „Wróć na Pulpit”.

<img src="biuro-demo/07-koniec-pytan.jpg" width="260" alt="Koniec pytań">

**Panel biura, kroki od 2 do 8** z tabeli wyżej: odpowiedzi klienta, zatwierdzenie i „Wyślij klientom”.

**A7. Kwoty na Pulpicie.** Przejdź na inną zakładkę i wróć na Pulpit. W „Nadchodzące” są dwie karty: 420,86 zł i, po przesunięciu w bok, 498,35 zł.

<img src="biuro-demo/08-pulpit-po-wyslaniu.jpg" width="260" alt="Pulpit z kwotami od biura">

**A8. „Do zapłaty”** w zakładce „Księgowość”: razem 919,21 zł, termin 21 grudnia i znak biura pod kwotami. Podatek dochodowy i VAT mają napis „policzy biuro”.

<img src="biuro-demo/09-do-zaplaty.jpg" width="260" alt="Do zapłaty po wysłaniu kwot"> <img src="biuro-demo/09-do-zaplaty-ciemny.jpg" width="260" alt="Do zapłaty w trybie ciemnym">

**A9. „Zapłacone”.** Dotknij składki, a w „Dane do przelewu” wybierz „Oznacz jako zapłacone”. Arkusz sam się zamyka. Zrób to samo z drugą składką.

<img src="biuro-demo/10-przelew.jpg" width="260" alt="Dane do przelewu"> <img src="biuro-demo/11-zaplacone.jpg" width="260" alt="Obie składki zapłacone">

**Dodatkowo: poprawka wysłanej kwoty.** W panelu wpisz klientowi inną kwotę składek społecznych, odpowiedz jeszcze raz „Nie” na pytania,
kliknij „Zatwierdź ponownie”, a potem „Wyślij klientom”. Klient widzi nową kwotę, pod nią poprzednią, już zapłaconą, i zdanie, żeby o dopłatę albo zwrot zapytał biuro.

<img src="biuro-demo/12-poprawka.jpg" width="260" alt="Zmieniona kwota po zapłacie">

**Panel biura, kroki 10 i 11:** „Statystyki”, a potem „Zresetuj dane demo”.

**A10. Po resecie** przejdź na inną zakładkę i wróć na Pulpit. Klient ma znowu dwa pytania i zostaje zalogowany. Kwot nie ma: w „Nadchodzące” i w „Księgowości” stoi to samo zdanie co w krokach A2 i A3.

<img src="biuro-demo/13-po-resecie.jpg" width="260" alt="Pulpit po resecie">

#### Gdy krok w aplikacji się nie uda

- **„Nie możemy się połączyć” albo „Bez internetu”:** strona albo baza nie działa, albo zmienna ma zły adres. Gdy nie działały, uruchom je i spróbuj ponownie. Po zmianie zmiennej uruchom od nowa serwer aplikacji, a FaktWay zamknij i otwórz jeszcze raz.
- **„Coś poszło nie tak” przy logowaniu:** brakuje `EXPO_PUBLIC_API_URL`. Dalej jak wyżej.
- **Zamiast logowania jest blokada, aplikacja pyta o kod 2FA albo w „Więcej” stoi inna firma niż „Remonty Gipsoria”:** aplikacja nie ma adresu albo klucza bazy i działa na danych przykładowych. Ustaw zmienne i zrób to samo co wyżej. Gdy zmienne są dobre, wyloguj się w „Więcej”: to było inne konto.
- **Kwoty albo pytania są sprzed zmiany w panelu:** pociągnij ekran w dół albo przejdź na inną zakładkę i wróć.
- **Przy kwotach stoi „Termin minął”:** pokaz jest po terminie z tabeli „Kwoty według miesiąca demo”. Kwoty są poprawne.
- **Aplikacja pisze o późniejszym miesiącu niż panel:** dane są z poprzedniego miesiąca albo z `--miesiac`. Bez wysłanych kwot aplikacja mówi zawsze o miesiącu poprzedzającym dzisiejszy,
  a po wysłaniu starszego dopisuje, że na nowszy biuro jeszcze nie wysłało kwot. Zrób reset za ostatni zakończony miesiąc albo wybierz starszy ikoną kalendarza w „Księgowości”.
- **„Kwoty na tym ekranie były nieaktualne”:** biuro zmieniło kwotę, gdy klient miał otwarty arkusz. Zapłata się nie zapisała: sprawdź nową kwotę i zapisz ją jeszcze raz.
- **W „Więcej” przy KSeF jest „Niepołączony”:** aplikacja i dane demo mają inne `KSEF_ENV` albo firma nie należy do biura demo. Ustaw jedno środowisko i zrób reset.
  Firma demo ma na ekranie „KSeF” samo „Skonfigurowano połączenie”, bez daty, bo certyfikatu nie ma. Faktury z niej nie wyślesz: serwer odmawia. Nie próbuj tego na pokazie.
- **Aplikacja odmawia logowania albo nie ma pytań:** patrz „Gdy krok się nie uda” wyżej.

### Ten sam pokaz jako test

Test korzysta z działającej już aplikacji, workera i Redisa. Biuro demo nie może być wtedy założone: test zakłada je sam,
a potem usuwa i przywraca flagi.

```bash
E2E_SKIP_WEBSERVER=1 E2E_BASE_URL=http://localhost:3000 pnpm exec playwright test e2e/tests/10-biuro-demo.spec.ts --project=chromium --retries=0
```

## Reset w tle

To samo przywracanie działa też jako zadanie workera (kolejka `biuro.demo-reset.requested`), bez terminala i bez
haseł. Uruchamia je przycisk „Zresetuj dane demo” na ekranie „Dane demo” (właściciel biura demo). Zadanie usuwa i wpisuje to samo co polecenie bez opcji, a nazwa i logo
biura oraz konta zostają, więc osoba prowadząca pokaz nie jest wylogowana. Biuro musi już istnieć: zakłada je skrypt.

- **Działa tylko poza produkcją.** Aplikacja i worker potrzebują `APP_ENV` ze znacznikiem środowiska testowego
  (`lib/security/environment.ts`). Serwer bez znacznika liczy się jak produkcja i zadanie odmawia. Worker potrzebuje też `KSEF_ENV`.
- **Najwyżej jeden reset naraz.** Drugie zlecenie nie trafia do kolejki. Blokada nie obejmuje skryptu z terminala:
  nie uruchamiaj go w trakcie resetu.
- **Dawne logo.** Ekran „Dane demo” zapisuje każde logo pod nowym kluczem. Reset po przywróceniu danych usuwa z magazynu
  wszystkie logo biura demo poza bieżącym. Gdy magazyn nie odpowiada, dane i tak wracają, a pliki usunie następny reset;
  w logu workera jest wtedy „dawne logo demo zostało w magazynie”.
- **„Trwa” od kilku minut** znaczy zwykle, że worker nie działa albo właśnie wstaje. Zadanie przerwane razem
  z workerem wraca samo po 1 do 4 minut i zaczyna od zera.
- **„Moduł zatrzymany globalnie (killKsiegowosc)”**: przy zatrzymanej księgowości stany firm byłyby inne. Reset odmawia
  i niczego nie usuwa. Wyłącz stop w tabeli `global_feature_flags` bazy testowej i uruchom go jeszcze raz.
- **Błąd** ma powód z listy niżej, a inny tekst to błąd techniczny. Po błędzie w trakcie część dokumentów może zniknąć: uruchom reset jeszcze raz.

## Kiedy skrypt odmawia

- **„Brakuje zmiennej …”**: ustaw zmienną z komunikatu. Przy brakującym haśle nic jeszcze nie zostało zapisane.
- **„Pytania firmy … nie powstały”**: dokumenty są już nowe, a część pytań może nie istnieć. Uruchom skrypt jeszcze raz.
- **„wskazuje produkcję”**: adres bazy albo magazynu plików jest w naszej domenie albo na serwerze
  z `.agents/infra.env`, albo środowisko ma znacznik `production`. Popraw `.env.local`.
- **„bez pełnego .agents/infra.env”**: adres jest zdalny, a skrypt nie zna adresów produkcji.
  Bez tego pliku działa tylko baza na tym komputerze.
- **„nie ma znacznika demo”**: biuro o stałym identyfikatorze ma w bazie `demo = false`.
  Sprawdź, kto to zmienił, zanim ruszysz dalej.
- **„ma fakturę … wysłaną albo czekającą na wysyłkę do KSeF”** (zakładanie dokumentów
  i `--reset`): takiej faktury baza nie pozwala usunąć żadnej roli. Biura demo nie da się wtedy
  usunąć osobno, trzeba postawić bazę testową od nowa (lokalnie `pnpm db:local reset`, kasuje całą lokalną bazę). Na firmach demo nie wysyłaj faktur do KSeF.
- **„Ustaw KSEF_ENV”**: bez tej zmiennej nie wiadomo, w którym środowisku firmy mają być połączone z KSeF.
- **„Wyłącznik killFloAgent jest włączony”**: bez agenta FLO nie powstaną pytania do klientów. Wyłącz go
  na bazie testowej (`/admin`) i uruchom skrypt jeszcze raz. Dokumenty są nietknięte.
- **„ma dane poza firmami biura demo”** (`--reset`): na konto z komunikatu wskazują wiersze tabel z komunikatu,
  np. skrzynka na koszty innej firmy. Aplikacja ich nie usuwa: usuń je albo przepisz na inne konto
  w bazie testowej i powtórz reset, albo postaw bazę od nowa.
- **„plik logo został w magazynie”** (`--reset`): dane są usunięte, został sam plik. Usuń go z magazynu
  pod podanym kluczem.

**Tunel SSH do produkcji ma adres lokalny i skrypt go nie rozpozna.** Przed uruchomieniem zamknij
tunele do bazy.

## Zmiana hasła konta

Skrypt nie zmienia hasła istniejącego konta: zmienna z innym hasłem nic wtedy nie robi. Zrób `--reset` i załóż biuro od nowa.
