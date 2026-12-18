-- Edição, exclusão e movimentação atômicas de autoridades importadas e avulsas.
-- Chamada exclusivamente pela Edge Function autenticada (service_role).
CREATE OR REPLACE FUNCTION public.cerimonial_authority_manage(
  p_actor uuid,
  p_action text,
  p_id text DEFAULT NULL,
  p_item jsonb DEFAULT NULL,
  p_ids jsonb DEFAULT NULL,
  p_expected_structure_version bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'cerimonial_private','public','pg_temp'
AS $function$
DECLARE
  v_event_id uuid;
  v_event cerimonial_private.events%rowtype;
  v_count integer;
  v_supplied integer;
  v_distinct integer;
  v_matching integer;
BEGIN
  SELECT event_id INTO v_event_id FROM cerimonial_private.unidades
    WHERE auth_user_id = p_actor AND active AND role = 'unit';
  IF v_event_id IS NULL THEN RAISE EXCEPTION 'Conta não autorizada'; END IF;

  SELECT * INTO v_event FROM cerimonial_private.events
    WHERE id = v_event_id AND active FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Carômetro indisponível'; END IF;
  IF p_expected_structure_version IS NULL OR p_expected_structure_version < 0 THEN
    RAISE EXCEPTION 'Versão estrutural obrigatória';
  END IF;
  IF v_event.structure_version <> p_expected_structure_version THEN
    RETURN jsonb_build_object('ok',false,'conflict',true,'error',
      'O carômetro foi modificado por outro operador. Atualize e tente novamente.');
  END IF;
  IF p_action NOT IN ('edit','delete','reorder') THEN
    RAISE EXCEPTION 'Ação não permitida';
  END IF;
  IF p_action IN ('edit','delete') AND (p_id IS NULL OR length(p_id) > 128 OR length(p_id) = 0) THEN
    RAISE EXCEPTION 'Identificador inválido';
  END IF;

  IF p_action = 'edit' THEN
    IF jsonb_typeof(p_item) IS DISTINCT FROM 'object' OR pg_column_size(p_item) > 500000
       OR (p_item - ARRAY['full_name','war_name','rank_abbr','full_rank','cargo','treatment','photo']) <> '{}'::jsonb
       OR EXISTS (SELECT 1 FROM jsonb_each(p_item) kv WHERE jsonb_typeof(kv.value) <> 'string')
       OR length(trim(coalesce(p_item->>'full_name',''))) NOT BETWEEN 1 AND 200
       OR length(coalesce(p_item->>'war_name','')) > 160
       OR length(coalesce(p_item->>'rank_abbr','')) > 120
       OR length(coalesce(p_item->>'full_rank','')) > 160
       OR length(coalesce(p_item->>'cargo','')) > 600
       OR length(coalesce(p_item->>'treatment','')) > 80
       OR length(coalesce(p_item->>'photo','')) > 450000 THEN
       RAISE EXCEPTION 'Dados de autoridade inválidos';
    END IF;

    UPDATE cerimonial_private.authorities a
      SET payload = a.payload || jsonb_build_object(
        'full_name', trim(p_item->>'full_name'),
        'war_name', coalesce(p_item->>'war_name',''),
        'rank_abbr', coalesce(p_item->>'rank_abbr',''),
        'full_rank', coalesce(p_item->>'full_rank',''),
        'cargo', coalesce(p_item->>'cargo',''),
        'treatment', coalesce(p_item->>'treatment',''),
        'photo', coalesce(p_item->>'photo','')
      ),
      revision = a.revision + 1, updated_at = now()
      WHERE a.event_id = v_event.id AND a.id = p_id;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok',false,'missing',true,'error','Autoridade não encontrada.');
    END IF;
  END IF;

  IF p_action = 'delete' THEN
    DELETE FROM cerimonial_private.authorities
      WHERE event_id = v_event.id AND id = p_id;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok',false,'missing',true,'error','Autoridade não encontrada.');
    END IF;
  END IF;

  IF p_action = 'reorder' OR p_ids IS NOT NULL THEN
    IF jsonb_typeof(p_ids) IS DISTINCT FROM 'array' OR pg_column_size(p_ids) > 300000
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_ids) x WHERE jsonb_typeof(x.value) <> 'string') THEN
      RAISE EXCEPTION 'Ordem inválida';
    END IF;
    SELECT count(*) INTO v_count FROM cerimonial_private.authorities WHERE event_id = v_event.id;
    SELECT count(*), count(DISTINCT v.id), count(a.id)
      INTO v_supplied, v_distinct, v_matching
      FROM jsonb_array_elements_text(p_ids) AS v(id)
      LEFT JOIN cerimonial_private.authorities a ON a.event_id = v_event.id AND a.id = v.id;
    IF v_supplied <> v_count OR v_distinct <> v_count OR v_matching <> v_count THEN
      RAISE EXCEPTION 'A relação de autoridades mudou. Atualize o carômetro.';
    END IF;

    UPDATE cerimonial_private.authorities a SET
      payload = a.payload || jsonb_build_object('order', seq.n, 'subOrder', 0, 'insertedAfterOrder', NULL),
      revision = a.revision + 1, updated_at = now()
    FROM (
      SELECT value AS id, ordinality::integer AS n
      FROM jsonb_array_elements_text(p_ids) WITH ORDINALITY
    ) seq
    WHERE a.event_id = v_event.id AND a.id = seq.id;
  ELSIF p_action = 'delete' THEN
    -- Excluir um cartão não deixa lacunas nem altera as presenças.
    UPDATE cerimonial_private.authorities a SET
      payload = a.payload || jsonb_build_object('order', seq.n, 'subOrder', 0, 'insertedAfterOrder', NULL),
      revision = a.revision + 1, updated_at = now()
    FROM (
      SELECT id, row_number() OVER (
        ORDER BY COALESCE((payload->>'order')::numeric, 0),
                 COALESCE((payload->>'subOrder')::numeric, 0), id
      )::integer AS n
      FROM cerimonial_private.authorities WHERE event_id = v_event.id
    ) seq
    WHERE a.event_id = v_event.id AND a.id = seq.id;
  END IF;

  UPDATE cerimonial_private.events SET
    version = version + 1, structure_version = structure_version + 1, updated_at = now()
    WHERE id = v_event.id RETURNING version,structure_version INTO v_event.version,v_event.structure_version;
  INSERT INTO cerimonial_private.audit(event_id,authority_id,action)
    VALUES (v_event.id,CASE WHEN p_action='reorder' THEN NULL ELSE p_id END,'authority_' || p_action);
  SELECT count(*) INTO v_count FROM cerimonial_private.authorities WHERE event_id=v_event.id;
  RETURN jsonb_build_object('ok',true,'count',v_count,
    'version',v_event.version,'structure_version',v_event.structure_version);
END;
$function$;

REVOKE ALL ON FUNCTION public.cerimonial_authority_manage(uuid,text,text,jsonb,jsonb,bigint)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cerimonial_authority_manage(uuid,text,text,jsonb,jsonb,bigint)
  TO service_role;
