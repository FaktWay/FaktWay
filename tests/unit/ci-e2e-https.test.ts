// @vitest-environment node
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * U3: nocny pełny zestaw E2E biegnie po https (biometria i reset hasła wymagają
 * zaufanego adresu https, `lib/auth/trusted-origin.ts`). Pośrednik
 * `scripts/ci/e2e-https.mjs` przyjmuje https na localhost i przekazuje do
 * `next start` po http. Test: prawdziwy pośrednik, prawdziwy TLS z certyfikatem
 * podpisanym jednorazowym CA, serwer docelowy na http.
 */

const POSREDNIK = resolve(__dirname, '../../scripts/ci/e2e-https.mjs');
const SKRYPT = readFileSync(resolve(__dirname, '../../scripts/ci/e2e-dymny.sh'), 'utf8');
const TEST_DATA = readFileSync(resolve(__dirname, '../../e2e/helpers/test-data.ts'), 'utf8');

let dir = '';
let cel: Server;
let celPort = 0;
let posrednik: ChildProcess | undefined;
let posrednikPort = 0;
let ca = '';
const odebrane: { naglowki: Record<string, string | string[] | undefined>; cialo: string; metoda?: string }[] = [];

function openssl(...args: string[]) {
  const r = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`openssl ${args.join(' ')}: ${r.stderr}`);
}

/** Żądanie https z zaufaniem tylko do jednorazowego CA (bez wyłączania weryfikacji). */
function https(sciezka: string, opcje: { method?: string; body?: string; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; naglowki: Record<string, string | string[] | undefined>; cialo: string }>((ok, blad) => {
    const r = request(
      { host: 'localhost', port: posrednikPort, path: sciezka, method: opcje.method ?? 'GET', headers: opcje.headers, ca },
      (odp) => {
        let cialo = '';
        odp.setEncoding('utf8');
        odp.on('data', (c) => (cialo += c));
        odp.on('end', () => ok({ status: odp.statusCode ?? 0, naglowki: odp.headers, cialo }));
      },
    );
    r.on('error', blad);
    r.end(opcje.body);
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'e2e-https-'));
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=test CA', '-keyout', 'ca.key', '-out', 'ca.pem', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign');
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-keyout', 'localhost.key', '-out', 'localhost.csr');
  writeFileSync(join(dir, 'ext.cnf'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n');
  openssl('x509', '-req', '-in', 'localhost.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '1', '-sha256', '-extfile', 'ext.cnf', '-out', 'localhost.pem');
  ca = readFileSync(join(dir, 'ca.pem'), 'utf8');

  cel = createServer((req, res) => {
    let cialo = '';
    req.on('data', (c) => (cialo += c));
    req.on('end', () => {
      odebrane.push({ naglowki: req.headers, cialo, metoda: req.method });
      if (req.url === '/przekierowanie') {
        res.writeHead(303, { location: '/dashboard', 'set-cookie': ['a=1; Path=/; Secure; HttpOnly', 'b=2; Path=/'] });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`ok ${req.method} ${req.url}`);
    });
  });
  await new Promise<void>((ok) => cel.listen(0, '127.0.0.1', ok));
  celPort = (cel.address() as { port: number }).port;

  const proces = spawn('node', [POSREDNIK], {
    env: {
      ...process.env,
      E2E_TLS_CERT: join(dir, 'localhost.pem'),
      E2E_TLS_KEY: join(dir, 'localhost.key'),
      E2E_HTTPS_PORT: '0',
      E2E_CEL_PORT: String(celPort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  posrednik = proces;
  posrednikPort = await new Promise<number>((ok, blad) => {
    let wyjscie = '';
    const czas = setTimeout(() => blad(new Error(`pośrednik nie wstał: ${wyjscie}`)), 10_000);
    const czytaj = (c: Buffer) => {
      wyjscie += c.toString();
      const m = /https:\/\/localhost:(\d+)/.exec(wyjscie);
      if (m) {
        clearTimeout(czas);
        ok(Number(m[1]));
      }
    };
    proces.stdout.on('data', czytaj);
    proces.stderr.on('data', czytaj);
    proces.on('exit', (kod) => blad(new Error(`pośrednik zakończył się kodem ${kod}: ${wyjscie}`)));
  });
}, 30_000);

afterAll(() => {
  posrednik?.kill();
  cel?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('e2e-https.mjs: pośrednik https przed next start (U3)', () => {
  it('certyfikat zaufany przez CA przebiegu: żądanie i odpowiedź przechodzą bez zmian', async () => {
    const r = await https('/login?x=1');
    expect(r.status).toBe(200);
    expect(r.cialo).toBe('ok GET /login?x=1');
  });

  it('POST z ciałem: Host i Origin bez zmian, x-forwarded-proto https', async () => {
    odebrane.length = 0;
    const r = await https('/api/akcja', {
      method: 'POST',
      body: 'dane=1',
      headers: { origin: `https://localhost:${posrednikPort}`, 'content-type': 'application/x-www-form-urlencoded', 'next-action': 'abc' },
    });
    expect(r.status).toBe(200);
    const [zadanie] = odebrane;
    expect(zadanie.metoda).toBe('POST');
    expect(zadanie.cialo).toBe('dane=1');
    expect(zadanie.naglowki.host).toBe(`localhost:${posrednikPort}`);
    expect(zadanie.naglowki.origin).toBe(`https://localhost:${posrednikPort}`);
    expect(zadanie.naglowki['next-action']).toBe('abc');
    expect(zadanie.naglowki['x-forwarded-proto']).toBe('https');
    expect(zadanie.naglowki['x-forwarded-host']).toBe(`localhost:${posrednikPort}`);
  });

  it('przekierowanie i kilka ciasteczek: status, Location i każde Set-Cookie osobno', async () => {
    const r = await https('/przekierowanie');
    expect(r.status).toBe(303);
    expect(r.naglowki.location).toBe('/dashboard');
    expect(r.naglowki['set-cookie']).toEqual(['a=1; Path=/; Secure; HttpOnly', 'b=2; Path=/']);
  });

  it('cel nie odpowiada: 502 z opisem, pośrednik żyje dalej', async () => {
    await new Promise<void>((ok) => cel.close(() => ok()));
    const r = await https('/login');
    expect(r.status).toBe(502);
    expect(r.cialo).toMatch(/pośrednik e2e/);
    expect(posrednik?.exitCode).toBeNull();
  });
});

describe('e2e-dymny.sh: pełny zestaw po https, dymny po http (U3)', () => {
  it('pełny: jednorazowe CA, zaufanie w Chromium (NSS) i w Node, adres aplikacji https przed buildem', () => {
    expect(SKRYPT).toMatch(/^HTTPS_PORT=3443$/m);
    expect(SKRYPT).toContain('certutil -d "sql:${HOME}/.pki/nssdb" -A -t "C,," -n');
    expect(SKRYPT).toContain('export NODE_EXTRA_CA_CERTS="${TLS_DIR}/ca.pem"');
    // Klucz CA znika zaraz po podpisie: nie da się nim podpisać innego adresu.
    expect(SKRYPT.indexOf('rm -f "${TLS_DIR}/ca.key"')).toBeGreaterThan(SKRYPT.indexOf('-CAkey "${TLS_DIR}/ca.key"'));
    expect(SKRYPT.indexOf('BASE_URL="https://localhost:${HTTPS_PORT}"')).toBeLessThan(SKRYPT.indexOf('pnpm build'));
    expect(SKRYPT.indexOf('export NEXT_PUBLIC_APP_URL="${BASE_URL}"')).toBeLessThan(SKRYPT.indexOf('pnpm build'));
    expect(SKRYPT.indexOf('node scripts/ci/e2e-https.mjs')).toBeGreaterThan(SKRYPT.indexOf('pnpm build'));
    // Chromium bez ignorowania błędów certyfikatu: WebAuthn działa tylko na zaufanym https.
    expect(SKRYPT).not.toMatch(/ignore-certificate-errors|ignoreHTTPSErrors|NODE_TLS_REJECT_UNAUTHORIZED/);
    expect(SKRYPT).toContain('isSecureContext');
  });

  it('dymny (wymagana kontrola) zostaje na http, bez CA', () => {
    expect(SKRYPT).toMatch(/BASE_URL="http:\/\/localhost:\$\{PORT\}"/);
    const tls = SKRYPT.indexOf('openssl req -x509');
    expect(tls).toBeGreaterThan(-1);
    const warunek = SKRYPT.lastIndexOf('if [ "${ZESTAW}" = "pelny" ]; then', tls);
    expect(warunek).toBeGreaterThan(-1);
    expect(SKRYPT.slice(warunek, tls)).not.toMatch(/\nfi\n/);
  });

  it('pomijanie testów przy http zostaje tylko jako bezpiecznik (uruchomienie bez https)', () => {
    expect(TEST_DATA).toContain("/^http:\\/\\//.test(process.env.E2E_BASE_URL ?? '')");
    expect(TEST_DATA).toContain('U3');
  });
});
