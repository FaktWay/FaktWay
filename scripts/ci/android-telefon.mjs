// Sterowanie emulatorem przez `adb` (M12b): drzewo dostępności, dotknięcia,
// zrzuty. Używa go scripts/ci/android-obchod.mjs. Bez zewnętrznych paczek.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const PAKIET = 'pl.faktway.app';
export const spij = (ms) => new Promise((r) => setTimeout(r, ms));

export function adb(...argumenty) {
  return execFileSync('adb', argumenty, { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
}
export const powloka = (polecenie) => adb('shell', polecenie).toString().trim();

const ENCJE = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const odkoduj = (t) => t.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (cale, dz, szes, nazwa) => {
  if (dz) return String.fromCodePoint(Number(dz));
  if (szes) return String.fromCodePoint(Number.parseInt(szes, 16));
  return ENCJE[nazwa] ?? cale;
});

/** Węzły z XML `uiautomator dump`: napisy, opis dostępności, klasa, stany i prostokąt. */
export function wezlyZXml(xml) {
  return [...xml.matchAll(/<node\b([^>]*?)\/?>/g)].map(([, atrybuty]) => {
    const a = Object.fromEntries([...atrybuty.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, w]) => [k, odkoduj(w)]));
    const [x1, y1, x2, y2] = (a.bounds?.match(/-?\d+/g) ?? [0, 0, 0, 0]).map(Number);
    return {
      tekst: a.text ?? '',
      opis: a['content-desc'] ?? '',
      klasa: (a.class ?? '').split('.').at(-1),
      pakiet: a.package ?? '',
      klikalny: a.clickable === 'true',
      zaznaczony: a.selected === 'true' || a.checked === 'true',
      aktywny: a.focused === 'true',
      haslo: a.password === 'true',
      x1, y1, x2, y2,
      x: Math.round((x1 + x2) / 2),
      y: Math.round((y1 + y2) / 2),
    };
  });
}

export function drzewo() {
  let ostatni = '';
  for (let i = 0; i < 4; i++) {
    try {
      const xml = adb('exec-out', 'uiautomator dump --compressed /dev/tty').toString();
      if (xml.includes('<node')) return wezlyZXml(xml);
      ostatni = xml.slice(0, 200);
    } catch (blad) {
      ostatni = blad.message.split('\n')[0];
    }
    execFileSync('sleep', ['1']);
  }
  throw new Error(`uiautomator nie oddał drzewa: ${ostatni}`);
}

const pasuje = (wezel, wzor) => [wezel.tekst, wezel.opis].some((t) => (wzor instanceof RegExp ? wzor.test(t) : t === wzor));

/** Widoczne węzły z napisem albo opisem (dokładnie albo wyrażenie). */
export const znajdz = (wzor, wezly = drzewo()) => wezly.filter((w) => pasuje(w, wzor) && w.x2 > w.x1 && w.y2 > w.y1);

export async function czekajNa(wzor, { ms = 15_000 } = {}) {
  const koniec = Date.now() + ms;
  let wezly = [];
  do {
    wezly = drzewo();
    const trafienia = znajdz(wzor, wezly);
    if (trafienia.length > 0) return trafienia[0];
    await spij(500);
  } while (Date.now() < koniec);
  const widac = wezly.map((w) => w.tekst || w.opis).filter(Boolean).slice(0, 25).join(' | ');
  throw new Error(`nie ma na ekranie: ${wzor}; widać: ${widac}`);
}

export async function dotknij(cel, { ktory = 0, ms } = {}) {
  let wezel = cel;
  if (typeof cel === 'string' || cel instanceof RegExp) {
    await czekajNa(cel, { ms });
    const trafienia = znajdz(cel);
    wezel = trafienia.at(ktory) ?? trafienia[0];
  }
  powloka(`input tap ${wezel.x} ${wezel.y}`);
  await spij(900);
  return wezel;
}

/** Pisze do aktywnego pola; tylko ASCII, bo `input text` nie zna polskich liter. */
export async function wpisz(tekst) {
  if (!/^[\x20-\x7e]*$/.test(tekst)) throw new Error('input text przyjmuje tylko ASCII');
  powloka(`input text '${tekst.replace(/'/g, `'\\''`).replace(/ /g, '%s')}'`);
  await spij(400);
}

export async function wstecz() {
  powloka('input keyevent KEYCODE_BACK');
  await spij(900);
}

export async function przewin(ile = 900) {
  powloka(`input swipe 540 1700 540 ${Math.max(300, 1700 - ile)} 400`);
  await spij(700);
}

export function zrzut(katalog, nazwa) {
  const plik = `${nazwa}.png`;
  writeFileSync(join(katalog, plik), adb('exec-out', 'screencap', '-p'));
  return plik;
}

export const naWierzchu = () => /mResumedActivity|topResumedActivity/.test(powloka('dumpsys activity activities | grep -E "topResumedActivity|mResumedActivity"')) && powloka('dumpsys activity activities | grep -E "topResumedActivity" | head -1').includes(PAKIET);

export async function uruchom({ zimno = true } = {}) {
  if (zimno) powloka(`am force-stop ${PAKIET}`);
  powloka(`am start -W -n ${PAKIET}/.MainActivity`);
  await spij(1500);
}

export async function otworzLink(sciezka) {
  powloka(`am start -W -a android.intent.action.VIEW -d 'faktway://${sciezka}' ${PAKIET}`);
  await spij(1500);
}

/** Przytrzymanie palca: zdjęcie w trakcie (fala, przeciąganie), potem anulowanie bez dotknięcia. */
export async function przytrzymaj(wezel, wTrakcie, { ms = 220 } = {}) {
  powloka(`input motionevent DOWN ${wezel.x} ${wezel.y}`);
  await spij(ms);
  try {
    await wTrakcie();
  } finally {
    powloka(`input motionevent CANCEL ${wezel.x} ${wezel.y}`);
    await spij(400);
  }
}

/** Górna krawędź klawiatury w pikselach albo null, gdy jej nie widać. */
export function goraKlawiatury() {
  const opis = powloka('dumpsys window InputMethod');
  if (!/isVisible=true|mHasSurface=true/.test(opis) || !/mInputShown=true/.test(powloka('dumpsys input_method'))) return null;
  const obszar = /touchable region=SkRegion\(\((\d+),(\d+),(\d+),(\d+)\)/.exec(opis) ?? /mGivenContentInsets=\[\d+,(\d+)\]/.exec(opis);
  return obszar ? Number(obszar.length > 3 ? obszar[2] : obszar[1]) : null;
}

/** Animacje systemu i aplikacji (Reanimated czyta je przy starcie, więc potem trzeba uruchomić aplikację od nowa). */
export function animacje(wlacz) {
  for (const nazwa of ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale']) powloka(`settings put global ${nazwa} ${wlacz ? 1 : 0}`);
}
