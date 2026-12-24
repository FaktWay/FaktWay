import type { BrowserContext, Page } from '@playwright/test';
import { createServerClient } from '@supabase/ssr';

import { generateSessionTokens } from './db-seed';

type SsrCookie = { name: string; value: string };

/**
 * Wstrzykuje sesję Supabase do ciasteczek przeglądarki Playwrighta, bez
 * klikania UI logowania w każdym teście. Proxy i strony czytają sesję
 * z ciasteczek `@supabase/ssr` (`sb-<ref>-auth-token`, kodowanie `base64-`,
 * dzielone na części `.0`, `.1`), więc ciasteczka składa ta sama biblioteka:
 * `setSession` na kliencie serwerowym z adapterem, który je zbiera. Dawna
 * wersja kładła sesję do `localStorage`, którego serwer nie widzi (C1).
 *
 * Wywołaj PRZED `page.goto()`. Po tym `goto('/dashboard')` od razu działa.
 */
export async function injectSupabaseSession(
  context: BrowserContext,
  userId: string,
  baseURL: string | undefined,
): Promise<void> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) throw new Error('E2E auth: brak NEXT_PUBLIC_SUPABASE_URL albo NEXT_PUBLIC_SUPABASE_ANON_KEY');
  if (!baseURL) throw new Error('E2E auth: brak baseURL dla ciasteczek sesji');

  const { accessToken, refreshToken } = await generateSessionTokens(userId);

  const jar = new Map<string, string>();
  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll: (): SsrCookie[] => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (cookies) => {
        for (const { name, value } of cookies) {
          if (value) jar.set(name, value);
          else jar.delete(name);
        }
      },
    },
  });
  const { error } = await supabase.auth.setSession({ access_token: accessToken, refresh_token: refreshToken });
  if (error) throw new Error(`E2E auth: setSession: ${error.message}`);
  if (jar.size === 0) throw new Error('E2E auth: @supabase/ssr nie zapisał ciasteczek sesji');

  await context.addCookies(
    [...jar].map(([name, value]) => ({ name, value, url: baseURL, sameSite: 'Lax' as const })),
  );
}

/**
 * Build produkcyjny bez klucza Turnstile odmawia logowania; serwer CI ma
 * LOAD_TEST_MODE, więc nagłówek omija sprawdzenie (`lib/security/turnstile.ts`).
 * Tylko żądania do aplikacji, nie do Supabase.
 */
export async function omijajTurnstile(page: Page, baseURL: string | undefined): Promise<void> {
  const origin = new URL(baseURL ?? 'http://localhost:3100').origin;
  await page.route(
    (url) => url.origin === origin,
    (route) => route.continue({ headers: { ...route.request().headers(), 'x-turnstile-bypass': '1' } }),
  );
}

/**
 * UI-driven login — klikamy w prawdziwy formularz logowania. Wolniejsze niż
 * `injectSupabaseSession`, ale potrzebne do testów samego flow logowania.
 */
export async function loginViaUI(
  page: Page,
  email: string,
  password: string,
): Promise<void> {
  await page.goto('/login');
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.getByRole('button', { name: 'Zaloguj się', exact: true }).click();
  await page.waitForURL(/\/(dashboard|onboarding)/);
}
