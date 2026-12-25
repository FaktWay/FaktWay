# Biuro demo na bazie testowej

Skrypt `scripts/demo/biuro-demo.ts` zakłada biuro „Biuro Demo”, konto biura z rolą `wlasciciel`,
konto jednego klienta i 60 firm: 25 działalności na ryczałcie, 20 na KPiR (12 skala, 8 liniowy) i 15 spółek.
Konto biura ma w każdej firmie rolę `accountant`, więc widać je w „Moi klienci”. Dane są zmyślone
i przy każdym uruchomieniu takie same.

Do firm skrypt dokłada dokumenty jednego miesiąca (domyślnie listopad 2026) i mniejszą historię z trzech
poprzednich. Na ekranach biura wychodzi z tego:

| Firmy | Stan w miesiącu demo |
|---|---|
| 31 działalności | gotowe do zatwierdzenia: mają obie składki i nic do obejrzenia |
| 9 działalności | czekają na odpowiedź klienta: od 1 do 3 pytań |
| 5 działalności | do decyzji biura: koszt od nowego dostawcy albo wyraźnie większy niż zwykle |
| 12 spółek | dokumenty oznaczone jako kompletne |
| 3 spółki | brakuje dokumentów |

Firmy są oznaczone jako połączone z KSeF, ale nie mają danych logowania, więc nic się za nie z KSeF nie
łączy. Numery KSeF są zmyślone, a plików XML i zdjęć kosztów nie ma: pobranie
oryginału faktury demo się nie uda, a przy koszcie ze zdjęcia nie widać zdjęcia. Pytania do klientów są ważne rok.
Cztery działalności mają wpisane auta i po jednym koszcie paliwa, o który skrypt już pyta, więc poranny przebieg nie dokłada pytań.

Składek, których FaktWay nie liczy, gotowym działalnościom brakuje, więc skrypt wpisuje je jako kwoty z programu biura:
zdrowotną przy skali i podatku liniowym, a społeczne wszystkim, dopóki stawki ZUS na ten rok nie mają podpisu księgowej.
Przykład do pokazania to „Auto Serwis Gaźnikowo” (skala) ze składką zdrowotną 858,94 zł. Kwoty zdrowotnej są zmyślone.
Pozostałe działalności tych kwot nie mają: po sprawdzeniu kosztów biuro wpisuje je samo.

## Firma z kontem klienta

Całą drogę miesiąca pokazuje jedna działalność: „Remonty Gipsoria” (ryczałt, płatnik VAT, składki
preferencyjne). Konto `klient-demo@ksef-saas.test` jest jej właścicielem.

1. Klient ma dwa pytania: do którego auta jest paliwo za 284,60 zł i czym był przelew na 2 300,00 zł.
   Odpowiada na nie w aplikacji na telefon.
2. Po odpowiedziach biuro ma w tej firmie dwa wyjątki do obejrzenia: koszt od nowego dostawcy i koszt o nietypowej kwocie.
   Odpowiedź „Nie wiem, zapytaj biuro” dokłada następny.
3. Po ich sprawdzeniu biuro zatwierdza miesiąc i wysyła kwoty, a klient je widzi. Kwoty składek są tylko wtedy,
   gdy sekcje składek w parametrach roku mają podpis księgowej. Bez podpisu stoi tam „brak” z powodem,
   a biuro nie ma czego zatwierdzić ani wysłać.

Ta droga zadziała na ekranach dopiero po zadaniach panelu i aplikacji z `docs/budowa/zadania.json` (między innymi
Z-030, Z-031 i Z-035). Do tego czasu przechodzi ją test `tests/rls-biuro-demo-pytania.test.ts`.

Zapłacone faktury tej firmy mają wpływy z wyciągu na ekranie „Bank”. Przelewu z pytania na nim nie ma: wypływu
bez dokumentu aplikacja nie zapisuje.

Powiadomienie o pytaniach dostaje tylko ta firma i tylko wtedy, gdy przed uruchomieniem skryptu flaga `biuroEnabled` jest włączona.

## Pliki JPK_V7M do kontroli

Ekran kontroli doda zadanie Z-032. Skrypt zapisuje dwa pliki za miesiąc demo. Zgadzają się z dokumentami z tego samego uruchomienia:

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
| `BIURO_DEMO_HASLO`, `BIURO_DEMO_HASLO_KLIENTA` | każde uruchomienie poza `--reset`: hasła kont `biuro-demo@ksef-saas.test` i `klient-demo@ksef-saas.test`. Skrypt ich nie wypisuje. Nie zapisuj ich w repo |
| `DATABASE_URL` | `--reset` (połączenie Postgres z tą samą bazą) |
| `R2_*` | `--logo` i `--reset`, gdy biuro ma logo |

Baza musi mieć migracje do 00271.

## Polecenia

Założenie albo powrót do stanu początkowego. Drugie uruchomienie niczego nie powiela, a przerwane dokańcza:

```bash
pnpm tsx scripts/demo/biuro-demo.ts
```

**To polecenie odtwarza dokumenty od zera.** Z 60 firm demo znikają wszystkie faktury, koszty, pytania,
odpowiedzi, zatwierdzenia i kwoty, także dodane ręcznie na pokazie, a wraca zestaw z tabeli wyżej.
Wraca też dostęp kont demo do firm. Znikają wpłaty, operacje bankowe, powiadomienia i reguły kosztów tych firm. Wracają połączenie z KSeF, profil podatkowy i włączone funkcje; inne profile i przełączniki tych firm znikają.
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

Usunięcie biura demo, obu kont i firm razem z dokumentami:

```bash
pnpm tsx scripts/demo/biuro-demo.ts --reset
```

Gdy ktoś dopisał do biura demo inne firmy, reset odmawia i podaje ich nazwy. Z `--takze-dopisane`
usuwa też je, razem z ich danymi. Reset idzie w jednej transakcji: przy błędzie nic nie znika.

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
  i niczego nie usuwa. Wyłącz stop na bazie testowej (`/admin/flags`) i uruchom go jeszcze raz.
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
