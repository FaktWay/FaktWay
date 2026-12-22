// Czysty Node, bez tsx i Vitest: obie kopie html-to-text (z @react-email/render i z @react-email/components),
// każda przez import i przez require. HTML na wejściu, JSON z tekstami na wyjściu.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const html = readFileSync(0, 'utf8');
const zRepo = createRequire(import.meta.url);
const render = createRequire(zRepo.resolve('@react-email/render'));
const components = createRequire(createRequire(zRepo.resolve('@react-email/components')).resolve('@react-email/render'));

const wynik = {};
for (const [skad, wymagaj] of Object.entries({ render, components })) {
  const cjs = wymagaj.resolve('html-to-text');
  const esm = await import(pathToFileURL(cjs.replace(/\.cjs$/, '.mjs')).href);
  wynik[skad] = { require: wymagaj('html-to-text').convert(html), import: esm.convert(html) };
}
process.stdout.write(JSON.stringify(wynik));
