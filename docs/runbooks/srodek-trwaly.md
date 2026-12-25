# Zakup powyżej 10 000 zł (Z-106)

Kod: `lib/expenses/srodek-trwaly-dane.ts` (które koszty czekają) i `srodek-trwaly.ts` (teksty). Decyzja: `pojazdy_z_ue.srodek_trwaly` i funkcje z migracji 00268. Usunięcie kosztu: migracja 00289.

## Co widzi klient

Dotyczy skali i podatku liniowego w firmie z włączonym modułem księgowości, kosztów od 1 stycznia 2027 r. Rzecz droższa niż 10 000 zł (netto u czynnego podatnika VAT, brutto u zwolnionego; VAT nieodliczony dolicza się do ceny) nie wchodzi do KPiR, a miesiąc ma brak „Zakup powyżej 10 000 zł: koszt {numer} z {data} czeka na decyzję …”. Tak samo odmawiają raport i eksport KPiR. VAT i JPK_V7M liczą się jak zwykle.

Koszt, który rzeczą nie jest (paliwo, media, usługi obce i finansowe, czynsz, towary, wynagrodzenia), nie czeka, gdy kategorię wybrał człowiek. Kategoria od automatu i „Zgadza się” nie wystarczają, a reguła firmy po sprzedawcy zwalnia tylko towary i wynagrodzenia. Dlatego np. duży rachunek za prąd opisany przez automat czeka na jedno kliknięcie „Zwykły koszt” albo zmianę kategorii. Po decyzji „środek trwały” zmiana kategorii nic nie daje, trzeba zmienić decyzję.

Korekta ceny ma własną decyzję: czeka, gdy jest ujemna albo KSeF mówi, że to korekta, a od tego sprzedawcy jest wcześniejszy zakup, który czeka albo jest środkiem trwałym. Późniejsza, inna decyzja przy zakupie unieważnia decyzję przy korekcie.

Czego program nie łapie: rzeczy z 2026 r. (wchodzą do KPiR w całości, trzeba je sprawdzić poza programem), zaliczki i faktury końcowej poniżej progu, kilku tańszych pozycji, które razem są jedną rzeczą, korekty podnoszącej cenę spoza KSeF oraz maszyny od sprzedawcy, dla którego firma ma regułę „towary”.

## Wyjście

| Sytuacja | Kto i gdzie |
|---|---|
| Firma z biurem | pracownik biura: „Miesiąc klienta” → „Otwórz dokument” → karta „Zakup powyżej 10 000 zł” |
| Firma bez biura albo z biurem, którego nikt nie ma już do niej dostępu | właściciel albo administrator, ta sama karta przy koszcie na stronie |
| Korekta ceny | te same osoby, karta przy tej korekcie |
| Pomyłka | ta sama osoba zmienia decyzję; zmieniona kwota brutto czeka od nowa |

Odpisów program nie liczy: dodaje się je wpisem ręcznym w KPiR.

## Operator

Decyzji nie zmienia się SQL-em: zapis idzie przez `srodek_trwaly_zapisz`, które sprawdza rolę i pisze dziennik (`expense.fixed_asset_decided`: kto, z czego, na co).
