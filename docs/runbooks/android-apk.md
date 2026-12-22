# Aplikacja na Androida: plik APK i emulator w GitHub Actions

Etap M12b z [`PLAN-APLIKACJA-MOBILNA.md`](../koordynacja/PLAN-APLIKACJA-MOBILNA.md).
Workflow „Aplikacja na Androida” (`.github/workflows/android.yml`) buduje plik
APK z `mobile/` i przechodzi aplikację na emulatorze. Android Studio, SDK
i emulator nie są potrzebne na Macu. Bez sekretów, bez konta Expo i EAS, bez
sklepu Google Play i bez produkcji.

## Nowy plik APK

Actions → „Aplikacja na Androida” → Run workflow, albo:

```bash
gh workflow run android.yml --ref main
```

Workflow rusza tylko ręcznie. Wyjątek: PR, który zmienia ten workflow albo
`scripts/ci/android-*`. Nie jest wymaganą kontrolą i nie wstrzymuje scalania.

## Wgranie na telefon

1. Otwórz przebieg i pobierz artefakt `faktway-android-telefon` (na dole strony
   przebiegu; trzeba być zalogowanym do GitHuba). W pobranym pliku zip jest
   `faktway-telefon.apk`. Artefakt znika po 7 dniach.
2. Przenieś plik na telefon (kabel, Dysk Google, e-mail do siebie) i dotknij go.
   Android zapyta o zgodę na instalowanie aplikacji z tego źródła: zezwól.
3. Nowszy plik instaluje się na starszym (ten sam klucz testowy).

**Co ten plik umie.** Pokazuje całą aplikację na danych przykładowych: zmyślone
firmy, bez logowania do prawdziwego konta. Adresu serwera celowo nie ma, więc
niczego nie wysyła i nie odczyta. APK, który łączy się z prawdziwym kontem, to
osobna decyzja właściciela (adres serwera i klucz publiczny wchodzą do pliku
przy budowaniu).

**Podpis.** Klucz testowy z szablonu Expo (`debug.keystore`), jawny i taki sam
u każdego. Wystarcza do prób na własnym telefonie. Klientom takiego pliku nie
dajemy: klucz do Google Play powstaje w etapie M13.

## Co robi przebieg

| Zadanie | Skrypt | Wynik |
|---|---|---|
| APK na Androida | `scripts/ci/android-apk.sh` | `faktway-telefon.apk` (dane przykładowe) i `faktway-emulator.apk` (tylko dla emulatora, http do localhost) |
| Obchód: `przyklad` | `scripts/ci/android-obchod.mjs` | lista 7a na pliku, który idzie na telefon |
| Obchód: `wyglad` | ten sam | wszystkie ekrany w ciemnym motywie i z największym tekstem |
| Obchód: `serwer` | `android-serwer.sh`, potem obchód | logowanie, kod 2FA, blokada, aparat i faktura na lokalnym Supabase i buildzie strony z tego samego commitu |

Ten sam kod w `mobile/` nie buduje się drugi raz: gotowe pliki leżą w pamięci
podręcznej Actions (klucz: suma `mobile/`, kontraktu API i skryptu budowania).

Zrzuty i `wynik.json` są w artefaktach `obchod-android-*` (14 dni). „Przeszło”
znaczy, że krok doszedł do końca. Wygląd ocenia się na zrzutach.

## Kiedy coś padnie

- **„Klucz publiczny lokalnego Supabase jest inny niż wbudowany w APK”**: nowa
  wersja Supabase CLI daje inne klucze. Popraw `scripts/ci/android-klucz-lokalny.mjs`.
- **Krok obchodu „nie ma na ekranie: …”**: komunikat mówi, co było widać, a obok
  jest zrzut `BLAD-…` i drzewo ekranu w `drzewa/`. Zmienił się napis w aplikacji
  albo krok przeszedł za wcześnie.
- **Emulator nie wstał**: ostatnie linie dziennika są w kroku „Emulator Androida”.
  Uruchom przebieg jeszcze raz; gdy się powtarza, sprawdź `/dev/kvm` w tym kroku.
