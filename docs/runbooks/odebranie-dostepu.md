# Odebranie dostępu osobie, która odchodzi z projektu

Pierwsze użycie: 19.12.2026, etap 0, zadanie A2 (`docs/budowa/etap-0.md`),
konto GitHub `masloigor`. Runbook nadaje się do każdego następnego odejścia.

Zasada: nie wiemy, co ta osoba widziała, więc zakładamy, że znała wszystko,
do czego jej konto miało dostęp. Najpierw zamykamy drzwi (kroki 1 do 4),
potem zmieniamy klucze (krok 5). Klika właściciel; agent przygotowuje pliki
w PR i czyta wyniki kontroli.

## Co agent zrobił w plikach (PR etapu 0, A2)

- `filtr/zgody.json`: zostaje tylko konto właściciela, więc straż i workflow
  „Scalanie na etykietę” nie przyjmą już etykiet od odpiętego konta.
- `.github/CODEOWNERS`: konto usunięte z `/lib/flo/`.
- `docs/runbooks/nocny-zespol.md`: noce drugiego konta skreślone
  z harmonogramu.
- `scripts/ops/klucze-ssh-serwerow.sh`: odczyt, kto może wejść na serwery.

## 1. GitHub (5 minut)

1. github.com/orgs/FaktWay/people → konto osoby → **Remove from
   organization**. To odbiera też dostęp do repo, bo konto jest w nim przez
   organizację (19.12 było adminem organizacji i repo).
2. github.com/FaktWay/FaktWay/settings/access → jeśli konto dalej jest na
   liście (bezpośredni współpracownik): **Remove**. Przy okazji przejrzyj
   resztę listy: każde konto, którego nie rozpoznajesz, usuń tak samo.
3. github.com/organizations/FaktWay/settings/personal-access-tokens →
   zakładka aktywnych tokenów → każdy token tej osoby: **Revoke**.
4. github.com/FaktWay/FaktWay/settings/keys (Deploy keys) i
   github.com/FaktWay/FaktWay/settings/hooks (Webhooks): usuń wszystko,
   czego nie dodałeś sam. 19.12 obie listy były puste.
5. github.com/organizations/FaktWay/settings/installations: zostaw aplikacje,
   które sam zainstalowałeś (Claude, Renovate). Inne: **Uninstall**.
6. Sekrety repo, które konto admina mogło odczytać przez workflow:
   `CLAUDE_CODE_OAUTH_TOKEN` i `SCAL_TOKEN`. Zmieniasz je w kroku 5.

## 2. Nocny zespół (3 minuty)

Zadanie cykliczne na koncie tej osoby w claude.ai/code nie jest w Twoich
rękach. Po kroku 1 jego sesje nie mają prawa zapisu w repo, a do tego noce
stoją (`NOCNY_STOP=1`, etykieta `nocny:stop` na zgłoszeniu #810).

1. Telegram → @BotFather → `/revoke` → bot nocy (`faktway_noc_bot`). Nowy
   token wpisz tylko w środowisku swojego konta w claude.ai/code
   (`NOCNY_TELEGRAM_TOKEN`), nie w czacie i nie w repo.
2. W tym samym środowisku z `TELEGRAM_CHAT_IDS` usuń identyfikator czatu tej
   osoby, zostaw tylko swój.

## 3. Serwery i panele infrastruktury (15 minut)

1. Kto może wejść na serwery:

   ```bash
   ./scripts/ops/klucze-ssh-serwerow.sh
   ```

   Każdy klucz, którego nie rozpoznajesz, usuń: w zwykłym Terminalu
   `ssh` na serwer, `nano /root/.ssh/authorized_keys`, skasuj linię.
   Nie kasuj klucza, którym się właśnie łączysz.
2. Jeśli ta osoba miała kiedyś `.agents/infra.env` i wspólny klucz SSH (`$K`):
   zrób nowy klucz (`ssh-keygen -t ed25519`), dopisz go na trzech serwerach,
   sprawdź logowanie nowym, usuń stary z `authorized_keys`, wpisz ścieżkę
   nowego w `.agents/infra.env`.
3. Hetzner Cloud → projekt → **Security → Members**: usuń osobę. Tamże
   **API tokens**: usuń tokeny, których nie rozpoznajesz.
4. Panel Coolify (tunel z `docs/runbooks/coolify-pulapki.md`) → **Team →
   Members**: usuń osobę; **Keys & Tokens → API tokens**: usuń tokeny, których
   nie rozpoznajesz.
5. Konsola MinIO na `ops-1`: konta i klucze dostępu, których nie rozpoznajesz.

## 4. Konta u dostawców (15 minut)

W każdym panelu: **Members / Team / Users** → usuń osobę, jeśli tam jest.
Lista z mapy w `rotacja-kluczy.md`: Resend, Cloudflare (Turnstile, domena),
Slack, Google Cloud (klient OAuth), Stripe, Sentry, PostHog, Anthropic
Console, rejestrator domeny, Healthchecks. Do tego wspólne konta, do których
osoba znała hasło (menedżer haseł): zmień hasło i włącz 2FA na swoje
urządzenie.

## 5. Zmiana kluczy i sekretów

1. Całość według `docs/runbooks/rotacja-kluczy.md`, w jego kolejności: 0
   przygotowanie, 1a do 1f, 2, 3 (`JWT_SECRET`, przerwa w nocy), 4 (klucz
   szyfrowania danych KSeF), potem tabela z sekcji 5 (Anthropic, Stripe,
   Telegram bot operatorów, Sentry). Po każdym kroku
   `./scripts/ops/rotacja-kluczy.sh`. `docs/runbooks/key-rotation.md` jest
   nieaktualny (Vercel, Inngest): z niego bierz tylko to, czego nie ma w
   pierwszym runbooku.
2. GitHub, sekret `CLAUDE_CODE_OAUTH_TOKEN`: w Terminalu `claude setup-token`
   na swoim koncie, potem github.com/FaktWay/FaktWay/settings/secrets/actions
   → `CLAUDE_CODE_OAUTH_TOKEN` → **Update**. Stary token unieważnij na
   claude.ai (ustawienia konta, aktywne tokeny).
3. GitHub, sekret `SCAL_TOKEN`: jeśli był z konta tej osoby, usuń go teraz
   (scalanie w kolejce działa wtedy tylko lokalnie przez `scal-pr.sh`). Jeśli
   był z Twojego konta, unieważnij go w github.com/settings/tokens i wpisz nowy
   według `docs/runbooks/scalanie-pr.md`, krok 4. W etapie 0 (zadanie B4)
   zastąpi go aplikacja GitHub albo nowy, wąski token.

## Po wszystkim

Napisz agentowi „zrobione” i, jeśli coś pominąłeś, co i dlaczego. Agent
odnotuje to w `docs/budowa/etap-0.md` przy A2.
