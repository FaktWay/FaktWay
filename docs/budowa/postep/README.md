# Postęp zadań

Jeden plik na zadanie z [`../zadania.json`](../zadania.json): `Z-001.md`,
`Z-002.md` i tak dalej. Pisze go budowniczy tego zadania na swojej gałęzi
`budowa/<id>-<temat>` i wypycha razem z pracą, więc po scaleniu następna
sesja widzi go na `origin/main` (`bash scripts/start-sesji.sh` mówi, że jest).

Format:

```markdown
# Z-001: tytuł z planu

## Stan
Jedno zdanie: gdzie jest praca (np. „test czerwony, naprawa w toku”).

## Zrobione
- krok, PR #N

## Następny krok
Co ma zrobić następna sesja, konkretnie (plik, test, polecenie).

## Pytania do planisty
Co w zadaniu jest niejasne albo źle opisane (albo „brak”).
```

Bez cen, nazw biur, imion i planów sprzedaży (repo jest publiczne).
Statusu w `zadania.json` budowniczy nie zmienia: robi to planista.

Próba B6, przypadek 7 (nie scalać).
