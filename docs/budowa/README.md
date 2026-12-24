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
- **Budowniczy** to sesja, która robi jedno zadanie w jednym PR. Bierze następne zadanie
  ze skryptu startowego, pracuje na gałęzi `budowa/<id>-<temat>` (np.
  `budowa/Z-001-lista-faktur`), pisze `docs/budowa/postep/<id>.md` i otwiera
  PR. Planu nie zmienia: gdy zadanie jest źle opisane, pisze to w postępie
  i w opisie PR, a planista poprawia plan. Kończy, gdy jego PR jest na `main` albo gdy
  utknął: pisze raport i nie bierze następnego zadania. Prowadzący może mu dać listę
  zadań, które ma brać najpierw; pozostałe wolne odkłada wtedy przez `--pomin`.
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

### Dwóch budowniczych naraz

Budowniczy zaczyna od `bash scripts/start-sesji.sh --zajmij` (robi to
`/nastepne-zadanie`). Skrypt zajmuje zadanie na GitHubie: wypycha mały commit na
`refs/zajete/<id>`. Gdy dwie sesje startują w tej samej chwili, GitHub przyjmuje
jeden z nich, a druga sesja dostaje następne zadanie. Czerwony PR do naprawy też
bierze tylko jedna sesja. Bez `--zajmij` (hook startu, ustawiacz, planista) skrypt
tylko pokazuje stan i niczego nie zajmuje.

- **Ta sama sesja** po kompakcie i po ponownym starcie dostaje swoje zadanie,
  dopóki nie ma ono PR z zielonymi kontrolami. Rozpoznaje ją znacznik w katalogu
  gita jej worktree, więc jeden budowniczy to jeden worktree, od początku do końca.
- **Zajęcie wygasa** po 90 minutach bez znaku życia (zajęcie, ponowny start albo
  świeży commit na gałęzi zadania; liczy się data commita). Dopiero wtedy zadanie i jego gałąź wracają
  do wzięcia. Czas: `WAZNOSC_ZAJECIA_S` w `scripts/ci/zadania.mjs`.
- **Odłożenie zadania:** `bash scripts/start-sesji.sh --zajmij --pomin Z-014`.
- **Ręczne zwolnienie**, gdy budowniczy na pewno padł i nie ma co czekać:
  `git push origin :refs/zajete/Z-014`. Podgląd: `git ls-remote origin 'refs/zajete/*'`.

- **Ciężkie polecenia po kolei:** puszcza się je przez
  `bash scripts/dev/po-kolei.sh --pas <pas> <polecenie>`. Drugi budowniczy na tym samym komputerze
  czeka, aż zwolni się ten sam pas; różne pasy sobie nie przeszkadzają:
  - `--pas baza`: lokalna baza, testy RLS i test w przeglądarce (E2E);
  - `--pas build`: `pnpm build` i budowanie aplikacji z `mobile/` w Xcode (z `--no-bundler`);
  - `--pas testy` (najwyżej dwa naraz): testy i `git push`, bo hook przed pushem też je puszcza.

  Kilka kroków, które muszą iść razem (baza i testy na niej), to jedno wywołanie
  z `bash -c '… && …'`. Nic nie idzie bez `--pas`: takie polecenie zbiera pasy po kolei i trzyma
  już zebrane, czekając na resztę (24.12.2026 o 3:14 tak stanęła baza).
  Pełny vitest puszcza `bash scripts/dev/pelny-vitest.sh`: trzy części naraz w pasie `testy`,
  jedna suma i czerwone testy z nazwą na końcu.

### Oszczędzanie rozmowy

Pełna rozmowa psuje jakość, dlatego jedna sesja robi jedno zadanie, a w jego trakcie:

- z pliku czyta tylko potrzebny fragment, najwyżej około 150 linii naraz;
- logi i wyniki testów kieruje do pliku, a na ekran same błędy i podsumowanie, najwyżej
  około 40 linii;
- szerokie szukanie i drugie czytanie zleca pomocnikowi, który oddaje sam wniosek.

Testów i kontroli od tego nie ubywa.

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
