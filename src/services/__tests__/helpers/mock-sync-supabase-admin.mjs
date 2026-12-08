import { createFakeSyncClient } from "./fake-sync-supabase.mjs";

export function createAdminClient() {
  return createFakeSyncClient();
}

export function isAdminClientConfigured() {
  return true;
}
