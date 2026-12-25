-- ═══════════════════════════════════════════════════════════════
-- 00287: dokumenty miesiąca z chwili zatwierdzenia (zadanie Z-149).
--
-- KIEDY WGRAĆ: PRZED wdrożeniem. Addytywna: jedna kolumna bez wartości domyślnej i jedna nowa funkcja.
-- Potrzebuje 00271. Aplikacja sprzed tej zmiany działa dalej: woła biuro_zatwierdz_miesiac, której nie ruszamy.
--
-- Kwota wpisana przez biuro sama się nie zmieni, gdy po zatwierdzeniu dojdzie koszt albo faktura. Dlatego razem
-- z zatwierdzeniem zapisujemy, które dokumenty i z jaką kwotą biuro miało na ekranie, a aplikacja porówna je z dzisiejszymi
-- (lib/biuro/dokumenty-po-zatwierdzeniu.ts). Listę podaje aplikacja, więc dokument, który wpadł w trakcie zapisu, też wyjdzie na jaw.
--
-- W liście jest czas zatwierdzenia. Gdy miesiąc zatwierdzi potem poprzednie wydanie aplikacji, czas w liście jest
-- inny niż w wierszu i aplikacja jej nie używa.
--
-- Listę czyta tylko biuro (polityka biuro_miesiace_select z 00244). Dziennik, który widzi klient, jej nie ma.
-- ═══════════════════════════════════════════════════════════════

ALTER TABLE public.biuro_miesiace ADD COLUMN IF NOT EXISTS zatwierdzone_dokumenty JSONB;

CREATE OR REPLACE FUNCTION public.biuro_zatwierdz_miesiac_z_dokumentami(
  p_tenant UUID,
  p_miesiac DATE,
  p_kwoty JSONB,
  p_dokumenty JSONB
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_wersja INTEGER;
BEGIN
  -- Dostęp, warunki, blokada miesiąca i dziennik są w tej funkcji. Jej odmowa kończy także tę.
  v_wersja := public.biuro_zatwierdz_miesiac(p_tenant, p_miesiac, p_kwoty);

  -- Zła lista cofa całe zatwierdzenie. Dwa osobne IF, bo SQL nie obiecuje kolejności warunków w OR.
  IF jsonb_typeof(p_dokumenty -> 'koszty') IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_dokumenty -> 'sprzedaz') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_documents' USING ERRCODE = '22023';
  END IF;
  -- Id to UUID, kwota to całe grosze albo null (nieznana), a waluta stoi tylko przy koszcie: tekst albo null (nieznana).
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements((p_dokumenty -> 'koszty') || (p_dokumenty -> 'sprzedaz')) AS e
     WHERE COALESCE(e.value ->> 'id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        OR COALESCE(jsonb_typeof(e.value -> 'kwota_gr'), '') NOT IN ('number', 'null')
        OR COALESCE(e.value ->> 'kwota_gr', '0') !~ '^-?\d{1,16}$'
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_dokumenty -> 'koszty') AS e
     WHERE COALESCE(jsonb_typeof(e.value -> 'waluta'), '') NOT IN ('string', 'null')
  ) THEN
    RAISE EXCEPTION 'invalid_documents' USING ERRCODE = '22023';
  END IF;

  -- Firma ma jeden wiersz na miesiąc (biuro_miesiace_tenant_miesiac_key, UNIQUE (tenant_id, miesiac) z 00244). Po zmianie
  -- biura funkcja wyżej wpisała w nim obecne biuro, a poprzednie przestało go widzieć (biuro_miesiace_select), więc
  -- lista zawsze należy do biura, które właśnie zatwierdziło. Ten wiersz funkcja wyżej zapisuje przy każdym
  -- zatwierdzeniu, także przy tych samych kwotach, i trzyma go do końca transakcji.
  UPDATE public.biuro_miesiace AS bm
     SET zatwierdzone_dokumenty = jsonb_build_object(
           'zatwierdzono_o', bm.zatwierdzono_o,
           'koszty', p_dokumenty -> 'koszty',
           'sprzedaz', p_dokumenty -> 'sprzedaz'
         )
   WHERE bm.tenant_id = p_tenant AND bm.miesiac = p_miesiac;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval_not_saved' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_wersja;
END;
$$;

COMMENT ON COLUMN public.biuro_miesiace.zatwierdzone_dokumenty IS
  '00287: dokumenty z ekranu biura w chwili zatwierdzenia: {zatwierdzono_o, koszty: [{id, kwota_gr, waluta}], sprzedaz: [{id, kwota_gr}]}. NULL: zatwierdzono przed 00287.';
COMMENT ON FUNCTION public.biuro_zatwierdz_miesiac_z_dokumentami(UUID, DATE, JSONB, JSONB) IS
  '00287: biuro_zatwierdz_miesiac i zapis listy dokumentów w jednej transakcji. Tylko pracownik biura z aktywnym membership w firmie.';

-- Supabase nadaje EXECUTE rolom jawnie, samo FROM PUBLIC nic nie odbiera (AUD-30).
REVOKE ALL ON FUNCTION public.biuro_zatwierdz_miesiac_z_dokumentami(UUID, DATE, JSONB, JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.biuro_zatwierdz_miesiac_z_dokumentami(UUID, DATE, JSONB, JSONB) TO authenticated;

NOTIFY pgrst, 'reload schema';
