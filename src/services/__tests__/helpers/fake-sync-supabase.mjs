/**
 * In-memory Supabase stand-in for GitHub installation sync isolation tests.
 */

const tables = {
  github_installations: [],
  repositories: [],
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function resetSyncStore() {
  for (const key of Object.keys(tables)) {
    tables[key] = [];
  }
}

export function getSyncStore() {
  return tables;
}

function matches(row, filters) {
  return filters.every((filter) => {
    const value = row[filter.column];
    if (filter.op === "in") return filter.value.includes(value);
    if (filter.op === "neq") return value !== filter.value;
    return value === filter.value;
  });
}

class SyncQuery {
  constructor(table) {
    this.table = table;
    this.filters = [];
    this.operation = "select";
    this.payload = null;
    this.onConflict = null;
    this.orderBy = null;
    this.limitCount = null;
    this.returning = false;
  }

  select() {
    this.returning = true;
    return this;
  }

  eq(column, value) {
    this.filters.push({ op: "eq", column, value });
    return this;
  }

  neq(column, value) {
    this.filters.push({ op: "neq", column, value });
    return this;
  }

  in(column, value) {
    this.filters.push({ op: "in", column, value });
    return this;
  }

  order(column, options = {}) {
    this.orderBy = { column, ascending: options.ascending !== false };
    return this;
  }

  limit(count) {
    this.limitCount = count;
    return this;
  }

  insert(payload) {
    this.operation = "insert";
    this.payload = payload;
    return this;
  }

  update(payload) {
    this.operation = "update";
    this.payload = payload;
    return this;
  }

  upsert(payload, options = {}) {
    this.operation = "upsert";
    this.payload = payload;
    this.onConflict = options.onConflict ?? null;
    return this;
  }

  delete() {
    this.operation = "delete";
    return this;
  }

  maybeSingle() {
    return Promise.resolve(this.#run(true));
  }

  single() {
    return Promise.resolve(this.#run(true));
  }

  then(resolve, reject) {
    return Promise.resolve(this.#run(false)).then(resolve, reject);
  }

  #rows() {
    if (!Object.prototype.hasOwnProperty.call(tables, this.table)) {
      throw new Error(`Unexpected table ${this.table}`);
    }
    return tables[this.table];
  }

  #run(single) {
    const rows = this.#rows();

    if (this.operation === "insert") {
      const incoming = Array.isArray(this.payload)
        ? this.payload
        : [this.payload];
      const inserted = [];
      for (const item of incoming) {
        const copy = clone(item);
        if (!copy.id) {
          copy.id = `${this.table}-${rows.length + 1}`;
        }
        if (!copy.created_at) {
          copy.created_at = new Date().toISOString();
        }
        rows.push(copy);
        inserted.push(clone(copy));
      }
      if (!this.returning) {
        return { data: null, error: null };
      }
      if (single) {
        return { data: inserted[0] ?? null, error: null };
      }
      return { data: inserted, error: null };
    }

    if (this.operation === "upsert") {
      const incoming = Array.isArray(this.payload)
        ? this.payload
        : [this.payload];
      const upserted = [];
      const conflictColumns = this.onConflict
        ? this.onConflict.split(",").map((col) => col.trim())
        : [];

      for (const item of incoming) {
        const copy = clone(item);
        const existing =
          conflictColumns.length > 0
            ? rows.find((row) =>
                conflictColumns.every((col) => row[col] === copy[col]),
              )
            : null;

        if (existing) {
          Object.assign(existing, copy);
          upserted.push(clone(existing));
        } else {
          if (!copy.id) {
            copy.id = `${this.table}-${rows.length + 1}`;
          }
          if (!copy.created_at) {
            copy.created_at = new Date().toISOString();
          }
          rows.push(copy);
          upserted.push(clone(copy));
        }
      }

      if (!this.returning) {
        return { data: null, error: null };
      }
      if (single) {
        return { data: upserted[0] ?? null, error: null };
      }
      return { data: upserted, error: null };
    }

    const matched = rows.filter((row) => matches(row, this.filters));

    if (this.operation === "update") {
      const next = clone(this.payload);
      for (const row of matched) {
        Object.assign(row, next);
      }
      if (!this.returning) {
        return { data: null, error: null };
      }
      const updated = matched.map((row) => clone(row));
      if (single) {
        return { data: updated[0] ?? null, error: null };
      }
      return { data: updated, error: null };
    }

    if (this.operation === "delete") {
      tables[this.table] = rows.filter((row) => !matches(row, this.filters));
      return { data: null, error: null };
    }

    let selected = matched.map((row) => clone(row));
    if (this.orderBy) {
      const { column, ascending } = this.orderBy;
      selected.sort((a, b) => {
        const av = a[column];
        const bv = b[column];
        if (av === bv) return 0;
        if (av > bv) return ascending ? 1 : -1;
        return ascending ? -1 : 1;
      });
    }
    if (this.limitCount != null) {
      selected = selected.slice(0, this.limitCount);
    }
    if (single) {
      return { data: selected[0] ?? null, error: null };
    }
    return { data: selected, error: null };
  }
}

export function createFakeSyncClient() {
  return {
    from(table) {
      return new SyncQuery(table);
    },
  };
}
