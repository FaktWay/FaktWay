/**
 * Kiedy koszt ze zdjęcia jest pytaniem (Z-162): tylko wtedy, gdy program ma do niego uwagę (`assessExpense`).
 * Jedna reguła dla karty `expense.review` (`payload.issues`) i dla kosztu (`uwagi_odczytu` w `ocr_extracted_data`).
 * Klient dostaje pytanie o koszt z uwagą, a biuro „Koszt do opisania”, gdy klient na nie nie odpowiedział.
 */

/**
 * Klucz oceny w `expenses.ocr_extracted_data`. Zapisuje ją zadanie odczytu w tym samym INSERT co koszt, bo karta wygasa
 * po 30 dniach, a przy wyłączonym rodzaju pytań nie powstaje wcale.
 */
export const KLUCZ_UWAG = 'uwagi_odczytu';

/** Bez uwag jest tylko pusta lista. Brak listy, zły zapis i uwaga, której ta wersja nie zna, znaczą: niech obejrzy to człowiek. */
export const bezUwag = (uwagi: unknown): boolean => Array.isArray(uwagi) && uwagi.length === 0;

/** Zapisana ocena kosztu; `undefined`, gdy jej nie ma (koszt sprzed Z-162, ręczny, z KSeF). */
export const uwagiKosztu = (slad: unknown): unknown => (slad as Record<string, unknown> | null | undefined)?.[KLUCZ_UWAG];
