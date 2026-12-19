# Koszt w walucie bez potwierdzonych złotych (FZ-042)

Reguła RP-WAL-01, kod `assertOcrExpensesReadyForPln`
(`lib/expenses/ocr-currency-review.ts`).

## Skąd się bierze

Koszt ze zdjęcia w walucie obcej bez kursu NBP ma w wierszu kwoty w walucie
dokumentu. Od 9.11.2026 formularz włącza go do KPiR tylko po potwierdzeniu
złotych; wcześniej wystarczyło „Uwzględnij w KPiR”. Takie starsze wiersze
(także sprzed obsługi walut) weszłyby do sum jako złote.

## Co widzi klient

Raport KPiR, księga KPiR modułu, eksport KPiR i JPK_V7M (Centrum eksportu,
portal księgowej), VAT modułu i karty kosztów odmawiają dla okresu z takim
kosztem: „Koszt w walucie obcej nie ma potwierdzonych złotych: {numer} z {data}
(kwoty w {waluta}) …”. Inne okresy liczą się jak dotąd.

## Wyjście klienta

W Kosztach (przycisk „Koszty” w historii eksportu, „Koszty miesiąca” przy
raporcie KPiR) w formularzu tego kosztu:

- wpisuje kwoty w złotych (albo sprawdza, że już są w złotych), zaznacza
  „Kwoty netto, VAT i brutto są w złotych” i zapisuje. VAT z dokumentu
  w walucie nie idzie wtedy do odliczenia (mówi to też odmowa);
- albo, gdy to nie koszt firmy, wyłącza „Uwzględnij w KPiR” i zapisuje.

To samo działa w aplikacji na telefon.

## Operator

Tylko odczyt, wynik bez NIP-ów i nazw:

```bash
./scripts/ops/koszt-waluta-bez-zlotych.sh
```

`--lista-firm` dopisuje id firm z liczbami (do kontaktu), a
`--firma <uuid> --szczegoly` koszty jednej firmy.

- „w okresie gotowego eksportu”: plik KPiR albo JPK_V7M mógł już wyjść
  z kwotą w walucie jako złote. Klient (z księgową) sprawdza ten okres i po
  potwierdzeniu kosztu generuje plik od nowa, a gdy złożył go w urzędzie,
  składa korektę.
- „potwierdzone złote, a VAT do odliczenia został”: koszt potwierdzony przed
  FZ-042, któremu mógł zostać VAT z dokumentu w walucie. Klient sprawdza, czy
  to odliczenie jest prawidłowe; zmiana kwoty VAT w formularzu zeruje je.

Danych nie poprawia się ręcznym `UPDATE`.
