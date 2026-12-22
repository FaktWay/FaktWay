# Biuro demo na bazie testowej

Skrypt `scripts/demo/biuro-demo.ts` zakłada biuro „Biuro Demo”, jedno konto z rolą `wlasciciel`
i 60 firm: 25 działalności na ryczałcie, 20 na KPiR (12 skala, 8 liniowy) i 15 spółek.
Konto ma w każdej firmie rolę `accountant`, więc widać je w „Moi klienci”. Dane są zmyślone
i przy każdym uruchomieniu takie same. Dokumentów, kosztów i operacji skrypt nie zakłada.

## Zmienne

Skrypt czyta `.env.local`. Zmienna ustawiona w powłoce ma pierwszeństwo.

| Zmienna | Kiedy potrzebna |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | zakładanie, `--nazwa`, `--logo` |
| `BIURO_DEMO_HASLO` | pierwsze uruchomienie: hasło konta `biuro-demo@ksef-saas.test`. Nie zapisuj go w repo |
| `DATABASE_URL` | `--reset` (połączenie Postgres z tą samą bazą) |
| `R2_*` | `--logo` i `--reset`, gdy biuro ma logo |

Baza musi mieć migrację 00243.

## Polecenia

Założenie albo uzupełnienie. Drugie uruchomienie niczego nie powiela, a przerwane dokańcza:

```bash
pnpm tsx scripts/demo/biuro-demo.ts
```

Nazwa i logo (PNG albo JPEG do 2 MB). Zostają do następnej zmiany albo do resetu:

```bash
pnpm tsx scripts/demo/biuro-demo.ts --nazwa "Biuro na pokaz" --logo ./logo.png
```

Usunięcie biura demo, jego konta i firm:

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
- **„ma fakturę … wysłaną albo czekającą na wysyłkę do KSeF”** (`--reset`): takiej faktury baza nie
  pozwala usunąć żadnej roli. Biura demo nie da się wtedy usunąć osobno, trzeba postawić bazę testową
  od nowa (lokalnie `pnpm db:local reset`, kasuje całą lokalną bazę). Na firmach demo nie wysyłaj faktur do KSeF.
- **„ma dane poza firmami biura demo”** (`--reset`): na konto demo wskazują wiersze tabel z komunikatu,
  np. skrzynka na koszty innej firmy. Aplikacja ich nie usuwa: usuń je albo przepisz na inne konto
  w bazie testowej i powtórz reset, albo postaw bazę od nowa.
- **„plik logo został w magazynie”** (`--reset`): dane są usunięte, został sam plik. Usuń go z magazynu
  pod podanym kluczem.

**Tunel SSH do produkcji ma adres lokalny i skrypt go nie rozpozna.** Przed uruchomieniem zamknij
tunele do bazy.

## Zmiana hasła konta

Skrypt nie zmienia hasła istniejącego konta. Zrób `--reset` i załóż biuro od nowa.
