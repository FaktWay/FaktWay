/**
 * Android: czego nie da się ustawić w `app.json` (etap M12b, docs/mobile/OBCHOD-ANDROID-2026-12-22.md).
 *
 * 1. Miniatura w ostatnich aplikacjach bez kwot. React Native nie zna na
 *    Androidzie stanu `inactive`, więc zasłona (`komponenty/blokada.tsx`) nie
 *    zdąży się narysować przed miniaturą. Od Androida 13 system pozwala jej nie
 *    robić (`setRecentsScreenshotEnabled`), a zrzuty ekranu klienta działają
 *    dalej. Na starszym Androidzie zostaje jak było: `FLAG_SECURE` zabrałby
 *    też zrzuty.
 * 2. Przyciski okien systemowych (`Alert.alert`) w kolorze marki, nie w
 *    domyślnej zieleni AppCompat. Wartości jak `akcent` w `src/wyglad/paleta.ts`
 *    (pilnuje `tests/unit/mobile-android.test.ts`).
 */
const { AndroidConfig, withAndroidColors, withAndroidColorsNight, withAndroidStyles, withMainActivity } = require('expo/config-plugins');

const AKCENT = { jasny: '#2463EF', ciemny: '#61A4F7' };
const WYWOLANIE = 'if (android.os.Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false)';

/** Dopisuje wyłączenie miniatury za `super.onCreate(...)`; inny szablon Expo to błąd budowania, nie ciche pominięcie. */
function bezMiniatury(zrodlo) {
  if (zrodlo.includes(WYWOLANIE)) return zrodlo;
  const poCzym = /^([ \t]*)super\.onCreate\([^)]*\)[ \t]*$/m;
  if (!poCzym.test(zrodlo)) throw new Error('android-marka: w MainActivity nie ma super.onCreate(...)');
  return zrodlo.replace(poCzym, (linia, wciecie) => `${linia}\n${wciecie}${WYWOLANIE}`);
}

const kolor = (wartosc) => (config) => {
  config.modResults = AndroidConfig.Colors.assignColorValue(config.modResults, { name: 'akcentMarki', value: wartosc });
  return config;
};

module.exports = function zMarka(config) {
  config = withMainActivity(config, (c) => {
    c.modResults.contents = bezMiniatury(c.modResults.contents);
    return c;
  });
  config = withAndroidColors(config, kolor(AKCENT.jasny));
  config = withAndroidColorsNight(config, kolor(AKCENT.ciemny));
  return withAndroidStyles(config, (c) => {
    c.modResults = AndroidConfig.Styles.assignStylesValue(c.modResults, {
      add: true,
      parent: AndroidConfig.Styles.getAppThemeGroup(),
      name: 'colorAccent',
      value: '@color/akcentMarki',
    });
    return c;
  });
};
module.exports.bezMiniatury = bezMiniatury;
module.exports.AKCENT = AKCENT;
