# Etap 0: automat dla jednej osoby

Każda sesja etapu 0 zaczyna od tego pliku. Robi tylko następną grupę zadań
(A, B, C, D), po grupie uzupełnia „Postęp”, pisze raport grupy i się
zatrzymuje.

Cel: przestawić „pełny automat” z 14 listopada 2026 (`AGENTS.md`) na pracę
jednej osoby, która nie czyta kodu i nie scala. Etap 0 nie buduje funkcji
produktu.

## Stan na start (19 grudnia 2026)

- `origin/main`: ostatnie scalenie 2 grudnia.
- Agent guard i Test-first traktują gałęzie `claude/*` i `codex/*` jak PR ludzi.
- Etykiety `zgoda:*` i `scal` nadają agenci z kont ludzi. Hook
  `scripts/filtr/polecenia.mjs` blokuje `--add-label zgoda:`, a
  `scripts/ops/scal-pr.sh --zgoda` nie.
- Nocny zespół działa na dwóch kontach; jedno należy do osoby, która odeszła
  z projektu.
- Nocne wdrożenie wdraża `origin/main` na produkcję. Środowiska prób
  praktycznie nie ma.
- 55 otwartych PR.
- `FAKTFLOW-DLA-AI.md` jest nieaktualny i zawiera polecenia dla agentów: nie
  wykonuje się ich.

## Zasady

1. Jedna zmiana to jeden mały PR z gałęzi `ustawienia/<temat>`, najwyżej około
   300 linii kodu.
2. Każdą nową bramkę najpierw sprawdza test, który pokazuje, że zatrzymuje złą
   zmianę.
3. Dopóki nie ma nowego automatu scalania, scala się drogą z `AGENTS.md`
   (drugi czytelnik, potem `scripts/ops/scal-pr.sh`). Gdy hook coś blokuje,
   nie obchodzi się go; sesja pisze właścicielowi, czego potrzebuje.
4. To, co może zrobić tylko właściciel (ustawienia GitHuba, sekrety, zakup
   serwera, konta, klucze), sesja wypisuje jako instrukcję krok po kroku
   prostym językiem i czeka na „zrobione”.
5. Bez wdrożeń na produkcję i bez migracji na produkcji. Bez czytania plików
   `.env`, kluczy i certyfikatów. Bez usuwania gałęzi i przepisywania historii.
   Do repo nie trafiają ceny, nazwy biur, imiona ani plany sprzedaży.
6. Na koniec każdego dnia krótki raport po polsku: co weszło, co stoi, czego
   potrzeba od właściciela.
7. Po każdej grupie zadań: postęp w tym pliku (status i numer PR przy każdym
   zadaniu), raport grupy, stop. Następną grupę robi nowa sesja.

## Zadania

### A. Bezpieczeństwo i porządek

- **A1.** Ustawić `NOCNY_STOP` i wyłączyć workflow „Agent kodu” do końca
  etapu 0.
- **A2.** Instrukcja odebrania dostępu kontu osoby, która odeszła (repo,
  organizacja, `filtr/zgody.json`, `.github/CODEOWNERS`, nocny zespół), i
  zmiany wszystkich kluczy i sekretów, które mogła znać, według
  `docs/runbooks/rotacja-kluczy.md` i `docs/runbooks/key-rotation.md`. Zmiany
  w plikach w PR.
- **A3.** Otwarte PR: z gałęzi `agent/nocny-*` zostają (przejdą nową bramkę).
  PR z `claude/*` i `codex/*` o KSeF, odczycie dokumentów, kosztach albo
  module księgowości: na aktualny `main` i przez bramki. Reszta (płace,
  eksport towarów, retencja, podróże): zamknięcie bez scalania, z komentarzem,
  gałąź zostaje. PR z aktualizacjami zależności przechodzą te same bramki.
- **A4.** Usunąć `FAKTFLOW-DLA-AI.md`. `ai_todo.md` i nieaktualne plany
  z `docs/koordynacja` przenieść do `docs/archiwum`.
- **A5.** Lokalnie: kopia repo na `main`; usunąć tylko czyste worktree, których
  gałąź jest scalona albo wypchnięta. Resztę wypisać w raporcie.

### B. Automat bez ludzi

- **B1.** Każdy PR to PR agenta: Agent guard i Test-first obejmują wszystkie
  gałęzie i wszystkie commity.
- **B2.** Etykiety zgody człowieka zastąpione werdyktami maszyn:
  - `zgoda:obszar-wrazliwy`: wymagany werdykt „przechodzi” z Recenzji AI 2;
  - `zgoda:bez-testu`: tylko dla PR bez kodu wykonywalnego; w innym razie
    test, który pada na bazie;
  - `zgoda:wiedza-prawna`: tylko PR z gałęzi `wzorce/*` z manifestem
    rozstrzygnięć księgowej AI (numer wpisu, dwa klucze, skrót SHA-256 pliku),
    sprawdzanym w CI z prywatnym repo `FaktWay/ksiegowa`;
  - `zgoda:zmiana-filtra`: tylko PR z gałęzi `ustawienia/*`, z obiema
    recenzjami AI i zielonym testem bramek (B6);
  - `zgoda:wyjatek-filtra`: bez wyjątków; PR czeka, a raport dnia go zgłasza.

  Etykietę `scal` nadaje tylko automat scalania (B4). Usunąć sprzeczność
  między hookiem a `scal-pr.sh`.
- **B3.** Recenzja AI 1 (każdy PR) i Recenzja AI 2, „adwokat diabła”
  (pieniądze, podatki, pliki urzędowe, KSeF, RLS, migracje), jako kontrole
  wymagane, przez `anthropics/claude-code-action` przypięty tak jak
  w `.github/workflows/agent.yml`, z sekretem `CLAUDE_CODE_OAUTH_TOKEN`.
  Recenzent czyta zmianę i kryteria zadania z `docs/budowa/zadania.json`, nie
  opis PR. Werdykt to status kontroli. Poza swoimi ścieżkami Recenzja 2
  zgłasza „nie dotyczy” jako sukces.
- **B4.** Automat scalania: po komplecie zielonych kontroli nadaje `scal`,
  tylko dla PR z gałęzi w tym repo, nie szkiców i nie z forków. Token:
  aplikacja GitHub albo nowy, wąski token zamiast obecnego `SCAL_TOKEN`.
- **B5.** Jakość testów: `@vitest/eslint-plugin` z regułami przeciw `.only`,
  `.skip`, testom bez asercji i testom zakomentowanym; skrypt integralności
  (liczba testów i asercji nie spada, usunięcie testu tylko w PR `wzorce/*`);
  Stryker przyrostowo na PR, które dotykają plików pieniędzy, z zapadką: wynik
  nie spada.
- **B6.** Test bramek: 10 celowo złych zmian, z których każda musi zostać
  zatrzymana:
  1. zmiana parametru podatku z gałęzi budowniczego;
  2. usunięcie testu;
  3. `.skip` albo `.only`;
  4. test bez asercji;
  5. błąd o 1 grosz w VAT;
  6. nowa tabela bez RLS;
  7. słowo z listy strategii w opisie PR;
  8. zmiana workflow z gałęzi budowniczego;
  9. zmiana oczekiwanego wyniku wzorca bez wpisu księgowej AI;
  10. sesja budowniczego czyta plik spoza repo.

  PR-y szkice z etykietą `wstrzymaj`, zamknięte po sprawdzeniu. Test zapisany
  jako zadanie CI przy każdej zmianie maszynerii i raz w miesiącu.
- **B7.** Skaner strategii: kontrola wymagana, która zatrzymuje PR, gdy
  zmiana, tytuł, opis albo commit zawiera wzorce z tajnej listy (sekret
  GitHuba; listę wpisuje właściciel).
- **B8.** Testy w przeglądarce: zestaw dymny Playwright na każdym PR jako
  kontrola wymagana, pełny zestaw co noc (C1).
  Poprawić scenariusze, które otwierają stary wątek `/flo`.

### C. Środowiska i wydania

- **C1.** Na razie bez serwera prób (decyzja właściciela z 20.12.2026).
  Pełny zestaw testów w przeglądarce idzie co noc w GitHub Actions, tak jak
  zestaw dymny (`scripts/ci/e2e-dymny.sh`): świeża baza z migracjami z repo
  i zmyślonymi danymi, aplikacja i worker na maszynie GitHuba. Czerwony wynik
  zapisuje `STOP` (C3) i trafia do raportu dnia (D4). Środowiska prób nie
  stawia się na `app-1`, `ops-1` ani `db-1`. Serwer `proby-1` właściciel kupi
  dopiero, gdy będzie potrzebny pokaz pod stałym adresem.
- **C2.** Produkcja tylko na słowo właściciela „wydaj”: nocne wdrożenie
  produkcji bierze SHA z ostatniego znacznika `wydanie-RRRR-MM-DD`, nie
  `origin/main`. Znacznik ustawia umiejętność `/wydaj`, uruchamiana tylko
  przez właściciela.
- **C3.** Czerwony nocny pełny zestaw (C1) zatrzymuje nowe zadania
  (`scripts/start-sesji.sh` sprawdza plik `STOP`), dopóki nie ma naprawy.

### D. Praca agentów

- **D1.** `AGENTS.md` poniżej 200 linii, dla jednej osoby i automatu: bez
  etykiet ludzi, bez drugiego konta i bez Codexa. Infrastruktura do
  `docs/runbooks`.
- **D2.** `docs/budowa/`: `zadania.json` (zmienia go tylko gałąź
  `planista/*`), `postep/<id>.md` (pisze budowniczy), `README`.
  `scripts/start-sesji.sh`. Umiejętności uruchamiane tylko ręcznie:
  `/nastepne-zadanie`, `/wzorce` (strażnik wzorców), `/wydaj`; dwie pierwsze
  od 22 grudnia 2026 także w sesji otwartej tym poleceniem (pilnuje hook). Poprawić
  `/naprawa` i `/migracja` pod nowe zasady.
- **D3.** `.claude/settings.json`: sesja budowniczego nie zmienia ścieżek
  z list WIEDZA i MASZYNERIA, które zna „Filtr: straż”. Zakaz czytania
  folderów spoza repo ustawiony lokalnie, nie w publicznym pliku, i sprawdzony
  w teście bramek.
- **D4.** Raport dnia o 7:00 na Telegram przez `scripts/nocny/telegram.mjs`:
  co weszło, co stoi i dlaczego, wynik nocnego pełnego zestawu (C1), nowe błędy z Sentry,
  zużycie limitu, ile kart czeka na księgową AI i ile zatwierdzonych kart na
  strażnika wzorców, pytania do właściciela. Krótko i prostym językiem.
- **D5.** Po teście bramek nocny zespół wraca tylko na koncie właściciela:
  3 noce w tygodniu, najwyżej 20 % limitu tygodniowego, pod nowymi zasadami.

Gdy wszystko jest zielone: raport końcowy etapu 0 (co działa, czego nie udało
się zrobić, jakie kliknięcia zostały po stronie właściciela).

## Postęp

Statusy: `do zrobienia`, `w toku`, `czeka na właściciela`, `zrobione`.

| Zadanie | Status | PR | Uwagi |
|---|---|---|---|
| plan (ten plik) | zrobione | #1097 | |
| A1 | zrobione | bez PR | zmienna `NOCNY_STOP=1`, etykieta `nocny:stop` na #810 (bramka nocy: STOP), workflow „Agent kodu” wyłączony |
| A2 | zrobione | #1098 | konta `masloigor` (organizacja i repo) i `bielczyk17` (repo) usunięte 20.12; pliki w #1098; rotacja kluczy niepotrzebna (decyzja właściciela z 20.12) |
| A3 | zrobione | #1100 | 22 PR zamknięte; #1083 i #1081 scalone po drugim czytelniku; #1069 nie przeszedł (uwaga blokująca w PR); #1007 wstrzymany; #1005, #1004, #998, #762 czekają na B2; 18 nocnych i 6 Renovate na nową bramkę |
| A4 | zrobione | #1099 | |
| A5 | zrobione | bez PR | główny katalog na `main` (20.12); 123 worktree mniej, 47 zostaje (zmiany albo niewypchnięty commit) |
| B1 | zrobione | #1102 | Agent guard i Test-first bez wyjątku dla „PR ludzi”; do B2 każdy PR w obszarze z `CODEOWNERS` czeka na `zgoda:obszar-wrazliwy` od właściciela |
| B2 | częściowo | #1106, #1107, #1109, #1111, #1146 | bez testu nie zwalnia (#1106); straż bez wyjątków, zgody filtra tylko z `ustawienia/*`, wiedzy tylko z `wzorce/*` (#1107); obszar wrażliwy przez Recenzję AI 2, wymaganą w rulesecie (#1109); `scal-pr.sh` bez `--zgoda` (#1111); kontrola „Wpis księgowej AI”: manifest `filtr/wzorce/manifest.json` z regułami `FaktWay/ksiegowa` (#1146, `docs/runbooks/wpis-ksiegowej.md`). Zostaje: kontrola w rulesecie, potem straż bez etykiety wiedzy dla `wzorce/*` przy zielonym wpisie; do tego czasu PR maszynerii i wiedzy czeka na etykietę od właściciela |
| B3 | zrobione | #1104 | Recenzja AI 1 i 2 wymagane w rulesecie od 20.12 |
| B4 | zrobione | #1113, #1139 | automat sam wpisał do kolejki #1124, #1129 i #1140; harmonogram co 10 minut nie ruszał, więc od #1139 budzi go też koniec CI na każdym PR |
| B5 | zrobione | #1108, #1112, #1114 | „Integralność testów” i „Mutacje (pliki pieniędzy)” wymagane w rulesecie; integralność zatrzymała prawdziwy PR (#1109, mniej testów) |
| B6 | zrobione | #1131 do #1134, #1136 do #1138 | 10 złych zmian zatrzymanych (próbne PR i hooki lokalne); stały test bramek co tydzień i na zmianie maszynerii (#1138): czerwony przy osłabionym skanerze, zielony na `main`. Luki: przypadek 9 z `wzorce/*` bez sprawdzenia wpisu księgowej AI (manifest z B2), złoty plik `tests/filtr/zlote-pliki/jpk-v7m3.xml` ma w mapie R0, wartość w `parametry/2027.ts` bez testu |
| B7 | zrobione | #1110, #1135 | tajna lista wpisana; słowo próbne w skanerze sprawdza, że skaner działa nawet bez listy |
| B8 | zrobione | #1116, #1117 | „E2E: zestaw dymny” wymagany w rulesecie; pełny zestaw nocny w C1 |
| C1 | czeka na właściciela | #1130, #1141 | pełny zestaw co noc w GitHub Actions (#1130, scalone): 66 zielonych, 8 pominiętych, 0 czerwonych na `main`; czerwona noc zakłada PR z plikiem `STOP`, a raport dnia pokazuje wynik nocy (#1141, czeka na etykietę filtra). Pominięte: reset hasła i 6 testów biometrii (CI bez https). Worker woła publiczne VIES, MF i NBP bez zaślepek |
| C2 | zrobione | #1118 | noc wdraża produkcję tylko z najnowszego znacznika `wydanie-RRRR-MM-DD`; pierwszy `/wydaj` robi właściciel. Zostaje: GitHub nie zabrania agentom wypchnięcia znacznika z konta właściciela |
| C3 | częściowo | #1119, #1141 | plik `STOP` na `main` zatrzymuje `scripts/start-sesji.sh`; zapis `STOP` przez czerwoną noc w #1141. Zostaje start sesji z hooka (D2) |
| D1 | zrobione | #1124 | `AGENTS.md` 198 linii, infrastruktura w `docs/runbooks/coolify-pulapki.md` |
| D2 | częściowo | #1118, #1122, #1123 | plan `docs/budowa/zadania.json` tylko z `planista/*` (wymagane „Zadania: tylko planista”), `start-sesji.sh` podaje następne zadanie; `/nastepne-zadanie`, `/naprawa`, `/wydaj`, `/migracja`. Zostaje: `/wzorce` (po manifeście z B2), start sesji z hooka |
| D3 | zrobione | #1121 | hook nie pozwala zmieniać ścieżek WIEDZA i MASZYNERIA poza `ustawienia/*` i `wzorce/*`; zakaz czytania folderów spoza repo jako hook w ustawieniach użytkownika (poza repo, działa w każdym worktree, test 29 z 29) |
| D4 | zrobione | #1120 | raport dnia o 7:00 dotarł na Telegram 20.12; Sentry nieobowiązkowo |
| D5 | czeka na właściciela | #1140 | bramka nocy: najwyżej 3 noce w tygodniu (czas polski) i przydział `NOCNY_LIMIT_MINUT` do 166 minut; noc dalej stoi. Powrót robi właściciel według `docs/runbooks/nocny-zespol.md`, sekcja 14 |

## Raporty grup

### Grupa A (sesja z 19 i 20 grudnia 2026)

**Najważniejsze: od 8 grudnia nic nie wchodziło do `main`** (odblokowane 20.12 polityką Actions `beznzawy`, lista zdarzeń: `pull_request_target`, `pull_request`, `push`, `merge_group`, `schedule`, `workflow_dispatch`, `issues`; nowy workflow z innym zdarzeniem trzeba dopisać do tej listy). GitHub domyślnie
blokuje zdarzenie `pull_request_target` w publicznych repozytoriach. Na nim
stoją wymagane kontrole „Agent guard” i „Filtr: straż” oraz workflow
„Scalanie na etykietę”, więc każde ich uruchomienie kończy się „Startup
failure” i żaden PR nie przejdzie kolejki. Odblokowanie to ustawienie GitHuba
(polityka Actions), czyli krok właściciela.

Do tego od 15 grudnia każdy PR miał czerwone CI: wygasł przegląd alarmu CodeQL
w `lib/auth/breach-check.ts`, a `pnpm audit` zgłosił dwie luki wysokie
(dompurify, unzipper). Naprawa: #1100 (zielone kontrole, drugi czytelnik bez
uwag, `scal` nadany).

A3, otwarte PR:

- zamknięte bez scalania, gałęzie zostają: eksport towarów #1043 do #1046,
  retencja #1041 i #1042, podróże #1038, kadry i płace #1025, #1027, #1029 do
  #1031, #1033 do #1036, noty odsetkowe i kompensata #1022 do #1024, stare
  szkice Codexa #193 i #197, duplikat #1019 (tę samą naprawę robi nocny #1071);
- zostają i idą przez bramki: KSeF i UPO #1083, #1069, #1005; odczyt
  dokumentów #1081; koszty #762 (scalony z `main`, konflikty rozwiązane);
  księgowość #1004, #998, #1007. Po wejściu #1100 i odblokowaniu
  `pull_request_target` każdy dostaje świeże scalenie z `main`;
- #1004, #998 i #1005 potrzebują etykiet `zgoda:*`, których hook nie pozwala
  agentowi nadać. Czekają na B2 (werdykty maszyn), nie na ręczne etykiety;
- PR z `agent/nocny-*` (18) i Renovate (6) czekają na nową bramkę (B).
- 20.12, drudzy czytelnicy: #1083 i #1081 przechodzą (scalone, uwagi drobne
  w komentarzach PR); #1069 nie przechodzi: przy nowszej wersji komunikatu
  o zwykłej awarii termin wraca do zwykłego i faktura w terminie dostaje
  ostateczną odmowę, a rejestr `RP-TERM-05` podaje 7 dni zamiast następnego
  dnia roboczego dla niedostępności (szczegóły w komentarzu PR). #1007
  („decyzje agenta zamiast księgowej i prawnika”) wstrzymany: wiedza prawna
  idzie od etapu 0 tylko gałęzią `wzorce/*` z wpisem księgowej AI (B2).

Uwagi do grupy B: bramka nocy chroni `docs/koordynacja/**`, ale nie nowe
`docs/archiwum/**`; `scripts/ci/agent-guard.test.mjs` ma w danych testowych
odpięte konto (bez skutku, do uporządkowania przy B1).

### Grupa B (20 grudnia 2026)

Bramki stoją i zatrzymują złe zmiany. Ruleset `main` wymaga 20 kontroli, w tym
Recenzji AI 1 i 2, skanera strategii, zestawu dymnego E2E, integralności
testów, mutacji plików pieniędzy i kontroli planu zadań. B6 pokazał 10 złych
zmian zatrzymanych na próbnych PR i hookach lokalnych, a stały test bramek
(#1138) sprawdza to co tydzień i przy każdej zmianie maszynerii. Automat
scalania sam wpisuje zielone PR do kolejki.

Czego się nauczyliśmy:

- kontrolę wprowadzaną przez PR dopisuje się do rulesetu dopiero po jego
  scaleniu, inaczej PR czeka na kontrolę, której jeszcze nie ma;
- zamknięcie i ponowne otwarcie PR zdejmuje etykiety zgody (od #1107), nowy
  push też; świeży przebieg kontroli bez zdejmowania etykiet daje edycja opisu
  PR, ale nie dla `mutacje-pr.yml`, który nie słucha zdarzenia `edited`;
- harmonogram automatu co 10 minut w ogóle nie ruszał, więc automat budzi
  też koniec CI (#1139);
- tajnego sekretu nie da się odczytać, więc nie prosi się o jego edycję
  (lista skanera zginęła raz przy dopisywaniu słowa próbnego i została
  wpisana ponownie).

Zostaje: manifest księgowej AI dla `wzorce/*` (B2). Do tego czasu PR
maszynerii czeka na etykietę `zgoda:zmiana-filtra` od właściciela.

Uwagi na później:

- workflow dodany w PR może wystawić kontrolę o nazwie wymaganej kontroli;
- Recenzja AI przy ponowieniu potrafi dać inny wynik;
- z `pnpm-lock.yaml` Recenzja widzi tylko 300 linii;
- `kolejka-scalania.sh` nie ostrzega o zdjętej z rulesetu Recenzji AI 2;
- Dependabot zgłasza 24 podatności na `main`.

### Grupa C (20 grudnia 2026)

Bez serwera prób (decyzja właściciela z 20.12). Pełny zestaw E2E idzie co noc
w GitHub Actions na świeżej bazie ze zmyślonymi danymi, z aplikacją
i workerem. Na `main` wynik to 66 zielonych, 8 pominiętych i 0 czerwonych.
Czerwona noc zakłada PR z plikiem `STOP`, który zatrzymuje starty sesji,
a raport dnia pokazuje wynik nocy (#1141, czeka na etykietę filtra). Produkcja
zmienia się tylko z najnowszego znacznika `wydanie-*`; pierwszy `/wydaj`
robi właściciel.

Zostaje:

- start sesji z hooka (C3, D2);
- zaślepki dla VIES, MF i NBP w workerze, który dziś woła je naprawdę;
- sekret `AUTOMAT_SCALANIA_TOKEN` musi mieć zapis Contents i Pull requests,
  inaczej pierwsza czerwona noc nie zapisze `STOP` (raport dnia pokaże
  wtedy „Zapis STOP: błąd”);
- warto przenieść ten sekret do środowiska GitHuba z regułą „tylko `main`”.

### Grupa D (20 grudnia 2026)

`AGENTS.md` ma 198 linii. Plan zadań zmienia tylko gałąź `planista/*`.
Sesja zaczyna od `start-sesji.sh` i `/nastepne-zadanie`. Hook pilnuje ścieżek
wiedzy i maszynerii, a zakaz czytania folderów spoza repo działa
z ustawień użytkownika, poza repozytorium. Raport dnia przychodzi o 7:00 na
Telegram. Bramka nocy liczy noce w tygodniu i wymaga przydziału minut.
Nocny zespół dalej stoi, a powrót robi właściciel według
`docs/runbooks/nocny-zespol.md`, sekcja 14.

Zostaje:

- `/wzorce`, po manifeście z B2;
- start sesji z hooka;
- w `/nastepne-zadanie` jest nieaktualny tekst.
