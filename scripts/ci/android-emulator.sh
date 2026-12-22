#!/usr/bin/env bash
# Emulator Androida na maszynie GitHuba (M12b): obraz systemu z sdkmanagera,
# przyspieszenie KVM, start bez okna. Po starcie skrypt kończy pracę, emulator działa dalej.
# Użycie: scripts/ci/android-emulator.sh [API, domyślnie 35]
set -euo pipefail

if [ "${GITHUB_ACTIONS:-}" != "true" ]; then
  echo "android-emulator.sh działa tylko na maszynie GitHuba (.github/workflows/android.yml)" >&2
  exit 2
fi

API="${1:-35}"
OBRAZ="system-images;android-${API};google_apis;x86_64"
LOG="${RUNNER_TEMP:-/tmp}/android-emulator.log"
export PATH="${ANDROID_HOME}/cmdline-tools/latest/bin:${ANDROID_HOME}/emulator:${ANDROID_HOME}/platform-tools:${PATH}"

ls -l /dev/kvm
sudo chmod 0666 /dev/kvm

SECONDS=0
# Bez `yes |`: przy `pipefail` SIGPIPE w `yes` udaje porażkę udanego pobrania. Licencje
# obrazów `google_apis` są na maszynie GitHuba przyjęte; pytanie bez odpowiedzi kończy skrypt błędem.
sdkmanager --install platform-tools emulator "${OBRAZ}" >"${LOG}.sdk" 2>&1 </dev/null \
  || { tr '\r' '\n' <"${LOG}.sdk" | grep -v '^\[' | tail -30; exit 1; }
echo "Pobranie emulatora i obrazu: ${SECONDS} s"
emulator -accel-check

# Jawny katalog: avdmanager i emulator domyślnie szukają urządzeń w różnych miejscach.
export ANDROID_AVD_HOME="${RUNNER_TEMP:-/tmp}/avd"
mkdir -p "${ANDROID_AVD_HOME}"
echo no | avdmanager create avd --force --name faktway --package "${OBRAZ}" --device pixel_7 >/dev/null
printf 'hw.keyboard=yes\nhw.camera.back=virtualscene\ndisk.dataPartition.size=4G\n' >>"${ANDROID_AVD_HOME}/faktway.avd/config.ini"

SECONDS=0
setsid nohup emulator -avd faktway -no-window -no-audio -no-boot-anim -no-snapshot \
  -gpu swiftshader_indirect -memory 4096 -cores 3 >"${LOG}" 2>&1 </dev/null &
EMULATOR_PID=$!
padl() {
  echo "::error::Emulator nie wstał (${SECONDS} s)"
  adb devices || true
  tail -60 "${LOG}"
  exit 1
}
# Najwyżej 5 minut i tylko dopóki proces żyje: `adb wait-for-device` czekałoby bez końca.
until [ "$(timeout 10 adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do
  kill -0 "${EMULATOR_PID}" 2>/dev/null || padl
  [ "${SECONDS}" -lt 300 ] || padl
  sleep 3
done
echo "Start systemu: ${SECONDS} s"

# Bez animacji: `uiautomator` nie odda drzewa ekranu, na którym coś się rusza (kółko „Wysyłanie
# do KSeF”). Kroki, które sprawdzają animacje, włączają je na chwilę (`animacje` w android-telefon.mjs).
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
adb shell settings put system screen_off_timeout 1800000
adb shell svc power stayon true
adb shell "getprop ro.build.version.release; wm size; wm density"
# Aplikacja mówi do `localhost`: te porty prowadzą do serwera testowego na maszynie GitHuba.
adb reverse tcp:3100 tcp:3100
adb reverse tcp:54321 tcp:54321
# Następne kroki joba też wołają adb.
echo "${ANDROID_HOME}/platform-tools" >>"${GITHUB_PATH}"
