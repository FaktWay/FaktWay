/**
 * Odmowa pracy na produkcji dla skryptów danych demo (Z-005).
 *
 * Lista adresów produkcji pochodzi z istniejącej konfiguracji: własne domeny
 * (`OWN_DOMAINS`) i serwery `APP`, `OPS`, `DB` z `.agents/infra.env` (poza
 * gitem). Bez tego pliku skrypt nie wie, co jest produkcją, więc przepuszcza
 * tylko bazę na tym komputerze.
 *
 * Granica: tunel SSH do produkcji wygląda jak adres lokalny. Tego adres nie
 * zdradza (docs/runbooks/biuro-demo.md).
 */

import { execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { OWN_DOMAINS } from '../../lib/analytics/attribution';

type Env = Record<string, string | undefined>;

const LOKALNE = new Set(['localhost', '127.0.0.1', '::1']);
const ROOT = path.resolve(__dirname, '../..');

/** Te same miejsca i kolejność co `zaladuj_infra_env` w scripts/ops/coolify-wspolne.sh. */
function plikInfra(env: Env): string | null {
  let glowny: string | null = null;
  try {
    const git = execFileSync('git', ['-C', ROOT, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
    glowny = path.resolve(git.trim(), '..');
  } catch {
    // Bez gita zostają dwa pierwsze miejsca.
  }
  const miejsca = [
    env.FAKTFLOW_INFRA_ENV,
    path.join(ROOT, '.agents/infra.env'),
    glowny && path.join(glowny, '.agents/infra.env'),
  ];
  return miejsca.find((plik): plik is string => Boolean(plik) && existsSync(plik!)) ?? null;
}

/** Hosty serwerów produkcji (bez użytkownika SSH) albo null, gdy nie ma ich skąd wziąć. */
function serweryProdukcji(env: Env): string[] | null {
  const plik = plikInfra(env);
  if (!plik) return null;
  const tresc = readFileSync(plik, 'utf8');
  const hosty = ['APP', 'OPS', 'DB'].map((nazwa) => {
    const wartosc = new RegExp(`^\\s*(?:export\\s+)?${nazwa}=["']?([^"'\\s#]+)`, 'm').exec(tresc)?.[1];
    return wartosc?.split('@').at(-1)?.toLowerCase();
  });
  return hosty.every((h): h is string => Boolean(h)) ? hosty : null;
}

function hostAdresu(nazwa: string, adres: string): string {
  let url: URL;
  try {
    url = new URL(adres);
  } catch {
    throw new Error(`${nazwa}: to nie jest poprawny adres.`);
  }
  // Sterownik Postgresa bierze `?host=` zamiast hosta z adresu.
  if (!url.hostname || url.searchParams.has('host') || url.searchParams.has('hostaddr')) {
    throw new Error(`${nazwa}: adres musi mieć host wpisany wprost.`);
  }
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

type UstalIp = (host: string) => Promise<string[]>;
const ustalIpZDns: UstalIp = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/** Rzuca, gdy którykolwiek z adresów wskazuje produkcję albo nie da się tego sprawdzić. */
export async function odmowNaProdukcji(adresy: Record<string, string>, env: Env, ustalIp: UstalIp = ustalIpZDns): Promise<void> {
  for (const nazwa of ['VERCEL_ENV', 'APP_ENV', 'NEXT_PUBLIC_APP_ENV']) {
    if (/^\s*prod(uction)?\s*$/i.test(env[nazwa] ?? '')) {
      throw new Error(`${nazwa} mówi, że to produkcja. Skrypt danych demo działa tylko na bazie testowej.`);
    }
  }
  for (const [nazwa, adres] of Object.entries(adresy)) {
    const host = hostAdresu(nazwa, adres);
    if (LOKALNE.has(host)) continue;
    const odmowa = `${nazwa} wskazuje produkcję. Skrypt danych demo działa tylko na bazie testowej.`;
    if (OWN_DOMAINS.some((domena) => host === domena || host.endsWith(`.${domena}`))) throw new Error(odmowa);
    const serwery = serweryProdukcji(env);
    if (!serwery) {
      throw new Error(`${nazwa}: bez pełnego .agents/infra.env nie da się sprawdzić, czy to produkcja. Dozwolona jest tylko baza na tym komputerze.`);
    }
    if (serwery.includes(host)) throw new Error(odmowa);
    // Po obu stronach numery IP: jedna konfiguracja może mieć nazwę serwera, a druga jego numer.
    let ip: string[];
    let ipProdukcji: string[];
    try {
      ip = await ustalIp(host);
      ipProdukcji = (await Promise.all(serwery.map(ustalIp))).flat();
    } catch {
      throw new Error(`${nazwa}: nie udało się ustalić numeru IP hosta albo serwera produkcji, więc nie wiadomo, czy to produkcja.`);
    }
    if (ip.some((a) => ipProdukcji.includes(a))) throw new Error(odmowa);
  }
}
