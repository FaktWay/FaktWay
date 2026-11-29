/**
 * Kwota wpisana w formularzu (złote z przecinkiem albo kropką) na grosze, bez
 * liczb zmiennoprzecinkowych (I-1). Nie rozpoznaje to puste pole, minus,
 * trzecie miejsce po przecinku ani śmieci: wynik `null` to „popraw kwotę”,
 * nie zero.
 */
export function zlotyNaGrosze(tekst: string): number | null {
  const t = tekst.replace(/[\s ]/g, '');
  const m = /^(\d{1,12})(?:[.,](\d{1,2}))?$/.exec(t);
  if (!m) return null;
  const grosze = m[2] === undefined ? 0 : Number(m[2].padEnd(2, '0'));
  const wynik = Number(m[1]) * 100 + grosze;
  return Number.isSafeInteger(wynik) ? wynik : null;
}

/** Grosze na tekst do pola formularza („1234,56”), na liczbach całkowitych. */
export function groszeNaZloty(grosze: number): string {
  return `${Math.floor(grosze / 100)},${String(grosze % 100).padStart(2, '0')}`;
}
