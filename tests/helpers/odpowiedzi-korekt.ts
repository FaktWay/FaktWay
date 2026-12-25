type Wiersz = Record<string, unknown>;

/**
 * Z-076: korekta sprzedaży bez odpowiedzi klienta daje brak. W testach o czym innym klient odpowiedział już, że żadna
 * szczególna okoliczność nie zaszła, a przyczyna jest ta z korekty.
 */
export const odpowiedziKorekt = (faktury: readonly Wiersz[]): Wiersz[] =>
  faktury
    .filter((f) => f.invoice_kind === 'correction' || String(f.invoice_type).startsWith('KOR'))
    .map((f) => ({ id: `kor-${String(f.id)}`, tenant_id: f.tenant_id, rodzaj: 'korekta', dotyczy: 'faktura', dotyczy_id: f.id, odpowiedz: { przyczyna: f.correction_cause ?? 'nowa_okolicznosc', okolicznosci: 'nie' } }))
    .sort((a, b) => a.id.localeCompare(b.id));
