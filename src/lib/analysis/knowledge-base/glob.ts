/**
 * Dependency-free path glob matcher safe for both server and client bundles.
 * Semantics match SQL public.kb_glob_to_regex(p_glob) in
 * supabase/migrations/009_knowledge_base.sql.
 */

/**
 * Convert a path glob to an anchored RegExp with the exact semantics of
 * SQL public.kb_glob_to_regex(p_glob).
 */
export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^$(){}|[\]\\]/g, "\\$&");
  const pattern = escaped
    .replaceAll("**/", "\u0001")
    .replaceAll("**", "\u0002")
    .replaceAll("*", "[^/]*")
    .replaceAll("?", "[^/]")
    .replaceAll("\u0001", "(.*/)?")
    .replaceAll("\u0002", ".*");
  return new RegExp(`^${pattern}$`);
}
