'use strict';

/**
 * repository.js — persistence interface for the domain layer + in-memory impl.
 *
 * The domain service (core/domain.js) talks ONLY to this interface, never to a
 * database directly. That is what makes Supabase a plug-in step later: a
 * Postgres/Supabase adapter implements the same methods and the domain rules
 * (isolation, permissions, numbering, lifecycle, audit) do not change.
 *
 * Interface (all methods synchronous in-memory; a DB adapter may wrap the same
 * shapes in async calls / RPCs — see mapping below):
 *
 *   insert(collection, record)          -> stored copy (record must have id)
 *   getById(collection, id)             -> copy | null
 *   list(collection, predicate?)        -> array of copies
 *   update(collection, id, patch)       -> updated copy (throws if missing)
 *   nextSequence(companyId, type)       -> next integer, per company+type,
 *                                          strictly increasing, never reused
 *   transaction(fn)                     -> runs fn(); on throw, everything fn
 *                                          wrote is rolled back
 *
 * Collections used by the domain: companies, members, customers, suppliers,
 * products, salesInvoices, purchaseInvoices, payments, expenses, journals,
 * stockMovements, closedPeriods, auditLog.
 * Every tenant record carries companyId; the domain scopes every read/write
 * by it (defense in depth — RLS does the same job in Postgres).
 *
 * Supabase/Postgres mapping (later adapter, same interface):
 *   companies        -> public.companies            (id, name, settings jsonb*)
 *   members          -> public.company_members + public.roles
 *                       (role name resolved via roles.name; permissions jsonb
 *                        already seeded by seed_company_defaults())
 *   customers        -> public.customers
 *   suppliers        -> public.suppliers
 *   products         -> public.products  (quantity_on_hand, cost_price =
 *                       weighted-average cost; inventory value = qty x avg)
 *   salesInvoices    -> public.sales_invoices + sales_invoice_items
 *                       (items array <-> item rows; paid_amount maintained by
 *                        payments; 'overdue' is derived, never stored)
 *   purchaseInvoices -> public.purchase_invoices + purchase_invoice_items
 *   payments         -> public.payments (direction receipt/payment;
 *                       reversed payment -> status 'cancelled' + reversal journal)
 *   expenses         -> public.expenses + public.approvals
 *                       (pending_approval = approvals row 'pending', no journal
 *                        yet; rejected = approvals 'rejected' + expense
 *                        'cancelled'; posted = journal exists)
 *   journals         -> public.journal_entries + journal_lines
 *                       (insert draft, insert lines, update status='posted' —
 *                        the schema trigger validates balance on that update;
 *                        accountCode <-> chart_of_accounts.code lookup)
 *   stockMovements   -> public.stock_movements
 *   closedPeriods    -> public.settings key 'closed_periods' (jsonb array)
 *                       or a small dedicated table if querying grows
 *   auditLog         -> public.audit_log (insert-only; RLS already enforces)
 *   nextSequence     -> a counters table (company_id, doc_type, next_value)
 *                       updated with INSERT ... ON CONFLICT DO UPDATE ...
 *                       RETURNING, inside the same DB transaction — or a
 *                       Postgres sequence per company+type. Never MAX(number)+1
 *                       outside a lock: that races under concurrent users.
 *   transaction(fn)  -> one Postgres transaction (BEGIN/COMMIT/ROLLBACK),
 *                       typically a single RPC / server-side function per
 *                       domain operation so invoice+journal+stock+audit commit
 *                       atomically. RLS (current_company_ids()) is the second
 *                       isolation wall behind the domain's companyId checks.
 *   * company settings (approval threshold, negative-stock flag, default VAT)
 *     map to public.settings key/value rows per company.
 *
 * No demo/fake data is seeded here or anywhere by default.
 */

const COLLECTIONS = [
  'companies',
  'members',
  'customers',
  'suppliers',
  'products',
  'salesInvoices',
  'purchaseInvoices',
  'payments',
  'expenses',
  'journals',
  'stockMovements',
  'closedPeriods',
  'auditLog',
];

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

class InMemoryRepository {
  constructor() {
    this._state = {};
    for (const name of COLLECTIONS) this._state[name] = new Map();
    this._sequences = new Map(); // `${companyId}:${type}` -> last issued int
  }

  _collection(name) {
    const col = this._state[name];
    if (!col) throw new TypeError(`unknown collection: ${name}`);
    return col;
  }

  insert(collection, record) {
    const col = this._collection(collection);
    if (!record || !record.id) throw new TypeError('record.id is required');
    if (col.has(record.id)) throw new Error(`duplicate id in ${collection}: ${record.id}`);
    col.set(record.id, clone(record));
    return clone(record);
  }

  getById(collection, id) {
    const found = this._collection(collection).get(id);
    return found ? clone(found) : null;
  }

  list(collection, predicate) {
    const rows = [...this._collection(collection).values()];
    const filtered = predicate ? rows.filter(predicate) : rows;
    return clone(filtered);
  }

  update(collection, id, patch) {
    const col = this._collection(collection);
    const existing = col.get(id);
    if (!existing) throw new Error(`not found in ${collection}: ${id}`);
    const updated = { ...existing, ...clone(patch), id: existing.id };
    col.set(id, updated);
    return clone(updated);
  }

  /** Per-company, per-document-type sequence. First call returns 1. */
  nextSequence(companyId, type) {
    const key = `${companyId}:${type}`;
    const next = (this._sequences.get(key) || 0) + 1;
    this._sequences.set(key, next);
    return next;
  }

  /**
   * Atomic unit of work: snapshot state, roll back on any throw.
   * (A Postgres adapter replaces this with a real DB transaction.)
   */
  transaction(fn) {
    const snapshotState = {};
    for (const name of COLLECTIONS) {
      snapshotState[name] = new Map(
        [...this._state[name]].map(([k, v]) => [k, clone(v)])
      );
    }
    const snapshotSequences = new Map(this._sequences);
    try {
      return fn();
    } catch (err) {
      this._state = snapshotState;
      this._sequences = snapshotSequences;
      throw err;
    }
  }
}

module.exports = { InMemoryRepository, COLLECTIONS };
