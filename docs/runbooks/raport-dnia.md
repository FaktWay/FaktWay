# Raport dnia na Telegram

Zadanie D4 z [`docs/budowa/etap-0.md`](../budowa/etap-0.md). Codziennie o 7:00
w Warszawie workflow „Raport dnia” (`.github/workflows/raport-dnia.yml`)
uruchamia `scripts/nocny/raport-dnia.mjs`, a ten wysyła krótki raport przez
`scripts/nocny/telegram.mjs` (zwykły tekst, token nigdzie nie wypisany).

## Co jest w raporcie

| Sekcja | Skąd | Bez dostępu |
|---|---|---|
| Co weszło (24 h) | PR scalone do `main` w ostatniej dobie, najwyżej 8, potem „i N więcej” | `brak danych: <powód>` |
| Co stoi | otwarte PR do `main` (bez szkiców), pogrupowane według powodu: wstrzymane etykietą, konflikt z main, prośba o poprawki, czerwona kontrola (nazwa), czerwone tylko kontrole zgód („Filtr: straż”, „Agent guard”; straż pada też bez karty albo czerwonego testu R1, powód jest w dzienniku jej przebiegu), kontrole w toku, kontrole jeszcze nie ruszyły, wypadły z kolejki scalania na tym commicie i nie wróciły (powód w komentarzu PR), zielone | `brak danych: <powód>` |
| Nocny pełny zestaw E2E | ostatni przebieg `e2e-noc.yml` z nocy albo ręczny na `main` w 24 h: zielony, czerwony z liczbami (adnotacja `e2e-noc-wynik`), w toku, link; „Zapis STOP: błąd”, gdy job zapisu padł; otwarty PR `stop/…` | „brak przebiegu w 24 h” |
| STOP na main | pierwsza linia pliku `STOP` w `main` | „nie” |
| Nowe błędy z Sentry | problemy widziane pierwszy raz w 24 h: liczba i 3 najczęstsze | „brak dostępu (sekret do dodania)” |
| Zużycie limitu | zmienna repo `RAPORT_LIMIT` (tekst) | „brak danych” |
| Karty | liczba kart w `karty/do-sprawdzenia/` (czekają na księgową AI) i `karty/zatwierdzone/` (dla strażnika wzorców) w FaktWay/ksiegowa na `main`; liczy je job `karty` w środowisku `ksiegowa` (`scripts/nocny/karty-ksiegowej.mjs`), do raportu trafiają tylko liczby | „brak dostępu do repo kart” (brak sekretu, 404, job pominięty w PR albo padł) |
| Pytania do właściciela | otwarte issue z etykietą `question`, osobno PR z tą etykietą, PR z czerwonymi tylko kontrolami zgód („sprawdź, czy czekają na Twoje etykiety”) | „brak” |

Awaria jednego źródła psuje tylko jego sekcję. Raport ma zwykle poniżej
1500 znaków.

## Godzina

Cron GitHuba liczy w UTC, a Polska zmienia czas, więc workflow ma dwa crony:
05:07 UTC (7:07 latem) i 06:07 UTC (7:07 zimą); minuta 7 omija pełną godzinę,
w której GitHub najczęściej opóźnia przebiegi z harmonogramu. Skrypt wysyła tylko wtedy, gdy
w Warszawie jest godzina 7; drugi przebieg kończy się bez wysyłki. Godzinę
liczy z harmonogramu (`github.event.schedule`), nie z chwili startu, więc
opóźniony przebieg (GitHub potrafi spóźnić się o godzinę) i tak wysyła raport
najwyżej raz dziennie, a „co weszło” to zawsze doba do chwili z harmonogramu
(okna kolejnych dni stykają się). GitHub potrafi też przebieg z harmonogramu
po cichu pominąć: wtedy raportu tego dnia nie ma; wysyłka ręczna niżej.

W przebiegu z PR (zmiana workflow albo skryptu) krok dostaje tylko token
GitHuba do odczytu, bez sekretów Telegrama i Sentry: kod skryptu pochodzi
wtedy z PR.

## Co ustawia właściciel

Settings → Secrets and variables → Actions:

1. Sekrety (zakładka Secrets): `NOCNY_TELEGRAM_TOKEN` (token bota raportów nocy,
   ten sam co w sesjach nocnego zespołu) i `TELEGRAM_CHAT_IDS` (identyfikatory
   czatów po przecinku; czat musi wysłać `/start` do bota).
2. Sentry, gdy ma być w raporcie: sekret `SENTRY_AUTH_TOKEN` (token tylko do
   odczytu, zakres `event:read`), zmienne (zakładka Variables) `SENTRY_ORG`
   i `SENTRY_PROJECT`, a dla regionu UE także `SENTRY_URL` (np.
   `https://de.sentry.io`).
3. Opcjonalnie zmienna `RAPORT_LIMIT`, np. „tydzień: 35 %”.

Bez sekretów Telegrama workflow jest zielony, wypisuje ostrzeżenie, a raport
leży w dzienniku przebiegu.

## Ręcznie

```bash
node scripts/nocny/raport-dnia.mjs --podglad
```

Podgląd na ekran, bez wysyłki (potrzebny zalogowany `gh`). Wysyłka poza 7:00:
Actions → Raport dnia → Run workflow.
