---
name: wzorce
description: Strażnik wzorców przenosi zatwierdzoną regułę księgowej AI z FaktWay/ksiegowa do wiedzy prawnej w ksef-saas (gałąź wzorce/*, czerwony test, wpis w manifeście, PR).
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/../../../scripts/filtr/umiejetnosci-na-polecenie.mjs" --wczytanie "${CLAUDE_PROJECT_DIR}")
---

!`node "${CLAUDE_SKILL_DIR}/../../../scripts/filtr/umiejetnosci-na-polecenie.mjs" --wczytanie "${CLAUDE_PROJECT_DIR}"`

Uruchamia ją człowiek albo sesja otwarta poleceniem `/wzorce` w pierwszej wiadomości. Pilnuje tego hook `scripts/filtr/przed-umiejetnoscia.sh`. Gdy odmówi startu, nie odtwarzasz tych kroków z pliku ani z pamięci: stop i raport.

Rola i zasady: `docs/budowa/etap-0.md` (B2), kontrola „Wpis księgowej AI” i format manifestu: `docs/runbooks/wpis-ksiegowej.md`, filtr: `docs/runbooks/filtr.md`. Robisz jedną wersję jednej reguły (może dotykać kilku plików), potem raport i stop.

1. `git fetch origin`, potem `bash scripts/start-sesji.sh`. Kod 3 (`STOP`) albo 2: nowej reguły nie przenosisz, stop.
2. Gałąź od świeżego `origin/main`: `git switch -c wzorce/<R-NNNN>-<temat> origin/main`. Tylko na `wzorce/*` hook z repo pozwala zmieniać ścieżki z listy `WIEDZA` w `scripts/filtr/straz.mjs`. Ścieżek z listy `MASZYNERIA` nie zmieniasz. Potrzebujesz lokalnej kopii `FaktWay/ksiegowa`; gdy nie masz do niej dostępu, stop i napisz to w raporcie.
3. W kopii księgowej `git fetch origin` i czytasz tylko z `origin/main`, nigdy z lokalnego `main` ani z pliku na dysku. Reguła to `origin/main:rejestr/R-NNNN-vN.json` (spis: `rejestr/INDEKS.md`, karta: `karty/zatwierdzone/`). Przenosisz ją tylko wtedy, gdy:
   - `status` to `zatwierdzona`, a `zastapiona_przez` jest puste;
   - `klucz_1.decyzja` i `klucz_2.decyzja` to `zgoda`, a sesje obu kluczy są niepuste i różne;
   - numer i wersja w pliku zgadzają się z nazwą pliku;
   - na `origin/main` nie ma `rejestr/R-NNNN-v(N+1).json`;
   - pary (numer, wersja) nie ma jeszcze w `filtr/wzorce/manifest.json` na `origin/main` (jedno rozstrzygnięcie liczy się raz).

   Inaczej stop. W raporcie napisz, który warunek nie jest spełniony. Wyjście: nowa wersja reguły z dwoma kluczami w repo księgowej, potem nowa sesja `/wzorce`.
4. Najpierw czerwony test. Oczekiwane wartości bierzesz z `przyklady[].wynik_kalkulatora` reguły, nie z kodu. Uruchom test i zobacz, że jest czerwony.
5. Zmieniasz tylko to, czego wymaga reguła: parametry, złote przypadki, złote pliki, rejestr przepisów. Bez refaktorów i bez drugiej reguły w tym samym PR.
6. Wpis w `filtr/wzorce/manifest.json`. Gdy pliku nie ma, pierwszy PR zakłada go jako `{ "wersja": 1, "pliki": {} }`. Dla każdej dotkniętej ścieżki wiedzy dopisz wpis: przy dodaniu, zmianie i usunięciu, a przy przeniesieniu dla starej i nowej ścieżki. Klucz to dokładna ścieżka pliku w repo (bez `./`). Sam manifest wpisu nie potrzebuje. Wpisów z `main` nie zmieniasz i nie usuwasz.
   - `regula` i `wersja`: numer i wersja reguły.
   - `commit`: `git -C <kopia księgowej> rev-parse origin/main`.
   - `sha256`: `git -C <kopia księgowej> show <commit>:rejestr/R-NNNN-vN.json | shasum -a 256`. To surowe bajty z gita, takie same, jakie pobiera kontrola.
7. Repo jest publiczne. Do repo, opisu PR i raportu trafiają tylko wartości potrzebne w kodzie i testach oraz numer i wersja reguły i skrót commitu. Nie cytujesz treści reguły, uzasadnień kluczy, sesji ani innych tekstów z repo księgowej. Bez cen, nazw biur i imion.
8. Przed PR: `pnpm typecheck`, `eslint` na zmienionych plikach, `pnpm vitest run`, `pnpm filtr:lokalnie`. Potem drugi czytelnik z listą `docs/filtr/LISTA-KONTROLNA.md` (`/code-review`).
9. PR według `.github/pull_request_template.md`, z kartą zmiany prawnej. W polu „Źródło zmiany wiedzy” wpisz numer i wersję reguły i skrót commitu księgowej, a gdy reguła powołuje się na przepis, także ten przepis (Dz.U., ISAP).
10. Etykiet nie nadajesz żadnych i PR nie scalasz. Gdy „Filtr: straż” żąda etykiety zgody, PR czeka na właściciela, a raport to mówi.
11. Raport: numer i wersja reguły, numer PR, tabela weryfikacji, co zostało. Stop.
