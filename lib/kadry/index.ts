/**
 * Kadry i płace (plan docs/koordynacja/PLAN-KADRY-I-PLACE.md), krok K0.
 *
 * Na tym etapie jest tylko rejestr przepisów (`filtr/przepisy/kadry.json`),
 * mapa ryzyka (obszar `kadry.modul`, R1) i pusty arkusz złotych przypadków
 * (`docs/ksiegowosc/ZLOTE-PRZYPADKI-KADRY.md`). Silniki, tabele i ekrany
 * powstają w K1 i dalej, za wyłącznikiem `kadry` (domyślnie wyłączony,
 * fail-closed).
 *
 * Inwariant I-4: w tym katalogu nie ma żadnej stawki, kwoty ani progu.
 * Parametry roku (płaca minimalna, stopy składek, koszty, progi) pochodzą
 * wyłącznie z rejestru parametrów ze źródłem i podpisem księgowej.
 */

/** Stan budowy modułu; zmienia się z każdym krokiem planu. */
export const KADRY_ETAP_BUDOWY = 'k0-rejestr-i-mapa' as const;

/** Moduł nie liczy niczego, dopóki nie ma wyłącznika (K1) i bramy z sekcji 7 planu. */
export const KADRY_LICZY_KWOTY = false as const;
