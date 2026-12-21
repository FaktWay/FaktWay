import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import vitest from "@vitest/eslint-plugin";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    ".claude/**",
    "public/sw.js",
    "public/sw.js.map",
    // Skrypty k6 (Faza 34) — uruchamiane przez binarny runtime k6, nie Node.
    // Importują moduły `k6/*` i `https://jslib.k6.io/...`, których ESLint
    // projektu nie rozwiązuje. Lintowanie ich tu nie ma sensu.
    "load-tests/**",
    // Aplikacja mobilna (Expo) ma własny eslint i tsconfig: `mobile/`,
    // docs/koordynacja/PLAN-APLIKACJA-MOBILNA.md, sekcja 4.4.
    "mobile/**",
  ]),
  {
    // Reguły React Compiler / React 19 — `set-state-in-effect`, `refs`,
    // `purity` — domyślnie są ERROR w `eslint-config-next`. Wprowadzamy je
    // jako WARN, żeby CI nie blokował legitnych pre-existing wzorców
    // (callback-refs w `nip-validated-input.tsx`, `Date.now()` w
    // defaultach formularzy). Refaktor tych wzorców jest świadomie
    // odłożony do osobnej iteracji — lint pokazuje je w PR-ze, więc nie
    // znikają z radaru. Od 05.11.2026 ostrzeżeń jest zero, a `lint` ma
    // `--max-warnings 0`: każde nowe zatrzymuje CI. Świadomy wyjątek to
    // `eslint-disable-next-line <reguła> -- <powód>` przy jednej linii.
    rules: {
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/refs": "warn",
      "react-hooks/purity": "warn",
      // Argument z „_” na początku jest celowo nieużywany (np. podpis
      // funkcji wspólny z innymi implementacjami): ostrzeżenie byłoby szumem.
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
    },
  },
  {
    // Granica „przykład ↔ prawda” (PLAN-PRAWDZIWE-DANE §5.2): dane przykładowe
    // i atrapa bazy żyją w `lib/demo/*`; spoza tego katalogu (i testów) wolno
    // importować tylko `lib/demo/tryb-danych` — jedno miejsce decyzji, czy
    // strona czyta prawdziwe dane, czy przykład. Pilnuje też test T1
    // (`tests/unit/dane-granica.test.ts`).
    files: ["**/*.{ts,tsx,js,jsx,mjs}"],
    ignores: ["lib/demo/**", "tests/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@/lib/demo/*", "!@/lib/demo/tryb-danych", "**/demo/*", "!**/demo/tryb-danych"],
              message:
                "Dane przykładowe tylko przez @/lib/demo/tryb-danych (kontekstDanych / trybDanych) — PLAN-PRAWDZIWE-DANE §5.2.",
            },
          ],
        },
      ],
    },
  },
  {
    // B5 etapu 0 (docs/budowa/etap-0.md): test z `.only`, `.skip`, bez asercji
    // albo zakomentowany zatrzymuje `pnpm lint`. Sprawdza to
    // `tests/unit/eslint-jakosc-testow.test.ts`. Asercja przez pomocnika liczy
    // się, gdy nazwa zaczyna się od `oczekuj` albo `sprawdz` (nowe pomocniki
    // nazywaj tak); niżej z nazwy pomocniki starsze niż ta reguła.
    files: ["**/*.test.{ts,tsx,js,mjs}"],
    plugins: { vitest },
    rules: {
      "vitest/no-focused-tests": "error",
      "vitest/no-disabled-tests": "error",
      "vitest/no-commented-out-tests": "error",
      "vitest/expect-expect": [
        "error",
        {
          assertFunctionNames: [
            "expect", "expect*", "assert", "assert*", "*.assert", "oczekuj*", "sprawdz*",
            "jedenStan", "bezZgubIDubli", "zadanie", "xsdOk", "zaladowalGlowny", "rejects", "reserveAsOther",
          ],
        },
      ],
    },
  },
  {
    // Pliki E2E (Playwright) używają `use` jako Playwright fixture API —
    // ESLint myli to z React `use` hook. Wyłączamy rules-of-hooks dla
    // wszystkich plików w `e2e/` (poza katalogiem React nie ma).
    files: ["e2e/**/*.ts", "e2e/**/*.tsx"],
    rules: {
      "react-hooks/rules-of-hooks": "off",
    },
  },
]);

export default eslintConfig;
