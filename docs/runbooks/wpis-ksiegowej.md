# Wpis księgowej AI (kontrola CI)

Zadanie B2 etapu 0 (`docs/budowa/etap-0.md`). Kod: `scripts/ci/wpis-ksiegowej.mjs`,
workflow: `.github/workflows/wpis-ksiegowej.yml`, testy: `scripts/ci/wpis-ksiegowej.test.mjs`.

## Co sprawdza

Kontrola patrzy na PR, który zmienia, dodaje, przenosi albo usuwa plik wiedzy
prawnej (lista `WIEDZA` w `scripts/filtr/straz.mjs`: przepisy, parametry,
złote przypadki, przykłady urzędowe, wyrocznia, schematy i sam manifest).
Inne PR dostają „nie dotyczy” i zielony wynik.

PR z wiedzą przechodzi tylko wtedy, gdy:

1. jest z gałęzi `wzorce/*` w tym repo (nie z forka) i idzie do `main`;
2. ma plik `filtr/wzorce/manifest.json`, a w nim dla każdego dotkniętego
   pliku wiedzy co najmniej jeden **nowy** wpis (taki, którego nie było
   w manifeście na `main`). Wpis z `main` nie wystarcza: każda zmiana pliku
   potrzebuje nowego rozstrzygnięcia. Usunięcie pliku też (wpis wskazuje
   regułę, która uzasadnia usunięcie; zostaje w manifeście jako ślad);
3. każdy nowy wpis wskazuje regułę, która się liczy:
   - commit jest osiągalny z `main` w `FaktWay/ksiegowa`;
   - plik `rejestr/R-NNNN-vN.json` przy tym commicie ma SHA-256 z wpisu;
   - numer i wersja w pliku zgadzają się z nazwą pliku;
   - `status` to `zatwierdzona`, `zastapiona_przez` jest puste;
   - `klucz_1.decyzja` i `klucz_2.decyzja` to `zgoda`, a sesje obu kluczy
     są niepuste i różne.

Repo jest publiczne, więc log pokazuje tylko numer reguły, wersję, skrót
commitu, ścieżkę pliku i wynik. Nigdy treść, tytuł, uzasadnienia, przykłady
ani treść odpowiedzi API z `FaktWay/ksiegowa`.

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

Jeden plik może mieć kilka reguł, jedna reguła może stać przy kilku plikach.
Skrót liczy się z bajtów pliku, np. `git -C <klon ksiegowej> show <commit>:rejestr/R-0007-v2.json | shasum -a 256`.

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
| skrót niezgodny | policz SHA-256 pliku przy commicie z wpisu jeszcze raz |
| commit nieosiągalny z main | wskaż commit, który jest już w `main` repo księgowej |
| status, klucz 1, klucz 2, sesja, zastąpiona | reguła nie jest rozstrzygnięta; poczekaj na dwa klucze albo wskaż nowszą wersję |
| brak tokenu | krok właściciela 1 niżej |
| `GitHub API 401/403` | token wygasł albo nie ma uprawnień: krok właściciela 1 |

## Kroki właściciela

1. **Token.** Na GitHubie: Settings, Developer settings, Fine-grained tokens,
   nowy token z właścicielem `FaktWay`, tylko repo `FaktWay/ksiegowa`,
   uprawnienie Contents: Read (nic więcej).
2. **Środowisko.** W `FaktWay/FaktWay`: Settings, Environments, New
   environment `ksiegowa`. W „Deployment branches and tags” wybierz
   „Selected branches and tags” i dodaj regułę `main`. Bez wymaganych
   recenzentów (inaczej każdy PR czekałby na kliknięcie). W tym środowisku
   dodaj sekret `KSIEGOWA_ODCZYT_TOKEN` z tokenem z kroku 1. Nie dodawaj go
   jako sekretu całego repo.
3. **Ruleset**, dopiero po scaleniu PR z tą kontrolą: w rulesecie
   „main - ochrona podstawowa” dopisz wymaganą kontrolę „Wpis księgowej AI”
   (źródło: GitHub Actions).
4. Następny PR zdejmuje w „Filtr: straż” wymóg etykiety zgody wiedzy dla
   gałęzi `wzorce/*` przy zielonej kontroli „Wpis księgowej AI”.

## Dlaczego środowisko działa z `pull_request_target`

`pull_request_target` uruchamia workflow z gałęzi bazowej PR, więc dla
GitHuba przebieg stoi na `main` i reguła środowiska „main” go przepuszcza.
Workflow wypchnięty na inną gałąź (np. z `on: push`) sekretu nie dostanie.
Skutek uboczny: każdy przebieg tworzy wpis wdrożenia do „ksiegowa” na
osi PR; to tylko ślad, nic nie jest wdrażane. Gdy przebieg pada z komunikatem
„Branch … is not allowed to deploy to ksiegowa”, reguła gałęzi w kroku 2
jest inna niż `main`.

W kolejce scalania kontrola jest pominięta (pominięta = zaliczona, tak jak
„Integralność testów” i „Skaner strategii”): PR był oceniony na swojej głowie,
a gałąź kolejki `gh-readonly-queue/main/…` nie przechodzi reguły środowiska.
