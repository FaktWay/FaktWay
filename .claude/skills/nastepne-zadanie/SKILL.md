---
name: nastepne-zadanie
description: Sesja budowniczego bierze następne zadanie z planu (docs/budowa/zadania.json) i robi je na gałęzi budowa/<id>-<temat>, z czerwonym testem, plikiem postępu i PR.
disable-model-invocation: true
---

Role i format planu: `docs/budowa/README.md`. Protokół: `AGENTS.md` („Protokół naprawy błędu”). Robisz serię: najwyżej 5 zadań, jedno po drugim, każde na swojej gałęzi i w swoim PR. Kiedy bierzesz następne i kiedy kończysz, mówi krok 12.

1. `git fetch origin`, potem `bash scripts/start-sesji.sh --zajmij`. Skrypt zajmuje zadanie na GitHubie, więc druga sesja budowniczego go nie dostanie; po kompakcie i ponownym starcie podaje Ci to samo zadanie. Bez `--zajmij` to tylko podgląd. Pracujesz w jednym worktree od początku do końca. Kod wyjścia rozstrzyga:
   - 3: plik `STOP` na `origin/main`: nocny pełny zestaw E2E był czerwony (plik zapisuje PR z gałęzi `stop/e2e-noc-…`). Nowego zadania nie bierzesz; wolno tylko naprawić to, co go zatrzymało (`/naprawa`, `docs/runbooks/stop-srodowiska-prob.md`). Stop.
   - 2: sprawdzenie się nie udało (sieć, dostęp, niepoprawny plan). Najpierw napraw zgłoszony problem; zły plan poprawia planista, nie Ty. Bez kodu 0 nie zaczynasz.
   - 0: dalej.
2. Gdy skrypt wypisał „Najpierw napraw PR zadań…”, bierzesz ten PR (czerwona kontrola albo konflikt z `main`), nie nowe zadanie: pracujesz na jego gałęzi i naprawiasz go jak w kroku 9. Gdy czerwona jest tylko kontrola, która czeka na zgodę właściciela (`zgoda:*`), to nie jest do naprawy: napisz to w raporcie i uruchom polecenie z `--pomin`, które skrypt wypisał (pamięta zadania odłożone wcześniej): odłoży to zadanie i zajmie następne. „Twój PR … ma jeszcze kontrole w toku” znaczy: dopilnuj go do końca. Zadań z linii „Mają już PR” i „Zajęte przez inne sesje” nie bierzesz.
   Weź zadanie, które skrypt wypisał pod „Następne zadanie”: jego id (`Z-…`), opis i `kryteria`. Gdy skrypt pisze „Brak zadań w planie” albo „nie ma zadania do wzięcia”, napisz to w raporcie i stop. Gdy nie wypisuje ani zadania, ani jednego z tych zdań, opisz w raporcie, co wypisał, i stop.
3. Gdy skrypt mówi, że na `origin/main` jest już `docs/budowa/postep/<id>.md`, przeczytaj go i kontynuuj od miejsca, w którym skończyła poprzednia sesja.
4. Gałąź. Skrypt sam mówi „Na origin jest już gałąź budowa/<id>-… bez otwartego PR”, gdy taka jest. Dla pewności `gh pr list --search "<id>" --state open` i `git branch -r --list 'origin/budowa/<id>-*'`:
   - jest otwarty PR albo wypchnięta gałąź tego zadania: pracujesz na niej (`git switch <gałąź>`), bez drugiej gałęzi i drugiego PR;
   - nie ma: nowa od świeżego `origin/main`, `git switch -c budowa/<id>-<temat> origin/main` (np. `budowa/Z-001-lista-faktur`).
   Po przejściu na gałąź `bash scripts/dev/przygotuj-worktree.sh`: od poprzedniego zadania `main` mógł dostać nowe paczki.
   Wypychaj commity w trakcie pracy: świeży commit na gałęzi zadania przedłuża zajęcie (liczy się data commita), a po 90 minutach ciszy zadanie może przejąć inna sesja.
5. Najpierw czerwony test na prawdziwej ścieżce (mocki tylko HTTP i baza; wyzwalacze, RPC i uprawnienia w `tests/rls-*.test.ts`). Uruchom i zobacz czerwony, dopiero potem kod. Każde kryterium zadania ma test albo w postępie piszesz, dlaczego się nie da.
6. Załóż albo uzupełnij `docs/budowa/postep/<id>.md` (format w `docs/budowa/postep/README.md`): co zrobione, co zostało, co było czerwone przed zmianą.
7. Przed PR: `pnpm typecheck`, `eslint` na zmienionych plikach, `pnpm vitest run`, przy zmianach w `app/` także build; przy plikach R1 i R2 z mapy ryzyka `/filtr`. Potem drugi czytelnik (`/code-review`).
   Na tym komputerze pracuje kilka sesji, a pamięć, lokalna baza i port serwera są jedne. Ciężkie polecenia puszczasz więc w tle przez skrypt, który czeka na swoją kolej:
   - build: `bash scripts/dev/po-kolei.sh pnpm build`; lokalny E2E: `bash scripts/dev/po-kolei.sh pnpm test:e2e <plik>`; lokalna baza: `bash scripts/dev/po-kolei.sh pnpm db:local`;
   - aplikacja z `mobile/`, budowanie w Xcode i start w symulatorze: `bash scripts/dev/po-kolei.sh pnpm --dir mobile run ios --no-bundler`. Zawsze z `--no-bundler`: bez niego polecenie zostaje włączone jako serwer Metro i trzyma kolejkę bez końca. Metro (`pnpm --dir mobile start`) puszczasz osobno, poza kolejką;
   - testy RLS razem z postawieniem jednorazowej bazy (`tests/README-RLS.md`) w jednym zajęciu: `bash scripts/dev/po-kolei.sh bash -c '<postaw bazę> && <testy>'`. Osobno druga sesja mogłaby podmienić bazę i test widziałby cudze migracje. Bez jednorazowej bazy czerwony i zielony wynik bierzesz z joba „RLS isolation” na swojej gałęzi. `pnpm db:local reset` kasuje dane właściciela: tylko za jego zgodą.
8. Tuż przed otwarciem PR drugi raz sprawdzasz `STOP`, bo noc mogła go zapisać w trakcie Twojej pracy: `git fetch origin main && git cat-file -e origin/main:STOP`.
   - Nieudany `git fetch`: stop. Bez świeżego `main` nie wiadomo, czy `STOP` leży.
   - `git cat-file` kończy się kodem 0, czyli `STOP` leży na `main`: PR nie otwierasz. Gałąź zostaje wypchnięta. W postępie i w raporcie piszesz „czeka na usunięcie STOP” z powodem z pierwszej linii pliku (`git show origin/main:STOP | head -n 1`) i stop. Automat scalania i tak nie wpisuje wtedy PR spoza `naprawa/*` i `stop/*` (`docs/runbooks/stop-srodowiska-prob.md`).
   - Kod inny niż 0 po udanym `git fetch`: `STOP` nie ma, otwierasz PR.

   Uruchom też `bash scripts/start-sesji.sh`. „Zadanie <id> trzyma ta sesja”: otwierasz PR. „Zajęcie <id> tej sesji wygasło”: odnawiasz je przez `bash scripts/start-sesji.sh --zajmij` i otwierasz PR, gdy skrypt poda to samo zadanie. W każdym innym wypadku zadanie przejęła inna sesja: PR nie otwierasz, opisujesz to w raporcie i stop.

   PR według `.github/pull_request_template.md`. Tytuł i opis podają id zadania, a opis cytuje jego `kryteria` i przy każdym mówi, czym jest spełnione (test, plik:linia).
9. Etykiet nie nadajesz żadnych i PR nie scalasz. Gdy wszystkie kontrole są zielone, automat scalania (`scripts/ci/automat-scalania.mjs`) sam nadaje `scal` i wpisuje PR do kolejki. Etykiety `zgoda:*` nadaje tylko właściciel. PR, który ich wymaga, czeka na właściciela, a raport to mówi. W opisie PR wypisz, których zgód potrzebuje i dlaczego. PR wyrzucony z kolejki (konflikt albo czerwony test w grupie) naprawiasz na tej samej gałęzi. Nowy push zdejmuje `scal` (`decyduj` w `scripts/ci/scalanie-etykieta.mjs`), a automat wpisze PR jeszcze raz po zielonych kontrolach.
10. Nie zmieniasz:
    - `docs/budowa/zadania.json`: zmienia go tylko planista (gałąź `planista/*`). Gdy zadanie jest źle opisane, napisz to w postępie i w opisie PR.
    - ścieżek z list `MASZYNERIA` i `WIEDZA` w `scripts/filtr/straz.mjs` (m.in. `.github/workflows/**`, `scripts/ci/**`, `scripts/filtr/**`, `.githooks/**`, `.claude/**`, `filtr/przepisy/**`, `lib/ksiegowosc/parametry/**`, złote przypadki). Gdy zadanie ich wymaga, stop i opisz w postępie, czego potrzeba.
11. Hooka przed pushem nie omijasz. Gdy coś blokuje, stop i napisz w raporcie, czego potrzeba od właściciela.
12. Po otwarciu PR czekasz jednym poleceniem w tle i nie zaglądasz w trakcie. Kończy się po pierwszej czerwonej kontroli, a przy zielonych wtedy, gdy PR trafi do kolejki:

    ```bash
    sleep 60; gh pr checks <nr> --watch --fail-fast --interval 60 >/dev/null && for i in $(seq 1 25); do gh pr view <nr> --json state,labels --jq '.state, .labels[].name' | grep -qxE 'MERGED|CLOSED|scal' && break; sleep 60; done; gh pr checks <nr>; gh pr view <nr> --json state,labels,mergeable
    ```

    - Czerwona kontrola albo konflikt: naprawiasz jak w kroku 9 i czekasz od nowa. Kontrole nadal w toku (zerwane połączenie, job dołączony później): to samo polecenie jeszcze raz, najwyżej dwa razy z rzędu.
    - Następne zadanie bierzesz, dopiero gdy PR jest scalony albo w kolejce (`scal`). Najpierw sprawdzasz wcześniejsze PR tej serii (`gh pr view <nr> --json state,labels,mergeable`): wyrzucony z kolejki, czyli otwarty bez `scal`, naprawiasz przed nowym zadaniem. Potem krok 1: gdy kontrole Twojego PR są zielone, skrypt zajmuje kolejne wolne zadanie, a zadania zależnego od PR, który nie jest jeszcze na `main`, nie wyda. Gdy skrypt odpowie „ma jeszcze kontrole w toku” o PR z kolejki, powtarzasz go po minucie: etykieta uruchamia kilka krótkich kontroli od nowa.
    - Prowadzisz licznik i piszesz go przy każdym nowym zadaniu („Seria: 2 z 5”).

    Koniec serii:
    - zrobione 5 zadań;
    - `STOP` na `main` albo skrypt startu nie daje kodu 0;
    - nie ma zadania do wzięcia;
    - zadanie skończyło się blokadą: każde „stop” z kroków 1-11, PR zamknięty bez scalenia (`CLOSED`), PR, którego mimo zielonych kontroli automat nie wpisał do kolejki w 25 minut, i PR, od którego kontrola żąda `zgoda:*`. Na gałęzi `budowa/*` żadna taka zgoda się nie liczy (`etykietaWazna` w `scripts/filtr/straz.mjs`), więc ta zmiana należy do ustawiacza albo strażnika wzorców;
    - dwie nieudane naprawy z rzędu;
    - pierwszy kompakt rozmowy (zaczyna się ona wtedy od streszczenia): kończysz bieżące zadanie i nie bierzesz następnego.
13. Przed raportem czekasz jeszcze w tle, aż każdy PR z kolejki będzie scalony (ta sama pętla bez `scal` w `grep`, najwyżej godzinę). Wyrzuconego nikt inny nie podniesie, bo jego kontrole są zielone, a skrypt startu pokazuje go jako „Mają już PR”: naprawiasz go Ty. Raport: powód końca serii, a dla każdego zadania id, numer PR, stan (scalony, w kolejce, zablokowany i czym), tabela weryfikacji i co zostało. Stop.
