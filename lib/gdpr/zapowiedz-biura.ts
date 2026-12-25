import type { SkutekDlaBiura } from '@/lib/gdpr/account-deletion-steps';

/**
 * Zdanie o biurze rachunkowym przed usunięciem konta (Z-059), jedno dla strony i aplikacji
 * (Z-047). Osobny plik: czyta go też komponent przeglądarki, a `account-deletion-steps.ts` jest serwerowy.
 */

/** Biuro rachunkowe, które usunięcie konta zmieni (`skutkiDlaBiur`). */
export interface BiuroPoKoncie {
  nazwa: string;
  skutek: SkutekDlaBiura['skutek'];
}

/** Jedno zdanie na biuro. Skład liczy się w dniu wykonania, stąd „jeśli do tego dnia”. */
const ZAPOWIEDZ: Record<BiuroPoKoncie['skutek'], (nazwa: string) => string> = {
  zniknie: (nazwa) =>
    `Jesteś jedyną osobą w biurze „${nazwa}”: jeśli do dnia usunięcia konta nikt do niego nie dołączy, biuro zniknie razem z nazwą, logo i powiązaniami z firmami, a same firmy klientów i ich dane zostaną.`,
  bez_wlasciciela: (nazwa) =>
    `Jesteś ostatnim właścicielem biura „${nazwa}”: po usunięciu konta biuro będzie działać dalej, ale bez właściciela, dopóki pomoc techniczna nie wyznaczy następcy.`,
};

export const zapowiedzBiura = ({ nazwa, skutek }: BiuroPoKoncie): string => ZAPOWIEDZ[skutek](nazwa);
