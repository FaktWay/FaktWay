# STOP: czerwone środowisko prób

> Etap 0, zadanie C3 (`docs/budowa/etap-0.md`). Jedną linią: `bash scripts/start-sesji.sh`
> (sesja naprawy: `--naprawa`). Na razie nic nie uruchamia go samo: sesja woła
> go ręcznie przed wzięciem zadania. Samo uruchamianie na starcie sesji (hook
> SessionStart) dochodzi w zadaniu D2, nocny zespół w osobnym PR.
> Powiązane: [`nocne-wdrozenie.md`](nocne-wdrozenie.md), [`nocny-zespol.md`](nocny-zespol.md).

## Jak to działa

Gdy pełny zestaw testów na środowisku prób jest czerwony, w katalogu głównym
repo na `origin/main` pojawia się plik `STOP`. Dopóki tam jest, sesje nie
zaczynają nowych zadań. Pracuje tylko sesja naprawy, a jej PR usuwa `STOP`.

Plik leży w repo, nie na serwerze, więc widzi go każda sesja po `git fetch`:
na Macu i w chmurze, bez klucza SSH.

## Format pliku `STOP`

```
Pełny zestaw w przeglądarce czerwony po wdrożeniu abc1234
Przebieg: https://github.com/FaktWay/FaktWay/actions/runs/123456789
Data: 2026-12-20
```

- Pierwsza linia: powód w jednym zdaniu (skrypt pokazuje ją jako powód).
- Dalej: link do czerwonego przebiegu i data. Skrypt pokazuje najwyżej 20 linii,
  każdą najwyżej 300 znaków, bez znaków sterujących.
- Pusty plik też zatrzymuje (skrypt pisze „powód nie podany”).
- Bez cen, nazw biur i imion (zasada 5 etapu 0): plik jest publiczny.

Kto zapisuje: wdrożenie na środowisko prób z zadania C1 (commit albo PR z
`STOP` po czerwonym zestawie). Do czasu C1 plik może dodać ręcznie właściciel
albo sesja, która widzi czerwone środowisko, zwykłym PR.

## `scripts/start-sesji.sh`

| Kod | Znaczy | Co robi sesja |
|---|---|---|
| 0 | brak `STOP` albo sesja naprawy | pracuje |
| 3 | `STOP` na `origin/main` | nie bierze nowego zadania; kończy albo przechodzi w naprawę |
| 2 | nie da się sprawdzić (brak sieci, brak dostępu do GitHuba, błąd odczytu repo, zły argument) | traktuje jak stop; sprawdza połączenie i uruchamia skrypt jeszcze raz |

Każdy kod inny niż 0 to stop, także kod, którego nie ma w tabeli. `--pomoc`
kończy kodem 0, ale tylko wypisuje opis i niczego nie sprawdza.

Skrypt zawsze najpierw pobiera świeży `origin/main`. Stara kopia lokalna
nie wystarcza: bez udanego pobrania odmawia (kod 2), także przy `--naprawa`.

## Sesja naprawy

1. Start: `bash scripts/start-sesji.sh --naprawa` albo praca na gałęzi
   `naprawa/<temat>` (od `origin/main`). Skrypt pokaże powód i link. PR
   naprawy idzie zawsze z gałęzi `naprawa/<temat>`, także po starcie z
   `--naprawa`.
2. Czerwony test na prawdziwej ścieżce, naprawa przyczyny (protokół naprawy
   błędu z `AGENTS.md`).
3. Ten sam PR usuwa plik `STOP` (`git rm STOP`), gdy pełny zestaw na
   środowisku prób jest zielony. W opisie PR: link do zielonego przebiegu.
4. Po scaleniu `bash scripts/start-sesji.sh` daje kod 0 i nowe zadania ruszają.

PR naprawy nie musi wskazywać zadania z `docs/budowa/zadania.json`, także
przy `"wymagajZadania": true`: Recenzja AI 1 i 2 oceniają go zasadami
ogólnymi (zmiana ma tylko naprawiać przyczynę). Wyjątek działa wyłącznie dla
gałęzi `naprawa/<temat>` i tylko wtedy, gdy `STOP` leży na `main` w chwili
przebiegu recenzji (`scripts/ci/recenzja-ai.mjs`, `naprawaStop`). Bez `STOP`
na `main` gałąź `naprawa/*` potrzebuje zadania jak każda inna, także gdy jej
PR usuwa `STOP`. Recenzja widzi stan `main` z ostatniego pushu: gdy `STOP`
zniknie wcześniej (inny PR), drugi PR naprawy dostaje nowy push przed
scaleniem albo zadanie.

Gdy `STOP` okazał się fałszywym alarmem (np. awaria samego środowiska prób),
PR usuwa go z opisem, dlaczego zestaw był czerwony bez błędu w kodzie.

## Ścieżka właściciela

- Zatrzymać nowe zadania ręcznie: PR dodający `STOP` z powodem.
- Puścić pracę mimo czerwonego (np. naprawa trwa, a pilna jest inna sprawa):
  PR usuwający `STOP`, z powodem w opisie. Nie ma przełącznika obok repo.

## Inne wyłączniki (nie mylić)

| Wyłącznik | Gdzie | Co zatrzymuje |
|---|---|---|
| `STOP` w repo (ten plik) | `origin/main:STOP` | nowe zadania sesji agentów |
| `/etc/faktway-nocne/STOP` | serwer `ops-1` | nocne wdrożenie (`zainstaluj-nocne-wdrozenie.sh --wstrzymaj`) |
| `NOCNY_STOP`, etykieta `nocny:stop` | zmienna i etykieta GitHuba | nocny zespół (`bramka-scalenia.mjs --wylacznik`) |
