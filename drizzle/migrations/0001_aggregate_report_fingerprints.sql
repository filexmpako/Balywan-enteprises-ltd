CREATE OR REPLACE FUNCTION public.daily_transactions_fingerprint(p_period text DEFAULT NULL)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
 SELECT count(*)::text || ':' || md5(coalesce(string_agg(md5(jsonb_build_array(record_id, upload_id, amount, bucket, owner_id, attributed_owner_id, matched_via, raw)::text), '' ORDER BY record_id), ''))
 FROM public.daily_transaction_records
 WHERE is_active = true AND (p_period IS NULL OR reporting_period = p_period);
$$;
REVOKE ALL ON FUNCTION public.daily_transactions_fingerprint(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.daily_transactions_fingerprint(text) TO authenticated, service_role;
CREATE OR REPLACE FUNCTION public.weekly_servicing_summaries()
RETURNS TABLE(week text, months text[], rows bigint, fingerprint text)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
 SELECT reporting_week::text,
 coalesce(array_agg(DISTINCT reporting_month::text ORDER BY reporting_month::text) FILTER (WHERE reporting_month IS NOT NULL AND reporting_month <> ''), ARRAY[]::text[]),
 count(*),
 count(*)::text || ':' || md5(string_agg(md5(jsonb_build_array(id, reporting_month, owner_id, owner_name, msisdn, wakala_status, servicing_txns, servicing_val, raw)::text), '' ORDER BY id))
 FROM public.weekly_servicing_records
 WHERE reporting_week IS NOT NULL AND reporting_week <> ''
 GROUP BY reporting_week ORDER BY reporting_week;
$$;
REVOKE ALL ON FUNCTION public.weekly_servicing_summaries() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.weekly_servicing_summaries() TO authenticated, service_role;