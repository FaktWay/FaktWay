# Budowa: plan zadań i postęp

> Etap 0, zadanie D2 ([`etap-0.md`](etap-0.md)). Start każdej sesji:
> `bash scripts/start-sesji.sh`.

Ten katalog mówi sesjom agentów, co budować i gdzie kto skończył. Repo jest
publiczne: bez cen, nazw biur, imion i planów sprzedaży.

| Plik | Co to jest | Kto zmienia |
|---|---|---|
| [`zadania.json`](zadania.json) | plan: lista zadań, ich stan i zależności | tylko planista (gałąź `planista/*`) |
| [`postep/<id>.md`](postep/README.md) | dziennik jednego zadania | budowniczy tego zadania |
| [`etap-0.md`](etap-0.md) | plan etapu 0 (ustawienia, bramki) | ustawiacz |

## Role

- **Planista** dzieli pracę na zadania i jako jedyny zmienia `zadania.json`,
  zawsze na gałęzi `planista/<temat>` w tym repo. Zmienia też statusy (np.
  na `zrobione` po scaleniu PR budowniczego). Kontrola „Zadania: tylko
  planista” zatrzymuje każdy inny PR, który dotyka planu, PR z forka i plan,
  który nie przechodzi walidatora.
- **Budowniczy** to sesja, która robi jedno zadanie. Bierze następne zadanie
  ze skryptu startowego, pracuje na gałęzi `budowa/<id>-<temat>` (np.
  `budowa/Z-001-lista-faktur`), pisze `docs/budowa/postep/<id>.md` i otwiera
  PR. Planu nie zmienia: gdy zadanie jest źle opisane, pisze to w postępie
  i w opisie PR, a planista poprawia plan.
- **Ustawiacz** pracuje na gałęziach `ustawienia/<temat>`: bramki, automat
  scalania, skrypty i zasady pracy (plan w `etap-0.md`).

## Start sesji

```bash
bash scripts/start-sesji.sh
```

Skrypt pobiera świeży `origin/main` i:

1. Sprawdza plik `STOP` (czerwony nocny pełny zestaw E2E). Jest: kod 3, nowe zadania
   stoją ([`stop-srodowiska-prob.md`](../runbooks/stop-srodowiska-prob.md)).
2. Pokazuje następne zadanie: pierwsze o statusie `do-zrobienia`, którego
   wszystkie zależności są spełnione i które nie ma jeszcze otwartego ani
   scalonego PR z gałęzi `budowa/<id>-*` (status w planie zmienia tylko planista,
   więc bez tego zadanie z PR wyszłoby drugi raz). Zależność jest spełniona, gdy
   ma status `zrobione` albo gdy jej PR jest już na `main`: scalony, z plikiem
   `postep/<id>.md` na `origin/main`, bez drugiego, otwartego PR i z własnymi
   zależnościami spełnionymi. Wtedy skrypt każe najpierw przeczytać ten postęp,
   bo PR mógł być częściowy, i podaje zadanie zapasowe na taki wypadek.
   Zależność `wstrzymane` trzyma zadanie, także pośrednio. Mówi też, czy na
   `origin/main` jest już `postep/<id>.md` (wtedy czytasz go i kontynuujesz)
   i czy na origin jest już gałąź zadania bez PR (wtedy na niej kontynuujesz).
   PR zadania z czerwoną kontrolą albo konfliktem z `main` pokazuje osobno,
   przed następnym zadaniem, jako pierwszy do naprawy. Listę PR bierze z `gh`;
   bez działającego `gh` kończy kodem 2. Scalony PR blokuje zadanie, dopóki
   planista nie zmieni statusu: gdy po scaleniu zostaje jeszcze praca (np. drugi PR
   po częściowym), planista dopisuje ją jako nowe zadanie.
3. Brak planu albo pusta lista: „Brak zadań w planie: poproś planistę”, kod 0.
   Plan niepoprawny: kod 2 z powodem; poprawia go planista.

Sesja naprawy (`--naprawa` albo gałąź `naprawa/*`) planu nie dostaje: naprawia
to, co zatrzymało nocny pełny zestaw.

## Format `zadania.json`

```json
{
  "wersja": 1,
  "zadania": [
    {
      "id": "Z-001",
      "tytul": "Krótki tytuł",
      "status": "do-zrobienia",
      "zalezy_od": [],
      "opis": "Co zrobić i po co, prostym językiem.",
      "kryteria": ["Po czym poznać, że zrobione"]
    }
  ]
}
```

- `id`: `Z-` i co najmniej 3 cyfry, bez powtórzeń.
- `status`: `do-zrobienia`, `w-toku`, `zrobione` albo `wstrzymane`.
- `zalezy_od`: id zadań, które muszą być gotowe wcześniej (`zrobione` albo już
  na `main`, zob. „Start sesji”). Każde musi istnieć, bez cykli. W planie
  zadanie jest `w-toku` albo `zrobione` tylko wtedy, gdy wszystkie jego
  zależności są `zrobione`.
- Innych pól nie ma (literówka w nazwie pola zatrzymuje walidator).

Sprawdzenie lokalnie:

```bash
node scripts/ci/zadania.mjs docs/budowa/zadania.json
```
