import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * The service-role client for reads the caller has already been checked for,
 * or `fallback` (the caller's own RLS-scoped client) when this server has no
 * service-role key: staff still read everything through their own client.
 */
export async function privilegedClient(fallback: SupabaseClient<any, any, any>): Promise<SupabaseClient<any, any, any>> {
  try {
    const { supabaseAdmin } = await import('@/integrations/supabase/client.server');
    void supabaseAdmin.from; // creates the client; throws when the key is missing
    return supabaseAdmin as any;
  } catch {
    return fallback;
  }
}

/**
 * The client for a read open to staff and scoped by RLS for everyone else:
 * the service-role client for staff, checked once here, so large reads skip
 * the per-row policy checks; the caller's own client otherwise.
 */
export async function readerFor(
  supabase: SupabaseClient<any, any, any>,
  userId: string,
): Promise<SupabaseClient<any, any, any>> {
  const { data: isStaff } = await supabase.rpc('is_staff', { _user_id: userId });
  return isStaff === true ? privilegedClient(supabase) : supabase;
}
