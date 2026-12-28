import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

/**
 * Udane logowanie woła `revalidatePath('/', 'layout')`, a Next pobiera wtedy od nowa wszystkie linki widoczne na stronie logowania,
 * już z sesją. „/” i „/register” proxy przekierowuje zalogowanego do panelu, więc przeglądarka pobierała przy logowaniu dwa razy
 * panel, którego nikt nie otworzył. Czasem kończyło się to błędem w konsoli i czerwonym zestawem dymnym (27.12.2026, trzy razy na cztery).
 */

const linki = vi.hoisted(() => [] as { href: string; prefetch: unknown }[]);

vi.mock('next/link', () => ({
  default: ({ href, prefetch, children }: { href: string; prefetch?: unknown; children?: ReactNode }) => {
    linki.push({ href, prefetch });
    return <a href={href}>{children}</a>;
  },
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/lib/auth/oauth-providers', () => ({ isGoogleLoginEnabled: async () => true }));
vi.mock('@/components/auth/turnstile-widget', () => ({ TurnstileWidget: () => null }));
vi.mock('@/app/(auth)/login/actions', () => ({ loginWithEmail: vi.fn(), loginWithGoogle: vi.fn() }));
vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }));

const { default: LoginPage } = await import('@/app/(auth)/login/page');

beforeEach(() => void (linki.length = 0));

it.each(['/', '/register'])('strona logowania nie pobiera z wyprzedzeniem „%s”, bo zalogowanego proxy stamtąd przekierowuje', async (href) => {
  renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve({}) }));
  const doTegoAdresu = linki.filter((l) => l.href === href);
  expect(doTegoAdresu.length).toBeGreaterThan(0);
  expect(doTegoAdresu.map((l) => l.prefetch)).toEqual(doTegoAdresu.map(() => false));
});
