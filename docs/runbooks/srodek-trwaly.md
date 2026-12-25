# Zakup powyżej 10 000 zł (Z-106)

Kod: `lib/expenses/srodek-trwaly-dane.ts` (które koszty czekają) i `srodek-trwaly.ts` (teksty). Decyzja: `pojazdy_z_ue.srodek_trwaly` i funkcje z migracji 00268. Kto zmienia i usuwa koszt powyżej progu: `odmowaZmianyKosztu` i wyzwalacz `guard_fixed_asset_expense` z migracji 00289.

## Co widzi klient

Dotyczy skali i podatku liniowego w firmie z włączonym modułem księgowości, kosztów od 1 stycznia 2027 r. Rzecz droższa niż 10 000 zł (netto u czynnego podatnika VAT, brutto u zwolnionego; VAT nieodliczony dolicza się do ceny) nie wchodzi do KPiR, a miesiąc ma brak „Zakup powyżej 10 000 zł: koszt {numer} z {data} czeka na decyzję …”. Tak samo odmawiają raport i eksport KPiR. VAT i JPK_V7M liczą się jak zwykle, tak samo przed decyzją i po niej: każdy zakup idzie do pozostałych nabyć (K_42 i K_43), a pola środków trwałych (K_40 i K_41) dołoży Z-171.

Koszt, który rzeczą nie jest (paliwo, media, usługi obce i finansowe, czynsz, towary, wynagrodzenia), nie czeka, gdy kategorię wybrał człowiek. Kategoria od automatu i „Zgadza się” nie wystarczają. Reguła firmy po sprzedawcy zwalnia tylko towary i wynagrodzenia, i to dopiero po decyzji „Zwykły koszt” przy innym zakupie powyżej progu od tego sprzedawcy, więc hurtownia pyta raz. Dlatego np. duży rachunek za prąd opisany przez automat czeka na jedno kliknięcie „Zwykły koszt” albo zmianę kategorii. Po decyzji „środek trwały” zmiana kategorii nic nie daje, trzeba zmienić decyzję.

Liczy się jedna rzecz, a nie suma faktury: przy zdjęciu z pozycji odczytu, przy fakturze z KSeF z pozycji oryginału zapisanych przez Skrzynkę. Faktura z KSeF zapisana wcześniej, bez kwot pozycji, liczy się cała, tak samo koszt, którego kwotę zmieniono.

Kwoty, datę, kategorię i sprzedawcę kosztu powyżej progu zmienia tylko osoba, która o nim decyduje, i tylko ona taki koszt usuwa. Inni widzą „Kategorię, datę i kwoty kosztu powyżej 10 000 zł zmienia biuro rachunkowe …” (bez biura: właściciel albo administrator). Koszt wpisany od razu ręcznie jako np. „Usługi obce” wchodzi do KPiR bez pytania.

Korekta ceny ma własną decyzję: czeka, gdy jest ujemna albo KSeF mówi, że to korekta, a od tego sprzedawcy jest wcześniejszy zakup, który czeka albo jest środkiem trwałym. Późniejsza, inna decyzja przy zakupie unieważnia decyzję przy korekcie.

Czego program nie łapie: rzeczy z 2026 r. (wchodzą do KPiR w całości, trzeba je sprawdzić poza programem), zaliczki i faktury końcowej poniżej progu, kilku tańszych pozycji, które razem są jedną rzeczą, korekty podnoszącej cenę spoza KSeF oraz maszyny od sprzedawcy z regułą „towary”, przy którym jest już decyzja „Zwykły koszt”.

## Wyjście

| Sytuacja | Kto i gdzie |
|---|---|
| Firma z biurem | pracownik biura: „Miesiąc klienta” → „Otwórz dokument” → karta „Zakup powyżej 10 000 zł” |
| Firma bez biura albo z biurem, którego nikt nie ma już do niej dostępu | właściciel albo administrator, ta sama karta przy koszcie na stronie |
| Korekta ceny | te same osoby, karta przy tej korekcie |
| Zła kwota, data albo kategoria | te same osoby poprawiają albo usuwają koszt |
| Pomyłka | ta sama osoba zmienia decyzję; zmieniona kwota brutto czeka od nowa |

Odpisów program nie liczy: dodaje się je wpisem ręcznym w KPiR.

## Operator

Decyzji nie zmienia się SQL-em: zapis idzie przez `srodek_trwaly_zapisz`, które sprawdza rolę i pisze dziennik (`expense.fixed_asset_decided`: kto, z czego, na co).
