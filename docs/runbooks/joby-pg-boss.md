# Joby w tle — pg-boss (runbook)

Od 18 sierpnia 2026 wszystkie joby chodzą na **pg-boss** w naszym Postgresie
(schemat `pgboss` na `db-1`). Inngest odpięty 02.10.2026 (etap 10) — bez
ścieżki powrotu. Dostępy i zmienne: `AGENTS.md`, sekcja
„Infrastruktura i dostępy” (`source .agents/infra.env`).

## Jak to działa

| Element | Gdzie | Co robi |
|---|---|---|
| Wysyłka zadania | aplikacja web, `lib/jobs/enqueue.ts` | `sendJobEvent` → kolejka z `EVENT_QUEUE_MAP` (`lib/jobs/queues.ts`); zdarzenie może iść do kilku kolejek |
| Worker | Coolify **id=2**, `lib/jobs/worker.ts` | odbiera kolejki, prowadzi crony (`CRON_JOBS`), healthcheck HTTP dla Coolify |
| Rejestracja jobów | `lib/jobs/handlers/*` | kolejka → ciało joba z `lib/jobs/runners/*`, limity (`batchSize`, `groupConcurrency`), `onExhausted` |
| Ponowienia | wrapper workera | licznik `__attempt` w danych, harmonogram jak w Inngest; po wyczerpaniu `onExhausted` |
| Dziennik przebiegów | `inngest_run_log` (`lib/jobs/run-log.ts`) | każdy przebieg: sukces / błąd, czas; czyta go monitor alarmów i `/admin/system` |
| Heartbeat | cron `cron.ops-heartbeat` → `OPS_HEARTBEAT_URL` | ping co minutę do Healthchecks; **brak pinga = alarm** |

Wdrożenie zawsze obejmuje **web (id=1) i worker (id=2)** — worker importuje
szeroki przekrój `lib/**`, a stan mieszany psuje joby (AGENTS.md, pułapka 3).

## Stan kolejek

Najszybciej: bramka Telegrama, `/kolejki` (funkcja `ops.queues()`, 00100) —
zaległe, aktywne i nieudane z 24 h per kolejka.

Z `db-1` (tylko odczyt):

```bash
source .agents/infra.env
ssh -i $K root@$DB "docker exec $PGC psql -U postgres -d postgres -c \"
  SELECT name, state, count(*), min(created_on) AS najstarsze
    FROM pgboss.job
   WHERE state IN ('created','retry','active','failed')
   GROUP BY 1, 2 ORDER BY 1, 2;\""
```

Crony: ostatnie uruchomienie = `max(created_on)` dla kolejki `cron.*`.

## Logi workera

```bash
source .agents/infra.env
ssh -i $K root@$APP 'C=$(docker ps --format "{{.Names}}" | grep "^$WORKER_PREFIX");
  docker logs --since 30m $C 2>&1 | tail -100'
```

Logger workera maskuje pola z NIP-em i adresem e-mail (`lib/jobs/logger.ts`).
Błędy jobów idą do Sentry (worker od 01.10.2026).

## Typowe sytuacje

| Objaw | Co sprawdzić | Co zrobić |
|---|---|---|
| Alarm Healthchecks (brak pinga) | czy kontener workera działa; logi; czy baza odpowiada | restart workera w Coolify albo wdrożenie; po starcie zaległe zadania wykonają się same |
| Alarm „Monitor alarmów: kontrole bez wyniku” (pole „Kontrole bez wyniku”: kody kontroli `cron.critical-alerts-monitor`, np. `ksef_down`) | Sentry, nie logi workera (tam krok kończy się `step ok`): tag `area: observability.critical-alerts`, `alertType` = kod kontroli. Przy `ksef_down`, `inngest_failures`, `payment_failures`, `ksef_lifecycle_violations`, `stale_ksef_history_sync`, `ocr_failures` (i odczycie pozycji w `ksef_history_blocked`) w treści błędu jest status HTTP, a przy odczycie listy albo funkcji także kod PostgREST (licznik ma sam status); pozostałe kontrole oddają surowy błąd PostgREST, przy liczniku pusty, bez statusu i kodu: wtedy przyczynę pokażą kontrole z tej listy, jeśli padły razem. „HTTP 404 bez treści” albo `PGRST2xx`: tabeli, widoku, funkcji albo kolumny nie ma w schemacie PostgREST (brak kolumny bywa też jako `42703`); 401: klucz `service_role`; 403 albo `42501`: uprawnienia; 500 albo `57014`: limit czasu zapytania albo błąd bazy; 503 albo `PGRST001`/`PGRST002`: baza niedostępna albo schemat się ładuje; 504 albo `PGRST003`: pula połączeń zajęta; „HTTP 0”: brak odpowiedzi (limit czasu workera, czyli baza albo PostgREST wisi, albo sieć); „bez danych i bez błędu”: odpowiedź spoza umowy (np. pusta odpowiedź bramki). Czy jest też alarm Healthchecks (brak pinga: baza nie odpowiada workerowi albo joby stoją, wiersz wyżej) | dopóki to trwa, alarm tej kontroli nie przyjdzie: jej obszar sprawdź ręcznie (`/admin/system`, `/admin/centrum/bledy`). Trwałe: 404 i `PGRST2xx` to brak migracji albo nieodświeżony schemat (`wgrywanie-migracji.md`); 401 to klucz (`rotacja-kluczy.md`); `42501` to brak uprawnień `service_role` do tabeli albo funkcji; `57014` to obciążona baza albo brak indeksu. Alarm idzie po dwóch przebiegach z rzędu bez wyniku (5–10 min od początku awarii), najwyżej raz na 30 min, z przypomnieniem co 6 h; kontrola, która odzyska wynik, traci wyciszenie, więc następna awaria to nowy alarm (przerwa w przebiegach dłuższa niż 12 min też zdejmuje wyciszenia). Kontrola, która pada co drugi przebieg, alarmu nie da: widać ją tylko w Sentry. `alertType: monitor_check_error` w Sentry: sam ten alarm nie doszedł ani przez Slacka, ani przez Telegram; następny przebieg próbuje znowu |
| Zadania czekają w `created` | logi workera (czy kolejka „aktywna”), limity `groupConcurrency` | jeśli worker żyje, a kolejka stoi — restart workera |
| Faktury wiszą w „Wysyłanie” | `docs/runbooks/hamulce-ksef.md`, „Faktura utknęła w wysyłce (I1/I2)”; `ksef_submissions` | żywe zlecenie w pg-boss — czekać (worker przejmie po dzierżawie i uzgodni po numerach referencyjnych, #126); bez zlecenia ponad 30 min — `./scripts/ops/zwolnij-utknieta-wysylke.sh <id>` |
| Alarm „OCR: seria nieudanych odczytów” (`ocr_failures`, `critical-alerts-monitor`, co 5 min, powtórka najwcześniej po 30 min) | Pola alarmu liczą ostatnie 60 min. „W tym błąd konta” powyżej 0: klucz, płatności, środki, limit wydatków albo model u dostawcy (konsola Anthropic, zmienne `ANTHROPIC_API_KEY` i `ANTHROPIC_OCR_MODEL`). „W tym limit czasu” od 3: dostawca modelu nie odpowiada albo magazyn plików stanął w trakcie przesyłania pliku (status Anthropic, MinIO na `ops-1`). Same porażki (od 5 i więcej niż udanych): logi workera z kolejki `ocr.process-photo`, a w Sentry tag `job:process-ocr` (tylko wyjątki w krokach joba; porażki zapisane jako `mark-failed` tam nie trafiają); magazyn, który w ogóle nie odpowiada („Magazyn plików nie odpowiedział w limicie czasu”), też trafia tutaj, z zerem w „W tym limit czasu”. Rodzaj porażek w bazie sprawdzaj tylko po początku komunikatu, bo dalej bywa treść paragonu (tylko odczyt): `select left(error_message, 4), count(*) from ocr_jobs where status = 'failed' and completed_at >= now() - interval '60 minutes' group by 1;`. `/admin/system` tych porażek nie pokaże, bo job po `mark-failed` kończy się sukcesem | zmiana klucza albo zmiennych tylko za zgodą Bartosza; środki i limit wydatków w konsoli Anthropic ustawia właściciel konta. Wierszy `ocr_jobs` nie poprawiaj ręcznie |
| Sentry „ocr_jobs (…): odczyt nie udał się (HTTP …)” albo „… bez danych i bez błędu” (`observability.critical-alerts`, `alertType: ocr_failures`) | statusy jak w wierszu „kontrole bez wyniku” wyżej; liczniki pytają z `head: true`, więc kod Postgresa (np. `57014`) widać tylko w logu PostgREST na `db-1` | w tym przebiegu kontrola OCR nic nie wysyła, pozostałe działają; zwykle mija w następnym. Gdy trwa: stan bazy i PostgREST, przy „HTTP 404” wgrane migracje i przeładowany schemat (`wgrywanie-migracji.md`), przy „bez danych i bez błędu (HTTP 200)” konfiguracja bramki (zmiana tylko za zgodą Bartosza) |
| Wyłączyć crony (test, przełączanie) | — | `WORKER_DISABLE_SCHEDULES=true` na workerze — worker czyści też zapisany harmonogram |
| Skrzynka KSeF nie nadąża (`stale_inbox_sync`, rośnie `oldestLagSeconds` w linii `ksef.inbox.dispatch`) | `docs/runbooks/skrzynka-ksef-pojemnosc.md` | więcej slotów: `KSEF_INBOX_POLL_SLOTS` i restart workera; wzór pojemności w tym runbooku |
| Skrzynka, błąd przejściowy odczytu: Sentry z kolejki `inbox.invoice-received` po trzech próbach albo w logu workera `step FAIL: create-expense`, `fetch-invoice-with-currency` lub `find-receipt-for-fp` z „Skrzynka: nie można odczytać … faktury <id> (…)” albo „Skrzynka: nie można sprawdzić faktury <id> przed zapisem kosztu (…)”; w nawiasie `57014`, `PGRST0xx`, „bez kodu: TimeoutError” (limit czasu klienta), inne „bez kodu: …” (zerwane połączenie) albo „odpowiedź bazy bez wiersza i bez błędu” lub „bez listy wierszy i bez błędu” | czy błąd wraca w kolejnych przebiegach crona `inbox-backfill` (co 15 min); jeśli wraca, logi PostgREST i Konga | faktura zostaje ze znacznikiem `_pendingFullFetch`: koszt (KPiR) albo dopasowanie paragonu z NIP dochodzi przy ponowieniu i nic nie powstaje podwójnie. Nic ręcznie: weźmie ją ponowienie albo cron `inbox-backfill` (najwyżej 6 emisji). Ostrzeżenie „nie można odczytać stanu faktury na starcie, job idzie pełną drogą” to ten sam przypadek; przebieg sam sprawdza koszt przed zapisem |
| Skrzynka, błąd trwały odczytu: ten sam komunikat, w nawiasie `42501`, `PGRST2xx`, `PGRST3xx` albo „wiersz członkostwa bez user_id”, każda próba tak samo | `42501`: czy worker ma klucz `service_role` (`SUPABASE_SERVICE_ROLE_KEY`). `PGRST2xx` (np. `PGRST205`, brak tabeli): czy migracje są wgrane i schemat PostgREST przeładowany (`wgrywanie-migracji.md`). `PGRST3xx` (JWT): czy klucz pasuje do sekretu JWT bazy (`rotacja-kluczy.md`). „Wiersz członkostwa bez user_id”: kolumna `memberships.user_id` jest `NOT NULL` (00036), więc to nie dane klienta, tylko zmieniony schemat albo odpowiedź PostgREST; sprawdź to samo co przy `PGRST2xx` | naprawa konfiguracji, zmiana zmiennych tylko za zgodą Bartosza; w `memberships`, `invoices` i `expenses` nic ręcznie. Po naprawie fakturę weźmie cron `inbox-backfill`, jeśli nie zużyła 6 prób (po ich wyczerpaniu jak w wierszu niżej) |
| Skrzynka, firma bez aktywnego członka: w logu workera `step FAIL: create-expense` z „Brak użytkownika w tenancie — nie tworzę expense (faktura <id>)”; bez Sentry (`NonRetriableError`), cron ponawia fakturę co 15 min, najwyżej 6 razy | tylko odczyt: `select m.user_id, m.role, m.status from memberships m join invoices i on i.tenant_id = m.organization_id where i.id = '<id>';` | odczyty się udały, a firma naprawdę nie ma aktywnego członka (np. właściciel usunął konto): koszt nie powstaje bez autora, faktura czeka w skrzynce. Czy przywrócić członka, rozstrzyga Bartosz z klientem; potem fakturę weźmie cron. Po 6 próbach (Sentry „Skrzynka KSeF: faktury bez kategoryzacji po wyczerpaniu prób uzupełnienia”, sama liczba faktur) faktura wraca do automatu dopiero po wyzerowaniu licznika `fa3_data._backfillAttempts`: to zapis w produkcyjnej bazie, robi go Bartosz |
| Sentry „Powiadomienie o wyniku wysyłki faktury nie doszło do klienta” (A5 #3) | `extra`: `invoiceId`, `tenantId`, kolejka (`…succeeded.notify` = przyjęta, `…failed.notify` = odrzucona albo czeka na decyzję), `error`; trzy próby: od razu, po 5 min, po 30 min | klient nie dostał e-maila (push mógł dojść — e-mail ponawiany osobno). Daj znać klientowi ręcznie o stanie faktury; przy duplikacie 440 — „Przypomnij klientowi” w `/admin/ksef/<id>`. Ostrzeżenie „Karta FLO nieudana” w logu workera nie zatrzymuje powiadomienia |
| Sentry „Sprzątanie paczek archiwum: klucz pliku spoza katalogu zlecenia, plik zostaje w magazynie” (`cron.document-archive-cleanup`, 00190) | `extra.archiveIds`; `select id, tenant_id, status, file_key, expires_at, file_deleted_at from document_archives where id = '<id>';` | zadanie nie usuwa pliku, którego klucz nie leży wprost w `exports/<firma>/archiwum/<zlecenie>/`; klient widzi paczkę jako wygasłą i może zlecić nową. Sprawdź ten jeden obiekt w MinIO (`mc stat`); jeśli to plik tej paczki, usuń tylko ten klucz (bez usuwania po prefiksie), potem znacznik i wpis audytu jedną funkcją: `select public.mark_document_archive_file_deleted('<id>', '<file_key>');` |
| Sentry „Sprzątanie paczek archiwum: błąd magazynu …, ponowienie” albo wyczerpane próby `cron.document-archive-cleanup` | logi workera, MinIO na `ops-1` | wiersze bez znacznika czekają, nic w bazie ręcznie; po naprawie magazynu ponowienie albo następny przebieg (04:30) usunie pliki same |
| Archiwum, błąd przejściowy: błędy `cron.archive-old-invoices` w `/admin/system` albo Sentry po wyczerpanych próbach; w logu workera `step FAIL: glacier-<id>` z „Archiwum: nie można odczytać skrótu XML faktury <id> (…)”, w nawiasie `57014` (limit czasu zapytania), od `PGRST000` do `PGRST003` (PostgREST bez połączenia z bazą albo z wyczerpaną pulą połączeń), „bez kodu: ” z treścią strony błędu (502, 503 albo 504 bramki), „bez kodu: TimeoutError” (limit czasu klienta), „bez kodu: TypeError: …”, np. „TypeError: fetch failed” (worker nie połączył się z bramką, a biblioteka ponowiła odczyt już 3 razy) albo „odpowiedź bazy bez listy wierszy i bez błędu” | czy błąd wraca w kolejnych próbach i nocach; jeśli wraca, logi PostgREST i Konga, a przy „fetch failed” także to, czy worker dosięga bramki | dotyczy też trzech wierszy niżej: faktura zostaje bez znaczników archiwum, a jej XML w R2, więc klient nic nie traci; dopóki błąd trwa, każdy przebieg staje na tej fakturze, a dalsze czekają. Przy błędzie przejściowym nic ręcznie: weźmie ją ponowienie albo następny przebieg (3:00) |
| Archiwum, błąd trwały: ten sam komunikat, w nawiasie `42501`, `PGRST2xx` albo `PGRST3xx`, każda próba tak samo | `42501`: czy worker ma klucz `service_role` (`SUPABASE_SERVICE_ROLE_KEY`) i czy rola czyta `xml_documents`. `PGRST2xx` (np. `PGRST205`, brak tabeli): czy migracje są wgrane i schemat PostgREST przeładowany (`wgrywanie-migracji.md`). `PGRST3xx` (JWT): czy klucz pasuje do sekretu JWT bazy (`rotacja-kluczy.md`) | naprawa konfiguracji, zmiana zmiennych tylko za zgodą Bartosza; w `xml_documents` i `invoices` nic ręcznie. Po naprawie ponowienie albo następny przebieg zarchiwizuje fakturę ze sprawdzonym skrótem |
| Archiwum, duble dowodu: komunikat z „kilka wierszy xml_documents tej faktury” | zapytanie o duble z nagłówka `supabase/migrations/00164_xml_documents_one_per_invoice.sql` (tylko odczyt) i czy jest indeks `uq_xml_documents_tenant_invoice` | rozstrzyga Bartosz według nagłówka 00164, potem następny przebieg zarchiwizuje fakturę ze sprawdzonym skrótem |
| Archiwum, plik niezgodny z dowodem: `step FAIL: glacier-<id>` z „R2: hash mismatch for "<ścieżka>". Expected <skrót>, got <skrót>”; „Expected , got …” to pusty skrót w wierszu dowodu; ostrzeżenie „wiersz xml_documents faktury <id> wskazuje inną ścieżkę pliku niż faktura” przed nim to wiersz wskazujący inny plik (konflikt przy zapisie dowodu) | tylko odczyt: wiersz `xml_documents` faktury (`storage_path`, `sha256_hash`), `invoices.xml_storage_path`, skrót pliku w MinIO i `request_payload_hash` przyjętej wysyłki w `ksef_submissions` | niczego nie nadpisuj. Który plik jest właściwy, rozstrzyga oryginał z KSeF (`ksef-error-codes.md`, „Faktura przyjęta bez wiersza `xml_documents`”, punkty 1 i 4); poprawkę wiersza albo pliku zatwierdza Bartosz. Potem następny przebieg zarchiwizuje fakturę ze sprawdzonym skrótem |

**Nie kasuj** wierszy w `pgboss.*` ręcznie bez uzgodnienia — to także historia
przebiegów i ochrona przed podwójnym wykonaniem.
