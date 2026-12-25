/**
 * Czy jest już tabela dni wykonania (`zaliczki_wykonanie`, 00268). Dochodzi w następnym PR z polem na stronie faktury,
 * i ten sam PR usuwa ten plik: test wymaga, żeby stała zgadzała się z treścią migracji. Przy `false` księga nie pyta o dni,
 * bo nikt ich jeszcze nie wpisał; przy `true` brak tabeli to błąd odczytu, a nie księga bez dni.
 */
export const JEST_TABELA_DNI_WYKONANIA: boolean = false;
