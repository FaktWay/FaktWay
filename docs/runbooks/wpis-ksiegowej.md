# Wpis księgowej AI (kontrola CI)

Zadanie B2 etapu 0 (`docs/budowa/etap-0.md`). Kod: `scripts/ci/wpis-ksiegowej.mjs`,
workflow: `.github/workflows/wpis-ksiegowej.yml`, testy: `scripts/ci/wpis-ksiegowej.test.mjs`.

## Co sprawdza

Kontrola patrzy na PR, który zmienia, dodaje, przenosi, kopiuje albo usuwa
plik wiedzy prawnej (lista `WIEDZA` w `scripts/filtr/straz.mjs`: przepisy,
parametry, złote przypadki, przykłady urzędowe, wyrocznia, schematy i sam
manifest). Inne PR dostają „nie dotyczy” i zielony wynik.

PR z wiedzą przechodzi tylko wtedy, gdy:

1. jest z gałęzi `wzorce/*` w tym repo (nie z forka) i idzie do `main`;
2. ma plik `filtr/wzorce/manifest.json`, a w nim dla każdej dotkniętej
   ścieżki wiedzy (przy przeniesieniu: starej i nowej) co najmniej jeden
   **nowy** wpis. Usunięcie pliku też potrzebuje wpisu: reguły, która
   uzasadnia usunięcie;
3. manifest jest tylko do dopisywania: wpis z `main` nie znika i się nie
   zmienia;
4. reguła z nowego wpisu (para numer i wersja) nie stoi nigdzie
   w manifeście `main`. Jedno rozstrzygnięcie liczy się raz: następna zmiana
   wiedzy potrzebuje nowej wersji reguły;
5. każdy nowy wpis wskazuje regułę, która się liczy:
   - commit jest osiągalny z `main` w `FaktWay/ksiegowa`;
   - plik `rejestr/R-NNNN-vN.json` przy tym commicie ma SHA-256 z wpisu;
   - ten sam plik na `main` księgowej ma ten sam skrót i nie ma tam wersji
     N+1 (reguła zmieniona albo zastąpiona po przypiętym commicie nie przechodzi);
   - numer i wersja w pliku zgadzają się z nazwą pliku;
   - `status` to `zatwierdzona`, `zastapiona_przez` jest puste;
   - `klucz_1.decyzja` i `klucz_2.decyzja` to `zgoda`, a sesje obu kluczy
     są niepuste i różne (porównanie bez wielkości liter, odstępów i znaków
     niewidocznych).

Repo jest publiczne. Log pokazuje numer reguły, wersję, skrót commitu,
ścieżkę i wynik z zamkniętej listy (np. „status: w-trakcie”, „klucz 2:
sprzeciw”, „skrót niezgodny”); wartość spoza znanej listy to „nieznany”.
Nigdy treść, tytuł, uzasadnienia, sesje, przykłady ani treść odpowiedzi
API z `FaktWay/ksiegowa`. Skrót SHA-256 pliku reguły jest jawny w manifeście,
więc plik reguły nie powinien zawierać sekretu, który da się zgadnąć.

Czego kontrola nie sprawdza: że reguła dotyczy właśnie tego pliku (format
reguły nie ma listy ścieżek) i że dwa klucze naprawdę były dwiema sesjami
(to stoi na ochronie `main` w `FaktWay/ksiegowa`). W kolejce scalania
kontrola nie liczy się drugi raz, więc dwa PR z tą samą nową regułą, które
stoją w kolejce jednocześnie, przejdą oba.

## Format manifestu

```json
{
  "wersja": 1,
  "pliki": {
    "lib/ksiegowosc/parametry/przyklad.ts": [
      { "regula": "R-0007", "wersja": 2, "commit": "<40 znaków SHA w FaktWay/ksiegowa>", "sha256": "<64 znaki: skrót bajtów rejestr/R-0007-v2.json przy tym commicie>" }
    ]
  }
}
```

Klucz to ścieżka pliku z listy `WIEDZA`. Jeden plik może mieć kilka reguł;
jedna nowa reguła może stać przy kilku plikach tego samego PR. Skrót liczy się
z bajtów pliku, np. `git -C <klon ksiegowej> show <commit>:rejestr/R-0007-v2.json | shasum -a 256`.

## Co robi strażnik wzorców

Sesja strażnika pracuje na gałęzi `wzorce/<temat>`. Zmienia plik wiedzy
i w tym samym PR dopisuje do manifestu wpis: numer reguły, wersję, commit
z `main` w `FaktWay/ksiegowa` i SHA-256 pliku reguły. Pierwszy taki PR
zakłada plik `filtr/wzorce/manifest.json` (z `"wersja": 1`). Sesje budowniczego
nie zmieniają ani wiedzy, ani manifestu (hook ścieżek i „Filtr: straż”).

## Co zrobić przy porażce

| Komunikat | Co zrobić |
|---|---|
| tylko PR z gałęzi `wzorce/*` | zmianę wiedzy przenieś do PR strażnika wzorców; w zwykłym PR jej nie rób |
| pliki wiedzy bez nowego wpisu | dopisz wpis dla każdej wymienionej ścieżki |
| już użyta w manifeście main | potrzebna nowa wersja reguły w księgowej (dwa klucze), potem nowy wpis |
| tylko do dopisywania | przywróć wpisy z `main` bez zmian |
| skrót niezgodny | policz SHA-256 pliku przy commicie z wpisu jeszcze raz |
| commit nieosiągalny z main | wskaż commit, który jest już w `main` repo księgowej |
| na main plik reguły jest inny, nowsza wersja | reguła się zmieniła; wskaż jej aktualną wersję |
| status, klucz 1, klucz 2, sesja, zastąpiona | reguła nie jest rozstrzygnięta; poczekaj na dwa klucze |
| brak tokenu, token nie widzi repo, `GitHub API 401/403` | krok właściciela 1 |
| głowa PR zmieniła się w trakcie | nic: oceni ją przebieg po nowym pushu |

## Kroki właściciela

Kroki 1 i 2 zrób **przed** scaleniem PR z tą kontrolą. Pierwszy przebieg
z `main` sam założy środowisko `ksiegowa` bez reguły gałęzi, a sekret dodany
do takiego środowiska dostałby każdy workflow z dowolnej gałęzi.

1. **Token.** Na GitHubie: Settings, Developer settings, Fine-grained tokens,
   nowy token z właścicielem `FaktWay`, tylko repo `FaktWay/ksiegowa`,
   uprawnienie Contents: Read (nic więcej).
2. **Środowisko.** W `FaktWay/FaktWay`: Settings, Environments, New
   environment `ksiegowa`. W „Deployment branches and tags” wybierz
   „Selected branches and tags” i dodaj regułę gałęzi (nie tagu) `main`.
   Bez wymaganych recenzentów (inaczej każdy PR czekałby na kliknięcie).
   W tym środowisku dodaj sekret `KSIEGOWA_ODCZYT_TOKEN` z tokenem z kroku 1.
   Nie dodawaj go jako sekretu całego repo. Sprawdzenie (oczekiwane `true`
   i jedna reguła `main` typu `branch`):

   ```
   gh api repos/FaktWay/FaktWay/environments/ksiegowa --jq .deployment_branch_policy.custom_branch_policies && gh api repos/FaktWay/FaktWay/environments/ksiegowa/deployment-branch-policies --jq '.branch_policies[] | [.name, .type] | @tsv'
   ```
3. **Ruleset**, dopiero po scaleniu PR z tą kontrolą: w rulesecie
   „main - ochrona podstawowa” dopisz wymaganą kontrolę „Wpis księgowej AI”
   (źródło: GitHub Actions).
4. Zrobione 20.12.2026: „Filtr: straż” nie wymaga etykiety zgody wiedzy dla
   PR z `wzorce/*` do `main`, gdy ruleset `main` wymaga kontroli „Wpis
   księgowej AI” przypiętej do GitHub Actions (odczyt API przy każdym
   przebiegu; nieudany odczyt: etykieta dalej potrzebna, uwaga w raporcie).

Zaufanie stoi teraz na `main` w `FaktWay/ksiegowa`: kto może tam pisać,
ten zatwierdza reguły. `main` księgowej musi być chroniony tak, żeby agent
nie mógł sam dopisać zatwierdzonej reguły z dwoma kluczami. Kontrola wpisu
nie biegnie w kolejce scalania, więc reguła zastąpiona po zielonym wpisie
albo ta sama nowa reguła w dwóch PR naraz w kolejce przejdzie.

## Dlaczego środowisko działa z `pull_request_target`

`pull_request_target` uruchamia workflow z gałęzi bazowej PR, więc dla
GitHuba przebieg stoi na `main` i reguła środowiska „main” go przepuszcza.
Workflow wypchnięty na inną gałąź (np. z `on: push`) sekretu nie dostanie.
Kod z PR nie jest pobierany, więc sekret widzi tylko skrypt z `main`.
Skutek uboczny: każdy przebieg tworzy wpis wdrożenia do „ksiegowa” na
osi PR; to tylko ślad, nic nie jest wdrażane. Gdy przebieg pada z komunikatem
„Branch … is not allowed to deploy to ksiegowa”, reguła gałęzi w kroku 2
jest inna niż `main`.

W kolejce scalania kontrola jest pominięta (pominięta = zaliczona, tak jak
„Integralność testów” i „Skaner strategii”): PR był oceniony na swojej głowie,
grupa nie zmienia jego plików, a gałąź kolejki `gh-readonly-queue/main/…`
nie przechodzi reguły środowiska.
