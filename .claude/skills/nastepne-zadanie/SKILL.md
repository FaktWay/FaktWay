---
name: nastepne-zadanie
description: Sesja budowniczego bierze następne zadanie z planu (docs/budowa/zadania.json) i robi je na gałęzi budowa/<id>-<temat>, z czerwonym testem, plikiem postępu i PR.
disable-model-invocation: true
---

Role i format planu: `docs/budowa/README.md`. Protokół: `AGENTS.md` („Protokół naprawy błędu”). Robisz jedno zadanie, potem raport i stop.

1. `git fetch origin`, potem `bash scripts/start-sesji.sh`. Kod wyjścia rozstrzyga:
   - 3: plik `STOP` na `origin/main`, środowisko prób czerwone. Nowego zadania nie bierzesz; wolno tylko naprawić to, co je zatrzymało (`/naprawa`, `docs/runbooks/stop-srodowiska-prob.md`). Stop.
   - 2: sprawdzenie się nie udało (sieć, dostęp, niepoprawny plan). Najpierw napraw zgłoszony problem; zły plan poprawia planista, nie Ty. Bez kodu 0 nie zaczynasz.
   - 0: dalej.
2. Weź zadanie, które skrypt wypisał pod „Następne zadanie”: jego id (`Z-…`), opis i `kryteria`. Gdy skrypt pisze „Brak zadań w planie” albo „nie ma zadania do wzięcia”, napisz to w raporcie i stop. Gdy w ogóle nie wypisuje zadania (tylko linia o pliku `STOP`), napisz „plan zadań jeszcze nie działa” i stop.
3. Gdy skrypt mówi, że na `origin/main` jest już `docs/budowa/postep/<id>.md`, przeczytaj go i kontynuuj od miejsca, w którym skończyła poprzednia sesja.
4. Gałąź. Najpierw `gh pr list --search "<id>" --state open` i `git branch -r --list 'origin/budowa/<id>-*'`:
   - jest otwarty PR albo wypchnięta gałąź tego zadania: pracujesz na niej (`git switch <gałąź>`), bez drugiej gałęzi i drugiego PR;
   - nie ma: nowa od świeżego `origin/main`, `git switch -c budowa/<id>-<temat> origin/main` (np. `budowa/Z-001-lista-faktur`).
5. Najpierw czerwony test na prawdziwej ścieżce (mocki tylko HTTP i baza; wyzwalacze, RPC i uprawnienia w `tests/rls-*.test.ts`). Uruchom i zobacz czerwony, dopiero potem kod. Każde kryterium zadania ma test albo w postępie piszesz, dlaczego się nie da.
6. Załóż albo uzupełnij `docs/budowa/postep/<id>.md` (format w `docs/budowa/postep/README.md`): co zrobione, co zostało, co było czerwone przed zmianą.
7. Przed PR: `pnpm typecheck`, `eslint` na zmienionych plikach, `pnpm vitest run`, przy zmianach w `app/` także `pnpm build`; przy plikach R1 i R2 z mapy ryzyka `/filtr`. Potem drugi czytelnik (`/code-review`).
8. PR według `.github/pull_request_template.md`. Tytuł i opis podają id zadania, a opis cytuje jego `kryteria` i przy każdym mówi, czym jest spełnione (test, plik:linia).
9. Etykiet nie nadajesz żadnych i PR nie scalasz. `scal` nadaje automat scalania (zadanie B4), etykiety `zgoda:*` tylko właściciel. Dopóki automatu nie ma, PR czeka, a raport to mówi. W opisie PR wypisz, których zgód PR potrzebuje i dlaczego.
10. Nie zmieniasz:
    - `docs/budowa/zadania.json`: zmienia go tylko planista (gałąź `planista/*`). Gdy zadanie jest źle opisane, napisz to w postępie i w opisie PR.
    - ścieżek z list `MASZYNERIA` i `WIEDZA` w `scripts/filtr/straz.mjs` (m.in. `.github/workflows/**`, `scripts/ci/**`, `scripts/filtr/**`, `.githooks/**`, `.claude/**`, `filtr/przepisy/**`, `lib/ksiegowosc/parametry/**`, złote przypadki). Gdy zadanie ich wymaga, stop i opisz w postępie, czego potrzeba.
11. Hooka przed pushem nie omijasz. Gdy coś blokuje, stop i napisz w raporcie, czego potrzeba od właściciela.
12. Raport: id zadania, numer PR, tabela weryfikacji, co zostało. Stop.
