# Obchód aplikacji na emulatorze Androida: 22 i 23 grudnia 2026

Etap M12b: lista 7a z [`PLAN-APLIKACJA-MOBILNA.md`](../koordynacja/PLAN-APLIKACJA-MOBILNA.md).
Pierwsze uruchomienie aplikacji na Androidzie. Emulator w GitHub Actions (Pixel 7,
Android 15 i 16; logowanie i punkt 13 także na Androidzie 12 i 9), bez Android Studio na
Macu. Workflow, który to robi, i jego runbook (`docs/runbooks/android-apk.md`) są w osobnym PR.

Dwa pliki APK z tego samego kodu: `faktway-telefon.apk` (dane przykładowe, ten idzie na
telefon) i `faktway-emulator.apk` (lokalny Supabase i build strony na maszynie GitHuba).
Ostatni przebieg: [51205815270](https://github.com/FaktWay/FaktWay/actions/runs/51205815270), 165 z 165 kroków.
Plansze ze zrzutów: `docs/mobile/zrzuty/m12/m12b-*.jpg`, komplet w artefaktach przebiegu.

## Wynik listy 7a

Stan po poprawkach opisanych niżej. „Działa” znaczy: krok przeszedł na emulatorze i zrzut obejrzany.

| Punkt | Wynik | Uwagi |
|---|---|---|
| 1. Build | działa | Kotlin, Compose i moduły Expo bez błędów; czysty build 15 min, drugi plik 4 min, APK 65 MB |
| 2. Start i pasek stanu | działa | logo jasne i ciemne, ikony paska stanu zmieniają się między ekranami; na blokadzie bywają ciemne (AN2) |
| 3. Zakładki | działa po poprawce | była ciemnoszara plama i napis tylko przy wybranej; gesty i trzy przyciski bez nachodzenia; „Księgo…” przy największym tekście (AN5) |
| 4. Górny pasek | działa | 25 ekranów, bez szwu z gradientem |
| 5. Ikony i menu | działa | podmenu, ptaszek, „Usuń szkic” na czerwono; część menu bez nazwy dla TalkBack (AN1) |
| 6. Wyszukiwarka | działa częściowo | wpisywanie i X działają; „wstecz” przy otwartym polu przechodzi na Pulpit (AN4), lupa w polu za ciemna (AN3) |
| 7. Przyciski z napisem | działa po poprawce | w „Wyślij e-mailem” nie było paska, więc nie dało się wysłać ani anulować |
| 8. Systemowy wstecz | działa po poprawce | na Androidzie 13 do 15 każde „wstecz” wychodziło z aplikacji; podgląd poprzedniego ekranu przy geście wyłączony do czasu poprawki w React Native |
| 9. Fala | działa | przycięta do zaokrągleń: przycisk główny i drugorzędny, pigułki, wiersze, pole wyboru; kafli, „Wklej” i oka hasła nie sprawdzono osobno |
| 10. Pola formularza | działa po poprawce | menu, kalendarz systemowy, przełącznik; klawiatura zasłaniała dolne pola; szkic faktury zapisany na serwerze i widoczny na liście |
| 11. Gesty i listy | działa | przesunięcie „Zapłacona”, pasek „Cofnij”, kółko odświeżania; przytrzymanie wiersza otwiera fakturę, menu nie ma; wibracji emulator nie pokazuje |
| 12. Logowanie i blokada | działa | złe hasło, hasło, kod 2FA, odcisk (dobry, zły, anulowany), blokada po powrocie; **niesprawdzone:** Google, „Wklej”, kod telefonu zamiast odcisku |
| 13. Zdjęcie wydatku | działa | Android 15, 12 i 9: pytanie o aparat, odmowa z wyjściem, aparat, galeria bez uprawnienia do plików (Android 9 pyta też o zapis plików); **niesprawdzone:** odczyt zdjęcia przez serwer |
| 14. PDF i udostępnianie | częściowo | dane do przelewu wychodzą do arkusza Androida; **niesprawdzone:** plik PDF faktury |
| 15. Ciemny i duży tekst | działa | 25 ekranów w każdym wyglądzie, nic nie ucięte poza AN5 |
| 16. TalkBack | niesprawdzone | samego czytnika nie uruchomiono; w drzewie dostępności każdy przycisk poza menu z AN1 ma nazwę |
| 17a. Miniatura w ostatnich | działa po poprawce | od Androida 13 pusta; na starszych dalej z kwotami (AN6) |
| 17b. Blokada nad arkuszem | działa po poprawce | zasłaniała, ale czytnik ekranu widział arkusz pod nią |
| 17c. Zdjęcie po ubiciu aplikacji | nie działa (z kodu) | wynik ginie, nikt go nie czyta (AN7) |
| 17d. Aktywny filtr | nie działa | ta sama ikona co bez filtra (AN8) |
| 18. Skaner ML Kit | decyzja | aparat systemowy działa, więc nic nie wymusza zmiany |

## Naprawione razem z tym dokumentem (wszystko R3)

| Co widział klient | Przyczyna | Gdzie |
|---|---|---|
| „Wstecz” i gest wychodziły z aplikacji zamiast cofnąć ekran (Android 13 do 15) | `predictiveBackGestureEnabled`: React Native 0.88 obsługuje to dopiero od Androida 16 | `app.json` |
| „Wyślij e-mailem” bez „Wyślij” i bez X | arkusz `formSheet` nie ma paska na Androidzie | `faktury/_layout.tsx` |
| Pisanie w „Uwagach” na ślepo, pole pod klawiaturą | okno nie zmniejsza się przy klawiaturze | `komponenty/lista.tsx` (wszystkie formularze) |
| Kwoty na miniaturze w ostatnich aplikacjach | Android nie ma stanu, na którym opiera się zasłona | `plugins/android-marka.js` |
| Czytnik ekranu czyta kwoty spod blokady | blokada to zwykły widok obok | `app/_layout.tsx` |
| Szara plama pod zakładką, napis tylko przy wybranej | domyślne kolory z motywu telefonu | `(zakladki)/_layout.tsx` |
| „Wróć do” zamiast „Wróć do wydatków” | napis zmierzony o ułamek piksela za wąsko | `przycisk-glowny.tsx` |
| Zielone przyciski w oknach systemowych | domyślny kolor AppCompat | `plugins/android-marka.js` |

## Do zrobienia (dla planisty)

| Nr | Co | Gdzie | Poziom |
|---|---|---|---|
| AN1 | Menu w pasku (filtr, kalendarz) bez nazwy dla TalkBack: dopisać `accessibilityLabel` | `faktury/index`, `koszty/index`, `ksiegowosc/{index,kpir,vat,ewidencja}`, `(pulpit)/{przeplywy,analizy}` | R1 i R2, sam napis |
| AN2 | Ciemne ikony paska stanu na niebieskiej blokadzie, gdy pod nią był jasny ekran | `komponenty/blokada.tsx` | R3 |
| AN3 | Lupa w otwartej wyszukiwarce ciemna na niebieskim | `wyglad/pasek-android.ts` albo biblioteka | R3 |
| AN4 | „Wstecz” przy otwartej wyszukiwarce przechodzi na Pulpit zamiast ją zamknąć | cztery ekrany z `Stack.SearchBar` | R1 do R3 |
| AN5 | Największy tekst: „Księgo…” w pasku zakładek, ucięty z obu stron „Wzór” w fakturze cyklicznej | `(zakladki)/_layout.tsx`, `komponenty/menu-wyboru.android.tsx` | R3 |
| AN6 | Android 12 i starszy: miniatura z kwotami. `FLAG_SECURE` ją zasłoni, ale zabierze też zrzuty ekranu | decyzja właściciela | R3 |
| AN7 | Zdjęcie ginie, gdy system ubije aplikację w trakcie robienia (`getPendingResultAsync`) | `koszty/dodaj.tsx` | R1 |
| AN8 | Aktywny filtr wygląda jak nieaktywny: znacznik z liczbą | `faktury/index`, `koszty/index`, `(pulpit)/przeplywy` | R1 i R2 |
| AN9 | Po odmowie zapisu faktury nic się nie zmienia na widocznym ekranie: błąd jest niżej (to samo co U2 z iPhone'a) | `faktury/nowa/[rodzaj].tsx` | R1 |
| AN10 | Pole e-mail rośnie po błędnym haśle | `komponenty/formularz.tsx` | R3 |
| AN11 | Sprawdzić na prawdziwym telefonie: TalkBack, Google, „Wklej”, kod telefonu, PDF faktury, odczyt zdjęcia, wibracja | bez kodu | brak |
