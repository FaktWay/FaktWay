#!/usr/bin/env node
// Klucz publiczny (`anon`) lokalnego stosu Supabase: JWT podpisany jawnym,
// domyślnym sekretem CLI. Nie jest tajny i pasuje tylko do Supabase na
// localhost. Budowanie APK (scripts/ci/android-apk.sh) potrzebuje go, zanim
// lokalny Supabase wstanie w drugim jobie; tam sprawdza go android-serwer.sh.
import { createHmac } from 'node:crypto';

const SEKRET_DOMYSLNY_CLI = ['super-secret-jwt-token', 'with-at-least-32-characters-long'].join('-');
const b64 = (tekst) => Buffer.from(tekst).toString('base64url');
const glowa = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
const tresc = b64(JSON.stringify({ iss: 'supabase-demo', role: 'anon', exp: 1983812996 }));
const podpis = createHmac('sha256', SEKRET_DOMYSLNY_CLI).update(`${glowa}.${tresc}`).digest('base64url');
console.log(`${glowa}.${tresc}.${podpis}`);
