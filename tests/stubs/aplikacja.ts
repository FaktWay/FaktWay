/** Puste `expo-router` i `react-native` dla testów hooków z `mobile/src/stan` (vitest.config.ts). */
export const useIsFocused = (): boolean => true;
export const AppState = { addEventListener: () => ({ remove: () => undefined }) };
