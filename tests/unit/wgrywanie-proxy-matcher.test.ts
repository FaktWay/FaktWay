import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { config } from '@/proxy';

// Ten sam kompilator matchera, którego Next używa przy budowie (manifest proxy).
// Next nie publikuje do niego typów, więc podpis opisujemy sami.
const { getMiddlewareMatchers } = createRequire(import.meta.url)('next/dist/build/analysis/get-page-static-info.js') as {
  getMiddlewareMatchers: (matcher: unknown, nextConfig: object) => Array<{ regexp: string }>;
};

/**
 * Plan skalowania, sesja 31 (LIM-08, HOR-V1, CPU-06). Gdy ścieżka pasuje do
 * matchera proxy, Next 16 czyta CAŁE ciało żądania z gniazda i trzyma w pamięci
 * jego kopię do 10 MiB (`proxyClientMaxBodySize`, nadmiar ucina po cichu), zanim
 * ruszy trasa (`next/dist/server/body-streams.js`). Trasa wgrywania nie może
 * więc odmówić „przed odczytem ciała”, a większy plik dociera do niej ucięty.
 *
 * Dlatego trasy wgrywania (`/api/uploads/*`) i `/share-target` są poza proxy
 * i same sprawdzają sesję, 2FA, firmę, Origin i rozmiar (`lib/uploads/server.ts`).
 * Od M9 planu aplikacji mobilnej także wgranie zdjęcia kosztu z telefonu
 * (`/api/mobile/v1/wydatki/zdjecie`): token sprawdza bramka API telefonu
 * (`authenticateMobileRequest`), rozmiar i odczyt ciała ta sama bramka wgrań.
 * Ten test pilnuje obu stron: wyłączone są dokładnie te cztery adresy (bez
 * podścieżek: wszystko inne pod `/api/uploads/`, `/api/mobile/` i
 * `/share-target/` dalej idzie przez proxy), a każda trasa wgrywania
 * przechodzi przez wspólną bramkę.
 */

const matchers = getMiddlewareMatchers(config.matcher, {});
const passesProxy = (pathname: string) => matchers.some((m) => new RegExp(m.regexp).test(pathname));

describe('matcher proxy a trasy wgrywania', () => {
  it.each([
    '/api/uploads/expense',
    '/api/uploads/import',
    '/api/uploads/expense/',
    // Logo firmy na fakturze (plan kompletnej aplikacji, krok 2.2, część 1).
    '/api/uploads/logo',
    '/api/uploads/logo/',
    // PDF faktury spoza KSeF (krok 1.6, część 2b, PR D).
    '/api/uploads/faktura-pdf',
    '/api/uploads/faktura-pdf/',
    // Kontrola JPK w panelu biura (Z-032).
    '/api/uploads/jpk-v7m',
    '/api/uploads/jpk-v7m/',
    '/share-target',
    '/share-target/',
    '/api/mobile/v1/wydatki/zdjecie',
    '/api/mobile/v1/wydatki/zdjecie/',
  ])(
    '%s omija proxy (ciało nie jest buforowane przed trasą)',
    (pathname) => {
      expect(passesProxy(pathname)).toBe(false);
    },
  );

  it.each([
    '/api/uploads',
    '/api/uploads/',
    '/api/uploads/inna',
    '/api/uploads/expense/x',
    '/api/uploads/expenses',
    '/api/uploads/logo/x',
    '/api/uploads/logos',
    '/api/uploads/faktura-pdf/x',
    '/api/uploads/faktura-pdfx',
    '/api/uploads/jpk-v7m/x',
    '/api/uploads/jpk-v7mx',
    '/share-target/x',
    '/share-target/x/strona',
    '/api/uploadsx/expense',
    '/api/upload/expense',
    '/API/uploads/expense',
    '/share-targets',
    '/share-target-x',
    '/Share-Target',
    '/api/invoices/batch-pdf',
    '/api/mobile/v1/wydatki',
    '/api/mobile/v1/wydatki/zdjecie/x',
    '/api/mobile/v1/wydatki/zdjecia',
    '/api/mobile/v1/wydatki/odczyt/11111111-1111-4111-8111-111111111111',
    '/api/mobile/v2/wydatki/zdjecie',
    '/api/mobile/v1/faktury',
    '/api/ksef/health',
    '/expenses',
    '/dashboard',
    '/ingest/e',
  ])('%s dalej przechodzi przez proxy', (pathname) => {
    expect(passesProxy(pathname)).toBe(true);
  });

  it('pliki statyczne dalej omijają proxy (lista z AGENTS.md, niezmiennik 7)', () => {
    expect(passesProxy('/icons/icon-96x96.png')).toBe(false);
    expect(passesProxy('/_next/static/chunks/app.js')).toBe(false);
  });
});

/** Rozszerzenia z matchera: taki plik ma iść prosto z dysku, bez sprawdzania sesji. */
const ROZSZERZENIA = ['svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'mp4', 'webm', 'mov', 'woff', 'woff2'];

function pliki(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((wpis) => {
    const pelna = path.join(dir, wpis.name);
    return wpis.isDirectory() ? pliki(pelna) : [pelna];
  });
}

/** Adres trasy z `app/`: bez grup w nawiasach, a każdy zmienny segment dostaje podaną wartość. */
function adresTrasy(plik: string, segment: string): string {
  const czesci = path.relative(path.join(process.cwd(), 'app'), path.dirname(plik)).split(path.sep);
  return '/' + czesci.filter((c) => c && !/^\(.*\)$/.test(c)).map((c) => (c.startsWith('[') ? segment : c)).join('/');
}

describe('matcher proxy a pliki statyczne i trasy aplikacji', () => {
  it('każdy plik z public/ o znanym rozszerzeniu omija proxy; nowy katalog w public/ dopisz w matcherze', () => {
    const publiczne = path.join(process.cwd(), 'public');
    const adresy = pliki(publiczne)
      .map((p) => '/' + path.relative(publiczne, p).split(path.sep).join('/'))
      .filter((a) => ROZSZERZENIA.includes(path.extname(a).slice(1)));
    expect(adresy.length).toBeGreaterThan(10);
    expect(adresy.filter(passesProxy)).toEqual([]);
  });

  const trasy = pliki(path.join(process.cwd(), 'app')).filter((p) => /[\\/](page\.tsx|route\.ts)$/.test(p) && p.includes('['));

  it.each(ROZSZERZENIA)('każda trasa ze zmiennym segmentem idzie przez proxy, także gdy segment kończy się na .%s', (rozszerzenie) => {
    expect(trasy.length).toBeGreaterThan(20);
    expect(trasy.map((t) => adresTrasy(t, `x.${rozszerzenie}`)).filter((a) => !passesProxy(a))).toEqual([]);
  });

  it.each(['/dashboard/x.png', '/settings/security/x.svg', '/iconsx/a.png', '/icons/podkatalog/a.png', '/icons', '/icons/lista', '/dashboard/x.png/', '/dashboard/x.png.rsc'])(
    '%s idzie przez proxy: to nie jest adres pliku z public/',
    (adres) => {
      expect(passesProxy(adres)).toBe(true);
    },
  );
});

function routeFiles(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return name === 'route.ts' ? [full] : [];
  });
}

describe('każda trasa poza proxy pilnuje się sama', () => {
  const uploads = routeFiles(path.join(process.cwd(), 'app', 'api', 'uploads'));

  it('pod /api/uploads/ są trasy kosztu, importu, logo firmy, PDF faktury spoza KSeF i kontroli JPK', () => {
    const names = uploads.map((file) => path.relative(process.cwd(), file).split(path.sep).join('/')).sort();
    expect(names).toEqual(['app/api/uploads/expense/route.ts', 'app/api/uploads/faktura-pdf/route.ts', 'app/api/uploads/import/route.ts', 'app/api/uploads/jpk-v7m/route.ts', 'app/api/uploads/logo/route.ts']);
  });

  it.each([
    ...routeFiles(path.join(process.cwd(), 'app', 'api', 'uploads')),
    path.join(process.cwd(), 'app', 'share-target', 'route.ts'),
  ].map((file) => path.relative(process.cwd(), file).split(path.sep).join('/')))(
    '%s przechodzi przez bramkę wgrywania i eksportuje tylko POST',
    (file) => {
      const source = readFileSync(path.join(process.cwd(), file), 'utf8');
      expect(source).toContain("from '@/lib/uploads/server'");
      // Kontrola JPK bierze firmę z adresu, a nie z ciasteczka, więc ma własną bramkę dostępu.
      expect(source).toMatch(file === 'app/api/uploads/jpk-v7m/route.ts' ? /authorizeBiuroUpload\(/ : /authorizeUpload\(/);
      expect(source).toMatch(/checkUploadHeaders\(/);
      expect(source).toMatch(/checkUploadRate\(/);
      expect(source).toMatch(/reserveUploadBytes\(/);
      expect(source).toMatch(/readUploadForm\(/);
      expect(source).toMatch(/export async function POST\(/);
      expect(source).not.toMatch(/export (async )?function (GET|PUT|PATCH|DELETE)\b/);
    },
  );

  it('wgranie z telefonu: bramka API telefonu (token, firma) i bramka wgrań (rozmiar, odczyt ciała)', () => {
    const route = readFileSync(path.join(process.cwd(), 'app/api/mobile/v1/wydatki/zdjecie/route.ts'), 'utf8');
    expect(route).toMatch(/authenticateMobileRequest\(request, \{ org: 'required' \}\)/);
    expect(route).toMatch(/export async function POST\(/);
    expect(route).not.toMatch(/export (async )?function (GET|PUT|PATCH|DELETE)\b/);
    const source = readFileSync(path.join(process.cwd(), 'lib/api/mobile/wydatki.ts'), 'utf8');
    expect(source).toContain("from '@/lib/uploads/server'");
    expect(source).toMatch(/checkUploadHeaders\(/);
    expect(source).toMatch(/checkUploadRate\(/);
    expect(source).toMatch(/reserveUploadBytes\(/);
    expect(source).toMatch(/readUploadForm\(/);
  });
});
