'use client';

import { createContext, useContext, type ReactNode } from 'react';

/** `null`: bez dostawcy. Pusty tekst: ramka i strona są z różnych firm. */
const FirmaKartyContext = createContext<string | null>(null);

/**
 * Firma, dla której serwer wyrenderował formularze tej karty (UX-01, wariant
 * dla formularzy bez własnego `tenantId` z propsów). Ciasteczko aktywnej firmy
 * jest wspólne dla wszystkich kart i zmienia się bez wiedzy tej karty:
 * przełącznikiem w innej karcie albo samo, gdy ktoś straci dostęp do firmy
 * (`/wybor-firmy`, proxy). Zapis odsyła więc firmę karty jako
 * `expectedTenantId`, a serwer odmawia, gdy aktywna jest już inna.
 *
 * Dostawca stoi w ramce panelu i drugi raz na stronie, która pokazuje dane
 * firmy. Next nie pobiera ramki ponownie przy przejściu między stronami, więc
 * pod menu firmy A może stać formularz z danymi firmy B. Taka karta nie wie,
 * czyje dane zapisuje: oddaje pustą firmę i serwer odmawia zawsze, także gdy
 * aktywna firma wróci na A. Odświeżenie strony wyrównuje obie.
 *
 * Bez dostawcy (onboarding, test) wartość też jest pusta.
 */
export function FirmaKarty({ id, children }: { id: string; children: ReactNode }) {
  const ramka = useContext(FirmaKartyContext);
  return (
    <FirmaKartyContext.Provider value={ramka === null || ramka === id ? id : ''}>{children}</FirmaKartyContext.Provider>
  );
}

export function useFirmaKarty(): string {
  return useContext(FirmaKartyContext) ?? '';
}
