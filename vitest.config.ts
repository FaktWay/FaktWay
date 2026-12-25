import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  // Vite też potrafi ładować pliki .env; testy lokalne nie dziedziczą sekretów apki.
  envDir: false,
  // Testy strony czytają czyste pliki aplikacji z `mobile/src` (tests/unit/mobile-*).
  // Bez tego Vite przy ich transformacji szuka najbliższego tsconfig, czyli
  // `mobile/tsconfig.json` z `expo/tsconfig.base`, a w CI strony paczek aplikacji
  // nie ma (TSCONFIG_ERROR). Główny tsconfig to i tak jedyny inny w repo.
  tsconfig: resolve(__dirname, 'tsconfig.json'),
  // Path alias `@/*` zgodny z tsconfig.json (`baseUrl: ".", paths: { "@/*": ["./*"] }`).
  // Bez tego testy nie mogą importować z `@/lib/...` — vitest sam tego nie czyta z tsconfig.
  resolve: {
    // Hooki aplikacji (`mobile/src/stan`) mają działać na tym samym Reakcie co test: po instalacji
    // paczek w `mobile/` leży tam druga kopia, a w CI strony nie ma żadnej.
    dedupe: ['react'],
    alias: {
      '@': resolve(__dirname, '.'),
      // Paczek aplikacji CI strony nie instaluje; test hooka podstawia własne zachowanie przez `vi.mock`.
      'expo-router': resolve(__dirname, 'tests/stubs/aplikacja.ts'),
      'react-native': resolve(__dirname, 'tests/stubs/aplikacja.ts'),
      // `server-only` rzuca wyjątek poza warunkiem `react-server` (ustawianym
      // przez Next.js, a w workerze hakiem lib/jobs/server-only-hook.mjs — RUN-01).
      // Testy jobów importują kod serwerowy, więc podstawiamy pusty moduł.
      'server-only': resolve(__dirname, 'tests/stubs/server-only.ts'),
    },
  },
  test: {
    include: ['tests/**/*.test.{ts,tsx}'],
    exclude: ['tests/rls-isolation.test.ts', 'tests/rls-uprawnienia.test.ts'],
    environment: 'node',
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    // Od #63 kod KSeF bez jawnego środowiska zatrzymuje się (brak domyślnego
    // „test” w produkcji). W testach domyślnie „test”; testy braku zmiennej
    // i produkcji ustawiają ją same przez vi.stubEnv.
    env: { KSEF_ENV: 'test' },
    pool: 'forks',
    // Jeden worker utrzymuje stabilny profil pamięci testów lokalnych.
    fileParallelism: false,
    maxWorkers: 1,
  },
});
