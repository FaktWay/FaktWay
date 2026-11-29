# Retencja faktur: uprzedzenie 90 dni przed usunięciem i cykle (krok O3, D40 i D41)

Kod: `lib/retention/` (`terminy.ts`, `warunki-d40.ts`, `uprzedzenia.ts`, `uprzedzenia-baza.ts`, `wylacznik.ts`), `lib/jobs/runners/retention-delete.ts`.
Migracje: 00238 (`retention_notices`), 00239 (kopia wzoru w cyklu). Obie „PRZED wdrożeniem”.

## Co robi i kiedy

- **Wyłącznik `retentionEndOfYearEnabled`** w `global_feature_flags` (brak wiersza albo `false` = wyłączony). Włącza Bartosz po potwierdzeniu D40 przez prawnika i zmianie regulaminu i polityki prywatności. Włączenie: `INSERT`/`UPDATE` wiersza kluczem serwisowym; wyłączenie: `enabled = false`.
- **Wyłączony:** `cron.retention-delete` działa jak dotąd (termin z archiwizacji, 10 lat od wystawienia, w praktyce dłużej). Jedyna zmiana to D41 poniżej, która obowiązuje zawsze.
- **Włączony:** faktura jest usuwana najwcześniej o północy po 31 grudnia roku „wystawienie plus 10”, i dopiero gdy od maila z uprzedzeniem minęło 90 dni. Brak daty wystawienia też odracza (nie zgadujemy końca roku). Przebieg o 4:00 najpierw wysyła uprzedzenia (faktury z terminem do „teraz plus 90 dni”), potem usuwa.
- **Odroczenie** zapisuje `scheduled_deletion_at` na nowy termin i wpis `retention.deletion_postponed` z powodem (`cykl`, `rok`, `uprzedzenie`). Wysłane uprzedzenie: wpis `retention.notice_sent` i wiersz w `retention_notices`.

## D41: cykl trzyma kopię wzoru

Faktura-wzór, której cykl (`recurring_invoices`) nie ma kopii (`template_snapshot` NULL), nie jest usuwana. Przed sprawdzeniem job woła `recurring_snapshot_backfill(ids)`, które dopisuje kopię dla pozycji z 00154. Po usunięciu wzoru cykl zostaje z `template_invoice_id` NULL i kopią; ekran „Nowa faktura z cyklu” pokazuje wtedy komunikat z wyjściem (zwykła faktura albo nowy cykl z nowego wzoru), bo formularz nie wypełnia się jeszcze z kopii (osobne ustalenie).

## Gdy faktury czekają dłużej, niż powinny

| Objaw | Przyczyna | Wyjście operatora |
|---|---|---|
| Faktura wciąż odroczona z powodem `uprzedzenie`, brak wpisu `retention.notice_sent` | firma bez adresu właściciela albo poczta (`RESEND_API_KEY`) nieskonfigurowana | uzupełnij adres właściciela lub pocztę; następny przebieg wyśle mail. Po kontakcie z klientem innym kanałem: `INSERT INTO retention_notices (tenant_id, invoice_id, deletion_at, sent_at, batch_key) ...` kluczem serwisowym z `sent_at` z dnia kontaktu i `batch_key = 'reczne/<data>'` |
| Odroczenie `cykl` co 30 dni | `recurring_snapshot_backfill` nie zadziałało albo wzór z innej firmy | sprawdź `recurring_invoices` z `template_snapshot IS NULL` dla tego wzoru; wywołaj funkcję ręcznie kluczem serwisowym |
| Błąd zadania „Retencja: …” | odczyt wyłącznika, cykli albo uprzedzeń padł | ponowienie samo; po trzech próbach `docs/runbooks/joby-pg-boss.md` |

Każda blokada ma wyjście: komunikat w audycie z numerem faktury i tą tabelą. Pełna ścieżka dla faktur wysłanych do KSeF (strażnik 00132) zostaje do D42.

## O3: wyłączniki D42 i D60 (migracja 00240)

- **D42 `retentionKsefInvoicesEnabled`** działa tylko razem z `retentionEndOfYearEnabled` (D40). Przy wyłączonym D40 runner zostawia faktury wysłane do KSeF i ostrzega w logu.
- **D60 `retentionOutsideKsefDocsEnabled`**: nie włączać, dopóki noty, proformy, oferty i potwierdzenia salda nie mają uprzedzenia 90 dni. Maile D40 dotyczą tylko faktur.
- **Strażnik 00240 nie czyta wyłączników.** `service_role` może usunąć fakturę ze śladem wysyłki po `scheduled_deletion_at` niezależnie od flag, więc każda inna ścieżka tej roli (np. kaskada przy usunięciu firmy) po terminie też przejdzie. Wyłączniki chroni tylko job retencji.
