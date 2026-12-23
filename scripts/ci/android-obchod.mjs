#!/usr/bin/env node
// Obchód aplikacji na emulatorze Androida (M12b, lista 7a w
// docs/koordynacja/PLAN-APLIKACJA-MOBILNA.md). Cztery części:
//   przyklad   faktway-telefon.apk: ten sam plik, który idzie na telefon (dane przykładowe),
//   wyglad     ten sam plik: wszystkie ekrany w ciemnym motywie i z największym tekstem,
//   serwer     faktway-emulator.apk: logowanie, kod 2FA, blokada i szkic faktury na lokalnym serwerze,
//   starszy    ten sam plik na Androidzie 12 i 9: logowanie, aparat, galeria (punkt 13).
// Każdy krok sprawdza to, co da się sprawdzić w drzewie dostępności, i zostawia
// zrzuty do oceny okiem (kolory, odstępy, fala). „Przeszło” znaczy tylko, że
// krok doszedł do końca; ocenę listy 7a zapisuje się w docs/mobile/.
//
//   APK_DIR=apk OBCHOD_DIR=obchod node scripts/ci/android-obchod.mjs przyklad|wyglad|serwer|starszy
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { kodTotp } from './android-dane.mjs';
import {
  adb, animacje, czekajNa, dotknij, drzewo, goraKlawiatury, naWierzchu, otworzLink, PAKIET, powloka, przewin, przytrzymaj, spij, uruchom, wpisz, wstecz, znajdz, zrzut,
} from './android-telefon.mjs';

const CZESC = process.argv[2];
const KATALOG = process.env.OBCHOD_DIR ?? 'obchod';
mkdirSync(join(KATALOG, 'drzewa'), { recursive: true });

/** PIN blokady ekranu emulatora: istnieje tylko w tym przebiegu, bez niego system nie zapisze odcisku. */
const PIN = '1234';

const wyniki = [];
let numer = 0;
const foto = (nazwa) => zrzut(KATALOG, `${String(++numer).padStart(3, '0')}-${nazwa.replace(/[^\w-]+/g, '-')}`);
const zapiszDrzewo = (nazwa, wezly = drzewo()) =>
  writeFileSync(join(KATALOG, 'drzewa', `${nazwa.replace(/[^\w-]+/g, '-')}.json`), JSON.stringify(wezly.filter((w) => w.tekst || w.opis || w.klikalny), null, 1));
const wymagaj = (warunek, opis) => {
  if (!warunek) throw new Error(opis);
};

/** Klikalne miejsca bez nazwy dla TalkBack (7a, punkt 16). */
function bezNazwy(wezly) {
  const nazwane = wezly.filter((w) => w.tekst || w.opis);
  return wezly.filter(
    (w) => w.pakiet === PAKIET && w.klikalny && !w.tekst && !w.opis && w.x2 > w.x1 && w.y2 > w.y1 &&
      !nazwane.some((n) => n.x1 >= w.x1 && n.x2 <= w.x2 && n.y1 >= w.y1 && n.y2 <= w.y2),
  );
}

async function krok(punkt, nazwa, praca) {
  const od = Date.now();
  const uwagi = [];
  const wpis = { punkt, nazwa, wynik: 'przeszło', uwagi };
  try {
    await praca((uwaga) => uwagi.push(uwaga));
  } catch (blad) {
    wpis.wynik = 'nie przeszło';
    wpis.blad = String(blad.message).slice(0, 900);
    try {
      wpis.zdjecie = foto(`BLAD-${nazwa}`);
      zapiszDrzewo(`BLAD-${nazwa}`);
    } catch { /* ekranu nie da się odczytać: zostaje sam opis błędu */ }
  }
  wpis.s = Math.round((Date.now() - od) / 1000);
  wyniki.push(wpis);
  console.log(`${wpis.wynik === 'przeszło' ? 'OK ' : 'ZLE'} 7a.${punkt} ${nazwa} (${wpis.s} s)${wpis.blad ? `: ${wpis.blad}` : ''}${uwagi.length ? ` [${uwagi.join('; ')}]` : ''}`);
}

/** Zimny start części przykładowej: ekran blokady, „Odblokuj”, Pulpit. */
async function swiezo() {
  await uruchom();
  await dotknij(/^Odblokuj/);
  await czekajNa('Nowa faktura');
}
/** Ikona po prawej w górnym pasku, gdy nie ma nazwy dostępności (menu Compose w ekranach R1 i R2). */
async function ikonaPaska() {
  for (let i = 0; i < 6; i++) {
    const ikona = drzewo().find((w) => w.klikalny && !w.opis && !w.tekst && w.klasa === 'Button' && w.y1 > 100 && w.y2 < 300 && w.x1 > 540);
    if (ikona) return dotknij(ikona);
    await spij(700);
  }
  throw new Error('w pasku nie ma ikony menu');
}
/** Pisze do pola formularza i sprawdza, że pole naprawdę dostało tekst. */
async function wpiszWPole(etykieta, tekst, { ktore = 0 } = {}) {
  const pole = () => znajdz(etykieta).filter((w) => w.klasa === 'EditText').at(ktore);
  for (let i = 0; i < 4 && !pole()?.aktywny; i++) {
    const cel = pole();
    if (!cel) throw new Error(`nie ma pola „${etykieta}”`);
    await dotknij(cel);
  }
  if (!pole()?.aktywny) throw new Error(`pole „${etykieta}” nie przyjmuje pisania`);
  await wpisz(tekst);
}
const SZCZEGOL = /^(HISTORIA|Wyślij do KSeF|Popraw fakturę)$/;
const zakladka = (nazwa) => dotknij(new RegExp(`^${nazwa}(,.*|\\n.*)?$`), { ktory: -1 });

// ── Część 1: APK na telefon, dane przykładowe ──────────────────────────

const EKRANY = [
  ['pulpit', ''], ['finanse', 'finanse'], ['przeplywy', 'przeplywy'], ['analizy', 'analizy'],
  ['faktury', 'faktury'], ['faktury-cykliczne', 'faktury?widok=cykliczne'], ['faktury-po-terminie', 'faktury?widok=po-terminie'],
  ['szczegol-szkicu', 'faktury/f14'], ['rodzaj-faktury', 'faktury/nowa'], ['formularz-vat', 'faktury/nowa/vat?wprost=1'], ['cykliczna', 'faktury/cykliczna'],
  ['email', 'faktury/email?id=f14'], ['koszty', 'koszty'], ['wydatek', 'koszty/k1'], ['dodaj-wydatek', 'koszty/dodaj'], ['z-ksef', 'koszty/ksef/ksef-k1'],
  ['ksiegowosc', 'ksiegowosc'], ['kpir', 'ksiegowosc/kpir'], ['vat', 'ksiegowosc/vat'], ['przelew', 'ksiegowosc/przelew?id=pit'],
  ['wiecej', 'wiecej'], ['kontrahenci', 'wiecej/kontrahenci'], ['kontrahent', 'wiecej/kontrahenci/k-lipowa'], ['firma', 'wiecej/ustawienia/firma'],
  ['bezpieczenstwo', 'wiecej/ustawienia/bezpieczenstwo'],
];

/** Wszystkie ekrany w jednym wyglądzie (7a, punkty 2 do 4 i 15). */
async function przeglad(wyglad, ekrany = EKRANY) {
  for (const [nazwa, sciezka] of ekrany) {
    await krok(wyglad === 'jasny' ? 4 : 15, `${wyglad}-${nazwa}`, async (uwaga) => {
      await swiezo();
      if (sciezka) await otworzLink(sciezka);
      await spij(700);
      foto(`${wyglad}-${nazwa}`);
      const wezly = drzewo();
      zapiszDrzewo(`${wyglad}-${nazwa}`, wezly);
      wymagaj(wezly.some((w) => w.pakiet === PAKIET), 'aplikacja nie jest na wierzchu');
      const nieme = bezNazwy(wezly);
      if (nieme.length > 0) uwaga(`bez nazwy dla TalkBack: ${nieme.map((w) => `${w.klasa} ${w.x1},${w.y1}-${w.x2},${w.y2}`).join(' ')}`);
    });
  }
}

async function przyklad() {
  adb('install', '-r', join(process.env.APK_DIR, 'faktway-telefon.apk'));
  powloka('cmd uimode night no');
  powloka('settings put system font_scale 1.0');

  await krok(2, 'start-i-blokada', async () => {
    powloka(`am start -n ${PAKIET}/.MainActivity`);
    for (let i = 1; i <= 5; i++) foto(`start-splash-${i}`);
    await czekajNa(/^Odblokuj/);
    foto('start-blokada');
  });
  await krok(8, 'wstecz-przy-blokadzie', async () => {
    await uruchom();
    await czekajNa(/^Odblokuj/);
    await wstecz();
    wymagaj(!naWierzchu(), 'wstecz przy blokadzie nie schował aplikacji');
    await uruchom({ zimno: false });
    await czekajNa(/^Odblokuj/);
  });
  await krok(3, 'zakladki', async () => {
    await swiezo();
    for (const z of ['Faktury', 'Koszty', 'Księgowość', 'Więcej', 'Pulpit']) {
      await zakladka(z);
      foto(`zakladka-${z}`);
    }
  });
  await krok(3, 'zakladki-trzy-przyciski', async () => {
    powloka('cmd overlay enable com.android.internal.systemui.navbar.threebutton');
    await spij(2500);
    await swiezo();
    foto('nawigacja-trzy-przyciski');
    powloka('cmd overlay enable com.android.internal.systemui.navbar.gestural');
    await spij(2500);
  });
  await przeglad('jasny');

  await krok(5, 'menu-filtrow', async () => {
    await swiezo();
    await zakladka('Faktury');
    zapiszDrzewo('faktury-pasek');
    await ikonaPaska();
    foto('menu-filtry');
    zapiszDrzewo('menu-filtry');
    await dotknij(/Status KSeF/);
    foto('menu-status');
    await dotknij('Szkice');
    foto('menu-po-wyborze');
    await ikonaPaska();
    await dotknij(/Status KSeF/);
    foto('menu-ptaszek');
  });
  await krok(5, 'menu-szczegolu', async () => {
    await swiezo();
    await otworzLink('faktury/f14');
    await dotknij('Akcje faktury');
    foto('menu-szczegolu');
    zapiszDrzewo('menu-szczegolu');
  });
  await krok(6, 'wyszukiwarka', async (uwaga) => {
    await swiezo();
    await zakladka('Faktury');
    await dotknij(/Search|Szukaj|Wyszukaj/);
    foto('szukaj-puste');
    await wpisz('Hotel');
    await spij(600);
    foto('szukaj-wynik');
    wymagaj(znajdz(/Hotel Nad Zatok/).length > 0, 'brak wyniku wyszukiwania');
    // X czyści tekst, drugi raz zamyka pole.
    const krzyzyk = () => drzewo().find((w) => w.klikalny && w.klasa === 'ImageView' && w.y2 < 300 && w.x1 > 800);
    for (let i = 0; i < 3 && znajdz('Faktury').filter((w) => w.y2 < 300).length === 0; i++) {
      const x = krzyzyk();
      wymagaj(x, 'nie ma X w polu wyszukiwania');
      await dotknij(x);
    }
    await czekajNa('Nowa faktura');
    foto('szukaj-po-zamknieciu');
    await dotknij(/Search|Szukaj|Wyszukaj/);
    await wstecz();
    if (znajdz('Faktury').filter((w) => w.y2 < 300).length === 0) await wstecz();
    foto('szukaj-wstecz');
    uwaga(znajdz('Wystawione').length > 0 && znajdz('Faktury').some((w) => w.y2 < 300) ? '„wstecz” zamyka wyszukiwanie' : '„wstecz” przy otwartym wyszukiwaniu opuszcza Faktury (AN4)');
  });
  await krok(7, 'przyciski-z-napisem', async () => {
    await swiezo();
    await dotknij('Nowa faktura');
    await czekajNa('Faktura zwykła');
    await dotknij('Anuluj');
    await czekajNa(/^Rodzaj listy faktur$|Wystawione/);
    await otworzLink('faktury/nowa/vat?wprost=1');
    wymagaj(znajdz('Szkic').length > 0, 'brak przycisku „Szkic” w pasku');
    for (const w of [...znajdz('Szkic'), ...znajdz('Anuluj')].filter((x) => x.klikalny)) wymagaj(w.y2 - w.y1 >= 120, `cel dotyku ${w.opis || w.tekst} ma ${w.y2 - w.y1} px (48 dp to 126 px)`);
  });
  await krok(7, 'wyslanie-emailem', async () => {
    await swiezo();
    await otworzLink('faktury/email?id=f14');
    await czekajNa('Wyślij');
    foto('email-pasek');
    await wpiszWPole('Do', 'klient@przyklad.pl');
    await dotknij('Wyślij');
    foto('email-po-wyslaniu');
    wymagaj(znajdz(/^Wysłano do/).length > 0 || znajdz('Wyślij').length === 0, 'e-mail nie wyszedł');
  });
  await krok(8, 'wstecz-w-stosie', async () => {
    await swiezo();
    await zakladka('Faktury');
    await dotknij(/^Hotel Nad Zatoką/);
    await czekajNa(SZCZEGOL);
    await wstecz();
    await czekajNa(/Wystawione/);
    await otworzLink('koszty/dodaj');
    await czekajNa('Wybierz z galerii');
    await wstecz();
    wymagaj(znajdz('Wybierz z galerii').length === 0, 'wstecz nie zamknął arkusza „Dodaj wydatek”');
    foto('po-zamknieciu-arkusza');
  });
  await krok(8, 'wstecz-w-formularzu', async () => {
    await swiezo();
    await otworzLink('faktury/nowa/vat?wprost=1');
    await czekajNa('Szkic');
    await wstecz();
    // Na liście pod spodem „Szkic” to plakietka faktury, więc o formularzu mówi jego tytuł w pasku.
    wymagaj(!znajdz('Nowa faktura').some((w) => w.y2 < 300), 'formularz bez zmian nie zamknął się od razu');
    await otworzLink('faktury/nowa/vat?wprost=1');
    await czekajNa('Szkic');
    await wpiszWPole('Nazwa', 'Test');
    foto('formularz-pisanie');
    await wstecz(); // chowa klawiaturę
    if (znajdz(/Odrzucić zmiany/).length === 0) await wstecz();
    await czekajNa(/Odrzucić zmiany/);
    foto('odrzucic-zmiany');
    await dotknij(/Wróć do faktury/i);
    wymagaj(znajdz('Szkic').length > 0, '„Wróć do faktury” zamknęło formularz');
  });
  await krok(8, 'wstecz-na-korzeniu', async (uwaga) => {
    await swiezo();
    await zakladka('Koszty');
    await wstecz();
    if (naWierzchu()) {
      uwaga('z Kosztów wstecz wraca najpierw do Pulpitu');
      foto('wstecz-z-kosztow');
      await wstecz();
    }
    wymagaj(!naWierzchu(), 'wstecz na korzeniu nie wychodzi z aplikacji');
  });
  await krok(8, 'gest-przewidywanego-powrotu', async () => {
    await swiezo();
    await zakladka('Faktury');
    await dotknij(/^Hotel Nad Zatoką/);
    await czekajNa(SZCZEGOL);
    powloka('input motionevent DOWN 2 1200');
    for (const x of [60, 160, 280, 420]) powloka(`input motionevent MOVE ${x} 1200`);
    await spij(500);
    foto('gest-powrotu');
    powloka('input motionevent UP 420 1200');
    await spij(900);
    await czekajNa(/Wystawione/);
    foto('po-gescie-powrotu');
  });
  await krok(9, 'fala', async () => {
    await swiezo();
    const fala = async (wzor, nazwa) => przytrzymaj(await czekajNa(wzor), () => foto(`fala-${nazwa}`));
    await fala('Nowa faktura', 'przycisk-glowny');
    await fala(/^Telekom Wschód/, 'wiersz');
    await zakladka('Faktury');
    await fala(/^Cykliczne/, 'pigulka');
    await fala(/^Wystawione/, 'pigulka-wybrana');
    await fala(/^Hotel Nad Zatoką/, 'wiersz-faktury');
    await otworzLink('faktury/f14');
    await fala(/^Edytuj/, 'przycisk-drugorzedny');
    await otworzLink('faktury/nowa/vat?wprost=1');
    await fala(/^Kontrahent:/, 'pole-wyboru');
  });
  await krok(10, 'pola-formularza', async (uwaga) => {
    await swiezo();
    await otworzLink('faktury/nowa/vat?wprost=1');
    await czekajNa('Szkic');
    await dotknij(/^Kontrahent:/);
    foto('menu-kontrahent');
    zapiszDrzewo('menu-kontrahent');
    await dotknij(/Pracownia Lipowa/);
    foto('kontrahent-wybrany');
    for (let i = 0; i < 12 && znajdz('SZCZEGÓŁY').length === 0; i++) await przewin(500);
    for (let i = 0; i < 6 && !znajdz(/^Data wystawienia, /).some((w) => w.y2 < 1850); i++) await przewin(300);
    await dotknij(/^Data wystawienia, /);
    for (let i = 0; i < 6 && !znajdz(/^Data wystawienia:/).some((w) => w.y2 < 1850); i++) await przewin(300);
    await dotknij(/^Data wystawienia:/);
    foto('kalendarz');
    await wstecz();
    for (let i = 0; i < 8 && znajdz(/Podzielona płatność/).length === 0; i++) await przewin(500);
    await dotknij(znajdz(/Podzielona płatność/).find((w) => w.klasa === 'Switch') ?? /Podzielona płatność/);
    foto('przelacznik');
    const uwagi = () => znajdz('Uwagi').find((w) => w.klasa === 'EditText');
    for (let i = 0; i < 8 && !(uwagi()?.y2 < 1850); i++) await przewin(500);
    await wpiszWPole('Uwagi', 'Dziekujemy');
    await spij(900);
    foto('klawiatura-uwagi');
    const [pole, gora] = [drzewo().find((w) => w.aktywny && w.klasa === 'EditText'), goraKlawiatury()];
    uwaga(`pole ${pole?.y1}-${pole?.y2}, klawiatura od ${gora}`);
    wymagaj(pole && gora, 'pole „Uwagi” nie jest aktywne albo nie ma klawiatury');
    wymagaj(pole.y2 <= gora, 'klawiatura zasłania pole „Uwagi”');
  });
  await krok(11, 'gest-zaplacona', async (uwaga) => {
    await swiezo();
    await zakladka('Faktury');
    const wiersz = await czekajNa(/^Kowalczyk Studio, /);
    const przesun = async (nazwa) => {
      powloka(`input motionevent DOWN 900 ${wiersz.y}`);
      for (const x of [860, 800, 720, 620, 500, 360, 220]) powloka(`input motionevent MOVE ${x} ${wiersz.y}`);
      foto(`przesuniecie-wiersza${nazwa}`);
      powloka(`input motionevent UP 220 ${wiersz.y}`);
    };
    await przesun('');
    const cofnij = await czekajNa('Cofnij', { ms: 4500 }).catch(() => null);
    uwaga(cofnij ? 'pasek „Cofnij” jest bez animacji' : 'bez animacji systemu nie ma paska „Cofnij”');
    // Jak na zwykłym telefonie: z animacjami. Drzewa ekranu wtedy nie ma, więc dowodem są zrzuty.
    animacje(true);
    try {
      await uruchom();
      await dotknij(/^Odblokuj/);
      await czekajNa('Nowa faktura');
      const { x, y } = znajdz(/^Faktury$/).at(-1);
      powloka(`input tap ${x} ${y}`);
      await spij(2000);
      await przesun('-z-animacja');
      for (let i = 1; i <= 4; i++) {
        await spij(300);
        foto(`pasek-cofnij-${i}`);
      }
    } finally {
      animacje(false);
    }
  });
  await krok(11, 'odswiezanie-i-przytrzymanie', async (uwaga) => {
    await swiezo();
    await zakladka('Faktury');
    powloka('input motionevent DOWN 540 700');
    for (const y of [850, 1000, 1200, 1400]) powloka(`input motionevent MOVE 540 ${y}`);
    foto('pociagniecie');
    powloka('input motionevent UP 540 1400');
    await spij(1500);
    const w = await czekajNa(/^Hotel Nad Zatoką/);
    powloka(`input swipe ${w.x} ${w.y} ${w.x} ${w.y} 1200`);
    await spij(900);
    foto('po-przytrzymaniu');
    uwaga(znajdz(SZCZEGOL).length > 0 ? 'przytrzymanie otwiera fakturę, bez menu' : 'przytrzymanie nic nie otwiera');
  });
  await krok(12, 'wylogowanie-i-logowanie', async () => {
    await swiezo();
    await zakladka('Więcej');
    for (let i = 0; i < 8 && znajdz('Wyloguj się').length === 0; i++) await przewin();
    await dotknij('Wyloguj się');
    foto('pytanie-o-wylogowanie');
    if (znajdz('Zaloguj przez Google').length === 0) await dotknij(/^Wyloguj( się)?$/i, { ktory: -1 });
    await czekajNa('Zaloguj przez Google');
    foto('logowanie');
    zapiszDrzewo('logowanie');
    await dotknij(znajdz('Hasło').find((w) => w.klasa === 'EditText'));
    await wpisz('krotkie');
    foto('logowanie-klawiatura');
    powloka('input keyevent KEYCODE_ENTER');
    await spij(1500);
    foto('logowanie-blad');
    await dotknij(znajdz('Hasło').find((w) => w.klasa === 'EditText'));
    await wpisz('dluzszehaslo');
    powloka('input keyevent KEYCODE_ENTER');
    await czekajNa('Zweryfikuj');
    foto('kod');
    await wpisz('000000');
    await spij(1500);
    foto('kod-zly');
    await wpisz('123456');
    await spij(2000);
    foto('po-kodzie');
    await dotknij('Nie teraz');
    await czekajNa('Nowa faktura');
  });
  await krok(17, 'a-miniatura-w-ostatnich', async (uwaga) => {
    // Wprost z aplikacji system pokazuje jej żywy obraz; miniaturę robi dopiero po wyjściu z niej.
    await swiezo();
    await zakladka('Faktury');
    powloka('input keyevent KEYCODE_APP_SWITCH');
    await spij(1500);
    foto('ostatnie-wprost-z-aplikacji');
    powloka('input keyevent KEYCODE_HOME');
    await spij(1500);
    powloka('input keyevent KEYCODE_APP_SWITCH');
    await spij(1500);
    foto('ostatnie-po-wyjsciu');
    uwaga('zrzuty do oceny: czy miniatura pokazuje kwoty');
    powloka('input keyevent KEYCODE_HOME');
  });
  await krok(17, 'b-blokada-nad-arkuszem', async () => {
    await swiezo();
    await otworzLink('koszty/dodaj');
    await czekajNa('Wybierz z galerii');
    foto('arkusz-przed-tlem');
    powloka('input keyevent KEYCODE_HOME');
    przesunZegar(5);
    await uruchom({ zimno: false });
    await spij(1000);
    foto('arkusz-po-powrocie');
    zapiszDrzewo('arkusz-po-powrocie');
    wymagaj(znajdz(/^Odblokuj/).length > 0, 'po 5 minutach w tle nie ma blokady');
    wymagaj(znajdz('Wybierz z galerii').length === 0, 'arkusz jest dostępny nad blokadą');
  });
  await krok(13, 'galeria', async () => {
    await swiezo();
    await otworzLink('koszty/dodaj');
    await dotknij('Wybierz z galerii');
    await spij(2500);
    foto('wybor-zdjecia');
    zapiszDrzewo('wybor-zdjecia');
    wymagaj(!naWierzchu() || znajdz(/Photos|Zdjęcia|Recent/).length > 0, 'nie otworzył się systemowy wybór zdjęć');
    await wstecz();
  });
  await krok(14, 'udostepnianie', async () => {
    await swiezo();
    await otworzLink('ksiegowosc/przelew?id=pit');
    await dotknij(/^Udostępnij/);
    await spij(1500);
    foto('udostepnij-przelew');
    await wstecz();
  });

}

/** Te same ekrany w ciemnym motywie i przy największym tekście (7a, punkty 2 i 15). */
async function wyglad() {
  adb('install', '-r', join(process.env.APK_DIR, 'faktway-telefon.apk'));
  powloka('cmd uimode night yes');
  await spij(1000);
  await krok(2, 'ciemny-start', async () => {
    powloka(`am force-stop ${PAKIET}`);
    powloka(`am start -n ${PAKIET}/.MainActivity`);
    for (let i = 1; i <= 5; i++) foto(`ciemny-splash-${i}`);
    await czekajNa(/^Odblokuj/);
    foto('ciemny-blokada');
  });
  await przeglad('ciemny');
  powloka('cmd uimode night no');
  powloka('settings put system font_scale 2.0');
  await spij(1500);
  await przeglad('duzy-tekst');
  powloka('settings put system font_scale 1.0');
  await spij(1500);
}

/** Zegar emulatora do przodu o tyle minut (obraz google_apis pozwala na root). */
function przesunZegar(minuty) {
  // `adb root` uruchamia adbd od nowa i bywa, że zrywa przy tym własne połączenie: druga próba wystarcza.
  for (let i = 0; i < 3; i++) {
    try {
      adb('root');
      break;
    } catch (blad) {
      if (i === 2) throw blad;
      execFileSync('sleep', ['3']);
    }
  }
  execFileSync('sleep', ['2']);
  adb('wait-for-device');
  powloka('settings put global auto_time 0');
  powloka(`date @$(( $(date +%s) + ${minuty * 60} ))`);
  adb('reverse', 'tcp:3100', 'tcp:3100');
  adb('reverse', 'tcp:54321', 'tcp:54321');
}

/** Przewija formularz do pola i wpisuje tekst (ASCII). */
async function wypelnij(etykieta, tekst, { ktore = 0, zPozycji = false } = {}) {
  const pola = () => znajdz(etykieta).filter((w) => w.klasa === 'EditText');
  if (zPozycji) for (let i = 0; i < 10 && znajdz('Cena netto').length === 0; i++) await przewin(500);
  // Pole pod przypiętym przyciskiem na dole jest w drzewie, ale dotknięcie trafiłoby w przycisk.
  for (let i = 0; i < 12 && !(pola().at(ktore)?.y2 < 1850); i++) await przewin(400);
  await wpiszWPole(etykieta, tekst, { ktore });
  if (goraKlawiatury() !== null) await wstecz();
}

/** Zapisuje odcisk palca nr 1 w emulatorze (ustawienia systemu po angielsku); wymaga PIN-u. */
async function zapiszOdcisk() {
  powloka(`locksettings set-pin ${PIN}`);
  powloka('am start -a android.settings.FINGERPRINT_ENROLL');
  await spij(2500);
  for (let i = 0; i < 40; i++) {
    if (/"count":[1-9]/.test(powloka('dumpsys fingerprint'))) break;
    const wezly = drzewo();
    const pin = wezly.find((w) => w.klasa === 'EditText' && w.haslo);
    const dalej = znajdz(/^(MORE|More|I AGREE|I agree|AGREE|Agree|START|Start|NEXT|Next|CONTINUE|Continue)$/, wezly).at(-1);
    if (pin) {
      await wpisz(PIN);
      powloka('input keyevent KEYCODE_ENTER');
      await spij(1500);
    } else if (dalej) await dotknij(dalej);
    else {
      adb('emu', 'finger', 'touch', '1');
      await spij(300);
      adb('emu', 'finger', 'remove');
      await spij(700);
    }
  }
  foto('zapis-odcisku');
  zapiszDrzewo('zapis-odcisku');
  wymagaj(/"count":[1-9]/.test(powloka('dumpsys fingerprint')), 'emulator nie zapisał odcisku palca');
  powloka('input keyevent KEYCODE_HOME');
}

async function palec(numer) {
  adb('emu', 'finger', 'touch', String(numer));
  await spij(400);
  adb('emu', 'finger', 'remove');
  await spij(1200);
}

// ── Część 2: APK dla emulatora, lokalny serwer testowy ─────────────────

async function zalogujSerwer({ email, haslo }) {
  const poleEmail = await czekajNa('E-mail');
  await dotknij(znajdz('E-mail').find((w) => w.klasa === 'EditText') ?? poleEmail);
  // Zaznacza e-mail z poprzedniego logowania. Puste pole pokazuje podpowiedź, a Android 12
  // i starszy nie zna `keycombination` (wpisałby samo „a”).
  if (znajdz(/@/).some((w) => w.klasa === 'EditText' && w.tekst !== 'ty@firma.pl')) powloka('input keycombination 113 29');
  await wpisz(email);
  await dotknij(znajdz('Hasło').find((w) => w.klasa === 'EditText'));
  await wpisz(haslo);
  powloka('input keyevent KEYCODE_ENTER');
}

const ODMOWA = /^(Don.t allow|Deny)$/i;
const ZGODA = /^(While using the app|Allow)$/i;

/** Zdjęcie wydatku (7a, punkt 13): pytanie o aparat, odmowa z wyjściem, zgoda i systemowy aparat. */
async function aparat() {
  await krok(13, 'serwer-aparat', async (uwaga) => {
    await uruchom();
    await otworzLink('koszty/dodaj');
    await dotknij('Zrób zdjęcie');
    await spij(1500);
    foto('pytanie-o-aparat');
    zapiszDrzewo('pytanie-o-aparat');
    await dotknij(ODMOWA);
    if (znajdz(ODMOWA).length > 0) await dotknij(ODMOWA);
    await czekajNa(/nie ma dostępu do aparatu/);
    foto('aparat-odmowa');
    await dotknij('Zrób zdjęcie jeszcze raz');
    await dotknij('Zrób zdjęcie');
    let pytan = 0;
    for (let i = 0; i < 6 && naWierzchu() === false && znajdz(ZGODA).length === 0; i++) await spij(500);
    while (pytan < 3 && znajdz(ZGODA).length > 0) {
      if (pytan > 0) foto(`pytanie-o-zgode-${pytan + 1}`);
      await dotknij(ZGODA);
      pytan++;
    }
    uwaga(`pytań o zgodę: ${pytan}`);
    await spij(4000);
    foto('aparat');
    zapiszDrzewo('aparat');
    const wierzch = powloka('dumpsys activity activities | grep -E "topResumedActivity|mResumedActivity" | head -1');
    uwaga(wierzch.replace(/.*u0 /, '').slice(0, 80));
    wymagaj(/camera/i.test(wierzch), 'nie otworzył się aparat systemowy');
  });
}

/** Punkt 13 na starszym Androidzie: logowanie, aparat i wybór zdjęcia bez uprawnienia do plików. */
async function starszy() {
  const konta = JSON.parse(readFileSync(join(process.env.RUNNER_TEMP ?? '/tmp', 'android-konto.json'), 'utf8'));
  adb('install', join(process.env.APK_DIR, 'faktway-emulator.apk'));
  await krok(12, 'starszy-logowanie', async (uwaga) => {
    uwaga(`Android ${powloka('getprop ro.build.version.release')}`);
    await uruchom();
    await zalogujSerwer(konta.zwykle);
    await spij(3000);
    if (znajdz('Nie teraz').length > 0) await dotknij('Nie teraz');
    await czekajNa('Nowa faktura', { ms: 25_000 });
    foto('starszy-pulpit');
  });
  await aparat();
  await krok(13, 'starszy-galeria', async () => {
    await uruchom();
    await otworzLink('koszty/dodaj');
    await dotknij('Wybierz z galerii');
    await spij(3000);
    foto('starszy-galeria');
    zapiszDrzewo('starszy-galeria');
    wymagaj(znajdz(/Allow|Zezw/).length === 0, 'wybór z galerii pyta o dostęp do plików');
    wymagaj(!naWierzchu() || znajdz('Wybierz z galerii').length === 0, 'nie otworzył się systemowy wybór zdjęć');
  });
}

async function serwer() {
  const konta = JSON.parse(readFileSync(join(process.env.RUNNER_TEMP ?? '/tmp', 'android-konto.json'), 'utf8'));
  try {
    adb('uninstall', PAKIET);
  } catch { /* pierwsza instalacja */ }
  adb('install', join(process.env.APK_DIR, 'faktway-emulator.apk'));

  await krok(12, 'serwer-zle-haslo', async () => {
    await uruchom();
    await zalogujSerwer({ ...konta.zwykle, haslo: 'zlehaslo123' });
    await czekajNa(/Nieprawidłowy e-mail lub hasło/);
    foto('serwer-zle-haslo');
  });
  await krok(12, 'serwer-logowanie', async () => {
    await uruchom();
    await zalogujSerwer(konta.zwykle);
    await spij(3000);
    foto('serwer-po-logowaniu');
    if (znajdz('Nie teraz').length > 0) await dotknij('Nie teraz');
    await czekajNa('Nowa faktura', { ms: 25_000 });
    foto('serwer-pulpit');
    zapiszDrzewo('serwer-pulpit');
  });
  for (const z of ['Faktury', 'Koszty', 'Księgowość', 'Więcej']) {
    await krok(3, `serwer-zakladka-${z}`, async () => {
      await uruchom();
      await zakladka(z);
      await spij(2500);
      foto(`serwer-${z}`);
      zapiszDrzewo(`serwer-${z}`);
      wymagaj(drzewo().some((w) => w.pakiet === PAKIET), 'aplikacja nie jest na wierzchu');
      wymagaj(znajdz(/Coś poszło nie tak|Nie udało się/).length === 0, 'ekran pokazuje błąd');
    });
  }
  await krok(10, 'serwer-formularz-faktury', async () => {
    await uruchom();
    await otworzLink('faktury/nowa/vat?wprost=1');
    await spij(2500);
    foto('serwer-formularz');
    zapiszDrzewo('serwer-formularz');
  });
  await aparat();
  await krok(10, 'serwer-szkic-faktury', async () => {
    await uruchom();
    await otworzLink('faktury/nowa/vat?wprost=1');
    await czekajNa('Szkic', { ms: 25_000 });
    // NIP z poprawną sumą kontrolną (fikcyjny, `TEST_NIP_BUYER` z e2e/helpers/test-data.ts): inny serwer odrzuca.
    await wypelnij('NIP nabywcy', '9876543210');
    await wypelnij('Nazwa', 'Klient Obchodu');
    await wypelnij('Adres', 'Testowa 5');
    await wypelnij('Miejscowość', '00-001 Warszawa');
    foto('szkic-nabywca');
    await wypelnij('Nazwa', 'Projekt graficzny', { ktore: -1, zPozycji: true });
    await wypelnij('Cena netto', '1000');
    foto('szkic-pozycja');
    for (let i = 0; i < 10 && !znajdz(/^Metoda płatności: /).some((w) => w.y2 < 1850); i++) await przewin(400);
    await dotknij(/^Metoda płatności: /);
    await dotknij('Gotówka');
    for (let i = 0; i < 4 && znajdz('SZCZEGÓŁY').length === 0; i++) powloka('input swipe 540 700 540 1300 400');
    if (znajdz(/^Numer(, .*)?$/).some((w) => w.klikalny)) await dotknij(znajdz(/^Numer(, .*)?$/).find((w) => w.klikalny));
    await wypelnij('Numer faktury', 'FV/1/12/2026');
    await dotknij('Szkic');
    await spij(4000);
    foto('szkic-po-zapisie');
    if (znajdz('Nowa faktura').some((w) => w.y2 < 300)) {
      for (let i = 0; i < 8 && znajdz(/Do poprawy wyżej|Nie zapisaliśmy/).length === 0; i++) await przewin(700);
      foto('szkic-odmowa');
      throw new Error(`szkic nie zapisany: ${drzewo().map((w) => w.tekst).filter(Boolean).slice(-22).join(' | ')}`);
    }
    await uruchom();
    await zakladka('Faktury');
    await czekajNa(/Klient Obchodu/, { ms: 20_000 });
    foto('szkic-na-liscie');
  });
  await krok(12, 'serwer-wylogowanie', async () => {
    await uruchom();
    await zakladka('Więcej');
    for (let i = 0; i < 8 && znajdz('Wyloguj się').length === 0; i++) await przewin();
    await dotknij('Wyloguj się');
    if (znajdz('Zaloguj przez Google').length === 0) await dotknij(/^Wyloguj( się)?$/i, { ktory: -1 });
    await czekajNa('Zaloguj przez Google');
  });
  await krok(12, 'serwer-kod-2fa', async () => {
    await uruchom();
    await zalogujSerwer(konta.z2fa);
    await czekajNa('Zweryfikuj', { ms: 25_000 });
    foto('serwer-kod');
    await wpisz(kodTotp(konta.z2fa.sekret));
    await spij(3000);
    if (znajdz('Nie teraz').length > 0) await dotknij('Nie teraz');
    await czekajNa('Nowa faktura', { ms: 25_000 });
    foto('serwer-po-kodzie');
  });
  await krok(12, 'serwer-odcisk-palca', async () => {
    await zapiszOdcisk();
    powloka(`pm clear ${PAKIET}`);
    await uruchom();
    await zalogujSerwer(konta.zwykle);
    await czekajNa(/Odblokowuj FaktWay odciskiem palca/, { ms: 25_000 });
    foto('propozycja-odcisku');
    await dotknij(/^Włącz /);
    foto('okno-biometrii');
    zapiszDrzewo('okno-biometrii');
    await palec(1);
    await czekajNa('Nowa faktura', { ms: 25_000 });
  });
  await krok(12, 'serwer-blokada', async () => {
    await uruchom();
    await spij(1500);
    foto('blokada-pytanie-systemu');
    await palec(2);
    foto('blokada-zly-palec');
    await wstecz();
    await czekajNa(/^Odblokuj/);
    foto('blokada-po-anulowaniu');
    await dotknij(/^Odblokuj/);
    await palec(1);
    await czekajNa('Nowa faktura', { ms: 20_000 });
  });
  await krok(17, 'serwer-arkusz-pod-blokada', async () => {
    await otworzLink('koszty/dodaj');
    await czekajNa('Wybierz z galerii');
    powloka('input keyevent KEYCODE_HOME');
    przesunZegar(5);
    await uruchom({ zimno: false });
    await spij(1500);
    foto('arkusz-po-powrocie-serwer');
    await wstecz(); // zamyka pytanie systemu o odcisk
    zapiszDrzewo('arkusz-po-powrocie-serwer');
    foto('arkusz-po-anulowaniu-odcisku');
    // Bez tego krok przeszedłby też bez blokady: „wstecz” zamknąłby wtedy sam arkusz.
    wymagaj(znajdz(/^Odblokuj/).length > 0, 'po 5 minutach w tle nie ma blokady');
    wymagaj(znajdz('Wybierz z galerii').length === 0, 'arkusz jest dostępny nad blokadą');
  });
}

const CZESCI = { przyklad, wyglad, serwer, starszy };
if (!Object.hasOwn(CZESCI, CZESC ?? '')) {
  console.error(`Użycie: android-obchod.mjs ${Object.keys(CZESCI).join('|')}`);
  process.exit(2);
}
try {
  adb('logcat', '-c');
  await CZESCI[CZESC]();
} finally {
  writeFileSync(join(KATALOG, 'logcat.txt'), adb('logcat', '-d', '-v', 'time', '*:W'));
  writeFileSync(join(KATALOG, 'wynik.json'), JSON.stringify(wyniki, null, 2));
  const zle = wyniki.filter((w) => w.wynik !== 'przeszło');
  const tekst = [
    `Obchód na emulatorze: ${wyniki.length - zle.length} z ${wyniki.length} kroków przeszło.`,
    ...zle.map((w) => `- 7a.${w.punkt} ${w.nazwa}: ${w.blad} (${w.zdjecie ?? 'bez zrzutu'})`),
  ].join('\n');
  console.log(tekst);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${tekst}\n`);
  if (zle.length > 0) process.exitCode = 1;
}
