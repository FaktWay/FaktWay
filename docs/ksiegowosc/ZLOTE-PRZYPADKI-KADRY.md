# Złote przypadki kadr i płac: arkusz do policzenia

Krok K0 planu `docs/koordynacja/PLAN-KADRY-I-PLACE.md` (sekcja 9), stan
29.11.2026. Szkielet jak G15-G30 w `ZLOTE-PRZYPADKI-2.md`. **Wszystkie wyniki są
puste**: wartości wpisuje wyłącznie księgowa kadrowa, niezależnie od programu,
a drugą niezależną kontrolę robi druga osoba (warunek B4 planu). Agent nie wpisuje
tu żadnych kwot, stawek ani parametrów (inwariant I-4).

## 1. Zasady

1. Każdy przypadek ma opis sytuacji (poniżej), dane wejściowe wpisuje zespół
   razem z księgową przed liczeniem, parametry roku księgowa podaje w sekcji 2.
2. Wynik to kwoty w groszach dla każdego składnika: podstawa składek, składki
   pracownika i pracodawcy, składka zdrowotna, koszty, zaliczka PIT, netto, koszt
   pracodawcy. Zaokrąglenia według reguły dla składnika (RP-KADRY-ZAOKR-01).
3. Przypadek z dopiskiem „do rejestru” czeka na wpis przepisu w rejestrze
   (`filtr/przepisy/kadry.json`) i parametru z rejestru parametrów roku.
4. Przypadki zdrowotne (P5, P6) liczy się dopiero po odpowiedzi prawnika na
   pytanie 11.
5. Podpisane przypadki stają się testami (`tests/kadry/`); program musi dać te
   same kwoty co do grosza.

## 2. Parametry roku wypełnia księgowa

Parametry: (do wpisania przez księgową, z wartością, źródłem i datą obowiązywania)

## 3. Podpisy

Podpis księgowej: brak
Podpis drugiej osoby: brak
Data podpisu: brak

## Etap A: zlecenie i dzieło

### Z1. zlecenie, jedyny tytuł, pełne składki

Etap: A. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### Z2. zlecenie przy innym etacie (zbieg tytułów)

Etap: A. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### Z3. zlecenie dla ucznia lub studenta w wieku z przepisu (do rejestru)

Etap: A. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### Z4. zlecenie dla emeryta albo rencisty

Etap: A. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### Z5. dzieło bez składek, z kosztami uzyskania zwykłymi

Etap: A. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### Z6. dzieło z prawami autorskimi (koszty podwyższone, do rejestru)

Etap: A. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### Z7. dzieło na rzecz własnego pracodawcy (tytuł zmienia kwalifikację)

Etap: A. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### Z8. wypłata w styczniu za grudzień (przełom roku, I-5)

Etap: A. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### Z9. przekroczenie rocznego limitu podstawy składek (do rejestru)

Etap: A. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### Z10. zlecenie z płacą poniżej stawki godzinowej minimalnej (ostrzeżenie)

Etap: A. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

## Etap B: umowa o pracę

### P1. pełny etat, standardowe koszty, ulga zwykła

Etap: B. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### P2. niepełny etat, wynagrodzenie proporcjonalne

Etap: B. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### P3. praca w miejscu zamieszkania lub dojeżdżająca (koszty podwyższone)

Etap: B. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### P4. pracownik z drugim pracodawcą, przekroczenie limitu podstawy

Etap: B. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### P5. wynagrodzenie chorobowe w pierwszym okresie choroby (po pytaniu 11)

Etap: B. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### P6. zasiłek chorobowy po okresie wynagrodzenia (po pytaniu 11)

Etap: B. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### P7. potrącenie komornicze i zaliczka (kolejność i kwota wolna)

Etap: B. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### P8. premia kwartalna i rozliczenie w miesiącu wypłaty

Etap: B. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### P9. pracownik poniżej wieku z przepisu na zwolnienie z zaliczki (do rejestru)

Etap: B. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### P10. umowa kończąca się w trakcie miesiąca

Etap: B. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

## Etap C: PPK

### PPK1. zapis automatyczny, wpłata podstawowa

Etap: C. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### PPK2. rezygnacja w terminie

Etap: C. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### PPK3. wpłata dodatkowa pracodawcy

Etap: C. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### PPK4. pracownik poniżej progu płacy z przepisu (obniżona wpłata, do rejestru)

Etap: C. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### PPK5. przekroczenie limitu podstawy składek na PPK w roku

Etap: C. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

## Dokumenty roczne

### ZR1. PIT-11 dla zleceniobiorcy z kilkoma wypłatami i korektą

Etap: roczne. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### ZR2. PIT-4R z wieloma osobami i tytułami

Etap: roczne. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)

### ZR3. DRA korygująca

Etap: roczne. Dane wejściowe: (do uzgodnienia z księgową).

Wynik: (do wpisania przez księgową)

Uwagi księgowej: (puste)
