import { createFakeSyncClient } from "./fake-sync-supabase.mjs";

export async function createClient() {
  return createFakeSyncClient();
}

export function isSupabaseConfigured() {
  return true;
}
