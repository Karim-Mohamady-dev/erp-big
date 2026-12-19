'use strict';

/**
 * domain.js — domain/services layer on top of core/accounting.js.
 *
 * Pure business rules, no external dependencies, no database, no UI.
 * Persistence goes through the repository interface (core/repository.js);
 * the in-memory implementation serves tests and local development, and a
 * Supabase/Postgres adapter can implement the same interface later without
 * changing any rule here (mapping documented in repository.js).
 *
 * Rules enforced here (not left to any UI):
 *   - Company isolation: every operation takes a context { companyId, userId };
 *     the actor's role is resolved from stored membership (never trusted from
 *     the caller), and touching another company's record throws CROSS_COMPANY.
 *   - Roles/permissions exactly as seeded in db/schema.sql
 *     (seed_company_defaults): owner, admin, accountant, sales, warehouse,
 *     hr, viewer — with the same permission strings.
 *   - Document numbering per company per type (SI/PI/PAY/EXP/JE), sequential,
 *     never reused (a voided document keeps its number).
 *   - Invoice lifecycle: draft -> posted (balanced journal + stock movement)
 *     -> partially_paid -> paid; overdue is DERIVED from dueDate, never
 *     stored. Voiding a posted invoice happens only via a reversal journal
 *     (posted records are never deleted), and a paid/partially-paid invoice
 *     cannot be voided until its payments are reversed first.
 *   - Inventory: stock movements, weighted-average cost, negative-stock guard
 *     (configurable per company), low-stock detection.
 *   - Expenses above the company's approval threshold stay pending_approval
 *     with NO journal until an authorized approver (not the creator) approves;
 *     rejection posts nothing.
 *   - Closed periods reject any posting dated inside them; reopening needs
 *     owner/admin and is audited.
 *   - Audit log: every create/post/pay/reverse/void/approve/reject/close/
 *     reopen records actor, company, action, entity, timestamp.
 *   - Reports read POSTED journals only, scoped per company; receivables /
 *     payables aging derives from posted invoices' remaining amounts.
 *
 * Money is integer cents internally; quantities are integer milli-units
 * (3 decimals, matching numeric(14,3) in the schema). Amounts returned are
 * plain numbers rounded to 2 decimals. No demo data is seeded by default:
 * a new company starts empty (owner membership + settings only).
 */

const crypto = require('crypto');
const accounting = require('./accounting');
const { InMemoryRepository } = require('./repository');

// ---------------------------------------------------------------------------
// Roles & permissions — aligned 1:1 with db/schema.sql seed_company_defaults()
// ---------------------------------------------------------------------------

const ROLE_PERMISSIONS = {
  owner: ['*'],
  admin: ['*'],
  accountant: ['journal.*', 'invoices.*', 'payments.*', 'expenses.*', 'reports.view'],
  sales: ['customers.*', 'sales_invoices.*', 'products.view'],
  warehouse: ['products.*', 'warehouses.*', 'stock_movements.*'],
  hr: ['employees.*', 'payroll.*'],
  // Explicit list, NOT '*.view': that would match employees.view/payroll.view
  // and leak salaries. Mirrors seed_company_defaults() in db/schema.sql.
  viewer: ['reports.view', 'customers.view', 'suppliers.view', 'products.view',
    'sales_invoices.view', 'purchase_invoices.view', 'journal.view'],
};

const ROLES = Object.keys(ROLE_PERMISSIONS);

function permissionMatches(granted, required) {
  if (granted === '*') return true;
  if (granted === required) return true;
  if (granted.endsWith('.*')) return required.startsWith(granted.slice(0, -1));
  if (granted.startsWith('*.')) return required.endsWith(granted.slice(1));
  return false;
}

function hasPermission(role, required) {
  const granted = ROLE_PERMISSIONS[role] || [];
  return granted.some((g) => permissionMatches(g, required));
}

// ---------------------------------------------------------------------------
// Errors (err.code lets a UI/API map them without parsing messages)
// ---------------------------------------------------------------------------

class DomainError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
  }
}

const err = {
  validation: (m) => new DomainError('VALIDATION', m),
  notFound: (m) => new DomainError('NOT_FOUND', m),
  crossCompany: (m) => new DomainError('CROSS_COMPANY', m),
  forbidden: (m) => new DomainError('FORBIDDEN', m),
  invalidState: (m) => new DomainError('INVALID_STATE', m),
  closedPeriod: (m) => new DomainError('CLOSED_PERIOD', m),
  insufficientStock: (m) => new DomainError('INSUFFICIENT_STOCK', m),
};

// ---------------------------------------------------------------------------
// Money / quantity / date helpers
// ---------------------------------------------------------------------------

const toCents = (amount, label) => {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    throw err.validation(`${label} must be a finite number, got: ${amount}`);
  }
  if (amount < 0) throw err.validation(`${label} must not be negative, got: ${amount}`);
  return Math.round(amount * 100);
};
const positiveCents = (amount, label) => {
  const c = toCents(amount, label);
  if (c <= 0) throw err.validation(`${label} must be greater than zero, got: ${amount}`);
  return c;
};
const fromCents = (c) => c / 100;

const toMilli = (qty, label) => {
  if (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0) {
    throw err.validation(`${label} must be a positive number, got: ${qty}`);
  }
  const milli = Math.round(qty * 1000);
  if (milli <= 0) throw err.validation(`${label} is too small, got: ${qty}`);
  return milli;
};
const fromMilli = (m) => m / 1000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function requireDate(value, label) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    throw err.validation(`${label} must be a YYYY-MM-DD date, got: ${value}`);
  }
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw err.validation(`${label} is not a real calendar date: ${value}`);
  }
  return value;
}

function daysBetween(fromDate, toDate) {
  const ms = Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`);
  return Math.round(ms / 86400000);
}

const DOC_PREFIX = {
  sales_invoice: 'SI',
  purchase_invoice: 'PI',
  payment: 'PAY',
  expense: 'EXP',
  journal: 'JE',
};

const DEFAULT_SETTINGS = {
  currency: 'EGP',
  defaultVatRate: 0.14, // Egypt VAT 14%, as seeded in schema.sql settings
  expenseApprovalThreshold: 10000, // EGP; strictly above this needs approval
  allowNegativeStock: false,
};

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

class ErpService {
  /**
   * @param {object} [options]
   * @param {object} [options.repository] repository-interface implementation
   * @param {Function} [options.now] clock returning a Date (tests inject one)
   * @param {Function} [options.idGen] id generator (tests inject a counter)
   */
  constructor(options = {}) {
    this.repo = options.repository || new InMemoryRepository();
    this.now = options.now || (() => new Date());
    this.idGen = options.idGen || (() => crypto.randomUUID());
  }

  _today() {
    return this.now().toISOString().slice(0, 10);
  }

  _timestamp() {
    return this.now().toISOString();
  }

  // --- context / isolation / permissions -----------------------------------

  /** Resolve ctx {companyId, userId} to a member with a role, or throw. */
  _actor(ctx) {
    if (!ctx || !ctx.companyId || !ctx.userId) {
      throw err.validation('context { companyId, userId } is required');
    }
    const company = this.repo.getById('companies', ctx.companyId);
    if (!company) throw err.notFound(`company not found: ${ctx.companyId}`);
    const member = this.repo
      .list('members', (m) => m.companyId === ctx.companyId && m.userId === ctx.userId)
      .find((m) => m.status === 'active');
    if (!member) {
      throw err.forbidden(`user ${ctx.userId} is not an active member of company ${ctx.companyId}`);
    }
    return { company, member, role: member.role, companyId: ctx.companyId, userId: ctx.userId };
  }

  _require(actor, permissions) {
    const list = Array.isArray(permissions) ? permissions : [permissions];
    if (!list.some((p) => hasPermission(actor.role, p))) {
      throw err.forbidden(
        `role '${actor.role}' lacks permission ${list.join(' or ')}`
      );
    }
  }

  /** Fetch a tenant record and prove it belongs to the actor's company. */
  _scoped(actor, collection, id, label) {
    const record = this.repo.getById(collection, id);
    if (!record) throw err.notFound(`${label} not found: ${id}`);
    if (record.companyId !== actor.companyId) {
      throw err.crossCompany(`${label} ${id} belongs to another company`);
    }
    return record;
  }

  _audit(actor, action, entityType, entityId, details) {
    this.repo.insert('auditLog', {
      id: this.idGen(),
      companyId: actor.companyId,
      actorId: actor.userId,
      action,
      entityType,
      entityId: entityId || null,
      details: details || null,
      createdAt: this._timestamp(),
    });
  }

  _nextNumber(companyId, type) {
    const seq = this.repo.nextSequence(companyId, type);
    return `${DOC_PREFIX[type]}-${String(seq).padStart(6, '0')}`;
  }

  _assertPeriodOpen(companyId, date) {
    const period = date.slice(0, 7);
    const closed = this.repo.list(
      'closedPeriods',
      (p) => p.companyId === companyId && p.period === period && p.status === 'closed'
    );
    if (closed.length > 0) {
      throw err.closedPeriod(`period ${period} is closed; posting dated ${date} is rejected`);
    }
  }

  /** Store a balanced journal (built by the accounting engine) as posted. */
  _storeJournal(actor, entry, referenceType, referenceId) {
    const journal = {
      id: this.idGen(),
      companyId: actor.companyId,
      entryNumber: this._nextNumber(actor.companyId, 'journal'),
      date: entry.date,
      description: entry.description,
      lines: entry.lines,
      totalDebit: entry.totalDebit,
      totalCredit: entry.totalCredit,
      status: 'posted',
      referenceType: referenceType || 'manual',
      referenceId: referenceId || null,
      reversalOfJournalId: null,
      createdBy: actor.userId,
      postedAt: this._timestamp(),
      createdAt: this._timestamp(),
    };
    this.repo.insert('journals', journal);
    return journal;
  }

  /** Exact mirror entry of a posted journal (debit/credit swapped). */
  _reversalEntry(journal, date, description) {
    return accounting.createJournalEntry({
      date,
      description,
      lines: journal.lines.map((l) => ({
        accountCode: l.accountCode,
        debit: l.credit,
        credit: l.debit,
      })),
    });
  }

  // --- companies & members ---------------------------------------------------

  createCompany({ name, ownerId, settings } = {}) {
    if (!name || !String(name).trim()) throw err.validation('company name is required');
    if (!ownerId) throw err.validation('ownerId is required');
    return this.repo.transaction(() => {
      const company = {
        id: this.idGen(),
        name: String(name).trim(),
        ownerId,
        settings: { ...DEFAULT_SETTINGS, ...(settings || {}) },
        createdAt: this._timestamp(),
      };
      this.repo.insert('companies', company);
      this.repo.insert('members', {
        id: this.idGen(),
        companyId: company.id,
        userId: ownerId,
        role: 'owner',
        status: 'active',
        createdAt: this._timestamp(),
      });
      const actor = { companyId: company.id, userId: ownerId, role: 'owner' };
      this._audit(actor, 'create', 'company', company.id, { name: company.name });
      return company;
    });
  }

  addMember(ctx, { userId, role } = {}) {
    const actor = this._actor(ctx);
    if (!['owner', 'admin'].includes(actor.role)) {
      throw err.forbidden('only owner/admin can add members');
    }
    if (!userId) throw err.validation('userId is required');
    if (!ROLES.includes(role)) {
      throw err.validation(`role must be one of ${ROLES.join('/')}, got: ${role}`);
    }
    return this.repo.transaction(() => {
      const existing = this.repo.list(
        'members',
        (m) => m.companyId === actor.companyId && m.userId === userId
      );
      if (existing.length > 0) {
        throw err.invalidState(`user ${userId} is already a member of this company`);
      }
      const member = {
        id: this.idGen(),
        companyId: actor.companyId,
        userId,
        role,
        status: 'active',
        createdAt: this._timestamp(),
      };
      this.repo.insert('members', member);
      this._audit(actor, 'create', 'member', member.id, { userId, role });
      return member;
    });
  }

  updateSettings(ctx, patch = {}) {
    const actor = this._actor(ctx);
    if (!['owner', 'admin'].includes(actor.role)) {
      throw err.forbidden('only owner/admin can change company settings');
    }
    const settings = { ...actor.company.settings };
    if (patch.expenseApprovalThreshold !== undefined) {
      toCents(patch.expenseApprovalThreshold, 'expenseApprovalThreshold');
      settings.expenseApprovalThreshold = patch.expenseApprovalThreshold;
    }
    if (patch.allowNegativeStock !== undefined) {
      settings.allowNegativeStock = Boolean(patch.allowNegativeStock);
    }
    if (patch.defaultVatRate !== undefined) {
      const r = patch.defaultVatRate;
      if (typeof r !== 'number' || r < 0 || r > 1) {
        throw err.validation(`defaultVatRate must be a fraction 0..1, got: ${r}`);
      }
      settings.defaultVatRate = r;
    }
    return this.repo.transaction(() => {
      const updated = this.repo.update('companies', actor.companyId, { settings });
      this._audit(actor, 'update', 'company_settings', actor.companyId, patch);
      return updated;
    });
  }

  // --- master data: customers / suppliers / products -------------------------

  createCustomer(ctx, data = {}) {
    const actor = this._actor(ctx);
    this._require(actor, ['customers.create', 'invoices.create']);
    if (!data.name || !String(data.name).trim()) throw err.validation('customer name is required');
    return this.repo.transaction(() => {
      const customer = {
        id: this.idGen(),
        companyId: actor.companyId,
        name: String(data.name).trim(),
        phone: data.phone || null,
        email: data.email || null,
        taxNumber: data.taxNumber || null,
        creditLimit: data.creditLimit === undefined ? 0 : fromCents(toCents(data.creditLimit, 'creditLimit')),
        isActive: true,
        createdAt: this._timestamp(),
      };
      this.repo.insert('customers', customer);
      this._audit(actor, 'create', 'customer', customer.id, { name: customer.name });
      return customer;
    });
  }

  createSupplier(ctx, data = {}) {
    const actor = this._actor(ctx);
    this._require(actor, ['suppliers.create', 'invoices.create']);
    if (!data.name || !String(data.name).trim()) throw err.validation('supplier name is required');
    return this.repo.transaction(() => {
      const supplier = {
        id: this.idGen(),
        companyId: actor.companyId,
        name: String(data.name).trim(),
        phone: data.phone || null,
        email: data.email || null,
        taxNumber: data.taxNumber || null,
        isActive: true,
        createdAt: this._timestamp(),
      };
      this.repo.insert('suppliers', supplier);
      this._audit(actor, 'create', 'supplier', supplier.id, { name: supplier.name });
      return supplier;
    });
  }

  createProduct(ctx, data = {}) {
    const actor = this._actor(ctx);
    this._require(actor, 'products.create');
    if (!data.name || !String(data.name).trim()) throw err.validation('product name is required');
    const productType = data.productType || 'product';
    if (!['product', 'service', 'raw_material'].includes(productType)) {
      throw err.validation(`productType must be product/service/raw_material, got: ${productType}`);
    }
    return this.repo.transaction(() => {
      const product = {
        id: this.idGen(),
        companyId: actor.companyId,
        name: String(data.name).trim(),
        sku: data.sku || null,
        barcode: data.barcode || null,
        productType,
        unit: data.unit || 'قطعة',
        salePrice: data.salePrice === undefined ? 0 : fromCents(toCents(data.salePrice, 'salePrice')),
        reorderLevel:
          data.reorderLevel === undefined ? 0 : fromMilli(toMilli(data.reorderLevel, 'reorderLevel')),
        // Inventory state (weighted average): value and qty are the truth,
        // avgCost is derived. Starts at zero — opening stock enters through a
        // purchase invoice or adjustStock, never seeded silently.
        quantityMilli: 0,
        inventoryValueCents: 0,
        lastAvgCostCents: 0,
        isActive: true,
        createdAt: this._timestamp(),
      };
      this.repo.insert('products', product);
      this._audit(actor, 'create', 'product', product.id, { name: product.name });
      return this._productView(product);
    });
  }

  _productView(p) {
    const qty = fromMilli(p.quantityMilli);
    const avgCostCents =
      p.quantityMilli > 0
        ? Math.round((p.inventoryValueCents * 1000) / p.quantityMilli)
        : p.lastAvgCostCents;
    return {
      id: p.id,
      companyId: p.companyId,
      name: p.name,
      sku: p.sku,
      barcode: p.barcode,
      productType: p.productType,
      unit: p.unit,
      salePrice: p.salePrice,
      reorderLevel: p.reorderLevel,
      quantityOnHand: qty,
      avgCost: fromCents(avgCostCents),
      inventoryValue: fromCents(p.inventoryValueCents),
      isActive: p.isActive,
    };
  }

  getProduct(ctx, productId) {
    const actor = this._actor(ctx);
    this._require(actor, 'products.view');
    return this._productView(this._scoped(actor, 'products', productId, 'product'));
  }

  listProducts(ctx) {
    const actor = this._actor(ctx);
    this._require(actor, 'products.view');
    return this.repo
      .list('products', (p) => p.companyId === actor.companyId)
      .map((p) => this._productView(p));
  }

  /** Products at/below reorder level (only those with a reorder level set). */
  lowStock(ctx) {
    const actor = this._actor(ctx);
    this._require(actor, ['products.view', 'stock_movements.view']);
    return this.repo
      .list('products', (p) => p.companyId === actor.companyId && p.isActive)
      .filter((p) => p.reorderLevel > 0 && fromMilli(p.quantityMilli) <= p.reorderLevel)
      .map((p) => this._productView(p));
  }

  // --- inventory movements -----------------------------------------------------

  /**
   * Apply a stock movement to a product row (inside caller's transaction).
   * deltaMilli > 0 = in (unitCostCents required), < 0 = out at weighted avg.
   * Returns { unitCostCents, totalCostCents } for the movement/COGS.
   */
  _applyStock(actor, product, deltaMilli, unitCostCents, meta) {
    const settings = actor.company.settings;
    let totalCostCents;
    let appliedUnitCostCents;

    if (deltaMilli > 0) {
      if (unitCostCents === undefined || unitCostCents === null) {
        throw err.validation('unitCost is required for stock-in movements');
      }
      totalCostCents = meta.exactTotalCostCents !== undefined
        ? meta.exactTotalCostCents
        : Math.round((deltaMilli * unitCostCents) / 1000);
      appliedUnitCostCents = unitCostCents;
      product.quantityMilli += deltaMilli;
      product.inventoryValueCents += totalCostCents;
      if (product.quantityMilli > 0) {
        product.lastAvgCostCents = Math.round(
          (product.inventoryValueCents * 1000) / product.quantityMilli
        );
      }
    } else {
      const outMilli = -deltaMilli;
      if (!settings.allowNegativeStock && outMilli > product.quantityMilli) {
        throw err.insufficientStock(
          `insufficient stock for '${product.name}': on hand ${fromMilli(product.quantityMilli)}, ` +
            `requested ${fromMilli(outMilli)} (enable allowNegativeStock to permit)`
        );
      }
      if (meta.exactTotalCostCents !== undefined) {
        totalCostCents = meta.exactTotalCostCents;
        appliedUnitCostCents = Math.round((totalCostCents * 1000) / outMilli);
      } else if (product.quantityMilli > 0 && outMilli <= product.quantityMilli) {
        // Weighted average; selling the last units takes the exact remaining
        // value so no rounding residue is left behind.
        totalCostCents =
          outMilli === product.quantityMilli
            ? product.inventoryValueCents
            : Math.round((product.inventoryValueCents * outMilli) / product.quantityMilli);
        appliedUnitCostCents = Math.round((totalCostCents * 1000) / outMilli);
      } else {
        // Negative-stock territory: cost at last known average.
        appliedUnitCostCents = product.lastAvgCostCents;
        totalCostCents = Math.round((outMilli * appliedUnitCostCents) / 1000);
      }
      product.quantityMilli -= outMilli;
      product.inventoryValueCents -= totalCostCents;
      if (product.quantityMilli > 0) {
        product.lastAvgCostCents = Math.round(
          (product.inventoryValueCents * 1000) / product.quantityMilli
        );
      }
    }

    this.repo.update('products', product.id, {
      quantityMilli: product.quantityMilli,
      inventoryValueCents: product.inventoryValueCents,
      lastAvgCostCents: product.lastAvgCostCents,
    });
    this.repo.insert('stockMovements', {
      id: this.idGen(),
      companyId: actor.companyId,
      productId: product.id,
      movementType: meta.movementType,
      quantity: fromMilli(deltaMilli),
      unitCost: fromCents(appliedUnitCostCents),
      totalCost: fromCents(totalCostCents),
      referenceType: meta.referenceType || null,
      referenceId: meta.referenceId || null,
      date: meta.date,
      createdBy: actor.userId,
      createdAt: this._timestamp(),
    });
    return { unitCostCents: appliedUnitCostCents, totalCostCents };
  }

  /**
   * Manual stock adjustment / opening stock. Posts a journal against
   * offsetAccountCode (default 5030 مصروفات عامة; use 3010 رأس المال for
   * opening balances) so inventory value always agrees with the ledger.
   */
  adjustStock(ctx, { productId, quantityDelta, unitCost, date, offsetAccountCode, reason } = {}) {
    const actor = this._actor(ctx);
    this._require(actor, 'stock_movements.create');
    const adjDate = requireDate(date || this._today(), 'date');
    if (typeof quantityDelta !== 'number' || quantityDelta === 0) {
      throw err.validation('quantityDelta must be a non-zero number');
    }
    const deltaMilli = Math.round(quantityDelta * 1000);
    if (deltaMilli === 0) throw err.validation('quantityDelta is too small');
    return this.repo.transaction(() => {
      this._assertPeriodOpen(actor.companyId, adjDate);
      const product = this._scoped(actor, 'products', productId, 'product');
      if (product.productType === 'service') {
        throw err.validation('service products have no stock');
      }
      const unitCostCents =
        unitCost === undefined ? undefined : toCents(unitCost, 'unitCost');
      const { totalCostCents } = this._applyStock(actor, product, deltaMilli, unitCostCents, {
        movementType: 'adjustment',
        referenceType: 'manual_adjustment',
        referenceId: null,
        date: adjDate,
      });
      let journal = null;
      if (totalCostCents > 0) {
        const offset = String(offsetAccountCode || accounting.ACCOUNT_CODES.GENERAL_EXPENSES);
        const inventory = accounting.ACCOUNT_CODES.INVENTORY;
        journal = this._storeJournal(
          actor,
          accounting.createJournalEntry({
            date: adjDate,
            description: reason || `تسوية مخزون: ${product.name}`,
            lines:
              deltaMilli > 0
                ? [
                    { accountCode: inventory, debit: fromCents(totalCostCents) },
                    { accountCode: offset, credit: fromCents(totalCostCents) },
                  ]
                : [
                    { accountCode: offset, debit: fromCents(totalCostCents) },
                    { accountCode: inventory, credit: fromCents(totalCostCents) },
                  ],
          }),
          'stock_adjustment',
          product.id
        );
      }
      this._audit(actor, 'adjust', 'product', product.id, {
        quantityDelta,
        journalId: journal ? journal.id : null,
      });
      return { product: this._productView(this.repo.getById('products', product.id)), journal };
    });
  }

  // --- invoice item computation ------------------------------------------------

  /**
   * Normalize invoice items. kind: 'sales' (unitPrice) | 'purchase' (unitCost).
   * Returns items with cent amounts + totals. Validates product ownership.
   */
  _computeItems(actor, kind, items, invoiceVatRate) {
    if (!Array.isArray(items) || items.length === 0) {
      throw err.validation('invoice items must be a non-empty array');
    }
    const priceKey = kind === 'sales' ? 'unitPrice' : 'unitCost';
    let subtotalCents = 0;
    let taxCents = 0;

    const normalized = items.map((raw, i) => {
      if (!raw || typeof raw !== 'object') throw err.validation(`items[${i}] must be an object`);
      const quantityMilli = toMilli(raw.quantity, `items[${i}].quantity`);
      const unitAmountCents = toCents(raw[priceKey], `items[${i}].${priceKey}`);
      const discountCents =
        raw.discountAmount === undefined
          ? 0
          : toCents(raw.discountAmount, `items[${i}].discountAmount`);
      const grossCents = Math.round((quantityMilli * unitAmountCents) / 1000);
      const netCents = grossCents - discountCents;
      if (netCents < 0) throw err.validation(`items[${i}] discount exceeds line amount`);

      const vatRate = raw.vatRate === undefined ? invoiceVatRate : raw.vatRate;
      if (typeof vatRate !== 'number' || vatRate < 0 || vatRate > 1) {
        throw err.validation(
          `items[${i}].vatRate must be a fraction 0..1 (0.14 for 14%), got: ${vatRate}`
        );
      }
      const lineTaxCents = Math.round(netCents * vatRate);

      let product = null;
      if (raw.productId) {
        product = this._scoped(actor, 'products', raw.productId, 'product');
      }
      const description =
        raw.description || (product ? product.name : null);
      if (!description) {
        throw err.validation(`items[${i}].description is required when no productId is given`);
      }

      subtotalCents += netCents;
      taxCents += lineTaxCents;
      return {
        productId: product ? product.id : null,
        productType: product ? product.productType : 'service',
        description: String(description),
        quantity: fromMilli(quantityMilli),
        quantityMilli,
        [priceKey]: fromCents(unitAmountCents),
        discountAmount: fromCents(discountCents),
        vatRate,
        lineSubtotal: fromCents(netCents),
        lineSubtotalCents: netCents,
        taxAmount: fromCents(lineTaxCents),
        taxCents: lineTaxCents,
        accountCode: raw.accountCode ? String(raw.accountCode) : null,
      };
    });

    if (subtotalCents <= 0) throw err.validation('invoice subtotal must be greater than zero');
    return {
      items: normalized,
      subtotalCents,
      taxCents,
      totalCents: subtotalCents + taxCents,
    };
  }

  _invoiceView(invoice, asOf) {
    const paidCents = Math.round(invoice.paidAmount * 100);
    const totalCents = Math.round(invoice.total * 100);
    const remainingCents = totalCents - paidCents;
    const posted = ['issued', 'received', 'partially_paid', 'paid'].includes(invoice.status);
    const isOverdue =
      posted &&
      remainingCents > 0 &&
      invoice.dueDate !== null &&
      daysBetween(invoice.dueDate, asOf) > 0;
    return {
      ...invoice,
      remainingAmount: fromCents(remainingCents),
      isOverdue,
      // Overdue is derived, never stored: stored status stays issued/
      // partially_paid so paying an overdue invoice needs no status repair.
      effectiveStatus: isOverdue ? 'overdue' : invoice.status,
    };
  }

  // --- sales invoices ------------------------------------------------------------

  createSalesInvoice(ctx, data = {}) {
    const actor = this._actor(ctx);
    this._require(actor, ['sales_invoices.create', 'invoices.create']);
    const invoiceDate = requireDate(data.invoiceDate || this._today(), 'invoiceDate');
    const dueDate = data.dueDate ? requireDate(data.dueDate, 'dueDate') : null;
    if (dueDate && dueDate < invoiceDate) {
      throw err.validation('dueDate must not be before invoiceDate');
    }
    return this.repo.transaction(() => {
      const customer = this._scoped(actor, 'customers', data.customerId, 'customer');
      const vatRate =
        data.vatRate === undefined ? actor.company.settings.defaultVatRate : data.vatRate;
      const { items, subtotalCents, taxCents, totalCents } = this._computeItems(
        actor, 'sales', data.items, vatRate
      );
      const invoice = {
        id: this.idGen(),
        companyId: actor.companyId,
        customerId: customer.id,
        invoiceNumber: this._nextNumber(actor.companyId, 'sales_invoice'),
        invoiceDate,
        dueDate,
        status: 'draft',
        items,
        subtotal: fromCents(subtotalCents),
        taxAmount: fromCents(taxCents),
        total: fromCents(totalCents),
        paidAmount: 0,
        cogsAmount: null,
        journalId: null,
        reversalJournalId: null,
        notes: data.notes || null,
        createdBy: actor.userId,
        createdAt: this._timestamp(),
      };
      this.repo.insert('salesInvoices', invoice);
      this._audit(actor, 'create', 'sales_invoice', invoice.id, {
        invoiceNumber: invoice.invoiceNumber,
        total: invoice.total,
      });
      return this._invoiceView(invoice, this._today());
    });
  }

  postSalesInvoice(ctx, invoiceId, { date } = {}) {
    const actor = this._actor(ctx);
    this._require(actor, ['sales_invoices.post', 'invoices.post']);
    return this.repo.transaction(() => {
      const invoice = this._scoped(actor, 'salesInvoices', invoiceId, 'sales invoice');
      if (invoice.status !== 'draft') {
        throw err.invalidState(
          `sales invoice ${invoice.invoiceNumber} is '${invoice.status}', only draft can be posted`
        );
      }
      const postDate = requireDate(date || invoice.invoiceDate, 'date');
      this._assertPeriodOpen(actor.companyId, postDate);

      // Stock out first (guard throws before any write commits): aggregate
      // per product so duplicate lines cannot slip past the negative guard.
      const outByProduct = new Map();
      for (const item of invoice.items) {
        if (item.productId && item.productType !== 'service') {
          outByProduct.set(
            item.productId,
            (outByProduct.get(item.productId) || 0) + item.quantityMilli
          );
        }
      }
      let cogsCents = 0;
      const stockLines = [];
      for (const [productId, qtyMilli] of outByProduct) {
        const product = this._scoped(actor, 'products', productId, 'product');
        const { unitCostCents, totalCostCents } = this._applyStock(
          actor, product, -qtyMilli, undefined,
          { movementType: 'sale', referenceType: 'sales_invoice', referenceId: invoice.id, date: postDate }
        );
        cogsCents += totalCostCents;
        stockLines.push({ productId, quantityMilli: qtyMilli, unitCostCents, totalCostCents });
      }

      const subtotalCents = Math.round(invoice.subtotal * 100);
      const taxCents = Math.round(invoice.taxAmount * 100);
      const totalCents = Math.round(invoice.total * 100);
      const lines = [
        { accountCode: accounting.ACCOUNT_CODES.CUSTOMERS, debit: fromCents(totalCents) },
        { accountCode: accounting.ACCOUNT_CODES.SALES, credit: fromCents(subtotalCents) },
      ];
      if (taxCents > 0) {
        lines.push({ accountCode: accounting.ACCOUNT_CODES.TAXES_PAYABLE, credit: fromCents(taxCents) });
      }
      if (cogsCents > 0) {
        lines.push({ accountCode: accounting.ACCOUNT_CODES.COGS, debit: fromCents(cogsCents) });
        lines.push({ accountCode: accounting.ACCOUNT_CODES.INVENTORY, credit: fromCents(cogsCents) });
      }
      const journal = this._storeJournal(
        actor,
        accounting.createJournalEntry({
          date: postDate,
          description: `فاتورة مبيعات ${invoice.invoiceNumber}`,
          lines,
        }),
        'sales_invoice',
        invoice.id
      );

      const updated = this.repo.update('salesInvoices', invoice.id, {
        status: 'issued',
        cogsAmount: fromCents(cogsCents),
        stockLines,
        journalId: journal.id,
        postedAt: this._timestamp(),
      });
      this._audit(actor, 'post', 'sales_invoice', invoice.id, {
        invoiceNumber: invoice.invoiceNumber,
        journalId: journal.id,
        cogs: fromCents(cogsCents),
      });
      return this._invoiceView(updated, this._today());
    });
  }

  getSalesInvoice(ctx, invoiceId, { asOf } = {}) {
    const actor = this._actor(ctx);
    this._require(actor, ['sales_invoices.view', 'invoices.view']);
    const invoice = this._scoped(actor, 'salesInvoices', invoiceId, 'sales invoice');
    return this._invoiceView(invoice, asOf ? requireDate(asOf, 'asOf') : this._today());
  }

  listSalesInvoices(ctx, { asOf } = {}) {
    const actor = this._actor(ctx);
    this._require(actor, ['sales_invoices.view', 'invoices.view']);
    const on = asOf ? requireDate(asOf, 'asOf') : this._today();
    return this.repo
      .list('salesInvoices', (i) => i.companyId === actor.companyId)
      .map((i) => this._invoiceView(i, on));
  }

  // --- purchase invoices -----------------------------------------------------------

  createPurchaseInvoice(ctx, data = {}) {
    const actor = this._actor(ctx);
    this._require(actor, ['purchase_invoices.create', 'invoices.create']);
    const invoiceDate = requireDate(data.invoiceDate || this._today(), 'invoiceDate');
    const dueDate = data.dueDate ? requireDate(data.dueDate, 'dueDate') : null;
    if (dueDate && dueDate < invoiceDate) {
      throw err.validation('dueDate must not be before invoiceDate');
    }
    return this.repo.transaction(() => {
      const supplier = this._scoped(actor, 'suppliers', data.supplierId, 'supplier');
      const vatRate =
        data.vatRate === undefined ? actor.company.settings.defaultVatRate : data.vatRate;
      const { items, subtotalCents, taxCents, totalCents } = this._computeItems(
        actor, 'purchase', data.items, vatRate
      );
      const invoice = {
        id: this.idGen(),
        companyId: actor.companyId,
        supplierId: supplier.id,
        invoiceNumber: this._nextNumber(actor.companyId, 'purchase_invoice'),
        supplierInvoiceNumber: data.supplierInvoiceNumber || null,
        invoiceDate,
        dueDate,
        status: 'draft',
        items,
        subtotal: fromCents(subtotalCents),
        taxAmount: fromCents(taxCents),
        total: fromCents(totalCents),
        paidAmount: 0,
        journalId: null,
        reversalJournalId: null,
        notes: data.notes || null,
        createdBy: actor.userId,
        createdAt: this._timestamp(),
      };
      this.repo.insert('purchaseInvoices', invoice);
      this._audit(actor, 'create', 'purchase_invoice', invoice.id, {
        invoiceNumber: invoice.invoiceNumber,
        total: invoice.total,
      });
      return this._invoiceView(invoice, this._today());
    });
  }

  postPurchaseInvoice(ctx, invoiceId, { date } = {}) {
    const actor = this._actor(ctx);
    this._require(actor, ['purchase_invoices.post', 'invoices.post']);
    return this.repo.transaction(() => {
      const invoice = this._scoped(actor, 'purchaseInvoices', invoiceId, 'purchase invoice');
      if (invoice.status !== 'draft') {
        throw err.invalidState(
          `purchase invoice ${invoice.invoiceNumber} is '${invoice.status}', only draft can be posted`
        );
      }
      const postDate = requireDate(date || invoice.invoiceDate, 'date');
      this._assertPeriodOpen(actor.companyId, postDate);

      // Stock in at net unit cost (excl. recoverable input VAT); service /
      // non-product lines hit their expense account instead of inventory.
      let inventoryCents = 0;
      const expenseByAccount = new Map();
      const stockLines = [];
      for (const item of invoice.items) {
        if (item.productId && item.productType !== 'service') {
          const product = this._scoped(actor, 'products', item.productId, 'product');
          const unitCostCents = Math.round((item.lineSubtotalCents * 1000) / item.quantityMilli);
          const { totalCostCents } = this._applyStock(
            actor, product, item.quantityMilli, unitCostCents,
            { movementType: 'purchase', referenceType: 'purchase_invoice', referenceId: invoice.id, date: postDate }
          );
          inventoryCents += totalCostCents;
          stockLines.push({
            productId: item.productId,
            quantityMilli: item.quantityMilli,
            unitCostCents,
            totalCostCents,
          });
        } else {
          const code = item.accountCode || accounting.ACCOUNT_CODES.GENERAL_EXPENSES;
          expenseByAccount.set(code, (expenseByAccount.get(code) || 0) + item.lineSubtotalCents);
        }
      }

      const taxCents = Math.round(invoice.taxAmount * 100);
      const totalCents = Math.round(invoice.total * 100);
      const lines = [];
      if (inventoryCents > 0) {
        lines.push({ accountCode: accounting.ACCOUNT_CODES.INVENTORY, debit: fromCents(inventoryCents) });
      }
      for (const [code, cents] of expenseByAccount) {
        if (cents > 0) lines.push({ accountCode: code, debit: fromCents(cents) });
      }
      if (taxCents > 0) {
        lines.push({ accountCode: accounting.ACCOUNT_CODES.TAXES_PAYABLE, debit: fromCents(taxCents) });
      }
      lines.push({ accountCode: accounting.ACCOUNT_CODES.SUPPLIERS, credit: fromCents(totalCents) });

      // Rounding guard: inventory value from milli-quantities can differ by a
      // cent from the invoice subtotal; absorb it in the largest debit line
      // so the journal always balances to the invoice total exactly.
      const debitCents = lines.reduce((s, l) => s + Math.round((l.debit || 0) * 100), 0);
      const diff = totalCents - debitCents;
      if (diff !== 0) {
        const target = lines.find((l) => l.debit);
        target.debit = fromCents(Math.round(target.debit * 100) + diff);
      }

      const journal = this._storeJournal(
        actor,
        accounting.createJournalEntry({
          date: postDate,
          description: `فاتورة مشتريات ${invoice.invoiceNumber}`,
          lines,
        }),
        'purchase_invoice',
        invoice.id
      );
      const updated = this.repo.update('purchaseInvoices', invoice.id, {
        status: 'received',
        stockLines,
        journalId: journal.id,
        postedAt: this._timestamp(),
      });
      this._audit(actor, 'post', 'purchase_invoice', invoice.id, {
        invoiceNumber: invoice.invoiceNumber,
        journalId: journal.id,
      });
      return this._invoiceView(updated, this._today());
    });
  }

  getPurchaseInvoice(ctx, invoiceId, { asOf } = {}) {
    const actor = this._actor(ctx);
    this._require(actor, ['purchase_invoices.view', 'invoices.view']);
    const invoice = this._scoped(actor, 'purchaseInvoices', invoiceId, 'purchase invoice');
    return this._invoiceView(invoice, asOf ? requireDate(asOf, 'asOf') : this._today());
  }

  listPurchaseInvoices(ctx, { asOf } = {}) {
    const actor = this._actor(ctx);
    this._require(actor, ['purchase_invoices.view', 'invoices.view']);
    const on = asOf ? requireDate(asOf, 'asOf') : this._today();
    return this.repo
      .list('purchaseInvoices', (i) => i.companyId === actor.companyId)
      .map((i) => this._invoiceView(i, on));
  }

  // --- payments ----------------------------------------------------------------------

  /**
   * Record a receipt against a sales invoice or a payment against a purchase
   * invoice. Partial payments allowed; overpayment is rejected.
   * data: { salesInvoiceId } XOR { purchaseInvoiceId }, amount, method cash|bank, date
   */
  recordPayment(ctx, data = {}) {
    const actor = this._actor(ctx);
    this._require(actor, 'payments.create');
    const isSales = Boolean(data.salesInvoiceId);
    const isPurchase = Boolean(data.purchaseInvoiceId);
    if (isSales === isPurchase) {
      throw err.validation('exactly one of salesInvoiceId / purchaseInvoiceId is required');
    }
    const amountCents = positiveCents(data.amount, 'amount');
    const method = data.method || 'cash';
    if (!['cash', 'bank'].includes(method)) {
      throw err.validation(`method must be 'cash' or 'bank', got: ${method}`);
    }
    const payDate = requireDate(data.date || this._today(), 'date');

    return this.repo.transaction(() => {
      this._assertPeriodOpen(actor.companyId, payDate);
      const collection = isSales ? 'salesInvoices' : 'purchaseInvoices';
      const label = isSales ? 'sales invoice' : 'purchase invoice';
      const invoice = this._scoped(
        actor, collection, isSales ? data.salesInvoiceId : data.purchaseInvoiceId, label
      );
      if (!['issued', 'received', 'partially_paid'].includes(invoice.status)) {
        throw err.invalidState(
          `cannot pay ${label} ${invoice.invoiceNumber} in status '${invoice.status}'`
        );
      }
      const remainingCents =
        Math.round(invoice.total * 100) - Math.round(invoice.paidAmount * 100);
      if (amountCents > remainingCents) {
        throw err.validation(
          `payment ${fromCents(amountCents)} exceeds remaining ${fromCents(remainingCents)} ` +
            `on ${label} ${invoice.invoiceNumber}`
        );
      }

      const entry = isSales
        ? accounting.postCustomerPayment({ amount: fromCents(amountCents), method, date: payDate })
        : accounting.postSupplierPayment({ amount: fromCents(amountCents), method, date: payDate });
      const journal = this._storeJournal(actor, entry, 'payment', invoice.id);

      const payment = {
        id: this.idGen(),
        companyId: actor.companyId,
        paymentNumber: this._nextNumber(actor.companyId, 'payment'),
        direction: isSales ? 'receipt' : 'payment',
        salesInvoiceId: isSales ? invoice.id : null,
        purchaseInvoiceId: isPurchase ? invoice.id : null,
        customerId: isSales ? invoice.customerId : null,
        supplierId: isPurchase ? invoice.supplierId : null,
        amount: fromCents(amountCents),
        method,
        date: payDate,
        status: 'completed',
        journalId: journal.id,
        reversalJournalId: null,
        createdBy: actor.userId,
        createdAt: this._timestamp(),
      };
      this.repo.insert('payments', payment);

      const newPaidCents = Math.round(invoice.paidAmount * 100) + amountCents;
      const fullyPaid = newPaidCents === Math.round(invoice.total * 100);
      const updated = this.repo.update(collection, invoice.id, {
        paidAmount: fromCents(newPaidCents),
        status: fullyPaid ? 'paid' : 'partially_paid',
      });
      this._audit(actor, 'pay', 'payment', payment.id, {
        paymentNumber: payment.paymentNumber,
        invoiceNumber: invoice.invoiceNumber,
        amount: payment.amount,
        journalId: journal.id,
      });
      return { payment, invoice: this._invoiceView(updated, this._today()) };
    });
  }

  /** Reverse a completed payment (mirror journal; invoice balance restored). */
  reversePayment(ctx, paymentId, { date, reason } = {}) {
    const actor = this._actor(ctx);
    this._require(actor, 'payments.reverse');
    const revDate = requireDate(date || this._today(), 'date');
    return this.repo.transaction(() => {
      this._assertPeriodOpen(actor.companyId, revDate);
      const payment = this._scoped(actor, 'payments', paymentId, 'payment');
      if (payment.status !== 'completed') {
        throw err.invalidState(`payment ${payment.paymentNumber} is '${payment.status}'`);
      }
      const original = this._scoped(actor, 'journals', payment.journalId, 'journal');
      const journal = this._storeJournal(
        actor,
        this._reversalEntry(original, revDate, `عكس دفعة ${payment.paymentNumber}${reason ? `: ${reason}` : ''}`),
        'payment_reversal',
        payment.id
      );
      this.repo.update('journals', journal.id, { reversalOfJournalId: original.id });

      const isSales = Boolean(payment.salesInvoiceId);
      const collection = isSales ? 'salesInvoices' : 'purchaseInvoices';
      const invoice = this._scoped(
        actor, collection, isSales ? payment.salesInvoiceId : payment.purchaseInvoiceId, 'invoice'
      );
      const newPaidCents =
        Math.round(invoice.paidAmount * 100) - Math.round(payment.amount * 100);
      const updatedInvoice = this.repo.update(collection, invoice.id, {
        paidAmount: fromCents(newPaidCents),
        status: newPaidCents > 0 ? 'partially_paid' : isSales ? 'issued' : 'received',
      });
      const updatedPayment = this.repo.update('payments', payment.id, {
        status: 'reversed',
        reversalJournalId: journal.id,
      });
      this._audit(actor, 'reverse', 'payment', payment.id, {
        paymentNumber: payment.paymentNumber,
        journalId: journal.id,
        reason: reason || null,
      });
      return { payment: updatedPayment, invoice: this._invoiceView(updatedInvoice, this._today()) };
    });
  }

  // --- voiding invoices (reversal only, never delete) --------------------------------

  voidSalesInvoice(ctx, invoiceId, options = {}) {
    return this._voidInvoice(ctx, 'salesInvoices', invoiceId, options);
  }

  voidPurchaseInvoice(ctx, invoiceId, options = {}) {
    return this._voidInvoice(ctx, 'purchaseInvoices', invoiceId, options);
  }

  _voidInvoice(ctx, collection, invoiceId, { date, reason } = {}) {
    const actor = this._actor(ctx);
    const isSales = collection === 'salesInvoices';
    this._require(actor, isSales
      ? ['sales_invoices.void', 'invoices.void']
      : ['purchase_invoices.void', 'invoices.void']);
    const voidDate = requireDate(date || this._today(), 'date');
    const label = isSales ? 'sales invoice' : 'purchase invoice';

    return this.repo.transaction(() => {
      const invoice = this._scoped(actor, collection, invoiceId, label);
      if (invoice.status === 'cancelled') {
        throw err.invalidState(`${label} ${invoice.invoiceNumber} is already cancelled`);
      }
      if (invoice.status === 'draft') {
        // Nothing was posted: cancelling a draft needs no journal.
        const updated = this.repo.update(collection, invoice.id, {
          status: 'cancelled',
          voidReason: reason || null,
          voidedAt: this._timestamp(),
        });
        this._audit(actor, 'void', isSales ? 'sales_invoice' : 'purchase_invoice', invoice.id, {
          invoiceNumber: invoice.invoiceNumber,
          draft: true,
          reason: reason || null,
        });
        return this._invoiceView(updated, this._today());
      }
      if (Math.round(invoice.paidAmount * 100) > 0) {
        throw err.invalidState(
          `cannot void ${label} ${invoice.invoiceNumber}: ${invoice.paidAmount} already paid — ` +
            'reverse its payments first, then void'
        );
      }
      this._assertPeriodOpen(actor.companyId, voidDate);

      // Undo stock at the exact costs the posting used.
      for (const line of invoice.stockLines || []) {
        const product = this._scoped(actor, 'products', line.productId, 'product');
        if (isSales) {
          this._applyStock(actor, product, line.quantityMilli, line.unitCostCents, {
            movementType: 'sale_return',
            exactTotalCostCents: line.totalCostCents,
            referenceType: 'sales_invoice_void',
            referenceId: invoice.id,
            date: voidDate,
          });
        } else {
          this._applyStock(actor, product, -line.quantityMilli, undefined, {
            movementType: 'purchase_return',
            exactTotalCostCents: line.totalCostCents,
            referenceType: 'purchase_invoice_void',
            referenceId: invoice.id,
            date: voidDate,
          });
        }
      }

      const original = this._scoped(actor, 'journals', invoice.journalId, 'journal');
      const journal = this._storeJournal(
        actor,
        this._reversalEntry(
          original, voidDate,
          `إلغاء ${isSales ? 'فاتورة مبيعات' : 'فاتورة مشتريات'} ${invoice.invoiceNumber}` +
            (reason ? `: ${reason}` : '')
        ),
        isSales ? 'sales_invoice_void' : 'purchase_invoice_void',
        invoice.id
      );
      this.repo.update('journals', journal.id, { reversalOfJournalId: original.id });

      const updated = this.repo.update(collection, invoice.id, {
        status: 'cancelled',
        reversalJournalId: journal.id,
        voidReason: reason || null,
        voidedAt: this._timestamp(),
      });
      this._audit(actor, 'void', isSales ? 'sales_invoice' : 'purchase_invoice', invoice.id, {
        invoiceNumber: invoice.invoiceNumber,
        reversalJournalId: journal.id,
        reason: reason || null,
      });
      return this._invoiceView(updated, this._today());
    });
  }

  // --- expenses with approval threshold ----------------------------------------------

  createExpense(ctx, data = {}) {
    const actor = this._actor(ctx);
    this._require(actor, 'expenses.create');
    if (!data.description || !String(data.description).trim()) {
      throw err.validation('expense description is required');
    }
    const amountCents = positiveCents(data.amount, 'amount');
    const method = data.method || 'cash';
    if (!['cash', 'bank', 'credit'].includes(method)) {
      throw err.validation(`method must be cash/bank/credit, got: ${method}`);
    }
    const accountCode = String(data.accountCode || accounting.ACCOUNT_CODES.GENERAL_EXPENSES);
    const expenseDate = requireDate(data.date || this._today(), 'date');
    const thresholdCents = Math.round(actor.company.settings.expenseApprovalThreshold * 100);
    const needsApproval = amountCents > thresholdCents;

    return this.repo.transaction(() => {
      if (!needsApproval) this._assertPeriodOpen(actor.companyId, expenseDate);
      const expense = {
        id: this.idGen(),
        companyId: actor.companyId,
        expenseNumber: this._nextNumber(actor.companyId, 'expense'),
        description: String(data.description).trim(),
        category: data.category || null,
        accountCode,
        amount: fromCents(amountCents),
        method,
        date: expenseDate,
        status: needsApproval ? 'pending_approval' : 'posted',
        journalId: null,
        createdBy: actor.userId,
        approvedBy: null,
        createdAt: this._timestamp(),
      };
      if (!needsApproval) {
        const journal = this._storeJournal(
          actor,
          accounting.postExpense({
            amount: expense.amount,
            accountCode,
            method,
            date: expenseDate,
            description: expense.description,
          }),
          'expense',
          expense.id
        );
        expense.journalId = journal.id;
      }
      this.repo.insert('expenses', expense);
      this._audit(actor, 'create', 'expense', expense.id, {
        expenseNumber: expense.expenseNumber,
        amount: expense.amount,
        status: expense.status,
      });
      return expense;
    });
  }

  approveExpense(ctx, expenseId, { date } = {}) {
    const actor = this._actor(ctx);
    this._require(actor, 'expenses.approve');
    return this.repo.transaction(() => {
      const expense = this._scoped(actor, 'expenses', expenseId, 'expense');
      if (expense.status !== 'pending_approval') {
        throw err.invalidState(
          `expense ${expense.expenseNumber} is '${expense.status}', only pending_approval can be approved`
        );
      }
      if (expense.createdBy === actor.userId) {
        throw err.forbidden(
          'the expense creator cannot approve their own above-threshold expense'
        );
      }
      const postDate = requireDate(date || expense.date, 'date');
      this._assertPeriodOpen(actor.companyId, postDate);
      const journal = this._storeJournal(
        actor,
        accounting.postExpense({
          amount: expense.amount,
          accountCode: expense.accountCode,
          method: expense.method,
          date: postDate,
          description: expense.description,
        }),
        'expense',
        expense.id
      );
      const updated = this.repo.update('expenses', expense.id, {
        status: 'posted',
        journalId: journal.id,
        approvedBy: actor.userId,
        approvedAt: this._timestamp(),
      });
      this._audit(actor, 'approve', 'expense', expense.id, {
        expenseNumber: expense.expenseNumber,
        journalId: journal.id,
      });
      return updated;
    });
  }

  rejectExpense(ctx, expenseId, { reason } = {}) {
    const actor = this._actor(ctx);
    this._require(actor, 'expenses.approve');
    return this.repo.transaction(() => {
      const expense = this._scoped(actor, 'expenses', expenseId, 'expense');
      if (expense.status !== 'pending_approval') {
        throw err.invalidState(
          `expense ${expense.expenseNumber} is '${expense.status}', only pending_approval can be rejected`
        );
      }
      // Rejection posts NOTHING — no journal ever existed for this expense.
      const updated = this.repo.update('expenses', expense.id, {
        status: 'rejected',
        approvedBy: actor.userId,
        rejectionReason: reason || null,
        rejectedAt: this._timestamp(),
      });
      this._audit(actor, 'reject', 'expense', expense.id, {
        expenseNumber: expense.expenseNumber,
        reason: reason || null,
      });
      return updated;
    });
  }

  listExpenses(ctx) {
    const actor = this._actor(ctx);
    this._require(actor, 'expenses.view');
    return this.repo.list('expenses', (e) => e.companyId === actor.companyId);
  }

  // --- manual journals (opening balances, capital, adjustments) ------------------------

  postManualJournal(ctx, { date, description, lines } = {}) {
    const actor = this._actor(ctx);
    this._require(actor, 'journal.create');
    const journalDate = requireDate(date || this._today(), 'date');
    return this.repo.transaction(() => {
      this._assertPeriodOpen(actor.companyId, journalDate);
      const entry = accounting.createJournalEntry({ date: journalDate, description, lines });
      const journal = this._storeJournal(actor, entry, 'manual', null);
      this._audit(actor, 'post', 'journal', journal.id, {
        entryNumber: journal.entryNumber,
        total: journal.totalDebit,
      });
      return journal;
    });
  }

  listJournals(ctx) {
    const actor = this._actor(ctx);
    this._require(actor, ['journal.view', 'reports.view']);
    return this.repo.list('journals', (j) => j.companyId === actor.companyId);
  }

  // --- period closing / locking --------------------------------------------------------

  closePeriod(ctx, period) {
    const actor = this._actor(ctx);
    this._require(actor, 'journal.close');
    if (!PERIOD_RE.test(period || '')) {
      throw err.validation(`period must be YYYY-MM, got: ${period}`);
    }
    return this.repo.transaction(() => {
      const existing = this.repo.list(
        'closedPeriods',
        (p) => p.companyId === actor.companyId && p.period === period && p.status === 'closed'
      );
      if (existing.length > 0) throw err.invalidState(`period ${period} is already closed`);
      const record = {
        id: this.idGen(),
        companyId: actor.companyId,
        period,
        status: 'closed',
        closedBy: actor.userId,
        closedAt: this._timestamp(),
      };
      this.repo.insert('closedPeriods', record);
      this._audit(actor, 'close_period', 'period', record.id, { period });
      return record;
    });
  }

  reopenPeriod(ctx, period) {
    const actor = this._actor(ctx);
    if (!['owner', 'admin'].includes(actor.role)) {
      throw err.forbidden('only owner/admin can reopen a closed period');
    }
    if (!PERIOD_RE.test(period || '')) {
      throw err.validation(`period must be YYYY-MM, got: ${period}`);
    }
    return this.repo.transaction(() => {
      const existing = this.repo.list(
        'closedPeriods',
        (p) => p.companyId === actor.companyId && p.period === period && p.status === 'closed'
      );
      if (existing.length === 0) throw err.invalidState(`period ${period} is not closed`);
      // No delete: the row is marked reopened, keeping close/reopen history
      // inspectable; _assertPeriodOpen ignores reopened rows.
      for (const row of existing) {
        this.repo.update('closedPeriods', row.id, {
          status: 'reopened',
          reopenedBy: actor.userId,
          reopenedAt: this._timestamp(),
        });
      }
      this._audit(actor, 'reopen_period', 'period', existing[0].id, { period });
      return { period, reopened: true };
    });
  }

  isPeriodClosed(ctx, period) {
    const actor = this._actor(ctx);
    return (
      this.repo.list(
        'closedPeriods',
        (p) => p.companyId === actor.companyId && p.period === period && p.status === 'closed'
      ).length > 0
    );
  }

  // --- audit ---------------------------------------------------------------------------

  listAuditLog(ctx, { entityType, entityId } = {}) {
    const actor = this._actor(ctx);
    this._require(actor, ['audit.view', 'reports.view']);
    return this.repo.list(
      'auditLog',
      (a) =>
        a.companyId === actor.companyId &&
        (!entityType || a.entityType === entityType) &&
        (!entityId || a.entityId === entityId)
    );
  }

  // --- reports (posted journals only, company-scoped) -----------------------------------

  _postedEntries(actor, { from, to } = {}) {
    if (from) requireDate(from, 'from');
    if (to) requireDate(to, 'to');
    return this.repo
      .list(
        'journals',
        (j) =>
          j.companyId === actor.companyId &&
          j.status === 'posted' &&
          (!from || j.date >= from) &&
          (!to || j.date <= to)
      )
      .map((j) => ({ date: j.date, description: j.description, lines: j.lines }));
  }

  trialBalance(ctx, range = {}) {
    const actor = this._actor(ctx);
    this._require(actor, 'reports.view');
    return accounting.trialBalance(this._postedEntries(actor, range));
  }

  incomeStatement(ctx, range = {}) {
    const actor = this._actor(ctx);
    this._require(actor, 'reports.view');
    return accounting.incomeStatement(this._postedEntries(actor, range));
  }

  balanceSheet(ctx, range = {}) {
    const actor = this._actor(ctx);
    this._require(actor, 'reports.view');
    return accounting.balanceSheet(this._postedEntries(actor, range));
  }

  /**
   * Receivables/payables aging from posted invoices with a remaining balance.
   * Buckets by days past dueDate as of `asOf`: current (not yet due),
   * 1-30, 31-60, 61-90, over90. Invoices without dueDate count as current.
   */
  aging(ctx, { asOf } = {}) {
    const actor = this._actor(ctx);
    this._require(actor, 'reports.view');
    const on = asOf ? requireDate(asOf, 'asOf') : this._today();

    const bucketize = (invoices, partyKey, partyCollection) => {
      const buckets = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, over90: 0 };
      const byParty = new Map();
      let totalCents = 0;
      for (const inv of invoices) {
        const remainingCents =
          Math.round(inv.total * 100) - Math.round(inv.paidAmount * 100);
        if (remainingCents <= 0) continue;
        const daysOverdue = inv.dueDate ? daysBetween(inv.dueDate, on) : 0;
        const bucket =
          daysOverdue <= 0 ? 'current'
          : daysOverdue <= 30 ? 'd1_30'
          : daysOverdue <= 60 ? 'd31_60'
          : daysOverdue <= 90 ? 'd61_90'
          : 'over90';
        buckets[bucket] += remainingCents;
        totalCents += remainingCents;
        const partyId = inv[partyKey];
        if (!byParty.has(partyId)) {
          const party = this.repo.getById(partyCollection, partyId);
          byParty.set(partyId, {
            partyId,
            name: party ? party.name : partyId,
            totalCents: 0,
            buckets: { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, over90: 0 },
            invoices: [],
          });
        }
        const row = byParty.get(partyId);
        row.totalCents += remainingCents;
        row.buckets[bucket] += remainingCents;
        row.invoices.push({
          invoiceId: inv.id,
          invoiceNumber: inv.invoiceNumber,
          dueDate: inv.dueDate,
          daysOverdue: Math.max(0, daysOverdue),
          remainingAmount: fromCents(remainingCents),
        });
      }
      const money = (o) =>
        Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fromCents(v)]));
      return {
        total: fromCents(totalCents),
        buckets: money(buckets),
        parties: [...byParty.values()].map((r) => ({
          partyId: r.partyId,
          name: r.name,
          total: fromCents(r.totalCents),
          buckets: money(r.buckets),
          invoices: r.invoices,
        })),
      };
    };

    const openSales = this.repo.list(
      'salesInvoices',
      (i) =>
        i.companyId === actor.companyId &&
        ['issued', 'partially_paid'].includes(i.status)
    );
    const openPurchases = this.repo.list(
      'purchaseInvoices',
      (i) =>
        i.companyId === actor.companyId &&
        ['received', 'partially_paid'].includes(i.status)
    );
    return {
      asOf: on,
      receivables: bucketize(openSales, 'customerId', 'customers'),
      payables: bucketize(openPurchases, 'supplierId', 'suppliers'),
    };
  }
}

module.exports = {
  ErpService,
  DomainError,
  ROLE_PERMISSIONS,
  ROLES,
  hasPermission,
  DEFAULT_SETTINGS,
};
