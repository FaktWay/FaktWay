-- ═══════════════════════════════════════════════════════════════
-- 00250: poprzednia zapłacona kwota dla klienta biura (zadanie Z-046).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna nowa funkcja, bez zmiany
-- tabel, danych i istniejących funkcji. Potrzebuje 00245.
--
-- Klient zapłacił kwotę, a biuro wysłało inną. RLS (moje_wyslane_kwoty, 00245)
-- pokazuje klientowi tylko nową, więc nie wiedziałby, że poprzednia była
-- zapłacona. Funkcja oddaje dla każdego rodzaju z podanej wysłanej wersji
-- ostatnią wcześniejszą kwotę oznaczoną jako zapłacona, o ile różni się od
-- kwoty z tej wersji. Liczy się ostatnie oznaczenie danej kwoty, także cofnięte
-- w późniejszej wersji. biuro_wyslij_kwoty (00245) przenosi oznaczenie z ostatniej
-- wysłanej wersji o tej samej kwocie, także gdy między nimi była inna kwota bez
-- zapłaty (100 zapłacone, 200, znów 100: zapłacone). Późniejsza wersja z tą samą
-- kwotą i bez zapłaty znaczy więc zawsze, że klient oznaczenie cofnął. Różnicy nie liczy: o dopłacie albo zwrocie mówi biuro.
--
-- Wersję podaje wołający (tę, którą właśnie odczytał), a wysłane wersje się nie
-- zmieniają. Wysłanie nowej między dwoma odczytami nie pomiesza więc kwot.
-- Wersja zatwierdzona i niewysłana daje pustą listę, tak samo jak nieistniejąca.
-- Firma tylko z aktywnego członkostwa zalogowanego (get_current_tenant_id, 00037).
-- ═══════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.moje_poprzednio_zaplacone(p_miesiac DATE, p_wersja INTEGER)
RETURNS TABLE (rodzaj TEXT, kwota_gr BIGINT, zaplacono_o TIMESTAMPTZ)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT k.rodzaj, p.kwota_gr, p.zaplacono_o
    FROM public.biuro_kwoty AS k
   CROSS JOIN LATERAL (
     SELECT w.kwota_gr, w.zaplacono_o
       FROM public.biuro_kwoty AS w
      WHERE w.tenant_id = k.tenant_id AND w.miesiac = k.miesiac AND w.rodzaj = k.rodzaj
        AND w.wersja < k.wersja AND w.wyslano_o IS NOT NULL AND w.zaplacono_o IS NOT NULL
        -- Ta sama kwota później bez zapłaty, także w tej wersji: klient cofnął przeniesione oznaczenie.
        AND NOT EXISTS (
          SELECT 1 FROM public.biuro_kwoty AS c
           WHERE c.tenant_id = w.tenant_id AND c.miesiac = w.miesiac AND c.rodzaj = w.rodzaj
             AND c.kwota_gr = w.kwota_gr AND c.wersja > w.wersja AND c.wersja <= k.wersja
             AND c.wyslano_o IS NOT NULL AND c.zaplacono_o IS NULL
        )
      ORDER BY w.wersja DESC
      LIMIT 1
   ) AS p
   WHERE k.tenant_id = (SELECT public.get_current_tenant_id())
     AND k.miesiac = p_miesiac AND k.wersja = p_wersja
     AND k.wyslano_o IS NOT NULL
     AND p.kwota_gr <> k.kwota_gr;
$$;

COMMENT ON FUNCTION public.moje_poprzednio_zaplacone(DATE, INTEGER) IS
  '00250: dla wysłanej wersji kwot aktywnej firmy: ostatnia wcześniejsza kwota tego rodzaju, którą klient oznaczył jako zapłaconą, gdy różni się od obecnej.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.moje_poprzednio_zaplacone(DATE, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.moje_poprzednio_zaplacone(DATE, INTEGER) TO authenticated;

NOTIFY pgrst, 'reload schema';
