import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { validateNipChecksum } from '@/lib/xml/invoice-calculator';
import { FIRMY_DEMO, PREFIKS_NIP } from '@/scripts/demo/biuro-demo-dane';
import { kluczLogo } from '@/scripts/demo/biuro-demo';
import { odmowNaProdukcji } from '@/scripts/demo/straznik-produkcji';

/** Z-005: stałe dane biura demo i odmowa pracy na produkcji. Zapis do bazy: tests/rls-biuro-demo.test.ts. */

let katalog = '';
let infra = '';
beforeAll(() => {
  katalog = mkdtempSync(path.join(tmpdir(), 'biuro-demo-'));
  infra = path.join(katalog, 'infra.env');
  // Adresy z puli na przykłady (RFC 5737), nie prawdziwe serwery.
  writeFileSync(infra, 'export K=/klucz\nexport APP=root@192.0.2.10\nexport OPS=root@192.0.2.11\nexport DB="root@192.0.2.12"\n');
});
afterAll(() => rmSync(katalog, { recursive: true, force: true }));

describe('dane biura demo', () => {
  it('60 firm: 25 ryczałt, 12 skala, 8 liniowy, 15 spółek', () => {
    const ile = (warunek: (f: (typeof FIRMY_DEMO)[number]) => boolean) => FIRMY_DEMO.filter(warunek).length;
    expect(FIRMY_DEMO).toHaveLength(60);
    expect(ile((f) => f.rodzaj === 'dzialalnosc' && f.forma === 'ryczalt' && f.stawka !== null)).toBe(25);
    expect(ile((f) => f.rodzaj === 'dzialalnosc' && f.forma === 'skala' && f.stawka === null)).toBe(12);
    expect(ile((f) => f.rodzaj === 'dzialalnosc' && f.forma === 'liniowy' && f.stawka === null)).toBe(8);
    expect(ile((f) => f.rodzaj === 'spolka' && f.forma === null && f.stawka === null)).toBe(15);
  });

  it('NIP-y mają poprawną sumę kontrolną, wzór KSeF i kod, którego nie ma żaden urząd', () => {
    for (const { nip } of FIRMY_DEMO) {
      expect(validateNipChecksum(nip), nip).toBe(true);
      expect(nip).toMatch(/^[1-9](([0-9][1-9])|([1-9][0-9]))[0-9]{7}$/);
      expect(nip.startsWith(PREFIKS_NIP)).toBe(true);
    }
  });

  it('identyfikatory, NIP-y i nazwy się nie powtarzają i są stałe', () => {
    for (const pole of ['id', 'nip', 'nazwa'] as const) expect(new Set(FIRMY_DEMO.map((f) => f[pole])).size).toBe(60);
    expect(FIRMY_DEMO[0]).toEqual({
      id: '0de00000-0000-4000-8000-000000001001', nip: FIRMY_DEMO[0]!.nip,
      nazwa: 'Kawiarnia Morelin', rodzaj: 'dzialalnosc', forma: 'ryczalt', stawka: 300,
    });
    expect([FIRMY_DEMO[0]!.nip, FIRMY_DEMO[59]!.nip]).toMatchInlineSnapshot(`
      [
        "9990000014",
        "9990000675",
      ]
    `);
  });

  it('klucz logo ma postać wymaganą przez bazę i zależy tylko od treści', () => {
    const klucz = kluczLogo({ data: Buffer.from('a'), format: 'png' });
    expect(klucz).toMatch(/^biura\/0de00000-0000-4000-8000-000000000001\/logo\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/);
    expect(kluczLogo({ data: Buffer.from('a'), format: 'png' })).toBe(klucz);
    expect(kluczLogo({ data: Buffer.from('b'), format: 'jpeg' })).not.toBe(klucz);
  });
});

describe('odmowa na produkcji', () => {
  const sprawdz = (adres: string, env: Record<string, string> = {}) =>
    odmowNaProdukcji({ ADRES: adres }, { FAKTFLOW_INFRA_ENV: infra, ...env });

  it.each([
    'https://db.faktway.pl', 'https://FAKTWAY.pl.', 'https://db.faktflow.pl/rest/v1',
    'http://192.0.2.10:8000', 'postgresql://postgres:x@192.0.2.12:5432/postgres', 'https://192.0.2.11',
  ])('odmawia: %s', async (adres) => {
    await expect(sprawdz(adres)).rejects.toThrow('wskazuje produkcję');
  });

  it.each(['VERCEL_ENV', 'APP_ENV', 'NEXT_PUBLIC_APP_ENV'])('odmawia przy znaczniku produkcji w %s', async (nazwa) => {
    await expect(sprawdz('http://127.0.0.1:54321', { [nazwa]: 'production' })).rejects.toThrow('produkcja');
  });

  it('odmawia adresu, w którym prawdziwy host jest w parametrze', async () => {
    await expect(sprawdz('postgresql://u:p@localhost/db?host=192.0.2.12')).rejects.toThrow('host wpisany wprost');
  });

  it('odmawia zdalnego hosta, gdy lista serwerów jest niepełna', async () => {
    const niepelny = path.join(katalog, 'niepelny.env');
    writeFileSync(niepelny, 'export APP=root@192.0.2.10\n');
    await expect(sprawdz('https://198.51.100.7', { FAKTFLOW_INFRA_ENV: niepelny })).rejects.toThrow('infra.env');
  });

  it('rozpoznaje produkcję, gdy jedna strona ma nazwę serwera, a druga numer IP', async () => {
    const zNazwami = path.join(katalog, 'nazwy.env');
    writeFileSync(zNazwami, 'APP=root@app.example.net\nOPS=root@ops.example.net\nDB=root@db.example.net\n');
    const dns: Record<string, string[]> = {
      'app.example.net': ['198.51.100.1'], 'ops.example.net': ['198.51.100.2'], 'db.example.net': ['198.51.100.3'],
      'alias.example.org': ['198.51.100.3'], 'proby.example.org': ['198.51.100.9'],
    };
    const ustalIp = async (host: string) => {
      if (/^[0-9.]+$/.test(host)) return [host];
      if (!dns[host]) throw new Error('ENOTFOUND');
      return dns[host];
    };
    const z = (adres: string) => odmowNaProdukcji({ ADRES: adres }, { FAKTFLOW_INFRA_ENV: zNazwami }, ustalIp);
    await expect(z('postgresql://u:p@198.51.100.3/postgres')).rejects.toThrow('wskazuje produkcję');
    await expect(z('https://alias.example.org')).rejects.toThrow('wskazuje produkcję');
    await expect(z('https://proby.example.org')).resolves.toBeUndefined();
    await expect(z('https://nieznany.example.org')).rejects.toThrow('nie udało się ustalić');
    delete dns['ops.example.net'];
    await expect(z('https://proby.example.org')).rejects.toThrow('nie udało się ustalić');
  });

  it('przepuszcza bazę na tym komputerze i zdalną spoza listy', async () => {
    await expect(sprawdz('http://127.0.0.1:54321')).resolves.toBeUndefined();
    await expect(sprawdz('postgresql://postgres:postgres@localhost:54322/postgres')).resolves.toBeUndefined();
    await expect(sprawdz('https://198.51.100.7')).resolves.toBeUndefined();
  });

  const LOKALNA_BAZA = 'postgresql://postgres:x@127.0.0.1:1/postgres';
  it.each([
    { argumenty: [], produkcja: 'NEXT_PUBLIC_SUPABASE_URL', adres: 'http://192.0.2.12:8000' },
    { argumenty: ['--nazwa', 'Inna'], produkcja: 'NEXT_PUBLIC_SUPABASE_URL', adres: 'https://db.faktway.pl' },
    { argumenty: [], produkcja: 'DATABASE_URL', adres: 'postgresql://postgres:x@192.0.2.12:5432/postgres' },
    { argumenty: ['--reset'], produkcja: 'DATABASE_URL', adres: 'postgresql://postgres:x@192.0.2.12:5432/postgres' },
  ])('cały skrypt $argumenty przy produkcji w $produkcja kończy się błędem i nie wysyła ani jednego żądania', async ({ argumenty, produkcja, adres }) => {
    // Drugi adres jest lokalny i działa, więc każda próba zapisu przed odmową zostałaby policzona.
    let zadania = 0;
    const serwer = createServer((_, res) => { zadania += 1; res.end('{}'); });
    await new Promise<void>((ok) => serwer.listen(0, '127.0.0.1', ok));
    const { port } = serwer.address() as { port: number };
    try {
      const wynik = await new Promise<{ kod: number | null; bledy: string }>((ok) => {
        // spawn, nie spawnSync: serwer musi móc odpowiadać w tym samym procesie.
        const p = spawn(process.execPath, ['--import', 'tsx', 'scripts/demo/biuro-demo.ts', ...argumenty], {
            env: {
              ...process.env, FAKTFLOW_INFRA_ENV: infra, BIURO_DEMO_HASLO: 'nieuzywane-w-tescie',
              NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${port}`, SUPABASE_SERVICE_ROLE_KEY: 'test',
              DATABASE_URL: LOKALNA_BAZA, [produkcja]: adres,
            },
          });
          let bledy = '';
          p.stderr.on('data', (d: Buffer) => { bledy += d.toString(); });
          p.on('close', (kod) => ok({ kod, bledy }));
      });
      expect(wynik.bledy).toContain(`${produkcja} wskazuje produkcję`);
      expect(wynik.kod).toBe(1);
      expect(zadania).toBe(0);
    } finally {
      serwer.close();
    }
  }, 60_000);
});
