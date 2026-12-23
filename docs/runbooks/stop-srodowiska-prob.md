# STOP: czerwone środowisko prób

> Etap 0, zadanie C3 (`docs/budowa/etap-0.md`). Jedną linią: `bash scripts/start-sesji.sh`
> (sesja naprawy: `--naprawa`). Każda sesja Claude Code dostaje jego wynik na
> starcie i przy wznowieniu (hook SessionStart, `scripts/dev/start-sesji-hook.sh`);
> `/nastepne-zadanie` i `/naprawa` uruchamiają go jeszcze raz przed pracą.
> Od D2 skrypt pokazuje też następne zadanie z planu (sekcja „Plan zadań”).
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

Kto zapisuje: job „Zapis STOP” nocnego pełnego zestawu (C1,
[`e2e-noc.md`](e2e-noc.md)). Po czerwonej nocy otwiera PR z gałęzi
`stop/e2e-noc-RRRR-MM-DD-<przebieg>`, który tylko dodaje `STOP`, a automat scalania
wpisuje go do kolejki. `STOP` działa dopiero po scaleniu tego PR; otwarty PR
`stop/…` widać w raporcie dnia. Gdy zapis padnie (raport: „Zapis STOP: błąd”),
plik dodaje ręcznie właściciel albo sesja zwykłym PR.

## Automat scalania przy `STOP`

Gdy `STOP` leży na `main`, automat scalania (`scripts/ci/automat-scalania.mjs`)
wpisuje do kolejki tylko PR z gałęzi `naprawa/*` (naprawa i usunięcie `STOP`)
i `stop/*` (zapis `STOP`). Reszta czeka z powodem „STOP na main” w podsumowaniu
przebiegu i wchodzi sama po scaleniu PR naprawy. PR, który już był w kolejce,
zanim `STOP` trafił na `main`, zostaje w niej: automat nikogo z kolejki nie
wyjmuje. Brak `STOP` automat przyjmuje tylko przy odpowiedzi 404 na `STOP`
i udanym kontrolnym odczycie `AGENTS.md` z `main` (404 bywa też odpowiedzią
na brak dostępu). Gdy nie może odczytać, czy `STOP` leży (inny błąd API, sieć,
nieudany odczyt kontrolny), traktuje to jak `STOP` i kończy przebieg kodem 1;
następny przebieg sprawdza od nowa.
`/nastepne-zadanie` sprawdza `STOP` drugi raz tuż przed otwarciem PR.

## `scripts/start-sesji.sh`

| Kod | Znaczy | Co robi sesja |
|---|---|---|
| 0 | brak `STOP` albo sesja naprawy | pracuje |
| 3 | `STOP` na `origin/main` | nie bierze nowego zadania; kończy albo przechodzi w naprawę |
| 2 | nie da się sprawdzić (brak sieci, brak dostępu do GitHuba, błąd odczytu repo, zły argument, niepoprawny plan zadań, brak `node`) | traktuje jak stop; sprawdza połączenie i uruchamia skrypt jeszcze raz; przy planie zob. niżej |

Każdy kod inny niż 0 to stop, także kod, którego nie ma w tabeli. `--pomoc`
kończy kodem 0, ale tylko wypisuje opis i niczego nie sprawdza.

Skrypt zawsze najpierw pobiera świeży `origin/main`. Stara kopia lokalna
nie wystarcza: bez udanego pobrania odmawia (kod 2), także przy `--naprawa`.

## Plan zadań (D2)

Gdy `STOP` nie ma i to nie sesja naprawy, skrypt pokazuje następne zadanie
z `origin/main:docs/budowa/zadania.json` (format i role:
[`docs/budowa/README.md`](../budowa/README.md)).

| Sytuacja | Kod | Co zrobić |
|---|---|---|
| jest zadanie do wzięcia | 0 | budowniczy bierze je na gałęzi `budowa/<id>-<temat>`; gdy na `main` jest `docs/budowa/postep/<id>.md`, czyta go i kontynuuje |
| brak pliku planu albo pusta lista | 0 | „Brak zadań w planie”: poprosić planistę o PR z gałęzi `planista/*` |
| nic do wzięcia (zrobione, w toku, wstrzymane, zależności) | 0 | jak wyżej |
| plan niepoprawny (zły JSON, nieznany status, cykl, brak zależności) | 2 | nowego zadania nie zaczynać; planista poprawia plan PR-em z `planista/*` według powodu z komunikatu, sprawdzenie: `node scripts/ci/zadania.mjs docs/budowa/zadania.json` |

Niepoprawny plan na `main` nie powinien się zdarzyć, bo kontrola „Zadania:
tylko planista” sprawdza go w każdym PR, który go zmienia. Gdy jednak się
zdarzy (np. kontrola nie była wymagana), wyjściem jest PR planisty.

## Sesja naprawy

1. Start: `bash scripts/start-sesji.sh --naprawa` albo praca na gałęzi
   `naprawa/<temat>` (od `origin/main`). Skrypt pokaże powód i link. PR
   naprawy idzie zawsze z gałęzi `naprawa/<temat>`, także po starcie z
   `--naprawa`.
2. Czerwony test na prawdziwej ścieżce, naprawa przyczyny (protokół naprawy
   błędu z `AGENTS.md`).
3. Ten sam PR usuwa plik `STOP` (`git rm STOP`), gdy pełny zestaw jest
   zielony: `gh workflow run e2e-noc.yml --repo FaktWay/FaktWay --ref naprawa/<temat>`
   (na tej gałęzi zapis `STOP` jest pominięty). W opisie PR: link do
   zielonego przebiegu.
   Po ręcznych przebiegach wypchnij nowy commit (może być pusty:
   `git commit --allow-empty`): automat scalania celowo nie wpisuje PR, gdy na
   commicie głowy kontrola „Zapis STOP” ma dwa źródła, ręczny przebieg i PR.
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
- PR `stop/…` przechodzi te same kontrole co każdy PR. Gdy to, co zepsuło
  nocny zestaw, psuje też kontrolę wymaganą (np. zestaw dymny albo build),
  PR zapisu stoi w „Co stoi” raportu dnia. Wtedy pierwsza jest naprawa
  (`naprawa/<temat>`), a PR zapisu właściciel zamyka albo scala sam.
- Puścić pracę mimo czerwonego (np. naprawa trwa, a pilna jest inna sprawa):
  PR usuwający `STOP`, z powodem w opisie. Nie ma przełącznika obok repo.

## Inne wyłączniki (nie mylić)

| Wyłącznik | Gdzie | Co zatrzymuje |
|---|---|---|
| `STOP` w repo (ten plik) | `origin/main:STOP` | nowe zadania sesji agentów |
| `/etc/faktway-nocne/STOP` | serwer `ops-1` | nocne wdrożenie (`zainstaluj-nocne-wdrozenie.sh --wstrzymaj`) |
| `NOCNY_STOP`, etykieta `nocny:stop` | zmienna i etykieta GitHuba | nocny zespół (`bramka-scalenia.mjs --wylacznik`) |
