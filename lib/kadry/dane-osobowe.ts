import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Szyfrowanie danych osobowych zleceniobiorców (plan kadr i płac, K2, I-11).
 *
 * Szyfrowane: PESEL (albo dokument tożsamości cudzoziemca), adres, rachunek
 * bankowy. Jawne zostają imię i nazwisko (potrzebne na listach i w dokumentach)
 * oraz oświadczenia ubezpieczeniowe (kolumny z CHECK, bez danych o zdrowiu;
 * dane o zdrowiu dopiero po pytaniu 11 do prawnika).
 *
 * AES-256-GCM, klucz rekordu = HKDF-SHA256(klucz główny, losowa sól rekordu),
 * AAD = firma i osoba (szyfrogram przeniesiony do innego wiersza się nie
 * odszyfruje). Klucz główny w zmiennej `KADRY_DANE_OSOBOWE_KEY` (aplikacja i
 * worker), NIGDY w bazie; rotacja przez `KADRY_DANE_OSOBOWE_KEY_PREVIOUS`
 * (tylko odczyt starych zapisów). Osobny klucz: rotacja nie psuje danych KSeF
 * ani webhooków. Format (base64): [4 B „FWK1”][8 B odcisk klucza][16 B sól]
 * [12 B IV][16 B tag][szyfrogram]. Tylko serwer.
 *
 * Bez klucza nic się nie zapisuje (fail-closed): `KadryKluczError`, a warstwa
 * zapisu zamienia go w komunikat z wyjściem dla klienta i ścieżką operatora.
 */

export const KADRY_KLUCZ_ENV = 'KADRY_DANE_OSOBOWE_KEY';
const KLUCZ_POPRZEDNI_ENV = `${KADRY_KLUCZ_ENV}_PREVIOUS`;
/** Krótszą wartość traktujemy jak brak (wygeneruj: `openssl rand -base64 32`). */
const MIN_DLUGOSC_KLUCZA = 32;

const ALGORYTM = 'aes-256-gcm';
const MAGIC = Buffer.from('FWK1', 'ascii');
const ODCISK = 8;
const SOL = 16;
const IV = 12;
const TAG = 16;
const NAGLOWEK = MAGIC.length + ODCISK + SOL + IV + TAG;
const HKDF_INFO = Buffer.from('faktway-kadry-dane-osobowe-v1');

type Env = Record<string, string | undefined>;

export interface DaneOsobowe {
  /** 11 cyfr z sumą kontrolną. Alternatywa dla cudzoziemca: `dokument`. */
  pesel?: string;
  dokument?: { rodzaj: string; numer: string };
  adres?: string;
  rachunek?: string;
}

export interface WiazanieOsoby {
  tenantId: string;
  osobaId: string;
}

export class KadryKluczError extends Error {
  constructor() {
    super(`${KADRY_KLUCZ_ENV} nie jest ustawione (albo jest krótsze niż ${MIN_DLUGOSC_KLUCZA} znaki)`);
    this.name = 'KadryKluczError';
  }
}

function wartoscKlucza(surowa: string | undefined): string | null {
  const v = surowa?.trim();
  return v && v.length >= MIN_DLUGOSC_KLUCZA ? v : null;
}

export function kadryKluczSkonfigurowany(env: Env = process.env): boolean {
  return wartoscKlucza(env[KADRY_KLUCZ_ENV]) !== null;
}

function kluczGlowny(wartosc: string) {
  const material = Buffer.from(wartosc, 'utf8');
  const odcisk = createHmac('sha256', material).update('faktway-kadry-key-fingerprint').digest().subarray(0, ODCISK);
  return { material, odcisk };
}

function aad(w: WiazanieOsoby): Buffer {
  if (!w.tenantId || !w.osobaId) throw new Error('kadry: brak firmy albo osoby (AAD)');
  return Buffer.from(`faktway-kadry:v1:${w.tenantId}:${w.osobaId}`, 'utf8');
}

/** Suma kontrolna PESEL (wagi 1,3,7,9). Nie sprawdza daty urodzenia. */
export function walidujPesel(pesel: string): boolean {
  if (!/^\d{11}$/.test(pesel)) return false;
  const wagi = [1, 3, 7, 9, 1, 3, 7, 9, 1, 3];
  const suma = wagi.reduce((acc, w, i) => acc + w * Number(pesel[i]), 0);
  return (10 - (suma % 10)) % 10 === Number(pesel[10]);
}

export function zaszyfrujDaneOsobowe(dane: DaneOsobowe, w: WiazanieOsoby, env: Env = process.env): string {
  const wartosc = wartoscKlucza(env[KADRY_KLUCZ_ENV]);
  if (!wartosc) throw new KadryKluczError();
  const klucz = kluczGlowny(wartosc);
  const sol = randomBytes(SOL);
  const iv = randomBytes(IV);
  const cipher = createCipheriv(ALGORYTM, Buffer.from(hkdfSync('sha256', klucz.material, sol, HKDF_INFO, 32)), iv);
  cipher.setAAD(aad(w));
  const zaszyfrowane = Buffer.concat([cipher.update(JSON.stringify(dane), 'utf8'), cipher.final()]);
  return Buffer.concat([MAGIC, klucz.odcisk, sol, iv, cipher.getAuthTag(), zaszyfrowane]).toString('base64');
}

export function odszyfrujDaneOsobowe(szyfrogram: string, w: WiazanieOsoby, env: Env = process.env): DaneOsobowe {
  const blob = Buffer.from(szyfrogram, 'base64');
  if (blob.length <= NAGLOWEK || !blob.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('kadry: nieznany format szyfrogramu');
  }
  let przesuniecie = MAGIC.length;
  const odcisk = blob.subarray(przesuniecie, (przesuniecie += ODCISK));
  const sol = blob.subarray(przesuniecie, (przesuniecie += SOL));
  const iv = blob.subarray(przesuniecie, (przesuniecie += IV));
  const tag = blob.subarray(przesuniecie, (przesuniecie += TAG));
  const zaszyfrowane = blob.subarray(przesuniecie);

  const kandydaci = [wartoscKlucza(env[KADRY_KLUCZ_ENV]), wartoscKlucza(env[KLUCZ_POPRZEDNI_ENV])]
    .filter((v): v is string => v !== null)
    .map(kluczGlowny);
  if (kandydaci.length === 0) throw new KadryKluczError();
  const klucz = kandydaci.find((k) => k.odcisk.equals(odcisk));
  if (!klucz) throw new Error('kadry: brak klucza, którym zaszyfrowano dane (rotacja?)');

  const decipher = createDecipheriv(ALGORYTM, Buffer.from(hkdfSync('sha256', klucz.material, sol, HKDF_INFO, 32)), iv);
  decipher.setAAD(aad(w));
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(zaszyfrowane), decipher.final()]).toString('utf8')) as DaneOsobowe;
}
