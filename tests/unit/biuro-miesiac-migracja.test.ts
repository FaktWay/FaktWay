import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { statusKsef } from '@/lib/dashboard/moi-klienci';
import { RODZAJE_PYTAN_DO_KLIENTA } from '@/lib/flo/functions/pytanie-klienta';

/**
 * 00244 i 00248 bez bazy (Z-017, Z-060): skąd funkcje biorą firmy i kto może je wołać.
 * Zachowanie na prawdziwej bazie: tests/rls-biuro-miesiac.test.ts.
 */
const PLIK = 'supabase/migrations/00244_biuro_miesiace.sql';
const kod = existsSync(PLIK) ? readFileSync(PLIK, 'utf8').replace(/--.*$/gm, '') : '';

const FUNKCJE = {
  moi_klienci_biura: '',
  biuro_stan_miesiaca: 'DATE',
  biuro_oznacz_dokumenty: 'UUID, DATE, BOOLEAN',
  biuro_sprawdz_wyjatek: 'UUID, DATE, TEXT',
};

function cialo(nazwa: string): string {
  const m = new RegExp(`CREATE OR REPLACE FUNCTION public\\.${nazwa}\\([\\s\\S]*?AS \\$\\$([\\s\\S]*?)\\$\\$;`).exec(kod);
  return m?.[0] ?? '';
}

describe('00248: biuro_stan_miesiaca ze środowiskiem KSeF, treść migracji', () => {
  const NOWA = 'supabase/migrations/00248_biuro_stan_miesiaca_srodowisko.sql';
  const nowa = existsSync(NOWA) ? readFileSync(NOWA, 'utf8').replace(/--.*$/gm, '') : '';

  it('kod aplikacji nie usuwa samych danych KSeF, więc potwierdzenie zawsze ma dane (funkcja ich nie sprawdza)', () => {
    const pliki = ['app', 'lib'].flatMap((katalog) =>
      (readdirSync(katalog, { recursive: true }) as string[]).filter((p) => /\.tsx?$/.test(p)).map((p) => join(katalog, p)),
    );
    const zapisy = pliki.filter((p) => readFileSync(p, 'utf8').includes('ksef_credentials_encrypted'));
    expect(zapisy).toContain('lib/ksef/reencrypt-credentials.ts');
    expect(zapisy.filter((p) => /ksef_credentials_encrypted['"]?\s*:\s*null/.test(readFileSync(p, 'utf8')))).toEqual([]);
    // Funkcje w bazie też nie: zapis samego NULL w migracji.
    const migracje = readdirSync('supabase/migrations').map((p) => join('supabase/migrations', p)).filter((p) => p.endsWith('.sql'));
    expect(migracje.filter((p) => /ksef_credentials_encrypted\s*=\s*NULL/i.test(readFileSync(p, 'utf8')))).toEqual([]);
  });

  it('certyfikat wygasa w tej samej chwili co w statusKsef: dopiero po dacie, nie w jej chwili', () => {
    expect(nowa).toContain('t.ksef_certificate_expiry < now()');
    const chwila = '2026-11-10T10:00:00.000Z';
    const firma = {
      has_ksef_credentials: true, ksef_verified_at: '2026-01-02T08:00:00Z', ksef_verified_environment: 'test',
      ksef_certificate_expiry: chwila,
    };
    vi.stubEnv('KSEF_ENV', 'test');
    try {
      expect(statusKsef(firma, new Date(chwila))).toBe('polaczono');
      expect(statusKsef(firma, new Date(Date.parse(chwila) + 1))).toBe('certyfikat_wygasl');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('usuwa wersję z jednym argumentem, a nowy argument nie ma wartości domyślnej', () => {
    expect(nowa).toContain('DROP FUNCTION IF EXISTS public.biuro_stan_miesiaca(DATE);');
    expect(nowa).toContain('FUNCTION public.biuro_stan_miesiaca(p_miesiac DATE, p_ksef_environment TEXT)\n');
  });

  it('SECURITY DEFINER, pusty search_path, tylko dla zalogowanych, odświeżony PostgREST', () => {
    expect(nowa).toMatch(/SECURITY DEFINER\s+SET search_path = ''/);
    const podpis = 'public.biuro_stan_miesiaca(DATE, TEXT)';
    expect(nowa).toContain(`REVOKE ALL ON FUNCTION ${podpis} FROM PUBLIC, anon, authenticated, service_role;`);
    expect(nowa.match(/GRANT [^;]+;/g)).toEqual([`GRANT EXECUTE ON FUNCTION ${podpis} TO authenticated;`]);
    expect(nowa).toContain("NOTIFY pgrst, 'reload schema';");
  });

  it('firmy tylko z moi_klienci_biura, a każda tabela z ich danymi łączy się z tą listą', () => {
    expect(nowa).toMatch(/FROM public\.moi_klienci_biura\(\)/);
    expect(nowa).not.toMatch(/public\.(biuro_klienci|biuro_pracownicy|memberships)\b/);
    for (const tabela of ['flo_proposals', 'expenses', 'invoices']) {
      expect(nowa).toMatch(
        new RegExp(`FROM public\\.${tabela} AS (\\w+)\\s+JOIN firmy AS f ON f\\.tenant_id = \\1\\.tenant_id`),
      );
    }
  });

  it('te same rodzaje pytań co w aplikacji', () => {
    const lista = /q\.kind IN \(([^)]*)\)/.exec(nowa)?.[1] ?? '';
    expect([...lista.matchAll(/'([^']+)'/g)].map((m) => m[1])).toEqual([...RODZAJE_PYTAN_DO_KLIENTA]);
  });
});

describe('00244: stan miesiąca klientów biura, treść migracji', () => {
  it.each(Object.entries(FUNKCJE))('%s: SECURITY DEFINER, pusty search_path, tylko dla zalogowanych', (nazwa, argumenty) => {
    expect(cialo(nazwa)).toMatch(/SECURITY DEFINER\s+SET search_path = ''/);
    const podpis = `public.${nazwa}(${argumenty})`;
    expect(kod).toContain(`REVOKE ALL ON FUNCTION ${podpis} FROM PUBLIC, anon, authenticated, service_role;`);
    expect(kod).toContain(`GRANT EXECUTE ON FUNCTION ${podpis} TO authenticated;`);
  });

  it('firmy pochodzą tylko z moi_klienci_biura: biuro zalogowanego i jego aktywne membership', () => {
    const zrodlo = cialo('moi_klienci_biura');
    expect(zrodlo).toMatch(/p\.user_id = auth\.uid\(\)/);
    expect(zrodlo).toMatch(/m\.user_id = p\.user_id AND m\.status = 'active'/);
    for (const nazwa of ['biuro_stan_miesiaca', 'biuro_oznacz_dokumenty', 'biuro_sprawdz_wyjatek']) {
      expect(cialo(nazwa), nazwa).toMatch(/FROM public\.moi_klienci_biura\(\)/);
      expect(cialo(nazwa), nazwa).not.toMatch(/public\.(biuro_klienci|biuro_pracownicy|memberships)\b/);
    }
    // Każda tabela z danymi firm łączy się z tą listą.
    for (const tabela of ['flo_proposals', 'expenses', 'invoices']) {
      expect(cialo('biuro_stan_miesiaca')).toMatch(
        new RegExp(`FROM public\\.${tabela} AS (\\w+)\\s+JOIN firmy AS f ON f\\.tenant_id = \\1\\.tenant_id`),
      );
    }
  });

  it('pytania do klienta to dokładnie pięć rodzajów kart', () => {
    const lista = /q\.kind IN \(([^)]*)\)/.exec(kod)?.[1] ?? '';
    expect([...lista.matchAll(/'([^']+)'/g)].map((m) => m[1])).toEqual([
      'expense.review', 'expense.rule', 'expense.missing', 'payment.unknown', 'expense.vehicle',
    ]);
  });

  it('sesja użytkownika dostaje do tabeli tylko odczyt', () => {
    expect(kod).toMatch(/ALTER TABLE public\.biuro_miesiace ENABLE ROW LEVEL SECURITY;/);
    expect(kod).toMatch(/REVOKE ALL ON public\.biuro_miesiace FROM PUBLIC, anon, authenticated;/);
    expect(kod.match(/GRANT [A-Z, ]+ ON public\.biuro_miesiace[^;]*;/g)).toEqual([
      'GRANT SELECT ON public.biuro_miesiace TO authenticated;',
    ]);
    expect(kod.match(/CREATE POLICY \w+ ON public\.biuro_miesiace\s+FOR \w+/g)).toHaveLength(1);
  });
});
