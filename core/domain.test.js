'use strict';

/**
 * Tests for domain.js (+ repository.js) — plain node + assert, no deps.
 * Run:  node core/domain.test.js      (from ~/workspace/erp-big)
 * All expected numbers below are computed by hand in the comments.
 */

const assert = require('assert');
const { ErpService, hasPermission } = require('./domain');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL - ${name}`);
    console.log(`  ${err.stack.split('\n').slice(0, 3).join('\n  ')}`);
  }
}

function throwsCode(fn, code) {
  assert.throws(fn, (e) => e.code === code, `expected error code ${code}`);
}

/** Fresh service with deterministic ids/clock and one company + all roles. */
function setup(settings) {
  let n = 0;
  const svc = new ErpService({
    idGen: () => `id-${++n}`,
    now: () => new Date('2026-12-17T10:00:00Z'),
  });
  const company = svc.createCompany({ name: 'شركة الاختبار', ownerId: 'owner-1', settings });
  const ctx = (userId) => ({ companyId: company.id, userId });
  const owner = ctx('owner-1');
  for (const role of ['admin', 'accountant', 'sales', 'warehouse', 'hr', 'viewer']) {
    svc.addMember(owner, { userId: `${role}-1`, role });
  }
  return {
    svc,
    company,
    owner,
    admin: ctx('admin-1'),
    accountant: ctx('accountant-1'),
    sales: ctx('sales-1'),
    warehouse: ctx('warehouse-1'),
    hr: ctx('hr-1'),
    viewer: ctx('viewer-1'),
  };
}

/** Company with customer, supplier, product stocked via a purchase invoice. */
function stocked(settings) {
  const s = setup(settings);
  const customer = s.svc.createCustomer(s.sales, { name: 'عميل أ' });
  const supplier = s.svc.createSupplier(s.accountant, { name: 'مورد أ' });
  const product = s.svc.createProduct(s.warehouse, {
    name: 'منتج أ',
    salePrice: 150,
    reorderLevel: 5,
  });
  return { ...s, customer, supplier, product };
}

function buy(s, qty, unitCost, date = '2026-12-01') {
  const inv = s.svc.createPurchaseInvoice(s.accountant, {
    supplierId: s.supplier.id,
    invoiceDate: date,
    vatRate: 0,
    items: [{ productId: s.product.id, quantity: qty, unitCost }],
  });
  return s.svc.postPurchaseInvoice(s.accountant, inv.id);
}

// ---------------------------------------------------------------------------
// Permissions matrix (aligned with db/schema.sql seed)
// ---------------------------------------------------------------------------

test('permission strings match schema seed semantics', () => {
  assert.strictEqual(hasPermission('owner', 'anything.at.all'), true);
  assert.strictEqual(hasPermission('accountant', 'invoices.post'), true);
  assert.strictEqual(hasPermission('accountant', 'reports.view'), true);
  assert.strictEqual(hasPermission('accountant', 'products.create'), false);
  assert.strictEqual(hasPermission('sales', 'sales_invoices.create'), true);
  assert.strictEqual(hasPermission('sales', 'payments.create'), false);
  assert.strictEqual(hasPermission('warehouse', 'stock_movements.create'), true);
  assert.strictEqual(hasPermission('viewer', 'reports.view'), true);
  assert.strictEqual(hasPermission('viewer', 'invoices.create'), false);
  // Viewer must never see salaries: explicit list, not '*.view'
  assert.strictEqual(hasPermission('viewer', 'payroll.view'), false);
  assert.strictEqual(hasPermission('viewer', 'employees.view'), false);
  assert.strictEqual(hasPermission('hr', 'payroll.create'), true);
  assert.strictEqual(hasPermission('hr', 'reports.view'), false);
});

test('permission denial: viewer/sales/hr cannot do accounting writes', () => {
  const s = stocked();
  throwsCode(
    () => s.svc.createExpense(s.viewer, { description: 'x', amount: 10 }),
    'FORBIDDEN'
  );
  throwsCode(() => s.svc.recordPayment(s.sales, { salesInvoiceId: 'x', amount: 1 }), 'FORBIDDEN');
  throwsCode(() => s.svc.createProduct(s.accountant, { name: 'y' }), 'FORBIDDEN');
  throwsCode(() => s.svc.trialBalance(s.hr), 'FORBIDDEN');
  // ...but viewer CAN read reports, sales CAN create sales invoices
  assert.ok(s.svc.trialBalance(s.viewer));
  const inv = s.svc.createSalesInvoice(s.sales, {
    customerId: s.customer.id,
    vatRate: 0,
    items: [{ description: 'خدمة', quantity: 1, unitPrice: 100 }],
  });
  assert.strictEqual(inv.status, 'draft');
});

test('non-member is rejected even with a valid companyId', () => {
  const s = setup();
  throwsCode(
    () => s.svc.trialBalance({ companyId: s.company.id, userId: 'stranger' }),
    'FORBIDDEN'
  );
});

// ---------------------------------------------------------------------------
// Company isolation
// ---------------------------------------------------------------------------

test('company isolation: cross-company read/write throws, lists stay scoped', () => {
  const a = stocked();
  const bCompany = a.svc.createCompany({ name: 'شركة ب', ownerId: 'owner-b' });
  const bOwner = { companyId: bCompany.id, userId: 'owner-b' };

  // B's owner asking for A's product/customer/invoice through B's context
  throwsCode(() => a.svc.getProduct(bOwner, a.product.id), 'CROSS_COMPANY');
  const invA = a.svc.createSalesInvoice(a.sales, {
    customerId: a.customer.id,
    vatRate: 0,
    items: [{ description: 'خدمة', quantity: 1, unitPrice: 50 }],
  });
  throwsCode(() => a.svc.getSalesInvoice(bOwner, invA.id), 'CROSS_COMPANY');
  throwsCode(() => a.svc.postSalesInvoice(bOwner, invA.id), 'CROSS_COMPANY');
  // Creating an invoice in B referencing A's customer also throws
  throwsCode(
    () =>
      a.svc.createSalesInvoice(bOwner, {
        customerId: a.customer.id,
        vatRate: 0,
        items: [{ description: 'x', quantity: 1, unitPrice: 1 }],
      }),
    'CROSS_COMPANY'
  );
  // Lists and reports for B are empty; A's data invisible
  assert.strictEqual(a.svc.listProducts(bOwner).length, 0);
  assert.strictEqual(a.svc.listSalesInvoices(bOwner).length, 0);
  assert.strictEqual(a.svc.trialBalance(bOwner).totalDebit, 0);
  // A's owner is not a member of B
  throwsCode(
    () => a.svc.trialBalance({ companyId: bCompany.id, userId: 'owner-1' }),
    'FORBIDDEN'
  );
});

// ---------------------------------------------------------------------------
// Document numbering
// ---------------------------------------------------------------------------

test('numbering: sequential per company per type, never reused after void', () => {
  const s = stocked();
  const mk = () =>
    s.svc.createSalesInvoice(s.sales, {
      customerId: s.customer.id,
      vatRate: 0,
      items: [{ description: 'خدمة', quantity: 1, unitPrice: 10 }],
    });
  const i1 = mk();
  const i2 = mk();
  assert.strictEqual(i1.invoiceNumber, 'SI-000001');
  assert.strictEqual(i2.invoiceNumber, 'SI-000002');
  s.svc.voidSalesInvoice(s.accountant, i2.id); // draft cancel
  const i3 = mk();
  assert.strictEqual(i3.invoiceNumber, 'SI-000003'); // 000002 not reused

  const p1 = s.svc.createPurchaseInvoice(s.accountant, {
    supplierId: s.supplier.id,
    vatRate: 0,
    items: [{ description: 'خدمة', quantity: 1, unitCost: 10 }],
  });
  assert.strictEqual(p1.invoiceNumber, 'PI-000001'); // own sequence

  const e1 = s.svc.createExpense(s.accountant, { description: 'نقل', amount: 100 });
  assert.strictEqual(e1.expenseNumber, 'EXP-000001');

  // Second company starts from 1 independently
  const b = s.svc.createCompany({ name: 'ب', ownerId: 'owner-b' });
  const bCtx = { companyId: b.id, userId: 'owner-b' };
  const custB = s.svc.createCustomer(bCtx, { name: 'عميل ب' });
  const invB = s.svc.createSalesInvoice(bCtx, {
    customerId: custB.id,
    vatRate: 0,
    items: [{ description: 'خدمة', quantity: 1, unitPrice: 10 }],
  });
  assert.strictEqual(invB.invoiceNumber, 'SI-000001');
});

// ---------------------------------------------------------------------------
// Invoice lifecycle: draft -> posted -> partial -> paid, overdue derived
// Hand math: buy 10 @ 100 = 1,000. Sell 4 @ 150 = 600 + 14% VAT 84 = 684.
// COGS = 4 @ avg 100 = 400. Pay 284 -> remaining 400. Pay 400 -> paid.
// ---------------------------------------------------------------------------

test('sales lifecycle: post (journal+stock), partial pay, overdue, full pay', () => {
  const s = stocked();
  buy(s, 10, 100);
  assert.strictEqual(s.svc.getProduct(s.warehouse, s.product.id).quantityOnHand, 10);

  const draft = s.svc.createSalesInvoice(s.sales, {
    customerId: s.customer.id,
    invoiceDate: '2026-12-05',
    dueDate: '2026-12-20',
    vatRate: 0.14,
    items: [{ productId: s.product.id, quantity: 4, unitPrice: 150 }],
  });
  assert.strictEqual(draft.subtotal, 600);
  assert.strictEqual(draft.taxAmount, 84);
  assert.strictEqual(draft.total, 684);
  // Draft affects neither stock nor ledger
  assert.strictEqual(s.svc.getProduct(s.warehouse, s.product.id).quantityOnHand, 10);
  assert.strictEqual(s.svc.trialBalance(s.accountant).accounts['4010'], undefined);

  const posted = s.svc.postSalesInvoice(s.accountant, draft.id);
  assert.strictEqual(posted.status, 'issued');
  assert.strictEqual(posted.cogsAmount, 400);
  assert.strictEqual(s.svc.getProduct(s.warehouse, s.product.id).quantityOnHand, 6);
  const tb = s.svc.trialBalance(s.accountant);
  assert.strictEqual(tb.accounts['1030'].net, 684); // عملاء Dr
  assert.strictEqual(tb.accounts['4010'].net, -600); // مبيعات Cr
  assert.strictEqual(tb.accounts['2020'].net, -84); // ضرائب Cr
  assert.strictEqual(tb.accounts['5010'].net, 400); // COGS Dr
  assert.strictEqual(tb.balanced, true);

  // Cannot pay more than remaining; cannot re-post
  throwsCode(
    () => s.svc.recordPayment(s.accountant, { salesInvoiceId: draft.id, amount: 685 }),
    'VALIDATION'
  );
  throwsCode(() => s.svc.postSalesInvoice(s.accountant, draft.id), 'INVALID_STATE');

  const partial = s.svc.recordPayment(s.accountant, {
    salesInvoiceId: draft.id,
    amount: 284,
    method: 'bank',
    date: '2026-12-10',
  });
  assert.strictEqual(partial.payment.paymentNumber, 'PAY-000001');
  assert.strictEqual(partial.invoice.status, 'partially_paid');
  assert.strictEqual(partial.invoice.remainingAmount, 400);

  // Overdue is derived: not overdue on due date, overdue the day after
  assert.strictEqual(
    s.svc.getSalesInvoice(s.accountant, draft.id, { asOf: '2026-12-20' }).effectiveStatus,
    'partially_paid'
  );
  const overdue = s.svc.getSalesInvoice(s.accountant, draft.id, { asOf: '2026-12-21' });
  assert.strictEqual(overdue.effectiveStatus, 'overdue');
  assert.strictEqual(overdue.isOverdue, true);
  assert.strictEqual(overdue.status, 'partially_paid'); // stored status untouched

  const paid = s.svc.recordPayment(s.accountant, {
    salesInvoiceId: draft.id,
    amount: 400,
    method: 'cash',
    date: '2026-12-22',
  });
  assert.strictEqual(paid.invoice.status, 'paid');
  assert.strictEqual(paid.invoice.remainingAmount, 0);
  assert.strictEqual(
    s.svc.getSalesInvoice(s.accountant, draft.id, { asOf: '2027-01-01' }).isOverdue,
    false
  );
  // Ledger: customers cleared, bank +284, cash +400
  const tb2 = s.svc.trialBalance(s.accountant);
  assert.strictEqual(tb2.accounts['1030'].net, 0);
  assert.strictEqual(tb2.accounts['1020'].net, 284);
  assert.strictEqual(tb2.accounts['1010'].net, 400);
  assert.strictEqual(tb2.balanced, true);
});

test('purchase lifecycle: post stocks in, pay supplier in parts', () => {
  const s = stocked();
  // 10 @ 100 + 14% VAT: subtotal 1,000 tax 140 total 1,140
  const inv = s.svc.createPurchaseInvoice(s.accountant, {
    supplierId: s.supplier.id,
    invoiceDate: '2026-12-01',
    dueDate: '2026-12-15',
    vatRate: 0.14,
    items: [{ productId: s.product.id, quantity: 10, unitCost: 100 }],
  });
  assert.strictEqual(inv.total, 1140);
  s.svc.postPurchaseInvoice(s.accountant, inv.id);
  const p = s.svc.getProduct(s.warehouse, s.product.id);
  assert.strictEqual(p.quantityOnHand, 10);
  assert.strictEqual(p.avgCost, 100); // VAT excluded from inventory cost
  assert.strictEqual(p.inventoryValue, 1000);
  const tb = s.svc.trialBalance(s.accountant);
  assert.strictEqual(tb.accounts['1040'].net, 1000);
  assert.strictEqual(tb.accounts['2020'].net, 140); // input VAT Dr
  assert.strictEqual(tb.accounts['2010'].net, -1140);

  const part = s.svc.recordPayment(s.accountant, {
    purchaseInvoiceId: inv.id,
    amount: 140,
    method: 'cash',
    date: '2026-12-03',
  });
  assert.strictEqual(part.invoice.remainingAmount, 1000);
  assert.strictEqual(
    s.svc.getPurchaseInvoice(s.accountant, inv.id, { asOf: '2026-12-16' }).effectiveStatus,
    'overdue'
  );
});

// ---------------------------------------------------------------------------
// Void via reversal
// ---------------------------------------------------------------------------

test('void posted invoice: reversal journal balances out, stock returns, nothing deleted', () => {
  const s = stocked();
  buy(s, 10, 100);
  const inv = s.svc.createSalesInvoice(s.sales, {
    customerId: s.customer.id,
    invoiceDate: '2026-12-05',
    vatRate: 0,
    items: [{ productId: s.product.id, quantity: 4, unitPrice: 150 }],
  });
  s.svc.postSalesInvoice(s.accountant, inv.id);
  const journalsBefore = s.svc.listJournals(s.accountant).length;

  const voided = s.svc.voidSalesInvoice(s.accountant, inv.id, {
    date: '2026-12-06',
    reason: 'خطأ في السعر',
  });
  assert.strictEqual(voided.status, 'cancelled');
  assert.ok(voided.reversalJournalId);
  // Original + reversal both exist (never deleted)
  assert.strictEqual(s.svc.listJournals(s.accountant).length, journalsBefore + 1);
  // Stock fully back, sales/COGS/customer accounts net to zero
  const p = s.svc.getProduct(s.warehouse, s.product.id);
  assert.strictEqual(p.quantityOnHand, 10);
  assert.strictEqual(p.inventoryValue, 1000);
  const tb = s.svc.trialBalance(s.accountant);
  assert.strictEqual(tb.accounts['1030'].net, 0);
  assert.strictEqual(tb.accounts['4010'].net, 0);
  assert.strictEqual(tb.accounts['5010'].net, 0);
  assert.strictEqual(tb.accounts['1040'].net, 1000);
  assert.strictEqual(tb.balanced, true);
  // Double void rejected
  throwsCode(() => s.svc.voidSalesInvoice(s.accountant, inv.id), 'INVALID_STATE');
});

test('paid invoice cannot void until payments reversed; then void succeeds', () => {
  const s = stocked();
  buy(s, 10, 100);
  const inv = s.svc.createSalesInvoice(s.sales, {
    customerId: s.customer.id,
    invoiceDate: '2026-12-05',
    vatRate: 0,
    items: [{ productId: s.product.id, quantity: 2, unitPrice: 150 }],
  });
  s.svc.postSalesInvoice(s.accountant, inv.id);
  const { payment } = s.svc.recordPayment(s.accountant, {
    salesInvoiceId: inv.id,
    amount: 300,
    date: '2026-12-06',
  });
  throwsCode(() => s.svc.voidSalesInvoice(s.accountant, inv.id), 'INVALID_STATE');

  const reversed = s.svc.reversePayment(s.accountant, payment.id, { date: '2026-12-07' });
  assert.strictEqual(reversed.payment.status, 'reversed');
  assert.strictEqual(reversed.invoice.status, 'issued');
  assert.strictEqual(reversed.invoice.remainingAmount, 300);
  // Cash account back to zero after payment reversal
  assert.strictEqual(s.svc.trialBalance(s.accountant).accounts['1010'].net, 0);

  const voided = s.svc.voidSalesInvoice(s.accountant, inv.id, { date: '2026-12-08' });
  assert.strictEqual(voided.status, 'cancelled');
  assert.strictEqual(s.svc.trialBalance(s.accountant).accounts['1030'].net, 0);
});

// ---------------------------------------------------------------------------
// Inventory: weighted average, negative guard, low stock
// Buy 10@100 (=1,000), buy 10@120 (=1,200) -> 20 units, value 2,200, avg 110.
// Sell 5 -> COGS 550, remaining 15, value 1,650.
// ---------------------------------------------------------------------------

test('weighted-average cost across purchases and sale', () => {
  const s = stocked();
  buy(s, 10, 100, '2026-12-01');
  buy(s, 10, 120, '2026-12-02');
  let p = s.svc.getProduct(s.warehouse, s.product.id);
  assert.strictEqual(p.quantityOnHand, 20);
  assert.strictEqual(p.inventoryValue, 2200);
  assert.strictEqual(p.avgCost, 110);

  const inv = s.svc.createSalesInvoice(s.sales, {
    customerId: s.customer.id,
    invoiceDate: '2026-12-05',
    vatRate: 0,
    items: [{ productId: s.product.id, quantity: 5, unitPrice: 200 }],
  });
  const posted = s.svc.postSalesInvoice(s.accountant, inv.id);
  assert.strictEqual(posted.cogsAmount, 550);
  p = s.svc.getProduct(s.warehouse, s.product.id);
  assert.strictEqual(p.quantityOnHand, 15);
  assert.strictEqual(p.inventoryValue, 1650);
  assert.strictEqual(p.avgCost, 110);
  // Ledger inventory agrees with stock value
  assert.strictEqual(s.svc.trialBalance(s.accountant).accounts['1040'].net, 1650);
});

test('negative-stock guard blocks overselling atomically; configurable off', () => {
  const s = stocked();
  buy(s, 3, 100);
  const inv = s.svc.createSalesInvoice(s.sales, {
    customerId: s.customer.id,
    invoiceDate: '2026-12-05',
    vatRate: 0,
    items: [{ productId: s.product.id, quantity: 4, unitPrice: 150 }],
  });
  throwsCode(() => s.svc.postSalesInvoice(s.accountant, inv.id), 'INSUFFICIENT_STOCK');
  // Atomic: invoice still draft, stock untouched, no journal written
  assert.strictEqual(s.svc.getSalesInvoice(s.accountant, inv.id).status, 'draft');
  assert.strictEqual(s.svc.getProduct(s.warehouse, s.product.id).quantityOnHand, 3);
  assert.strictEqual(s.svc.trialBalance(s.accountant).accounts['4010'], undefined);

  // Duplicate lines aggregating past stock also blocked (2+2 > 3)
  const inv2 = s.svc.createSalesInvoice(s.sales, {
    customerId: s.customer.id,
    invoiceDate: '2026-12-05',
    vatRate: 0,
    items: [
      { productId: s.product.id, quantity: 2, unitPrice: 150 },
      { productId: s.product.id, quantity: 2, unitPrice: 150 },
    ],
  });
  throwsCode(() => s.svc.postSalesInvoice(s.accountant, inv2.id), 'INSUFFICIENT_STOCK');

  // Owner enables negative stock -> posting succeeds, qty goes to -1
  s.svc.updateSettings(s.owner, { allowNegativeStock: true });
  const posted = s.svc.postSalesInvoice(s.accountant, inv.id);
  assert.strictEqual(posted.cogsAmount, 400); // 4 @ last avg 100
  assert.strictEqual(s.svc.getProduct(s.warehouse, s.product.id).quantityOnHand, -1);
});

test('low-stock detection at/below reorder level', () => {
  const s = stocked(); // reorderLevel 5
  buy(s, 6, 100);
  assert.strictEqual(s.svc.lowStock(s.warehouse).length, 0);
  const inv = s.svc.createSalesInvoice(s.sales, {
    customerId: s.customer.id,
    invoiceDate: '2026-12-05',
    vatRate: 0,
    items: [{ productId: s.product.id, quantity: 1, unitPrice: 150 }],
  });
  s.svc.postSalesInvoice(s.accountant, inv.id); // now exactly 5
  const low = s.svc.lowStock(s.warehouse);
  assert.strictEqual(low.length, 1);
  assert.strictEqual(low[0].quantityOnHand, 5);
});

test('manual stock adjustment posts journal; service product has no stock', () => {
  const s = stocked();
  const { product, journal } = s.svc.adjustStock(s.warehouse, {
    productId: s.product.id,
    quantityDelta: 8,
    unitCost: 50,
    date: '2026-12-01',
    offsetAccountCode: '3010',
    reason: 'رصيد افتتاحي',
  });
  assert.strictEqual(product.quantityOnHand, 8);
  assert.strictEqual(product.inventoryValue, 400);
  assert.strictEqual(journal.totalDebit, 400);
  assert.strictEqual(s.svc.trialBalance(s.accountant).accounts['1040'].net, 400);

  const svcProduct = s.svc.createProduct(s.warehouse, {
    name: 'صيانة',
    productType: 'service',
  });
  throwsCode(
    () =>
      s.svc.adjustStock(s.warehouse, {
        productId: svcProduct.id,
        quantityDelta: 1,
        unitCost: 10,
      }),
    'VALIDATION'
  );
});

// ---------------------------------------------------------------------------
// Expenses with approval threshold (default 10,000)
// ---------------------------------------------------------------------------

test('expense at/below threshold posts immediately; above stays pending, no journal', () => {
  const s = setup();
  const small = s.svc.createExpense(s.accountant, {
    description: 'إيجار جزئي',
    amount: 10000, // exactly threshold -> posts
    date: '2026-12-05',
  });
  assert.strictEqual(small.status, 'posted');
  assert.ok(small.journalId);

  const big = s.svc.createExpense(s.accountant, {
    description: 'شراء معدات',
    amount: 10000.01,
    date: '2026-12-05',
  });
  assert.strictEqual(big.status, 'pending_approval');
  assert.strictEqual(big.journalId, null);
  // Only the small expense is in the ledger
  assert.strictEqual(s.svc.trialBalance(s.accountant).accounts['5030'].net, 10000);
});

test('expense approval: creator cannot self-approve; admin approval posts; rejection posts nothing', () => {
  const s = setup();
  const big = s.svc.createExpense(s.accountant, {
    description: 'معدات',
    amount: 25000,
    method: 'bank',
    date: '2026-12-05',
  });
  throwsCode(() => s.svc.approveExpense(s.accountant, big.id), 'FORBIDDEN'); // self-approval
  throwsCode(() => s.svc.approveExpense(s.sales, big.id), 'FORBIDDEN'); // no permission

  const approved = s.svc.approveExpense(s.admin, big.id);
  assert.strictEqual(approved.status, 'posted');
  assert.strictEqual(approved.approvedBy, 'admin-1');
  assert.strictEqual(s.svc.trialBalance(s.accountant).accounts['5030'].net, 25000);
  assert.strictEqual(s.svc.trialBalance(s.accountant).accounts['1020'].net, -25000);
  throwsCode(() => s.svc.approveExpense(s.admin, big.id), 'INVALID_STATE');

  const big2 = s.svc.createExpense(s.accountant, {
    description: 'حملة تسويق',
    amount: 30000,
    date: '2026-12-06',
  });
  const rejected = s.svc.rejectExpense(s.owner, big2.id, { reason: 'غير ضرورية' });
  assert.strictEqual(rejected.status, 'rejected');
  assert.strictEqual(rejected.journalId, null);
  // Ledger unchanged by rejection
  assert.strictEqual(s.svc.trialBalance(s.accountant).accounts['5030'].net, 25000);
});

test('expense threshold is configurable per company', () => {
  const s = setup({ expenseApprovalThreshold: 500 });
  const e = s.svc.createExpense(s.accountant, { description: 'نقل', amount: 501 });
  assert.strictEqual(e.status, 'pending_approval');
});

// ---------------------------------------------------------------------------
// Period closing
// ---------------------------------------------------------------------------

test('closed period rejects postings; reopen needs owner/admin and is audited', () => {
  const s = stocked();
  buy(s, 10, 100, '2026-11-15');
  const inv = s.svc.createSalesInvoice(s.sales, {
    customerId: s.customer.id,
    invoiceDate: '2026-11-20',
    vatRate: 0,
    items: [{ productId: s.product.id, quantity: 1, unitPrice: 150 }],
  });

  s.svc.closePeriod(s.accountant, '2026-11');
  assert.strictEqual(s.svc.isPeriodClosed(s.accountant, '2026-11'), true);
  throwsCode(() => s.svc.postSalesInvoice(s.accountant, inv.id), 'CLOSED_PERIOD');
  throwsCode(
    () =>
      s.svc.postManualJournal(s.accountant, {
        date: '2026-11-25',
        lines: [
          { accountCode: '1010', debit: 10 },
          { accountCode: '3010', credit: 10 },
        ],
      }),
    'CLOSED_PERIOD'
  );
  // December postings still fine
  const dec = s.svc.createExpense(s.accountant, {
    description: 'نقل',
    amount: 50,
    date: '2026-12-02',
  });
  assert.strictEqual(dec.status, 'posted');

  // Accountant cannot reopen; admin can; then November posting works
  throwsCode(() => s.svc.reopenPeriod(s.accountant, '2026-11'), 'FORBIDDEN');
  s.svc.reopenPeriod(s.admin, '2026-11');
  assert.strictEqual(s.svc.isPeriodClosed(s.accountant, '2026-11'), false);
  assert.strictEqual(s.svc.postSalesInvoice(s.accountant, inv.id).status, 'issued');

  const audit = s.svc.listAuditLog(s.owner, { entityType: 'period' });
  assert.deepStrictEqual(audit.map((a) => a.action), ['close_period', 'reopen_period']);
});

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

test('audit log records actor/company/action/entity/timestamp for lifecycle', () => {
  const s = stocked();
  buy(s, 10, 100);
  const inv = s.svc.createSalesInvoice(s.sales, {
    customerId: s.customer.id,
    invoiceDate: '2026-12-05',
    vatRate: 0,
    items: [{ productId: s.product.id, quantity: 1, unitPrice: 150 }],
  });
  s.svc.postSalesInvoice(s.accountant, inv.id);
  s.svc.recordPayment(s.accountant, { salesInvoiceId: inv.id, amount: 150, date: '2026-12-06' });

  const log = s.svc.listAuditLog(s.owner);
  for (const entry of log) {
    assert.strictEqual(entry.companyId, s.company.id);
    assert.ok(entry.actorId);
    assert.ok(entry.action);
    assert.ok(entry.entityType);
    assert.ok(entry.createdAt);
  }
  const invActions = log
    .filter((a) => a.entityId === inv.id)
    .map((a) => `${a.action}:${a.actorId}`);
  assert.deepStrictEqual(invActions, ['create:sales-1', 'post:accountant-1']);
  assert.ok(log.some((a) => a.action === 'pay' && a.entityType === 'payment'));
  assert.ok(log.some((a) => a.action === 'create' && a.entityType === 'company'));
});

// ---------------------------------------------------------------------------
// Reports + aging
// Scenario: capital 50,000 bank (2026-10-01). Buy 10@100 VAT0 on 2026-10-02,
// payable 1,000 due 2026-11-10. Sell 4@150 VAT0 = 600 on 2026-10-03,
// due 2026-11-01. Sell service 200 on 2026-12-10, due 2026-12-25.
// Expense 100 cash. One extra DRAFT sale 999 (must not affect reports).
// As of 2026-12-17:
//   receivables: 600 is 46 days overdue -> d31_60; 200 not due -> current.
//   payables: 1,000 is 37 days overdue -> d31_60.
// P&L: revenue 800, expenses COGS 400 + 100 = 500, profit 300.
// Balance sheet: assets bank 50,000 + customers 800 + inventory 600 - cash 100
//   = 51,300; liabilities suppliers 1,000; equity 50,000 + 300 = 50,300;
//   L+E = 51,300 balanced.
// ---------------------------------------------------------------------------

test('reports from posted journals only + receivables/payables aging buckets', () => {
  const s = stocked();
  s.svc.postManualJournal(s.accountant, {
    date: '2026-10-01',
    description: 'رأس مال',
    lines: [
      { accountCode: '1020', debit: 50000 },
      { accountCode: '3010', credit: 50000 },
    ],
  });
  const purchase = s.svc.createPurchaseInvoice(s.accountant, {
    supplierId: s.supplier.id,
    invoiceDate: '2026-10-02',
    dueDate: '2026-11-10',
    vatRate: 0,
    items: [{ productId: s.product.id, quantity: 10, unitCost: 100 }],
  });
  s.svc.postPurchaseInvoice(s.accountant, purchase.id);

  const sale1 = s.svc.createSalesInvoice(s.sales, {
    customerId: s.customer.id,
    invoiceDate: '2026-10-03',
    dueDate: '2026-11-01',
    vatRate: 0,
    items: [{ productId: s.product.id, quantity: 4, unitPrice: 150 }],
  });
  s.svc.postSalesInvoice(s.accountant, sale1.id);

  const sale2 = s.svc.createSalesInvoice(s.sales, {
    customerId: s.customer.id,
    invoiceDate: '2026-12-10',
    dueDate: '2026-12-25',
    vatRate: 0,
    items: [{ description: 'خدمة صيانة', quantity: 1, unitPrice: 200 }],
  });
  s.svc.postSalesInvoice(s.accountant, sale2.id);

  // Draft must be invisible to reports and aging
  s.svc.createSalesInvoice(s.sales, {
    customerId: s.customer.id,
    invoiceDate: '2026-12-11',
    dueDate: '2026-12-12',
    vatRate: 0,
    items: [{ description: 'مسودة', quantity: 1, unitPrice: 999 }],
  });
  s.svc.createExpense(s.accountant, { description: 'نقل', amount: 100, date: '2026-10-05' });

  const pl = s.svc.incomeStatement(s.accountant);
  assert.strictEqual(pl.revenue, 800);
  assert.strictEqual(pl.expenses, 500);
  assert.strictEqual(pl.netProfit, 300);

  const bs = s.svc.balanceSheet(s.accountant);
  assert.strictEqual(bs.assets, 51300);
  assert.strictEqual(bs.liabilities, 1000);
  assert.strictEqual(bs.equity, 50300);
  assert.strictEqual(bs.balanced, true);

  const aging = s.svc.aging(s.accountant, { asOf: '2026-12-17' });
  assert.strictEqual(aging.receivables.total, 800);
  assert.deepStrictEqual(aging.receivables.buckets, {
    current: 200, d1_30: 0, d31_60: 600, d61_90: 0, over90: 0,
  });
  assert.strictEqual(aging.receivables.parties.length, 1);
  assert.strictEqual(aging.receivables.parties[0].name, 'عميل أ');
  assert.strictEqual(aging.payables.total, 1000);
  assert.deepStrictEqual(aging.payables.buckets, {
    current: 0, d1_30: 0, d31_60: 1000, d61_90: 0, over90: 0,
  });

  // Date-ranged report: December only -> revenue 200, no expenses
  const dec = s.svc.incomeStatement(s.accountant, { from: '2026-12-01', to: '2026-12-31' });
  assert.strictEqual(dec.revenue, 200);
  assert.strictEqual(dec.expenses, 0);
});

test('no demo data: a new company starts completely empty', () => {
  const s = setup();
  assert.strictEqual(s.svc.listProducts(s.owner).length, 0);
  assert.strictEqual(s.svc.listSalesInvoices(s.owner).length, 0);
  assert.strictEqual(s.svc.listJournals(s.owner).length, 0);
  assert.strictEqual(s.svc.trialBalance(s.owner).totalDebit, 0);
  assert.strictEqual(s.svc.aging(s.owner).receivables.total, 0);
});

test('validation: bad dates, vatRate as percent, empty items throw', () => {
  const s = stocked();
  throwsCode(
    () => s.svc.createSalesInvoice(s.sales, {
      customerId: s.customer.id, invoiceDate: '2026-02-30',
      items: [{ description: 'x', quantity: 1, unitPrice: 1 }],
    }),
    'VALIDATION'
  );
  throwsCode(
    () => s.svc.createSalesInvoice(s.sales, {
      customerId: s.customer.id, vatRate: 14,
      items: [{ description: 'x', quantity: 1, unitPrice: 1 }],
    }),
    'VALIDATION'
  );
  throwsCode(
    () => s.svc.createSalesInvoice(s.sales, { customerId: s.customer.id, items: [] }),
    'VALIDATION'
  );
});

// ---------------------------------------------------------------------------

console.log('');
if (failed > 0) {
  console.log(`FAIL: ${failed} of ${passed + failed} tests failed (${passed} passed)`);
  process.exit(1);
}
console.log(`PASS: all ${passed} tests passed`);
