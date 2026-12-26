# Panel biura: włączenie i wyłączenie

Panel biura i pytania do klienta zależą od dwóch flag w `public.global_feature_flags`: `biuroEnabled`
i `pytaniaKlientaEnabled`. Klient dostaje pytania dopiero przy obu, dlatego zmienia je razem jeden skrypt (Z-160).

| | |
|---|---|
| Stan (tylko odczyt) | `./scripts/ops/panel-biura.sh stan` |
| Włączenie | `./scripts/ops/panel-biura.sh wlacz --tak` |
| Wyłączenie, także awaryjne | `./scripts/ops/panel-biura.sh wylacz --tak` |
| Kto | na produkcji tylko właściciel, nigdy agent |
| Kiedy działa | w aplikacji klienta od razu, panel biura najpóźniej po minucie (tyle `getGlobalFlag` pamięta flagi). Bez wdrożenia |

Bez `--tak` skrypt niczego nie zapisuje, tylko mówi, co by zrobił. Zmiana obu flag i wpis w dzienniku
(`ops.biuro.flags_changed`, bez firmy, więc klient go nie widzi) są w jednej transakcji. Z `--lokalnie` skrypt
pracuje na lokalnej bazie z `pnpm db:local`: bez ssh i bez produkcji. Pierwsza linia wydruku mówi, która to baza: „Baza: PRODUKCJA” albo „Baza: lokalna”.

## Włączenie krok po kroku

### 1. Zadania, które muszą wejść wcześniej

```bash
git fetch -q origin main && git show origin/main:docs/budowa/zadania.json | jq -r '.zadania[] | select(.status != "zrobione") | select(.opis | test("(przed włączeniem|Blokuje włączenie) flagi? (biuroEnabled|pytaniaKlientaEnabled)")) | "\(.id) | \(.status) | \(.tytul)"'
```

Oczekiwane: pusto i bez błędu. Status zmienia planista dopiero po scaleniu, więc przy zadaniu z listy sprawdź, czy ma scalony PR
i co zostało w `docs/budowa/postep/<id>.md`. Zadanie bez scalonego PR wstrzymuje włączenie.

### 2. Kod tych zadań działa na produkcji

```bash
./scripts/ops/zainstaluj-nocne-wdrozenie.sh --sprawdz
```

Oczekiwane: w „ostatni przebieg” jest udane wdrożenie commita, który ma już wszystkie te zadania. Skrypt z kroku 3 sprawdza
tylko bazę: tego, jaki kod działa, nie widzi.

### 3. Stan

```bash
./scripts/ops/panel-biura.sh stan
```

Oczekiwane: „Panel biura i pytania do klienta: wyłączone” i „Do włączenia niczego nie brakuje.”. Gdy brakuje,
skrypt podaje powód, a włączenia odmówi:

| Powód | Co zrobić |
|---|---|
| w bazie brakuje migracji z repo | poczekaj na nocne wdrożenie po `/wydaj` albo zobacz [`wgrywanie-migracji.md`](wgrywanie-migracji.md). Liczą się wszystkie migracje z `main`, więc wystarczy jedna scalona po ostatnim wydaniu |
| nie udało się odczytać listy migracji z repo | GitHub nie odpowiada: spróbuj ponownie |
| nie ma wiersza flagi | wgraj migrację z komunikatu (00243 albo 00276) |
| włączona jest flaga `killFloAgent` | agent jest zatrzymany: najpierw zamknij incydent według [`flo-incident.md`](flo-incident.md) |

Pod spodem są firmy klientów biur, same id i liczby. Włączenia nie wstrzymują, ale przejrzyj je w `/admin/biura`:

| Lista | Co znaczy |
|---|---|
| po stronie klienta nikt nie ma konta | nikt nie zobaczy ani pytań, ani kwot. Klient musi najpierw założyć konto w firmie |
| pytania do klienta nie są włączone | „wyłączone”, „ustawione częściowo” albo „nieustawione”. Przełącznik „Zadawaj pytania klientowi” jest przy firmie |
| włączony moduł składek | przy tej firmie składki liczy FaktWay. To osobna decyzja przy każdej firmie, skrypt modułu nie zmienia |

### 4. Włączenie

```bash
./scripts/ops/panel-biura.sh wlacz --tak
```

Oczekiwane: „Panel biura i pytania do klienta: włączone”, przy obu flagach „operator: panel-biura.sh”, a na końcu
„Włączone. Panel pojawi się najpóźniej po minucie.”. Warunki z kroku 3 skrypt sprawdza jeszcze raz w tej samej transakcji.
Powtórzenie niczego nie zmienia: „Obie flagi są już włączone.”.

„Nie wiem, czy zmiana się zapisała” znaczy, że połączenie urwało się w trakcie. Uruchom `stan` i dopiero potem ponów.

### 5. Kontrola na jednej firmie

Po minucie:

1. `/admin/biura/<id biura>`: nad listą firm stoi „Panel biura i pytania do klienta są włączone we wszystkich biurach.”,
   a przy wybranej firmie w „Pytania do klienta” samo „włączone”.
2. Osoba z biura odświeża stronę i ma w menu „Panel biura”, a firma jest na liście „Klienci”.
3. Klient otwiera aplikację na telefonie. Gdy ma otwarte pytanie, widzi je. Powiadomienie o pytaniach zadanych przed włączeniem przychodzi następnego ranka.

Gdy coś się nie zgadza, wyłącz panel (niżej) i dopiero potem szukaj przyczyny.

## Awaryjne wyłączenie

```bash
./scripts/ops/panel-biura.sh wylacz --tak
```

Oczekiwane: „Panel biura i pytania do klienta: wyłączone” i „Wyłączone. …”. Skrypt nie pyta wtedy o migracje, wiersze flag
ani `killFloAgent`, więc działa także przy tych brakach.

| Kiedy | Co znika |
|---|---|
| od razu | w aplikacji klienta kwoty, pytania i nazwa biura; poranne powiadomienia o pytaniach i przypomnienia o kwotach biura. Firma zachowuje się jak firma bez biura, więc z włączonym modułem klient widzi znowu VAT policzony z faktur, a przypomnienie o składkach nie uwzględnia zapłaty oznaczonej przy kwocie biura |
| najpóźniej po minucie | „Panel biura” w menu i wszystkie strony `/biuro` |

**W bazie zostaje i po włączeniu wraca:** biura, ich pracownicy i firmy, zatwierdzone miesiące, wysłane kwoty i oznaczone
zapłaty, odpowiedzi klientów i ustawienia pytań przy firmach. Otwarte pytania też zostają, ale ich termin biegnie dalej, więc po dłuższej
przerwie część będzie już nieaktualna.

**Samochody z innego kraju UE:** sprawy przy kosztach dalej zamyka tylko pracownik biura, także bez panelu, bo baza o flagę
nie pyta. Robi to na stronie kosztu w firmie klienta, a terminów pilnuje wtedy samo biuro. Gdy panel ma być wyłączony na
stałe, operator odpina firmę: [`samochod-z-ue.md`](samochod-z-ue.md), „Panel biura jest wyłączony”.

## Powrót po wyłączeniu

Najpierw stan, potem włączenie:

```bash
./scripts/ops/panel-biura.sh stan
```

```bash
./scripts/ops/panel-biura.sh wlacz --tak
```

Oczekiwane: to samo co w krokach 3 i 4. Potem kontrola z kroku 5.

## „Włączone niepełnie”

Ktoś zmienił ręcznie jedną flagę. Skrypt i strona biura mówią wtedy „włączone niepełnie”. Wyrównuje to `wlacz --tak`
albo `wylacz --tak`: oba ustawiają od nowa obie flagi. Gdy brakuje wiersza jednej z nich, `wlacz` odmówi i poda powód, a `wylacz` zadziała. Kto i kiedy zmienił, widać przy flagach w `stan`.

Kod: `scripts/ops/panel-biura.{sh,sql}`, strona `app/admin/biura/[id]/page.tsx`. Testy: `tests/unit/panel-biura-skrypt.test.ts`,
`tests/rls-panel-biura-skrypt.test.ts`, `tests/unit/admin-biura-pytania.test.ts`.
