# Biuro demo na bazie testowej

Skrypt `scripts/demo/biuro-demo.ts` zakłada biuro „Biuro Demo”, jedno konto z rolą `wlasciciel`
i 60 firm: 25 działalności na ryczałcie, 20 na KPiR (12 skala, 8 liniowy) i 15 spółek.
Konto ma w każdej firmie rolę `accountant`, więc widać je w „Moi klienci”. Dane są zmyślone
i przy każdym uruchomieniu takie same.

Do firm skrypt dokłada dokumenty jednego miesiąca (domyślnie listopad 2026) i mniejszą historię z trzech
poprzednich. Na ekranach biura wychodzi z tego:

| Firmy | Stan w miesiącu demo |
|---|---|
| 31 działalności | gotowe do zatwierdzenia |
| 9 działalności | czekają na odpowiedź klienta: 1-2 pytania o koszt ze zdjęcia |
| 5 działalności | do decyzji biura: koszt od nowego dostawcy albo wyraźnie większy niż zwykle |
| 12 spółek | dokumenty oznaczone jako kompletne |
| 3 spółki | brakuje dokumentów |

Firmy są oznaczone jako połączone z KSeF, ale nie mają danych logowania, więc nic się za nie z KSeF nie
łączy. Numery KSeF są zmyślone, a plików XML i zdjęć kosztów nie ma: pobranie
oryginału faktury demo się nie uda, a przy koszcie ze zdjęcia nie widać zdjęcia. Pytania do klientów są ważne rok.

## Zmienne

Skrypt czyta `.env.local`. Zmienna ustawiona w powłoce ma pierwszeństwo.

| Zmienna | Kiedy potrzebna |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | zakładanie, `--nazwa`, `--logo` |
| `KSEF_ENV` | dokumenty: `test` albo `demo`, to samo co w aplikacji na tej bazie. Przy innym środowisku aplikacja pokaże firmom dane przykładowe |
| `BIURO_DEMO_HASLO` | pierwsze uruchomienie: hasło konta `biuro-demo@ksef-saas.test`. Nie zapisuj go w repo |
| `DATABASE_URL` | `--reset` (połączenie Postgres z tą samą bazą) |
| `R2_*` | `--logo` i `--reset`, gdy biuro ma logo |

Baza musi mieć migracje do 00245.

## Polecenia

Założenie albo powrót do stanu początkowego. Drugie uruchomienie niczego nie powiela, a przerwane dokańcza:

```bash
pnpm tsx scripts/demo/biuro-demo.ts
```

**To polecenie odtwarza dokumenty od zera.** Z 60 firm demo znikają wszystkie faktury, koszty, pytania,
odpowiedzi, zatwierdzenia i kwoty, także dodane ręcznie na pokazie, a wraca zestaw z tabeli wyżej.
Wracają też połączenie z KSeF, profil podatkowy i włączone funkcje; inne profile i przełączniki tych firm znikają.
Gdy polecenie skończy się błędem w trakcie, część dokumentów może zniknąć: uruchom je jeszcze raz.
Po podłączeniu firmy demo do KSeF na pokazie zrób `--reset` i załóż biuro od nowa.
Uruchom je przed każdym pokazem. Firm dopisanych do biura ręcznie nie dotyka.

Inny miesiąc, zakończony i nie wcześniejszy niż kwiecień 2026 (daty się przesuwają, stany zostają te same):

```bash
pnpm tsx scripts/demo/biuro-demo.ts --miesiac 2026-10
```

Nazwa i logo (PNG albo JPEG do 2 MB). Zostają do następnej zmiany albo do resetu, a dokumentów to
polecenie nie zmienia, chyba że ma też `--miesiac`:

```bash
pnpm tsx scripts/demo/biuro-demo.ts --nazwa "Biuro na pokaz" --logo ./logo.png
```

Usunięcie biura demo, jego konta i firm razem z dokumentami:

```bash
pnpm tsx scripts/demo/biuro-demo.ts --reset
```

Gdy ktoś dopisał do biura demo inne firmy, reset odmawia i podaje ich nazwy. Z `--takze-dopisane`
usuwa też je, razem z ich danymi. Reset idzie w jednej transakcji: przy błędzie nic nie znika.

## Kiedy skrypt odmawia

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
- **„ma dane poza firmami biura demo”** (`--reset`): na konto demo wskazują wiersze tabel z komunikatu,
  np. skrzynka na koszty innej firmy. Aplikacja ich nie usuwa: usuń je albo przepisz na inne konto
  w bazie testowej i powtórz reset, albo postaw bazę od nowa.
- **„plik logo został w magazynie”** (`--reset`): dane są usunięte, został sam plik. Usuń go z magazynu
  pod podanym kluczem.

**Tunel SSH do produkcji ma adres lokalny i skrypt go nie rozpozna.** Przed uruchomieniem zamknij
tunele do bazy.

## Zmiana hasła konta

Skrypt nie zmienia hasła istniejącego konta. Zrób `--reset` i załóż biuro od nowa.
