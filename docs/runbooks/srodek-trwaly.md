# Zakup powyżej 10 000 zł (Z-106)

Kod: `lib/expenses/srodek-trwaly-dane.ts` (które koszty czekają) i `srodek-trwaly.ts` (teksty). Decyzja: `pojazdy_z_ue.srodek_trwaly` i funkcje z migracji 00268.

## Co widzi klient

Dotyczy skali i podatku liniowego w firmie z włączonym modułem księgowości, kosztów od 1 stycznia 2027 r. Rzecz droższa niż 10 000 zł (netto u czynnego podatnika VAT, brutto u zwolnionego; VAT nieodliczony dolicza się do ceny) nie wchodzi do KPiR, a miesiąc ma brak „Zakup powyżej 10 000 zł: koszt {numer} z {data} czeka na decyzję …”. Tak samo odmawiają raport i eksport KPiR. VAT i JPK_V7M liczą się jak zwykle.

## Wyjście

| Sytuacja | Kto i gdzie |
|---|---|
| Firma z biurem | pracownik biura: „Miesiąc klienta” → „Otwórz dokument” → karta „Zakup powyżej 10 000 zł” |
| Firma bez biura albo z biurem, którego nikt nie ma już do niej dostępu | właściciel albo administrator, ta sama karta przy koszcie na stronie |
| Pomyłka | ta sama osoba zmienia decyzję; po „Zwykły koszt” zmieniona kwota brutto czeka od nowa |

Odpisów program nie liczy: dodaje się je wpisem ręcznym w KPiR.

## Operator

Decyzji nie zmienia się SQL-em: zapis idzie przez `srodek_trwaly_zapisz`, które sprawdza rolę i pisze dziennik (`expense.fixed_asset_decided`: kto, z czego, na co).
