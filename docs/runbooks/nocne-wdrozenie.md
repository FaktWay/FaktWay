# Nocne wdrożenie

> Decyzja Bartosza z 15.11.2026: wdrożenia robi noc, a migracje addytywne wgrywa
> automat po kontroli. Sesje agentów nie czekają już na człowieka, żeby ich kod
> trafił na produkcję.
> Jedną linią: `./scripts/ops/zainstaluj-nocne-wdrozenie.sh --sprawdz` (stan),
> `--wstrzymaj` i `--wznow` (wyłącznik), `--teraz` (to samo od razu).
> Powiązane: [`wgrywanie-migracji.md`](wgrywanie-migracji.md), [`wdrozenie-produkcji.md`](wdrozenie-produkcji.md), [`scalanie-pr.md`](scalanie-pr.md), [`backup-restore.md`](backup-restore.md).

## Jak to działa

Co noc o 03:30 czasu Warszawy timer systemd na `ops-1` uruchamia
`scripts/ops/nocne-wdrozenie.sh` z kopii repo w `/opt/faktway-nocne/repo`
(publiczne, bez poświadczeń), odświeżanej do `origin/main` przed każdym
przebiegiem; kopia zostaje między nocami. Skrypt przypina na cały przebieg commit z najnowszego znacznika
wydania (sekcja „Wydanie” niżej), nie `origin/main`, i idzie po kolei. Każda bramka, która nie przepuści, kończy przebieg bez zmian na
produkcji i wysyła powód na Telegram.

| Krok | Co sprawdza albo robi | Gdy nie przejdzie |
|---|---|---|
| 1 | Plik `/etc/faktway-nocne/STOP`, okno 01:00 do 05:59, blokada przed drugim przebiegiem | koniec, raport „wstrzymane” |
| 2 | Najnowszy znacznik `wydanie-RRRR-MM-DD[.N]` na commicie z `origin/main`; co działa na app-1 (worker i aplikacja na jednym SHA); cel już wdrożony? | brak znacznika: ℹ️ „brak wydania, produkcja bez zmian”; znacznik poza main 🔴; stan mieszany 🔴 |
| 3 | CI na SHA zielone (w tym obecne „Typecheck + Lint + Unit tests”, „Next build”, „RLS isolation”), oba obrazy w GHCR, brak wdrożeń w Coolify, 4 GB wolne na app-1 | koniec, raport ⚠️ z powodem |
| 4 | Migracje z SHA, których nie ma w `schema_migrations`: kontrola (`kontrola-migracji.mjs`), kolejność, kopia bazy do 26 h | koniec, 🔴 z listą i poleceniem |
| 5 | Migracje „PRZED” (`wgraj-migracje.sh`, pliki z tego SHA, `lock_timeout` 15 s) | koniec bez wdrożenia, 🔴 |
| 6 | Worker (`id=2`), potem aplikacja (`id=1`), obrazy z GHCR (`wdroz-produkcje.sh --obraz`), kontrola po wdrożeniu | **ratunek**: powrót obu na poprzedni SHA |
| 7 | Migracje „PO wdrożeniu” | 🔴, kod działa, wgraj ręcznie |
| 8 | Raport ✅ z listą zmian; ping Healthchecks | |

Ratunek jest bezpieczny, bo migracje „PRZED” są addytywne: stary kod działa
z nowym schematem. Migracje „PO wdrożeniu” przy porażce w ogóle nie ruszają.

## Co przychodzi rano

| Wiadomość | Znaczy | Co robisz |
|---|---|---|
| ✅ wdrożono `abcd1234` | wszystko poszło, kontenery na nowym SHA | nic |
| ⚠️ wstrzymane | jest plik STOP | `--wznow`, gdy chcesz wdrażać |
| ℹ️ brak wydania, produkcja bez zmian | nie ma znacznika wydania | nic, albo `/wydaj`, gdy chcesz wydać |
| ⚠️ pominięte znaczniki wydania | znacznik `wydanie-…` w złym formacie albo z datą z przyszłości; nie jest wdrażany | sprawdź, kto go ustawił; usuń: `git push origin :refs/tags/<nazwa>` |
| 🔴 znacznik `wydanie-…` poza main | znacznik wskazuje commit spoza `origin/main`; nic nie wdrożono | usuń znacznik i wydaj ponownie przez `/wydaj` |
| ⚠️ CI na `…` nie jest zielone | czerwone lub niekompletne CI na wydanym commicie | napraw `main` i wydaj ponownie (`/wydaj`) |
| ⚠️ obrazów `…` nie ma w GHCR | build po scaleniu nie skończył się albo pakiet jest prywatny | „Packages” w organizacji: pakiety `faktway-runner` i `faktway-worker` muszą być Public; build: `gh run list --workflow obrazy.yml` |
| ⚠️ Coolify ma aktywne wdrożenia | ktoś wdrażał ręcznie w nocy | nic, jutro ponowi |
| ⚠️ za mało miejsca na app-1 | dysk poniżej 4 GB | `docker image prune` na app-1, zostaw poprzednią wersję |
| ⚠️ wdrożony kod jest nowszy | ktoś wdrożył coś spoza `main` albo nowszego | zazwyczaj nic; sprawdź `coolify-zrodlo.sh stan` |
| 🔴 stan produkcji niejasny / różne commity | po przerwanym wdrożeniu worker i aplikacja stoją na różnych SHA | `./scripts/ops/coolify-zrodlo.sh stan`, potem `./scripts/ops/wdroz-produkcje.sh --obraz <sha>` |
| 🔴 migracje czekają na człowieka | kontrola zatrzymała migrację (powód w wiadomości) | sekcja „Migracje zatrzymane” niżej |
| 🔴 kopia bazy nieświeża | `backup_log` nie ma udanej kopii z 26 h | [`backup-restore.md`](backup-restore.md); migracje i wdrożenie czekają |
| 🔴 migracja „przed” nie weszła | transakcja się cofnęła, kodu nie wdrożono | log w `/var/log/faktway-nocne/`; popraw migrację nowym PR |
| 🔴 wdrożenie padło, wróciłem na `…` | nowy obraz nie wstał, produkcja na starym | log wdrożenia w raporcie; napraw `main` |
| 🔴 wdrożenie padło I ratunek się nie udał | produkcja w stanie niejasnym | od razu: `./scripts/ops/kontrola-faktur-ksef.sh`, `coolify-zrodlo.sh stan` |

Brak wiadomości, gdy nic nie było do wdrożenia, jest normalny (cichy dzień).
Jeśli skonfigurowano Healthchecks (`NOCNE_HC_URL`, okres 1 dzień, karencja 3 h),
zniknięcie pingu to alarm, że noc się w ogóle nie odbyła.

## Migracje: co przechodzi automatycznie

`kontrola-migracji.mjs` czyta migrację bez komentarzy, tekstów w apostrofach
i ciał funkcji, które przy wgraniu się nie wykonują. Ciało bloku `DO` czyta całe, a ciało
funkcji wtedy, gdy ta sama migracja ją zakłada i wywołuje (`SELECT f()`, `PERFORM f()`, `CALL f()`). Przepuszcza
wzorce addytywne: `CREATE`, `ALTER TABLE ... ADD`, zastępowanie
(`DROP POLICY/TRIGGER/FUNCTION/INDEX/VIEW/CONSTRAINT`, `DROP NOT NULL`),
`GRANT` i `REVOKE`, `INSERT` (także `ON CONFLICT DO UPDATE`), `MERGE`, który tylko dodaje, `COMMENT`.

Zatrzymuje (wymaga człowieka): `DROP TABLE/SCHEMA/DATABASE/ROLE/TYPE/SEQUENCE/EXTENSION`,
`DROP COLUMN`, `TRUNCATE`, `DELETE FROM` i `UPDATE` na wierszach (także po `WITH`
i w jego środku), `MERGE`, który usuwa albo zmienia wiersze, dynamiczny SQL (`EXECUTE`) w bloku `DO`, `RENAME` w
`ALTER TABLE`, zmianę typu kolumny, wyłączenie RLS, `SUPERUSER` i `BYPASSRLS`,
`ALTER SYSTEM`, `COPY ... PROGRAM` i polecenia psql (`\gexec`, `\set`). W bloku `DO` słowa `EXECUTE` i `TRUNCATE`
zatrzymują zawsze, także w `GRANT EXECUTE`, `EXECUTE FUNCTION` i `REVOKE ... TRUNCATE`:
uprawnienia i wyzwalacze zapisuj poza blokiem. Zatrzymuje też migrację bez linii fazy w nagłówku
i taką, w której numer „PRZED” jest wyższy niż numer „PO wdrożeniu”
(kolejności numerów nie da się wtedy zachować przy jednym wdrożeniu).

Kontrola widzi tylko tekst jednej migracji. Nie widzi wywołania funkcji założonej wcześniej,
tego, co zrobi wyzwalacz, ani `INSERT ... ON CONFLICT DO UPDATE`, który nadpisuje istniejące wiersze: to ocenia się przy PR z migracją.

Nagłówek każdej nowej migracji ma linię `-- KIEDY WGRAĆ: PRZED wdrożeniem …` albo `-- KIEDY WGRAĆ: PO wdrożeniu …`
z powodem (od 00207 wymaga jej test rejestru; kontrola przyjmuje też zapis `-- Wdrożenie: PRZED|PO`). Ze starszych
migracji kontrola zatrzymałaby 12, wszystkie sprzed 00164, które robią `UPDATE`,
`DELETE`, `DROP COLUMN` albo `EXECUTE` w bloku `DO`; migracje od 00164 przechodzą (poza 00200,
wgraną już bez nagłówka fazy, i 00251, która usuwa wiersze i czeka na zgodę właściciela).

### Migracje zatrzymane

Wiadomość 🔴 podaje numer i powód. Wtedy `main` zostaje bez wdrożenia, dopóki
migracja nie wejdzie, więc nie odkładaj tego na później.

1. Przeczytaj plik. Przy `UPDATE` i `DELETE FROM` policz najpierw dotknięte wiersze
   (`SELECT count(*)` z tym samym warunkiem); tysiące wierszy to pytanie do właściciela.
2. Wgraj ręcznie według [`wgrywanie-migracji.md`](wgrywanie-migracji.md) (psql w jednej
   transakcji, wpis w `schema_migrations`, `NOTIFY pgrst`). `wgraj-migracje.sh` też odmówi:
   ta sama kontrola, odmowa jest świadoma.
3. Następna noc zobaczy migrację w `schema_migrations` i wdroży resztę. Pilne: `--teraz`.

Brak linii fazy albo zła kolejność numerów to poprawka nagłówka albo numeru nowym PR.

## Sterowanie

| Chcesz | Polecenie |
|---|---|
| zobaczyć stan (timer, STOP, narzędzia, ostatni log) | `./scripts/ops/zainstaluj-nocne-wdrozenie.sh --sprawdz` |
| nie wdrażać dziś i dalej | `--wstrzymaj` (plik `/etc/faktway-nocne/STOP`) |
| wznowić | `--wznow` |
| wdrożyć teraz, z tymi samymi bramkami i raportem | `--teraz` (dzienne wdrożenie jest decyzją Bartosza, `AGENTS.md`, niezmiennik 4) |
| tylko zobaczyć plan, nic nie zmieniając | `./scripts/ops/nocne-wdrozenie.sh --sucho` (z Maca albo z ops-1) |
| wydać (noc wdroży to wydanie) | `/wydaj` w Claude Code, tylko właściciel (sekcja „Wydanie”) |
| zobaczyć ostatnie wydanie | `./scripts/ops/nocne-wdrozenie.sh --pokaz-wydanie` (kod 1: znacznik poza main, 3: `git fetch` padł) |
| plan dla konkretnego SHA z main | `./scripts/ops/nocne-wdrozenie.sh --sucho --sha <40 znaków>`; `--sha` bez `--sucho` jest odrzucane |
| log ostatniego przebiegu | `/var/log/faktway-nocne/` na ops-1, `journalctl -u faktway-nocne-wdrozenie` |
| odinstalować | `--odinstaluj` (timer, wrapper, env, klucz) |

Ręczne `wdroz-produkcje.sh --obraz` nadal działa i nie koliduje z nocą: bramka
„Coolify ma aktywne wdrożenia” i blokada przebiegu chronią przed nakładaniem.
Po ręcznym wdrożeniu noc zobaczy, że produkcja już jest na celu.

## Wydanie (`/wydaj`)

Od zadania C2 etapu 0 produkcja dostaje tylko to, co wydał właściciel. Scalony
PR czeka na `main`, dopóki właściciel nie wpisze `/wydaj`
(`.claude/skills/wydaj/SKILL.md`). Umiejętność pokazuje zmiany od ostatniego
wydania, sprawdza CI na `origin/main`, ustawia znacznik z opisem na tym
commicie i wypycha tylko ten znacznik.

- Nazwa: `wydanie-RRRR-MM-DD` (data w Warszawie, prawdziwy dzień kalendarza), drugie i dalsze wydanie tego
  samego dnia: `wydanie-RRRR-MM-DD.2` … `.99`. Najnowsze = najpóźniejsza data,
  potem najwyższy przyrostek (liczbowo, `.10` po `.9`).
- Noc pobiera znaczniki z GitHuba z `--prune`: znacznik usunięty na GitHubie
  przestaje się liczyć także na ops-1.
- Inna nazwa zaczynająca się od `wydanie-` albo data z przyszłości: pomijana
  i zgłaszana (⚠️). Znacznik na commicie spoza linii scaleń `origin/main`
(pierwsi rodzice, czyli także commit z wnętrza scalonej gałęzi PR): odmowa (🔴).
Agent nigdy nie tworzy, nie przesuwa i nie usuwa tych znaczników.
- Kod runnera (ten skrypt) noc nadal bierze z `origin/main`; z wydania bierze
  tylko commit do wdrożenia.
- Ograniczenie: agenci pracują na koncie GitHub właściciela, więc nic na
  GitHubie nie odróżnia znacznika ustawionego przez agenta od znacznika
  właściciela. Opis PR C2 podaje, co da się z tym zrobić.

## Instalacja jednorazowa (Bartosz)

Kolejność ma znaczenie.

1. **Pakiety GHCR publiczne** (obowiązkowe, jeszcze przed pierwszym wdrożeniem z obrazu).
   Pakiety pod nazwą organizacji (`ghcr.io/faktway/faktway-runner` i `…-worker`) powstały
   jako prywatne, a `app-1` pobiera obrazy bez logowania. GitHub → organizacja FaktWay →
   Packages → pakiet → Package settings → Change visibility → Public, dla obu. Sprawdzenie:
   `./scripts/ops/nocne-wdrozenie.sh --sucho` nie może pisać „GHCR nie wydał anonimowego tokenu”.
2. **Scal PR z nocnym wdrożeniem** (to się dzieje przez kolejkę scalania, `scalanie-pr.md`).
3. **Dopisz do `.agents/infra.env`** (poza gitem):
   `NOCNE_TELEGRAM_TOKEN=` (ten sam bot co `TELEGRAM_BOT_TOKEN` aplikacji),
   `NOCNE_TELEGRAM_CHAT_IDS=` (jak `TELEGRAM_ALERT_CHAT_IDS`, po przecinku),
   opcjonalnie `NOCNE_HC_URL=` (Healthchecks: okres 1 dzień, karencja 3 h).
4. **Uruchom** `./scripts/ops/zainstaluj-nocne-wdrozenie.sh`. Instalator: dołoży Node i
   narzędzia na ops-1, wygeneruje klucz, wpisze go do `authorized_keys` na trzech
   serwerach, sprawdzi łączność, wyśle wiadomość próbną na Telegram i zrobi przebieg
   `--sucho`.
5. **Pierwsze wdrożenie po przeniesieniu repo do organizacji zrób ręcznie**
   (`./scripts/ops/wdroz-produkcje.sh --obraz`, ok. 10 minut): przestawia Coolify na nazwę
   obrazu organizacji i pokazuje na żywo, że pobranie działa. Potem noc.

## Bezpieczeństwo

- Runner jedzie na kopii `main` i na zielonym CI: kod, który wykonuje się z uprawnieniami
  produkcji, przeszedł kolejkę scalania, filtr i drugiego czytelnika. To ta sama ufność,
  jaką ma wdrożenie z obrazu zbudowanego z `main`.
- Klucz `faktway_nocne_ed25519` leży na ops-1 bez hasła (timer musi działać bez człowieka).
  W `authorized_keys` ma `from=` (tylko z ops-1), `no-pty`, `no-port-forwarding`,
  `no-agent-forwarding`, `no-X11-forwarding`. ops-1 już dziś steruje wdrożeniami (Coolify wdraża na
  app-1), ale klucz dodaje mu dostęp do db-1 z poziomu skryptu: traktuj ops-1 jak host o podwyższonym
  ryzyku (zapora chmurowa, tylko klucze). `--odinstaluj` usuwa klucz ze wszystkich trzech.
- Token Telegrama leży w `/etc/faktway-nocne.env` (0600) i idzie do `curl` przez stdin,
  nie w linii poleceń ani w logu.
- Skrypt nic nie kasuje i nie cofa danych. Jedyne „cofnięcie” to powrót obrazów na poprzedni SHA.
- Migracje zawsze z SHA przypiętego na początku przebiegu (`WGRAJ_REF`), nie z nowszego `main`.

## Czego nie robi

- Nie wgrywa migracji z `DROP`, `TRUNCATE`, `DELETE`, `UPDATE` (powyżej) ani bez fazy w nagłówku.
- Nie cofa kodu na starszy SHA, gdy produkcja jest nowsza od celu.
- Nie zmienia zmiennych środowiskowych w Coolify ani nie rusza bramki Telegram (`ops/bramka`).
- Nie wdraża commitu bez znacznika wydania, nawet gdy jest na `main`.
- Nie wdraża, gdy CI na wydanym commicie jest czerwone, niekompletne albo w toku po 20 minutach.
- Nie wdraża aplikacji mobilnej (`mobile/`): to osobny tor ze sklepami.
