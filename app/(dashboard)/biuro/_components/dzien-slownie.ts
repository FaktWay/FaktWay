/** Dzień chwili z bazy w Polsce, np. „10 listopada 2026”. */
export function dzienSlownie(chwila: string): string {
  return new Intl.DateTimeFormat('pl-PL', {
    timeZone: 'Europe/Warsaw', day: 'numeric', month: 'long', year: 'numeric',
  }).format(new Date(chwila));
}
