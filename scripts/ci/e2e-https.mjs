#!/usr/bin/env node
// U3: pośrednik https dla nocnego pełnego zestawu E2E (`scripts/ci/e2e-dymny.sh`,
// `E2E_ZESTAW=pelny`). Build produkcyjny ufa tylko adresowi https
// (`lib/auth/trusted-origin.ts`), a `next start` mówi tylko po http. Pośrednik
// przyjmuje https na localhost (certyfikat od jednorazowego CA przebiegu)
// i przekazuje każde żądanie bez zmian do `next start` na 127.0.0.1, dopisując
// tylko `x-forwarded-proto`, `x-forwarded-host` i `x-forwarded-port`.
// Tylko maszyna CI: słucha na pętli zwrotnej, bez zależności spoza Node.
//
//   E2E_TLS_CERT=… E2E_TLS_KEY=… E2E_HTTPS_PORT=3443 E2E_CEL_PORT=3100 node scripts/ci/e2e-https.mjs
//
// Port 0: dowolny wolny (testy). Gotowość: linia „https://localhost:<port>”.
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';

const wymagana = (nazwa) => {
  const wartosc = process.env[nazwa];
  if (!wartosc) {
    console.error(`pośrednik e2e: brak zmiennej ${nazwa}`);
    process.exit(2);
  }
  return wartosc;
};

const cert = readFileSync(wymagana('E2E_TLS_CERT'));
const key = readFileSync(wymagana('E2E_TLS_KEY'));
const port = Number(wymagana('E2E_HTTPS_PORT'));
const celPort = Number(wymagana('E2E_CEL_PORT'));

function obsluz(req, res) {
  const host = req.headers.host ?? `localhost:${port}`;
  const naglowki = { ...req.headers, 'x-forwarded-proto': 'https', 'x-forwarded-host': host, 'x-forwarded-port': String(host.split(':')[1] ?? port) };
  const doCelu = request({ host: '127.0.0.1', port: celPort, method: req.method, path: req.url, headers: naglowki }, (odp) => {
    res.writeHead(odp.statusCode ?? 502, odp.statusMessage, odp.headers);
    odp.pipe(res);
  });
  doCelu.on('error', (e) => {
    if (res.headersSent) {
      res.destroy(e);
      return;
    }
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`pośrednik e2e: ${e.message}`);
  });
  req.pipe(doCelu);
}

const serwer = createServer({ cert, key }, obsluz);
serwer.on('clientError', (_e, gniazdo) => gniazdo.destroy());
// `localhost` w przeglądarce bywa ::1, a w Node 127.0.0.1: drugi serwer na ::1 na tym samym porcie.
serwer.listen(port, '127.0.0.1', () => {
  const przydzielony = serwer.address().port;
  const v6 = createServer({ cert, key }, obsluz);
  v6.on('clientError', (_e, gniazdo) => gniazdo.destroy());
  v6.on('error', (e) => console.error(`pośrednik e2e: ::1 niedostępny (${e.code}), zostaje 127.0.0.1`));
  v6.listen(przydzielony, '::1', () => {});
  console.log(`pośrednik e2e: https://localhost:${przydzielony} -> http://127.0.0.1:${celPort}`);
});
