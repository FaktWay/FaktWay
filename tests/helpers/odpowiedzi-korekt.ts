type Wiersz = Record<string, unknown>;

/**
 * Z-076: w testach o czym innym klient odpowiedział już na pytanie o korektę: żadna szczególna okoliczność nie zaszła,
 * a przyczyna jest ta z korekty. Korekta bez przyczyny odpowiedzi nie dostaje. Odpowiedzi „tak”, „nie wiem” i ich brak
 * sprawdzają `korekta-regula` i `korekta-przyczyna-miesiac`.
 */
export const odpowiedziKorekt = (faktury: readonly Wiersz[]): Wiersz[] =>
  faktury
    .filter((f) => f.correction_cause && (f.invoice_kind === 'correction' || String(f.invoice_type).startsWith('KOR')))
    .map((f) => ({ id: `kor-${String(f.id)}`, tenant_id: f.tenant_id, rodzaj: 'korekta', dotyczy: 'faktura', dotyczy_id: f.id, odpowiedz: { przyczyna: f.correction_cause, okolicznosci: 'nie' } }))
    .sort((a, b) => a.id.localeCompare(b.id));
