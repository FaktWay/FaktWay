#!/usr/bin/env bash
# Aplikacja mobilna na Androida (M12b): dwa pliki APK z jednego projektu, bez
# konta Expo i bez EAS. Workflow `.github/workflows/android.yml`, opis
# `docs/runbooks/android-apk.md`.
#
#   faktway-telefon.apk    do wgrania na telefon: dane przykładowe, bez adresu
#                          serwera (`mobile/src/lib/supabase.ts`), telefony arm64;
#                          ten sam plik działa też na emulatorze (x86_64)
#   faktway-emulator.apk   tylko dla emulatora w CI: lokalny Supabase i `next start`
#                          na localhost (przez `adb reverse`), http dozwolone
#
# Podpis: klucz testowy z szablonu Expo (`android/app/debug.keystore`, publiczny,
# hasło `android`). To nie jest klucz do Google Play: ten powstanie w M13.
# Użycie: APK_DIR=<katalog wyniku> scripts/ci/android-apk.sh
set -euo pipefail

: "${APK_DIR:?APK_DIR: katalog na gotowe pliki APK}"
mkdir -p "${APK_DIR}"
APK_DIR="$(cd "${APK_DIR}" && pwd)"
cd "$(git rev-parse --show-toplevel)/mobile"

# Adres serwera wchodzi do pakietu JS przy budowaniu, więc plik .env albo zmienna
# z zewnątrz podłączyłaby APK „na telefon” do bazy. Tu nie może ich być.
if compgen -G ".env*" >/dev/null || env | grep -q '^EXPO_PUBLIC_'; then
  echo "::error::mobile/.env* albo EXPO_PUBLIC_* w środowisku: APK na telefon ma być bez adresu serwera"
  exit 1
fi

export EXPO_NO_TELEMETRY=1 NODE_ENV=production
ARCHITEKTURY="arm64-v8a,x86_64"
WYNIK="android/app/build/outputs/apk/release/app-release.apk"

pnpm exec expo prebuild --platform android --no-install --clean

zbuduj() {
  (cd android && ./gradlew :app:assembleRelease --no-daemon --console=plain \
    -PreactNativeArchitectures="${ARCHITEKTURY}" \
    -Dorg.gradle.jvmargs="-Xmx5g -XX:MaxMetaspaceSize=1g -Dfile.encoding=UTF-8")
}

# Klucz publiczny lokalnego Supabase (każdy świeży stos CLI ma ten sam, działa tylko na
# localhost) bierzemy z uruchomionego Supabase, bo wchodzi do pakietu JS przy budowaniu.
# `android-serwer.sh` sprawdza potem, że to ten sam, co w jobie obchodu.
echo "::group::Klucz publiczny lokalnego Supabase"
(cd .. && SUPABASE_DB_MIGRATIONS_ENABLED=false bash scripts/ci/supabase-start.sh \
  -x studio,imgproxy,mailpit,inbucket,edge-runtime,logflare,vector,supavisor,realtime,storage-api,postgres-meta)
KLUCZ_LOKALNY="$(cd .. && eval "$(supabase status -o env)" && echo "${ANON_KEY:-}")"
(cd .. && supabase stop --no-backup)
[ -n "${KLUCZ_LOKALNY}" ] || { echo "::error::supabase status nie podał ANON_KEY"; exit 1; }
echo "::endgroup::"

echo "::group::APK na telefon (dane przykładowe)"
SECONDS=0
zbuduj
cp "${WYNIK}" "${APK_DIR}/faktway-telefon.apk"
echo "::endgroup::"
echo "APK na telefon: ${SECONDS} s"

echo "::group::APK dla emulatora (lokalny serwer testowy)"
SECONDS=0
# Android blokuje zwykłe http w wersji release; wolno tylko w tym pliku APK.
MANIFEST="android/app/src/main/AndroidManifest.xml"
perl -0pi -e 's/\s+android:usesCleartextTraffic="[^"]*"//g; s/<application\b/<application android:usesCleartextTraffic="true"/' "${MANIFEST}"
grep -q 'usesCleartextTraffic="true"' "${MANIFEST}"
# Gradle nie wie, że adres serwera zmienia pakiet JS: bez usunięcia wziąłby poprzedni.
rm -rf android/app/build/generated/assets android/app/build/intermediates/assets
EXPO_PUBLIC_SUPABASE_URL="http://localhost:54321" \
  EXPO_PUBLIC_SUPABASE_ANON_KEY="${KLUCZ_LOKALNY}" \
  EXPO_PUBLIC_API_URL="http://localhost:3100" \
  zbuduj
cp "${WYNIK}" "${APK_DIR}/faktway-emulator.apk"
echo "::endgroup::"
echo "APK dla emulatora: ${SECONDS} s"

# Kontrola, że pliki naprawdę się różnią tym, czym mają: adres tylko w drugim.
for apk in faktway-telefon faktway-emulator; do
  # Pakiet Hermes trzyma napisy ASCII wprost, więc wystarczy szukanie w pliku.
  ile="$(unzip -p "${APK_DIR}/${apk}.apk" assets/index.android.bundle | grep -ac 'localhost:54321' || true)"
  echo "${apk}: localhost:54321 w pakiecie JS: ${ile}, rozmiar $(stat -c %s "${APK_DIR}/${apk}.apk") B"
  if [ "${apk}" = faktway-telefon ] && [ "${ile}" != 0 ]; then echo "::error::APK na telefon ma adres serwera"; exit 1; fi
  if [ "${apk}" = faktway-emulator ] && [ "${ile}" = 0 ]; then echo "::error::APK dla emulatora nie ma adresu serwera"; exit 1; fi
done

NARZEDZIA="$(ls -d "${ANDROID_HOME}"/build-tools/* | sort -V | tail -1)"
"${NARZEDZIA}/apksigner" verify --print-certs "${APK_DIR}/faktway-telefon.apk" | head -3
"${NARZEDZIA}/aapt2" dump badging "${APK_DIR}/faktway-telefon.apk" | grep -E "^(package|sdkVersion|targetSdkVersion|native-code|uses-permission)" | tee "${APK_DIR}/apk-opis.txt"
