# Korekta faktury za abonament po zwrocie (D14, NZ-ABON-01)

Zwrot pieniędzy w Stripe za abonament daje fakturę korygującą do faktury FaktWay
za ten abonament, wysłaną do KSeF (art. 106j ust. 1 pkt 1 ustawy o VAT;
obniżenie rozlicza się w okresie wystawienia korekty, art. 29a ust. 13).
Decyzja: `docs/koordynacja/DECYZJE-2026-11-25.md`, D14.

## Jak działa

- Wyłącznik: zmienna `FAKTWAY_KOREKTA_ZWROTU_ABONAMENTU=1` (aplikacja). Bez niej
  korekta nie powstaje, a zwrot działa jak dotąd. Włącza Bartosz po potwierdzeniu
  księgowej, przed pierwszą prawdziwą płatnością.
- Wyzwalacz: akcja admina „Zwrot” (`lib/admin/refunds.ts`) po potwierdzeniu zwrotu
  woła `issueRefundCorrection(stripe_refunds.id)`.
- Klucz idempotencji: wiersz zwrotu. Tabela `billing_refund_corrections` ma UNIQUE
  na `stripe_refund_id`; jedna płatność ma najwyżej jedną korektę.
- Zakres automatu: zwrot CAŁEJ płatności w PLN, faktura przyjęta w KSeF, jedna
  pozycja, bez wcześniejszej korekty. Korekta to anulowanie (kwoty faktury z minusem).
- Numer korekty: ten sam licznik co faktury za abonament (`FF/RRRR/MM/NNNN`).
- Wysyłka: zwykłe zlecenie `invoice/submit.requested`. Hamulec korekt (`KOR_HOLD`)
  i wstrzymanie wysyłek działają jak dla każdej korekty; wtedy korekta czeka jako
  szkic i idzie ścieżką operatora (`requeue_ksef_send`).

## Gdy korekta nie powstała

1. Sprawdź powód: `select stripe_refund_id, status, blocked_reason, ksef_enqueued_at
   from billing_refund_corrections order by created_at desc;` (kody powodów i ich
   komunikaty: `lib/billing/refund-correction.ts`).
2. `partial_refund`, `currency_not_pln`, `parent_shape`, `buyer_not_company`:
   korektę wystawia człowiek ręcznie (kwoty z księgową), potem zwrot zostaje
   oznaczony jako obsłużony.
3. `parent_not_in_ksef`, `refund_not_succeeded`, `payment_not_refunded`: poczekaj
   na KSeF albo uzgodnij płatność, potem ponów.
4. Ponowienie: akcja `issueRefundCorrectionAction(refundId)` w
   `app/admin/users/[userId]/billing-actions.ts` (konto z `ADMIN_EMAILS` i 2FA).
   Bezpieczna przy wielokrotnym wywołaniu: dokończy zlecenie KSeF zapisanej korekty,
   a nowej nie utworzy. Przycisku w panelu admina jeszcze nie ma (osobny krok
   przed włączeniem wyłącznika u klientów); do tego czasu operator woła akcję
   z konsoli albo wystawia korektę ręcznie.
5. Gdy akcja zwraca korektę „istniejącą” (`existing`) z ustawionym `ksef_enqueued_at`,
   niczego nie wysyła ponownie: ponowną wysyłkę do KSeF robi zwykła ścieżka faktury
   (Centrum, błędy wysyłki: `docs/runbooks/centrum-bledy-wysylki.md`).
