'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { cookies, headers } from 'next/headers';
import { logAudit } from '@/lib/audit/log';
import { forgetFirstTouchCookie } from '@/lib/analytics/attribution-server';
import { ANALYTICS_EVENTS } from '@/lib/analytics/events';
import { trackServer } from '@/lib/analytics/server';
import {
  clearedCookieOptions,
  PASSKEY_OFFER_COOKIE,
  passkeyOfferCookieOptions,
  REMEMBER_ME_COOKIE,
  REMEMBER_ME_VALUE,
  rememberMeCookieOptions,
} from '@/lib/auth/device-cookies';
import { getClientIp } from '@/lib/auth/get-client-ip';
import { isAuthRateLimited, isAuthServiceFailure, logAuthServiceFailure } from '@/lib/auth/gotrue-errors';
import { isGoogleLoginEnabled } from '@/lib/auth/oauth-providers';
import { isPhoneUserAgent } from '@/lib/auth/phone-user-agent';
import { readAccessTokenFacts, sessionAuditMetadata } from '@/lib/auth/sessions/access-token';
import { requestNewLoginCheck } from '@/lib/auth/sessions/new-login-check';
import { checkLoginRateLimit } from '@/lib/rate-limit/auth';
import { isHoneypotTripped } from '@/lib/security/honeypot';
import { checkBotBeforeGoTrue, isGoTrueCaptchaRejection } from '@/lib/security/bot-check';
import { celPoLogowaniu } from '@/lib/biuro/dostep';
import { createClient } from '@/lib/supabase/server';
import { zapamietajFirmePoLogowaniu } from '@/lib/supabase/wybor-firmy';
import { signOutCurrentSession } from '@/lib/auth/sign-out';

/** Wybór z tego logowania zastępuje poprzedni: odznaczone pole działa od razu. */
async function applyRememberMe(remember: boolean): Promise<void> {
  const store = await cookies();
  if (remember) store.set(REMEMBER_ME_COOKIE, REMEMBER_ME_VALUE, rememberMeCookieOptions());
  else store.set(REMEMBER_ME_COOKIE, '', clearedCookieOptions());
}

/**
 * Server Action: logowanie email+hasło.
 * Na błąd → redirect na /login z query `?error=...`.
 * Na sukces → redirect na /dashboard (pulpit aplikacji), a pracownik biura do /biuro.
 */
export async function loginWithEmail(formData: FormData): Promise<void> {
  const email = String(formData.get('email') ?? '').trim().toLowerCase();
  const password = String(formData.get('password') ?? '');

  if (!email || !password) {
    redirect('/login?error=missing_fields');
  }

  // Pole-pułapka: człowiek go nie widzi, prosty bot wypełnia. Przed
  // Turnstile, żeby taki bot nie kosztował nawet zapytania do Cloudflare.
  if (isHoneypotTripped(formData)) {
    redirect('/login?error=bot_check_failed');
  }

  const ip = await getClientIp();

  // Bot protection PRZED rate-limit i Supabase call. Przy włączonym
  // AUTH_CAPTCHA_IN_GOTRUE token sprawdza GoTrue (`captchaToken` niżej).
  // Bypass: LOAD_TEST_MODE=true + nagłówek x-turnstile-bypass (nigdy na prod) — Faza 28.
  const bot = await checkBotBeforeGoTrue(formData, ip, { allowLoadTestBypass: true });
  if (!bot.ok) {
    redirect('/login?error=bot_check_failed');
  }

  // Anti brute-force / credential stuffing — sprawdzamy PRZED Supabase
  // żeby nawet nieprawidłowy email nie liczył się jako kosztowny call.
  const rl = await checkLoginRateLimit(ip, email);
  if (!rl.allowed) {
    redirect(`/login?error=rate_limited&retry=${rl.retryAfter}`);
  }

  const supabase = await createClient();
  const { data: signInData, error } = await supabase.auth.signInWithPassword({
    email,
    password,
    ...(bot.captchaToken ? { options: { captchaToken: bot.captchaToken } } : {}),
  });

  if (error) {
    // Odmowa captcha przychodzi z GoTrue jako 500, więc najpierw ona.
    if (isGoTrueCaptchaRejection(error)) redirect('/login?error=bot_check_failed');
    // Limit (429) i awaria GoTrue to nie „złe hasło” (plan skalowania 3000,
    // sesja 7): klient, który ponawia hasło, tylko dokłada prób.
    if (isAuthServiceFailure(error)) {
      logAuthServiceFailure('login', error);
      redirect(isAuthRateLimited(error) ? '/login?error=auth_busy' : '/login?error=auth_unavailable');
    }
    redirect('/login?error=invalid_credentials');
  }

  await applyRememberMe(formData.get('remember') !== null);
  // Jednorazowa propozycja „Włącz logowanie biometrią” w panelu (PasskeyEnrollOffer).
  if (isPhoneUserAgent((await headers()).get('user-agent'))) {
    (await cookies()).set(PASSKEY_OFFER_COOKIE, '1', passkeyOfferCookieOptions());
  }

  const {
    data: { user: signedIn },
  } = await supabase.auth.getUser();
  if (signedIn) {
    const { data: row } = await supabase
      .from('users')
      .select('last_active_tenant_id')
      .eq('id', signedIn.id)
      .maybeSingle();
    // `session_id` łączy ten wpis z sesją na liście urządzeń (00174): GoTrue zapisuje
    // w `auth.sessions` nagłówki serwera, a przeglądarka i adres są w tym wpisie.
    const { sessionId } = readAccessTokenFacts(signInData?.session?.access_token);
    await logAudit({
      action: 'auth.login',
      tenantId: row?.last_active_tenant_id ?? null,
      userId: signedIn.id,
      metadata: { method: 'password', ...sessionAuditMetadata(sessionId) },
    });
    await requestNewLoginCheck({ userId: signedIn.id, sessionId });
    await trackServer({
      userId: signedIn.id,
      event: ANALYTICS_EVENTS.loginCompleted,
      properties: { method: 'password' },
    });
  }

  revalidatePath('/', 'layout');

  // 2FA gate — jeśli user ma TOTP factor, signInWithPassword daje AAL1.
  // Przekierowujemy do challenge zamiast bezpośrednio do dashboard.
  const { data: aal } =
    await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal?.currentLevel === 'aal1' && aal?.nextLevel === 'aal2') {
    redirect('/login/two-factor');
  }

  const [cel] = await Promise.all([
    celPoLogowaniu(supabase, '/dashboard'),
    signedIn ? zapamietajFirmePoLogowaniu(supabase, signedIn.id) : undefined,
  ]);
  redirect(cel);
}

/**
 * Server Action: inicjacja logowania przez Google.
 * Przekierowuje do Google → Google do /auth/callback.
 * Przy wyłączonym dostawcy w GoTrue wraca z komunikatem zamiast wysyłać
 * klienta na błąd JSON z GoTrue (`lib/auth/oauth-providers.ts`).
 */
export async function loginWithGoogle(): Promise<void> {
  if (!(await isGoogleLoginEnabled())) {
    redirect('/login?error=oauth_disabled');
  }

  const headersList = await headers();
  const origin = headersList.get('origin') ?? process.env.NEXT_PUBLIC_APP_URL;

  // Pole „Zapamiętaj mnie” jest w formularzu e-mail, więc tu decyduje jego domyślna
  // wartość: telefon tak, komputer nie.
  await applyRememberMe(isPhoneUserAgent(headersList.get('user-agent')));

  const supabase = await createClient();
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: `${origin}/auth/callback`,
    },
  });

  if (error || !data.url) {
    redirect('/login?error=oauth_failed');
  }

  redirect(data.url);
}

/**
 * Server Action: wylogowanie.
 */
export async function signOut(): Promise<void> {
  const result = await signOutCurrentSession();
  if (!result.localSessionCleared) throw new Error('Nie udało się wylogować tej przeglądarki. Spróbuj ponownie.');
  await forgetFirstTouchCookie();
  if (result.userId) {
    await logAudit({
      action: 'auth.logout', tenantId: null, userId: result.userId,
      metadata: { local_session_cleared: true, global_sign_out_confirmed: result.globalSignOutConfirmed },
    });
  }
  revalidatePath('/', 'layout');
  redirect(result.globalSignOutConfirmed ? '/login' : '/login?notice=logout_local_only');
}
