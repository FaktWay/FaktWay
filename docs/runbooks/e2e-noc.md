# Pełny zestaw E2E w nocy

> Etap 0, zadanie C1 (`docs/budowa/etap-0.md`). Bez serwera prób: pełny zestaw
> w przeglądarce biegnie co noc w GitHub Actions. Powiązane:
> [`stop-srodowiska-prob.md`](stop-srodowiska-prob.md) (C3).

## Co biegnie i kiedy

Workflow „E2E: pełny zestaw (noc)” (`.github/workflows/e2e-noc.yml`) co noc
o 00:17 UTC (01:17 zimą, 02:17 latem w Warszawie), na `main`:

1. świeży lokalny Supabase na maszynie GitHuba i migracje z repo,
2. build produkcyjny aplikacji i `next start`,
3. worker pg-boss (`pnpm worker:dev`, ten sam CMD co na produkcji) na tej
   samej bazie, bez cronów,
4. cały projekt `chromium` Playwrighta (z `setup`), bez ponowień.

Skrypt to ten sam `scripts/ci/e2e-dymny.sh` co zestaw dymny na PR, tylko
z `E2E_ZESTAW=pelny`. Konta i firmy zakładają same testy, z adresami
`@ksef-saas.test` i zmyślonym NIP-em (`fictionalNip`). Bez sekretów
repozytorium, bez produkcji. KSeF, poczta, GUS i AI są atrapami (`E2E_MOCK_*`).

Workflow biegnie też na PR, który zmienia sam workflow, jego skrypty (także
`scripts/ci/e2e-dymny.sh`), testy w `e2e/` albo `playwright.config.ts`. Kontrola nie jest wymagana, ale
`scal-pr.sh` odmawia przy każdej czerwonej, więc taki PR przechodzi dopiero
przy zielonym pełnym zestawie.

Bramka Turnstile działa na publicznych kluczach testowych Cloudflare (zawsze
przechodzą), więc przebieg wychodzi do `challenges.cloudflare.com` (widżet
i siteverify). Zestaw dymny ich nie ma i omija bramkę nagłówkiem tylko przy
logowaniu.

VIES, biała lista MF i NBP mają zaślepki (Z-001): zmienna
`USLUGI_ZEWNETRZNE=zaslepki` przełącza `lib/validation/vies-client.ts`,
`lib/validation/whitelist-client.ts` i `lib/nbp/client.ts` na stałe odpowiedzi
bez sieci (`lib/e2e/uslugi-zewnetrzne.ts`): każdy poprawny NIP to czynny
podatnik z jednym rachunkiem, każdy numer VIES jest ważny, kursy NBP są stałe
dla EUR, USD, GBP, CHF i CZK z dni roboczych (bez weekendów i świąt), a rachunek
ma poprawne cyfry kontrolne NRB. Zmienną ustawia
workflow nocy (`scripts/ci/e2e-dymny.sh`, dla aplikacji i workera). Skrypt
to maszyneria, więc wpis dodaje osobny PR z gałęzi `ustawienia/*`; dopóki go
nie ma na `main`, noc biegnie bez zaślepek i dalej woła te usługi. Zmienna działa tylko obok
znacznika środowiska testowego (`APP_ENV=test`, który skrypt już ustawia). Bez
niego, przy znaczniku produkcji albo przy innej wartości niż `zaslepki` każde
wywołanie klienta kończy się błędem z nazwą zmiennej, a nie cichym wołaniem
prawdziwej usługi. Gdy taki błąd wyjdzie poza nocą: usuń zmienną ze środowiska.

Redis jak na produkcji: `redis:7.2` z nakładką `hiett/serverless-redis-http`
(kontenery Dockera na maszynie GitHuba, port tylko na 127.0.0.1). Bez niego
reset hasła, kod 2FA i kreator KSeF odmawiają (`lib/cache/redis.ts`).

Czego środowisko nie ma: magazynu plików (`R2_*`). Ścieżki, które zapisują
XML, UPO albo pliki, mogą tu paść z braku magazynu.

## Gdzie wynik

Przebieg w zakładce Actions, workflow „E2E: pełny zestaw (noc)”. Artefakt
`e2e-noc` (14 dni):

- `wyniki.json`: pełny raport JSON Playwrighta,
- `test-results/`: zrzuty ekranu i nagrania testów, które padły,
- `e2e-noc-wynik.json`: `{status, failed, total, sha, run_url}`, a przy
  czerwonym bez listy testów także `powod`. `status` to `zielony` albo
  `czerwony`; czerwony jest też wtedy, gdy testy w ogóle nie ruszyły.

Przy czerwonym log joba ma końcówki logów aplikacji i workera. Job testów
zostawia też adnotację `e2e-noc-wynik` z samymi liczbami
(`{"status","failed","total"}`); z niej raport dnia bierze sekcję „Nocny
pełny zestaw E2E” (wynik, liczby, link, PR zapisu STOP).

## Czerwona noc zapisuje `STOP`

Po jobie testów biegnie job „Zapis STOP” (`scripts/ci/e2e-noc-stop.mjs`).
Gdy noc jest czerwona (także bez podsumowania), `STOP` nie leży na `main`
i nie ma otwartego PR z gałęzi `stop/…`, job zakłada gałąź
`stop/e2e-noc-RRRR-MM-DD-<przebieg>` od `main` z plikiem `STOP` (powód, link, data,
najwyżej 10 czerwonych testów, co robić) i otwiera PR do `main`. Automat
scalania wpisuje go do kolejki, gdy kontrole są zielone. Ponowienie niczego
nie dubluje: istniejąca gałąź i plik zostają, otwarty PR zatrzymuje kolejny.

- Token: PAT automatu scalania (`AUTOMAT_SCALANIA_TOKEN`), bo PR otwarty
  tokenem Actions nie dostaje kontroli. Dostaje go tylko krok zapisu, w jobie
  bez instalacji zależności, tylko w nocy i przy ręcznym uruchomieniu na `main`.
- Na PR job robi sam podgląd (`--sucho`, token Actions do odczytu): wypisuje,
  co by zrobił, i niczego nie zapisuje.
- Błąd zapisu (brak sekretu, odmowa API) to czerwony job; raport dnia pisze
  „Zapis STOP: błąd”. Wtedy `STOP` dodaje ręcznie właściciel albo sesja
  zwykłym PR (`stop-srodowiska-prob.md`).
- Recenzja AI 1 ocenia PR `stop/…` z samym nowym `STOP` bez zadania
  (`zapisStop` w `scripts/ci/recenzja-ai.mjs`); Recenzja AI 2, filtr
  i Agent guard go nie dotyczą (plik w katalogu głównym, bez kodu).

## PR ze zmianą zestawu budzi automat scalania

Na PR, który zmienia `e2e/**` albo skrypty zestawu, pełny zestaw kończy się
zwykle jako ostatni. Job „Automat scalania: obudź po pełnym E2E” uruchamia
wtedy automat scalania, żeby zielony PR nie czekał na jego harmonogram. To nie
„Budzik nocy” (niżej), który pilnuje samej nocy.

## Znane błędy

Każdy to osobna naprawa. Po naprawie usuń znacznik w teście i wiersz tutaj.
W pełnym zestawie nie ma żadnego `test.fail`.

Bez pokrycia (do osobnych zadań):

- puste stany Analiz po weryfikacji KSeF: świeża firma testu widzi dane
  przykładowe (`lib/demo/tryb-danych.ts`), więc `08-analizy` sprawdza tryb
  przykładowy; pustych stanów nie da się sprawdzić bez zasiania firmy po
  weryfikacji KSeF;
- komunikat „sprawdź skrzynkę” po rejestracji: lokalny Supabase nie wymaga
  potwierdzenia e-maila (`supabase/config.toml`), więc `01-auth` sprawdza tu,
  że konto powstaje i loguje się od razu.

Pominięte w tym środowisku (`test.skip`; `test.fail` przyjąłby każdą porażkę,
także prawdziwy błąd logowania). Naprawa (https w CI) to osobne zadanie:

| Test | Powód |
|---|---|
| `01-auth`: reset hasła; `09-biometria`: sześć testów z dodaniem urządzenia | build produkcyjny pod `http://localhost`, a zaufany adres aplikacji (`lib/auth/trusted-origin.ts`) wymaga wtedy https. Tylko przy `E2E_BUILD_PRODUKCYJNY=1` (`PRODUKCJA_NA_HTTP` w `e2e/helpers/test-data.ts`); naprawa: https w CI |

Pominięte elementy w skanie a11y (`ZNANE_BLEDY` w `e2e/tests/06-accessibility.spec.ts`;
reszta strony jest sprawdzana):

| Strona | Błąd produktu |
|---|---|
| `/` | data nowej faktury w ozdobnym podglądzie (`app/(home)/_components/hero-preview.tsx`), kontrast 3,74 |
| `/dashboard` | link „Źródło: Ministerstwo Finansów” w banerze zmian 2027 (`components/dashboard/zmiany-2027-baner.tsx`), kontrast 4,45 |
| `/invoices`, `/invoices/recurring` | nieaktywne zakładki list (`components/lists/section-tabs.tsx`), kontrast 3,74 |
| `/settings` | przełączniki metody kasowej i zwolnienia z VAT (`components/settings/cash-method-form.tsx`, `vat-exemption-form.tsx`) bez nazwy dostępnej |

## Budzik nocy

Harmonogram GitHuba spóźnia się o godziny albo przepada (pierwsza noc z crona
00:17 UTC ruszyła 21.12.2026 o 05:32). Dlatego noc budzi też workflow „Budzik
nocy” (`.github/workflows/budzik-nocy.yml`, zasady w
`scripts/ci/budzik-nocy.mjs`): po każdym pushu do `main` i co godzinę (o :41)
sprawdza ostatni przebieg nocy na `main`. Gdy ma ponad 24 godziny albo nie ma
żadnego, uruchamia „E2E: pełny zestaw (noc)” na `main` (`workflow_dispatch`).
Nocą jest przebieg z harmonogramu albo ręczny, który trwa albo skończył się
wynikiem (zielony, czerwony, przekroczony czas). Anulowany albo
niewystartowany nocy nie zastępuje; przebieg z PR też nie.
Ręczny przebieg sprzed mniej niż 10 minut (w każdym stanie) wstrzymuje budzik,
żeby dwa pushe tuż po sobie nie uruchomiły dwóch nocy. Gdy po uruchomieniu
przebieg nie pokaże się w ciągu minuty, budzik kończy się na czerwono.

Noc z budzika to ta sama noc: czerwona zapisuje `STOP`, a raport dnia czyta jej
wynik. Może przez to ruszyć w dzień, gdy harmonogram przepadł.

Stan bez uruchamiania:

```
GITHUB_REPOSITORY=FaktWay/FaktWay GITHUB_TOKEN=$(gh auth token) node scripts/ci/budzik-nocy.mjs --sprawdz
```

Decyzja z 21.12.2026: gdy w ciągu tygodnia mimo budzika przepadnie noc albo
raport dnia, przychodzi timer na serwerze (`gh workflow run` z `ops-1`).

## Ręcznie

```
gh workflow run e2e-noc.yml --repo FaktWay/FaktWay --ref main
```

Albo w Actions przycisk „Run workflow”. Na `main` czerwony przebieg ręczny
też zapisuje `STOP`; na innej gałęzi (np. `naprawa/<temat>`) job zapisu jest
pominięty, więc tak sprawdza się naprawę. Lokalnie (Mac 16 GB) zestawu nie
puszczamy: Supabase, build i Playwright naraz to za dużo pamięci.
