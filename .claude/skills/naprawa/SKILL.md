---
name: naprawa
description: Start naprawy błędu według protokołu z AGENTS.md (gałąź, czerwony test, PR według szablonu).
disable-model-invocation: true
---

Protokół jest w `AGENTS.md` („Protokół naprawy błędu”), zasady pracy jednej osoby w `docs/budowa/etap-0.md`. Każdy PR to PR agenta, bez wyjątków dla „PR ludzi”. Kroki na start:

0. `bash scripts/start-sesji.sh`. Kod 0: dalej. Kod 2: najpierw napraw to, co zgłosił. Kod 3 (plik `STOP` na `origin/main`, czerwony nocny pełny zestaw E2E): wolno tylko naprawić to, co go zatrzymało; uruchom `bash scripts/start-sesji.sh --naprawa` (powód i link do przebiegu) i pracuj na gałęzi `naprawa/<temat>`. Inna naprawa czeka (`docs/runbooks/stop-srodowiska-prob.md`).
1. `git fetch origin` i gałąź od `origin/main`: `claude/<kod-ustalenia>-<temat>` (nazwa z `AGENTS.md`). Przy `STOP` naprawa czerwonego zestawu idzie na `naprawa/<temat>`, bo tylko tę nazwę skrypt startowy sam rozpoznaje jako sesję naprawy, a jej PR usuwa `STOP`. Sprawdź `gh pr list` pod kątem tych samych plików.
2. Test odtwarzający błąd na prawdziwej ścieżce (mocki tylko HTTP i baza; wyzwalacze, RPC i uprawnienia w `tests/rls-*.test.ts`). Uruchom i zobacz czerwony.
3. Napraw przyczynę i wszystkie jej wystąpienia (przeszukaj inne generatory, runnery, ścieżki UI).
4. Ponowienie od zera: każdy krok z efektem zewnętrznym idempotentny albo z kluczem.
5. Przed PR: `pnpm run ci && pnpm build`, potem `/code-review` jako drugi czytelnik.
6. PR według `.github/pull_request_template.md`, wiersz w dzienniku planu, raport i stop.
7. Etykiet `zgoda:*` agent nie nadaje i nie podaje skryptowi scalania flagi zgody: nadaje je tylko właściciel. W opisie PR i w raporcie wypisz, których zgód PR potrzebuje i dlaczego (ścieżki z `.github/CODEOWNERS`, listy maszynerii i wiedzy w `scripts/filtr/straz.mjs`).
8. Scalanie: etykiety `scal` nie nadajesz sam. Gdy wszystkie kontrole są zielone, nadaje ją automat scalania (`scripts/ci/automat-scalania.mjs`). PR, który zmienia ścieżkę z listy `MASZYNERIA` w `scripts/filtr/straz.mjs`, automat pomija (`powodZmian`, test w `scripts/ci/automat-scalania.test.mjs`). Taki PR ma czerwoną wymaganą kontrolę „Filtr: straż”, dopóki właściciel nie nada `zgoda:zmiana-filtra` (stała `ZGODA_FILTRA` w `straz.mjs`), więc kolejka go nie przyjmie. Dopiero gdy ta kontrola jest zielona, a drugi czytelnik nie ma otwartych uwag, wpisujesz PR do kolejki `./scripts/ops/scal-pr.sh N`, bez flag zgody.
