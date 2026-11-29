# Skrzynka mailowa na koszty (krok 3.8, część 2)

Adres firmy: `koszty-<token>@<EXPENSE_INBOX_DOMAIN>`. Faktura kosztowa wysłana
na ten adres trafia do odczytu jak zdjęcie (zadanie OCR, potem koszt do
sprawdzenia). Funkcja stoi za wyłącznikiem `expenseMailboxEnabled`
(`lib/expenses/skrzynka/wylacznik.ts`): bez wiersza, `false` albo błąd odczytu
trasa odmawia i niczego nie zapisuje.

## Jak to działa

1. Most pocztowy przyjmuje pocztę na `koszty-*@domena`, sprawdza SPF/DKIM
   zgodnie z DMARC i wysyła JSON na `POST /api/email/expense-inbox`, podpisany
   `x-faktway-signature: sha256=<hex>` (HMAC-SHA256 ciała,
   `EXPENSE_INBOX_WEBHOOK_SECRET`). Pole `senderVerified` to wynik tej kontroli.
2. Bramki (`lib/expenses/skrzynka/przyjecie.ts`): wyłącznik, token adresu,
   limit na firmę (60/h), potwierdzony nadawca, lista dozwolonych nadawców,
   limit na nadawcę (20/h), najwyżej 5 załączników (PDF, JPG, PNG, WEBP, GIF;
   obrazy wbudowane w treść pomijane).
3. Odmowa to odpowiedź 200 z powodem (most nie ponawia). Dla znanej firmy
   powód ląduje w `expense_inbox_messages` (status `refused`), dla nieznanego
   adresu nie ma wpisu (bez zalewu).
4. Awaria (5xx) jest ponawiana przez most. Wiadomość zgłasza klucz (firma,
   `messageId`), a `attachments_done` mówi, ile załączników przyjęto, więc
   ponowienie niczego nie dubluje.

## Operator

- Dziennik: `select * from expense_inbox_messages where tenant_id = '…' order by created_at desc;`
- Wymiana wycieklego adresu: `update expense_inbox_mailboxes set token = '<nowy 20 znaków z abcdefghjkmnpqrstuvwxyz23456789>' where tenant_id = '…';`
- Wyłączenie firmie: `update expense_inbox_mailboxes set enabled = false where tenant_id = '…';`
- Wyłączenie całości: wiersz `expenseMailboxEnabled` w `global_feature_flags` na `false`.
- Wiadomość „zawieszona” (`received` po ponad 5 minutach, `lease_until` w
  przeszłości): wznawia ją kolejne ponowienie mostu albo wgranie dokumentu
  ręcznie w Kosztach.

## Zanim włączysz u klientów

Decyzja agenta zamiast księgowej i prawnika (do potwierdzenia): obcy nadawca nie
wprowadza dokumentu, a „z listy” znaczy z potwierdzoną domeną. Do ustalenia
przed włączeniem: most pocztowy (kto przyjmuje pocztę i sprawdza DMARC),
okres przechowywania załączników odrzuconych (obecnie nie przechowujemy
żadnych), tekst o danych osobowych w załącznikach.
