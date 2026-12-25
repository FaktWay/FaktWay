-- Z-077: odpowiedź „dwa różne dokumenty” zapisana przez operatora za klienta. Uruchamia koszt-dwa-dokumenty.sh
-- (zmienne: firma, osoba, a, b, zgloszenie). Każdy z dwóch identyfikatorów to koszt firmy albo jej faktura zakupu z KSeF.
-- W śladzie `user_id` to osoba z firmy, która potwierdziła, a zapis operatora poznaje się po `zrodlo` i `zgloszenie`.
-- „Liczą się oba” wolno zapisać tylko wtedy, gdy oba koszty są dziś w KPiR, jak w `dubel_kosztu_zapisz` (00269). Po
-- „ten sam dokument” jeden z nich jest wyłączony, więc bez tej odmowy koszt i VAT byłyby po cichu za niskie.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE service_role;
-- Blokada w tej samej kolejności co w funkcji z 00269: odpowiedź klienta zapisana w tej chwili nie wejdzie między sprawdzenie a zapis.
SELECT count(*) AS zablokowane FROM (
  SELECT e.id FROM public.expenses AS e WHERE e.tenant_id = :'firma'::uuid AND e.id IN (:'a'::uuid, :'b'::uuid) ORDER BY e.id FOR UPDATE
) AS k \gset
-- Znacznik, bez którego wyzwalacz z 00269 nie przyjmie odpowiedzi o parze.
SELECT set_config('faktway.dubel_kosztu',
  replace(LEAST(:'a'::uuid, :'b'::uuid)::text || GREATEST(:'a'::uuid, :'b'::uuid)::text, '-', ''), true) AS znacznik \gset
WITH dokumenty AS (
  SELECT e.id FROM public.expenses AS e WHERE e.tenant_id = :'firma'::uuid AND e.id IN (:'a'::uuid, :'b'::uuid)
  UNION
  SELECT i.id FROM public.invoices AS i WHERE i.tenant_id = :'firma'::uuid AND i.direction = 'incoming' AND i.id IN (:'a'::uuid, :'b'::uuid)
), para AS (
  SELECT replace(string_agg(d.id::text, '' ORDER BY d.id), '-', '') AS klucz FROM dokumenty AS d HAVING count(*) = 2
), wylaczony AS (
  SELECT 1 FROM public.expenses AS e WHERE e.tenant_id = :'firma'::uuid AND e.id IN (:'a'::uuid, :'b'::uuid) AND e.is_deductible IS NOT TRUE
), osoba AS (
  SELECT m.user_id FROM public.memberships AS m
   WHERE m.organization_id = :'firma'::uuid AND m.user_id = :'osoba'::uuid AND m.status = 'active' AND m.role IN ('owner', 'admin')
), przed AS (
  SELECT o.odpowiedz FROM public.odpowiedzi_ksiegowe AS o, para
   WHERE o.tenant_id = :'firma'::uuid AND o.rodzaj = 'dubel_kosztu' AND o.dotyczy = 'koszt' AND o.dotyczy_id = para.klucz
), zapis AS (
  INSERT INTO public.odpowiedzi_ksiegowe AS o (tenant_id, rodzaj, dotyczy, dotyczy_id, odpowiedz, odpowiedzial)
  SELECT :'firma'::uuid, 'dubel_kosztu', 'koszt', para.klucz, '{"dokument": "rozne"}', osoba.user_id FROM para, osoba
   WHERE NOT EXISTS (SELECT 1 FROM wylaczony)
  ON CONFLICT ON CONSTRAINT odpowiedzi_ksiegowe_jedna_unique
  DO UPDATE SET odpowiedz = EXCLUDED.odpowiedz, odpowiedzial = EXCLUDED.odpowiedzial, odpowiedziano_o = now()
   WHERE o.odpowiedz IS DISTINCT FROM EXCLUDED.odpowiedz
  RETURNING o.id, o.dotyczy_id, o.odpowiedz
), slad AS (
  INSERT INTO public.audit_logs (tenant_id, user_id, action, entity_type, entity_id, metadata)
  SELECT :'firma'::uuid, :'osoba'::uuid, 'ledger_answer.saved', 'ledger_answer', z.id,
         jsonb_build_object('zrodlo', 'operator', 'zgloszenie', :'zgloszenie'::text, 'rodzaj', 'dubel_kosztu', 'dotyczy', 'koszt', 'dotyczyId', z.dotyczy_id,
                            'przed', (SELECT p.odpowiedz FROM przed AS p), 'po', z.odpowiedz)
    FROM zapis AS z
  RETURNING 1
)
SELECT CASE
  WHEN NOT EXISTS (SELECT 1 FROM para) THEN 'ODMOWA: to nie są dwa różne dokumenty tej firmy.'
  WHEN NOT EXISTS (SELECT 1 FROM osoba) THEN 'ODMOWA: ta osoba nie jest właścicielem ani administratorem firmy.'
  WHEN EXISTS (SELECT 1 FROM wylaczony) THEN 'ODMOWA: przy jednym z tych kosztów „Uwzględnij w KPiR” jest wyłączone. Klient włącza je w Kosztach, potem można powtórzyć.'
  WHEN EXISTS (SELECT 1 FROM slad) THEN 'Zapisane: dwa różne dokumenty.'
  ELSE 'Bez zmian: ta odpowiedź już jest zapisana.'
END;
COMMIT;
