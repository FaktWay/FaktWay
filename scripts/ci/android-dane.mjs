#!/usr/bin/env node
// Konta i dane testowe dla obchodu aplikacji na emulatorze (M12b): tylko lokalny
// Supabase na maszynie GitHuba. Woła go scripts/ci/android-serwer.sh.
// Dwa konta z jedną fikcyjną firmą każde: zwykłe i z włączonym 2FA (TOTP).
// Hasła losowe, zapisane tylko w pliku tego przebiegu.
//
//   node scripts/ci/android-dane.mjs <plik-wyniku.json>
import { createHmac, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { createClient } from '@supabase/supabase-js';

const ALFABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Kod TOTP (RFC 6238: SHA-1, 30 s, 6 cyfr) z sekretu base32. */
export function kodTotp(sekret, teraz = Date.now()) {
  let bity = '';
  for (const znak of sekret.replace(/=+$/, '').toUpperCase()) bity += ALFABET.indexOf(znak).toString(2).padStart(5, '0');
  const klucz = Buffer.from(bity.match(/.{8}/g).map((b) => Number.parseInt(b, 2)));
  const licznik = Buffer.alloc(8);
  licznik.writeBigUInt64BE(BigInt(Math.floor(teraz / 30_000)));
  const skrot = createHmac('sha1', klucz).update(licznik).digest();
  const od = skrot.at(-1) & 0xf;
  return String((skrot.readUInt32BE(od) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

function sprawdz(krok, { data, error }) {
  if (error) throw new Error(`${krok}: ${error.message}`);
  return data;
}

async function zalozKonto(admin, { email, nip, firma }) {
  const haslo = `Test${randomBytes(9).toString('hex')}1`;
  const { user } = sprawdz('konto', await admin.auth.admin.createUser({ email, password: haslo, email_confirm: true, user_metadata: { full_name: 'Anna Testowa' } }));
  const { id } = sprawdz(
    'firma',
    await admin
      .from('tenants')
      .insert({
        name: firma,
        nip,
        is_active: true,
        retention_years: 10,
        created_by_user_id: user.id,
        address_json: { countryCode: 'PL', addressLine1: 'ul. Testowa 1', addressLine2: '00-001 Warszawa' },
      })
      .select('id')
      .single(),
  );
  sprawdz('członkostwo', await admin.from('memberships').insert({ organization_id: id, user_id: user.id, role: 'owner', status: 'active' }));
  sprawdz('aktywna firma', await admin.from('users').update({ last_active_tenant_id: id }).eq('id', user.id));
  return { email, haslo, firma };
}

/** Włącza TOTP na koncie i zwraca sekret (kody liczy obchód). */
async function wlacz2fa(url, klucz, { email, haslo }) {
  const klient = createClient(url, klucz, { auth: { persistSession: false } });
  sprawdz('logowanie', await klient.auth.signInWithPassword({ email, password: haslo }));
  const czynnik = sprawdz('mfa.enroll', await klient.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'obchod' }));
  sprawdz('mfa.verify', await klient.auth.mfa.challengeAndVerify({ factorId: czynnik.id, code: kodTotp(czynnik.totp.secret) }));
  return czynnik.totp.secret;
}

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
  if (!['localhost', '127.0.0.1'].includes(new URL(url).hostname)) throw new Error('dane testowe tylko na lokalnym Supabase');
  const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const zwykle = await zalozKonto(admin, { email: 'android@faktway.test', nip: '1234567890', firma: 'Firma Testowa Android' });
  const z2fa = await zalozKonto(admin, { email: 'android2fa@faktway.test', nip: '9876543210', firma: 'Firma Testowa Kod' });
  const sekret = await wlacz2fa(url, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, z2fa);
  writeFileSync(process.argv[2], JSON.stringify({ zwykle, z2fa: { ...z2fa, sekret } }), { mode: 0o600 });
  console.log('Konta testowe gotowe: zwykłe i z kodem 2FA.');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
