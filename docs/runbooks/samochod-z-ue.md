# Samochód z innego kraju UE (Z-093 i Z-095, reguła R-0095-v7)

Kod: `lib/expenses/pojazd-z-ue.ts`, tabela `pojazdy_z_ue` i funkcje z migracji 00258. Fakty i terminy:
`lib/ksiegowosc/pojazd-z-ue-{fakty,terminy}.ts`, migracja 00264. Usunięcie kosztu: migracja 00282 (Z-128).

## Co widzi klient

Koszt za nowy albo używany samochód od sprzedawcy z innego kraju UE nie wchodzi
do KPiR ani do VAT do odliczenia. Dopóki sprawa czeka, miesiąc z datą dokumentu ma
brak: KPiR modułu, raport i eksport KPiR oraz JPK_V7M odmawiają z tekstem „Samochód
z innego kraju UE: koszt {numer} z {data} czeka na rozliczenie …”. Karty kosztów
liczą samochód jako wydane pieniądze, ale nie jako koszt.

## Wyjście

| Sytuacja | Kto i gdzie |
|---|---|
| To nie samochód z UE | firma z biurem: tylko pracownik biura; firma bez biura: właściciel, administrator albo księgowa. Wyłącza przełącznik przy koszcie |
| Zakup rozliczony | firma z biurem: pracownik biura; firma bez biura: właściciel, administrator albo księgowa. „Sprawa załatwiona” przy koszcie |
| Załatwione przez pomyłkę | ta sama osoba wyłącza i włącza przełącznik |

Po załatwieniu ceny dalej nie ma w kosztach: amortyzację dodaje się wpisem ręcznym w KPiR.
KPiR i składka zdrowotna liczą się znowu, a VAT i JPK_V7M tego miesiąca u czynnego podatnika
zostają bez kwot: FaktWay nie wykazuje nabycia z innego kraju UE, więc VAT do zapłaty
wyszedłby za niski. To samo dotyczy miesiąca przed fakturą, bo przy wcześniejszym odbiorze
VAT należy do tamtego miesiąca. Rozlicza się go poza FaktWay.
„Zgadza się”, opis kosztu i „Uwzględnij w KPiR” sprawy nie zmieniają.

## Panel biura jest wyłączony (flaga `biuroEnabled`)

Baza o flagę nie pyta (`pojazd_z_ue_zamyka_biuro`, 00258 i 00261, test `rls-pojazdy-z-ue.test.ts`): dopóki ktoś z biura ma aktywny dostęp do firmy (jako księgowa, administrator albo właściciel), sprawę
zamyka tylko pracownik biura, także bez panelu.
To celowe, bo krótkie wyłączenie panelu nie może oddać klientowi spraw, w których biuro pilnuje terminów 14 dni.

- **Panel wróci:** pracownik biura przełącza się na firmę klienta, otwiera koszt (`/expenses/[id]`) i klika „Sprawa załatwiona”
  albo wyłącza przełącznik. To miejsce działa bez panelu. Fakty i terminy są tylko w panelu, więc do jego powrotu terminów pilnuje biuro.
- **Panel ma być wyłączony na stałe:** operator odpina firmę w `/admin/biura/[id]` (Z-058). Sprawę zamyka wtedy właściciel,
  administrator albo księgowa firmy, tak jak w firmie bez biura.

## Usunięcie kosztu (migracja 00282)

W firmie z biurem klient nie usunie kosztu, przy którym sprawa czeka: baza odmawia i mówi, że najpierw sprawę
zamyka biuro. Pracownik biura zamyka ją albo wyłącza przełącznik przy koszcie i wtedy koszt da się usunąć.
Gdy nikt z biura nie ma już dostępu do firmy, blokady nie ma. Usunięcie kosztu ze sprawą zostawia w dzienniku wpis
`expense.eu_vehicle_deleted`: numer i data dokumentu, stan sprawy oraz kto i kiedy ją zamknął.

## Fakty i terminy (biuro)

W „Miesiącu klienta”, w miesiącu daty dokumentu, pracownik biura wpisuje fakty. Puste pole to „nie wiem”.
Terminy są tylko w trzech grupach opisanych w `pojazd-z-ue-terminy.ts` i tylko, gdy auto nie jest na sprzedaż; w każdym innym przypadku ekran
mówi, którego faktu brakuje, i że część terminów to tylko 14 dni. Fakty nie zamykają sprawy i nie
odblokowują VAT ani JPK_V7M, także przy marży i zakupie od osoby prywatnej. Dzień odbioru dużo przed fakturą
dokłada brak VAT od miesiąca odbioru. Pomyłkę (np. zły rok) poprawia się w tym samym formularzu.
Gdy dwie osoby zapisują naraz, druga dostaje odmowę, a jej wpisane dane zostają w formularzu.

## Operator

Odczyt (bez danych sprzedawcy); kto zmieniał stan, mówi `audit_logs`
(`expense.eu_vehicle_changed`):

```sql
SELECT p.tenant_id, p.expense_id, p.stan, p.zmieniono_o, e.issue_date
  FROM public.pojazdy_z_ue AS p JOIN public.expenses AS e ON e.id = p.expense_id
 WHERE p.stan = 'czeka' ORDER BY e.issue_date;
```

Stanu nie zmienia się SQL-em: klucze użytkownika i serwera mają tu tylko odczyt, a zapis
idzie przez `pojazd_z_ue_zapisz`, które sprawdza rolę i pisze dziennik.
