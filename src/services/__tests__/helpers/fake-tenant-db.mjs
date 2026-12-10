/**
 * In-memory Supabase/PostgREST stand-in for two-user tenant-isolation tests.
 *
 * - Admin client (`makeClient(false)` / `createAdminClient()`) bypasses RLS.
 * - Authenticated/server client (`makeClient(true)` / `createClient()`) models
 *   post-migration-007 RLS: authenticated clients can only SELECT their own
 *   rows, and every INSERT, UPSERT, UPDATE, or DELETE returns a permission
 *   error without mutating data.
 */
import { randomUUID } from "node:crypto";

/** @type {Record<string, Array<Record<string, any>>>} */
export const db = {
  users: [],
  github_installations: [],
  repositories: [],
  pull_requests: [],
  tasks: [],
  analyses: [],
  analysis_findings: [],
  analysis_changed_files: [],
  affected_areas: [],
  risk_factors: [],
  analysis_events: [],
  policy_configurations: [],
};

/** @type {{ userId: string | null }} */
export const session = {
  userId: null,
};

/** @type {Record<string, string[][]>} */
const UNIQUE = {
  github_installations: [["installation_id"]],
  repositories: [["github_repository_id"]],
  pull_requests: [["github_pr_id"], ["repository_id", "number"]],
};

export function resetDb() {
  for (const key of Object.keys(db)) {
    db[key].length = 0;
  }
  session.userId = null;
}

/**
 * @param {string | null | undefined} repoId
 * @param {string | null} uid
 */
function ownsRepo(repoId, uid) {
  return (
    Boolean(uid) &&
    Boolean(repoId) &&
    db.repositories.some(
      (r) => r.id === repoId && r.connected_by_user_id === uid,
    )
  );
}

/**
 * @param {string | null | undefined} prId
 * @param {string | null} uid
 */
function ownsPr(prId, uid) {
  return (
    Boolean(uid) &&
    Boolean(prId) &&
    db.pull_requests.some(
      (p) => p.id === prId && ownsRepo(p.repository_id, uid),
    )
  );
}

/**
 * @param {string | null | undefined} analysisId
 * @param {string | null} uid
 */
function ownsAnalysis(analysisId, uid) {
  return (
    Boolean(uid) &&
    Boolean(analysisId) &&
    db.analyses.some(
      (a) => a.id === analysisId && ownsPr(a.pull_request_id, uid),
    )
  );
}

/** @type {Record<string, (row: Record<string, any>, uid: string | null) => boolean>} */
const RLS_SELECT = {
  users: (r, u) => Boolean(u) && r.id === u,
  github_installations: (r, u) => Boolean(u) && r.connected_by_user_id === u,
  repositories: (r, u) => Boolean(u) && r.connected_by_user_id === u,
  pull_requests: (r, u) => ownsRepo(r.repository_id, u),
  tasks: (r, u) => ownsPr(r.pull_request_id, u),
  analyses: (r, u) => ownsPr(r.pull_request_id, u),
  analysis_findings: (r, u) => ownsAnalysis(r.analysis_id, u),
  analysis_changed_files: (r, u) => ownsAnalysis(r.analysis_id, u),
  affected_areas: (r, u) => ownsAnalysis(r.analysis_id, u),
  risk_factors: (r, u) => ownsAnalysis(r.analysis_id, u),
  analysis_events: (r, u) =>
    (r.analysis_id != null && ownsAnalysis(r.analysis_id, u)) ||
    (r.pull_request_id != null && ownsPr(r.pull_request_id, u)),
  policy_configurations: (r, u) =>
    Boolean(u) &&
    (r.created_by_user_id === u ||
      (r.repository_id != null && ownsRepo(r.repository_id, u))),
};

class QueryBuilder {
  /**
   * @param {string} table
   * @param {boolean} rls
   */
  constructor(table, rls) {
    this.t = table;
    this.rls = rls;
    /** @type {Array<(row: Record<string, any>) => boolean>} */
    this.filters = [];
    /** @type {"select" | "insert" | "upsert" | "update" | "delete"} */
    this.op = "select";
    this.cols = "*";
    /** @type {string | null} */
    this.retCols = null;
    /** @type {number | null} */
    this.lim = null;
    /** @type {[string, boolean] | null} */
    this.ord = null;
    /** @type {"maybe" | "one" | null} */
    this._single = null;
    /** @type {any} */
    this.payload = null;
    /** @type {string[]} */
    this.conflict = [];
  }

  /** @param {string} [cols] */
  select(cols = "*") {
    if (this.op === "select") {
      this.cols = cols;
    } else {
      this.retCols = cols;
    }
    return this;
  }

  /**
   * @param {string} c
   * @param {any} v
   */
  eq(c, v) {
    this.filters.push((r) => r[c] === v);
    return this;
  }

  /**
   * @param {string} c
   * @param {any} v
   */
  neq(c, v) {
    this.filters.push((r) => r[c] !== v);
    return this;
  }

  /**
   * @param {string} c
   * @param {any[]} vs
   */
  in(c, vs) {
    this.filters.push((r) => vs.includes(r[c]));
    return this;
  }

  /**
   * @param {string} c
   * @param {string} op
   * @param {any} v
   */
  not(c, op, v) {
    if (op === "is") {
      this.filters.push((r) =>
        v === null ? r[c] !== null && r[c] !== undefined : r[c] !== v,
      );
    } else if (op === "eq") {
      this.filters.push((r) => r[c] !== v);
    }
    return this;
  }

  /**
   * @param {string} c
   * @param {{ ascending?: boolean }} [o]
   */
  order(c, o = {}) {
    this.ord = [c, o.ascending !== false];
    return this;
  }

  /** @param {number} n */
  limit(n) {
    this.lim = n;
    return this;
  }

  maybeSingle() {
    this._single = "maybe";
    return this;
  }

  single() {
    this._single = "one";
    return this;
  }

  /** @param {Record<string, any> | Array<Record<string, any>>} p */
  insert(p) {
    this.op = "insert";
    this.payload = Array.isArray(p) ? p : [p];
    return this;
  }

  /**
   * @param {Record<string, any> | Array<Record<string, any>>} p
   * @param {{ onConflict?: string }} [o]
   */
  upsert(p, o = {}) {
    this.op = "upsert";
    this.payload = Array.isArray(p) ? p : [p];
    this.conflict = (o.onConflict || "id")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return this;
  }

  /** @param {Record<string, any>} p */
  update(p) {
    this.op = "update";
    this.payload = p;
    return this;
  }

  delete() {
    this.op = "delete";
    return this;
  }

  uid() {
    return session.userId;
  }

  /** @param {Record<string, any>} r */
  canSee(r) {
    if (!this.rls) return true;
    const pol = RLS_SELECT[this.t];
    return typeof pol === "function" ? pol(r, this.uid()) : false;
  }

  /** @param {Record<string, any>} row */
  join(row) {
    const m = /(\w+)!inner\(([^)]*)\)/.exec(this.cols);
    if (!m) return { ...row };
    const rel = m[1];
    const fields = m[2]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (rel === "repositories") {
      const repo = db.repositories.find((r) => r.id === row.repository_id);
      if (!repo || (this.rls && !RLS_SELECT.repositories(repo, this.uid()))) {
        return null;
      }
      return {
        ...row,
        [rel]: Object.fromEntries(fields.map((f) => [f, repo[f]])),
      };
    }
    return { ...row };
  }

  /**
   * @returns {{ data: any, error: { code?: string, message: string } | null }}
   */
  exec() {
    const T = (db[this.t] ??= []);

    // Migration 007: authenticated/anon clients are read-only; all writes are
    // denied at the database privilege/RLS boundary and must go through admin.
    if (this.rls && this.op !== "select") {
      return {
        data: null,
        error: {
          code: "42501",
          message: `permission denied for table "${this.t}"`,
        },
      };
    }

    const now = new Date().toISOString();

    if (this.op === "insert" || this.op === "upsert") {
      const out = [];
      for (const p of this.payload) {
        let existing = null;
        if (this.op === "upsert" && this.conflict.length > 0) {
          existing =
            T.find((r) => this.conflict.every((k) => r[k] === p[k])) ?? null;
        }

        if (!existing) {
          for (const uniqueKeys of UNIQUE[this.t] ?? []) {
            const collides = T.some((r) =>
              uniqueKeys.every((k) => p[k] !== undefined && r[k] === p[k]),
            );
            if (collides) {
              return {
                data: null,
                error: {
                  code: "23505",
                  message: `duplicate key value violates unique constraint (${uniqueKeys.join(",")})`,
                },
              };
            }
          }
        }

        if (existing) {
          Object.assign(existing, p);
        } else {
          existing = {
            id: randomUUID(),
            created_at: now,
            updated_at: now,
            ...p,
          };
          T.push(existing);
        }
        out.push({ ...existing });
      }
      return this.finish(out);
    }

    let rows = T.filter((r) => this.filters.every((f) => f(r)));

    if (this.op === "update") {
      rows.forEach((r) => Object.assign(r, this.payload));
      return this.finish(rows.map((r) => ({ ...r })));
    }

    if (this.op === "delete") {
      for (const r of rows) {
        const idx = T.indexOf(r);
        if (idx !== -1) T.splice(idx, 1);
      }
      return { data: null, error: null };
    }

    rows = rows
      .filter((r) => this.canSee(r))
      .map((r) => this.join(r))
      .filter(Boolean);

    if (this.ord) {
      const [c, asc] = this.ord;
      rows.sort((a, b) => {
        const av = a[c];
        const bv = b[c];
        if (av === bv) return 0;
        if (av == null) return asc ? 1 : -1;
        if (bv == null) return asc ? -1 : 1;
        return (av > bv ? 1 : -1) * (asc ? 1 : -1);
      });
    }

    if (this.lim != null) {
      rows = rows.slice(0, this.lim);
    }

    return this.finish(rows);
  }

  /**
   * @param {Array<Record<string, any>>} rows
   * @returns {{ data: any, error: { code?: string, message: string } | null }}
   */
  finish(rows) {
    if (this._single === "maybe") {
      return {
        data: rows[0] ?? null,
        error: rows.length > 1 ? { message: "multiple rows" } : null,
      };
    }
    if (this._single === "one") {
      return rows.length === 1
        ? { data: rows[0], error: null }
        : {
            data: null,
            error: { message: `expected 1 row, got ${rows.length}` },
          };
    }
    return { data: rows, error: null };
  }

  /**
   * @param {(value: { data: any, error: { code?: string, message: string } | null }) => any} res
   * @param {(reason?: any) => any} rej
   */
  then(res, rej) {
    try {
      return Promise.resolve(this.exec()).then(res, rej);
    } catch (e) {
      return Promise.reject(e).then(res, rej);
    }
  }
}

/** @param {boolean} rls */
export function makeClient(rls) {
  return {
    /** @param {string} table */
    from: (table) => new QueryBuilder(table, rls),
    auth: {
      getUser: async () => {
        const u = session.userId
          ? db.users.find((x) => x.id === session.userId)
          : null;
        if (!u) return { data: { user: null } };
        if (u._auth) return { data: { user: u._auth } };
        const githubId =
          u.github_user_id != null ? String(u.github_user_id) : null;
        return {
          data: {
            user: {
              id: u.id,
              identities: githubId
                ? [
                    {
                      id: githubId,
                      provider: "github",
                      identity_data: {
                        provider_id: githubId,
                        sub: githubId,
                        user_name: u.username,
                      },
                    },
                  ]
                : [],
            },
          },
        };
      },
    },
    rpc: async () => ({ data: null, error: { message: "rpc not mocked" } }),
  };
}

// Exports for "@/lib/supabase/admin"
export function createAdminClient() {
  return makeClient(false);
}

export function isAdminClientConfigured() {
  return true;
}

// Exports for "@/lib/supabase/server"
export async function createClient() {
  return makeClient(true);
}

export function isSupabaseConfigured() {
  return true;
}
