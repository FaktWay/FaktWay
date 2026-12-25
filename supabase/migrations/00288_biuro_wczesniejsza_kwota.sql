-- ═══════════════════════════════════════════════════════════════
-- 00288: ostatnia wcześniej wysłana kwota dla klienta biura (zadanie Z-139).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa funkcja, bez zmiany
-- tabel, danych i istniejących funkcji. Potrzebuje 00245.
--
-- Biuro wysłało 1 122,74 zł, a potem 1 222,74 zł. RLS (moje_wyslane_kwoty, 00245)
-- pokazuje klientowi tylko nową kwotę, a moje_poprzednio_zaplacone (00250) zna
-- tylko oznaczone jako zapłacone. Kto zapłacił w banku i tego nie oznaczył, nie
-- wiedziałby, że kwota jest poprawiona, i mógłby zapłacić drugi raz całość.
--
-- Funkcja oddaje dla każdego rodzaju z podanej wysłanej wersji ostatnią wcześniej
-- wysłaną kwotę, inną niż w tej wersji, z dniem wysłania i dniem oznaczenia
-- zapłaty (albo NULL). Ta sama kwota wysłana drugi raz i pierwsza wysłana wersja
-- niczego nie dają. Różnicy nie liczy: o dopłacie albo zwrocie mówi biuro.
--
-- Wersję podaje wołający, jak w 00250. Wersja zatwierdzona i niewysłana daje pustą
-- listę, tak samo jak nieistniejąca, a jako wcześniejsza jest pomijana.
-- Firma tylko z aktywnego członkostwa zalogowanego (get_current_tenant_id, 00037).
-- Działa też po odejściu biura, jak 00250 i RLS kwot: to dane tej samej firmy. Aplikacja
-- ich wtedy nie dostaje, bo nie ma już biura, które można zapytać (lib/api/mobile/kwoty-biura.ts).
-- ═══════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.moje_wczesniej_wyslane(p_miesiac DATE, p_wersja INTEGER)
RETURNS TABLE (rodzaj TEXT, kwota_gr BIGINT, wyslano_o TIMESTAMPTZ, zaplacono_o TIMESTAMPTZ)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT k.rodzaj, p.kwota_gr, p.wyslano_o, p.zaplacono_o
    FROM public.biuro_kwoty AS k
   CROSS JOIN LATERAL (
     SELECT w.kwota_gr, w.wyslano_o, w.zaplacono_o
       FROM public.biuro_kwoty AS w
      WHERE w.tenant_id = k.tenant_id AND w.miesiac = k.miesiac AND w.rodzaj = k.rodzaj
        AND w.wersja < k.wersja AND w.wyslano_o IS NOT NULL
        AND w.kwota_gr <> k.kwota_gr
      ORDER BY w.wersja DESC
      LIMIT 1
   ) AS p
   WHERE k.tenant_id = (SELECT public.get_current_tenant_id())
     AND k.miesiac = p_miesiac AND k.wersja = p_wersja
     AND k.wyslano_o IS NOT NULL;
$$;

COMMENT ON FUNCTION public.moje_wczesniej_wyslane(DATE, INTEGER) IS
  '00288: dla wysłanej wersji kwot aktywnej firmy: ostatnia wcześniej wysłana kwota tego rodzaju, inna niż obecna, także bez oznaczonej zapłaty.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.moje_wczesniej_wyslane(DATE, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.moje_wczesniej_wyslane(DATE, INTEGER) TO authenticated;

NOTIFY pgrst, 'reload schema';
