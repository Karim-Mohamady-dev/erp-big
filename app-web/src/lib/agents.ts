import { getSupabase } from "./supabase";
import { money, monthStart, round2, today } from "./format";
import type {
  Employee,
  Expense,
  Invoice,
  Party,
  Payment,
  PayrollRun,
  Product,
} from "./types";

/**
 * طبقة تحليل الوكلاء و«اسأل النظام»: تقرأ بيانات الشركة الحقيقية من
 * Supabase (RLS يعزل كل شركة) وتحسب منها — لا أرقام مخترعة،
 * وعند غياب البيانات تقول ذلك صراحة. الوكلاء يقترحون فقط؛
 * أي كتابة تتم من شاشات النظام بموافقة بشرية.
 */

export interface CompanyData {
  sales: Invoice[];
  purchases: Invoice[];
  customers: Party[];
  suppliers: Party[];
  products: Product[];
  expenses: Expense[];
  payments: Payment[];
  employees: Employee[];
  payrollRuns: PayrollRun[];
  pendingApprovals: number;
  saleItems: { product_id: string | null; quantity: number; invoice_id: string }[];
  /** خطأ قراءة الموظفين (صلاحية) — لا يوقف بقية التحليل */
  employeesError: string | null;
}

export async function loadCompanyData(companyId: string): Promise<{
  data: CompanyData | null;
  error: string | null;
}> {
  const supabase = getSupabase();
  const q = (table: string) =>
    supabase.from(table).select("*").eq("company_id", companyId);
  const [
    sales,
    purchases,
    customers,
    suppliers,
    products,
    expenses,
    payments,
    employees,
    payrollRuns,
    approvals,
    saleItems,
  ] = await Promise.all([
    q("sales_invoices"),
    q("purchase_invoices"),
    q("customers"),
    q("suppliers"),
    q("products"),
    q("expenses"),
    q("payments"),
    q("employees"),
    q("payroll_runs"),
    supabase
      .from("approvals")
      .select("id", { count: "exact", head: true })
      .eq("company_id", companyId)
      .eq("status", "pending"),
    supabase
      .from("sales_invoice_items")
      .select("product_id, quantity, invoice_id")
      .eq("company_id", companyId),
  ]);
  const firstErr =
    sales.error || purchases.error || customers.error || products.error;
  if (firstErr) return { data: null, error: firstErr.message };
  return {
    error: null,
    data: {
      sales: (sales.data as Invoice[]) ?? [],
      purchases: (purchases.data as Invoice[]) ?? [],
      customers: (customers.data as Party[]) ?? [],
      suppliers: (suppliers.data as Party[]) ?? [],
      products: (products.data as Product[]) ?? [],
      expenses: (expenses.data as Expense[]) ?? [],
      payments: (payments.data as Payment[]) ?? [],
      employees: (employees.data as Employee[]) ?? [],
      payrollRuns: (payrollRuns.data as PayrollRun[]) ?? [],
      pendingApprovals: approvals.count ?? 0,
      saleItems: saleItems.data ?? [],
      employeesError: employees.error?.message ?? null,
    },
  };
}

const active = (invs: Invoice[]) => invs.filter((i) => i.status !== "cancelled");
const sum = (rows: { [k: string]: unknown }[], key: string) =>
  round2(rows.reduce((s, r) => s + Number(r[key] ?? 0), 0));

export interface Metrics {
  salesMonth: number;
  purchasesMonth: number;
  expensesMonth: number;
  revenueMonth: number;
  cogsMonth: number;
  profitMonth: number;
  receivables: number;
  payables: number;
  treasuryBalance: number;
  overdue: Invoice[];
  lowStock: Product[];
  partials: Invoice[];
  topCustomers: { name: string; total: number }[];
  dormantCustomers: Party[];
  activeEmployees: Employee[];
  payrollDue: number;
  currentRun: PayrollRun | null;
}

export function computeMetrics(d: CompanyData): Metrics {
  const from = monthStart();
  const sales = active(d.sales);
  const purchases = active(d.purchases);
  const salesMonthRows = sales.filter((i) => i.invoice_date >= from);
  const revenueMonth = round2(
    salesMonthRows.reduce(
      (s, i) => s + Number(i.subtotal) - Number(i.discount_amount),
      0,
    ),
  );
  const costById = new Map(d.products.map((p) => [p.id, Number(p.cost_price)]));
  const monthSaleIds = new Set(salesMonthRows.map((i) => i.id));
  const cogsMonth = round2(
    d.saleItems
      .filter((it) => monthSaleIds.has(it.invoice_id) && it.product_id)
      .reduce(
        (s, it) => s + Number(it.quantity) * (costById.get(it.product_id as string) ?? 0),
        0,
      ),
  );
  const expensesMonth = sum(
    d.expenses.filter(
      (e) =>
        e.expense_date >= from &&
        e.status !== "cancelled" &&
        e.status !== "pending_approval",
    ) as unknown as { [k: string]: unknown }[],
    "amount",
  );
  const done = d.payments.filter((p) => p.status === "completed");
  const treasuryBalance = round2(
    done.reduce(
      (s, p) => s + (p.direction === "receipt" ? Number(p.amount) : -Number(p.amount)),
      0,
    ),
  );
  const overdue = sales
    .filter(
      (i) =>
        Number(i.remaining_amount) > 0 &&
        i.due_date !== null &&
        i.due_date < today(),
    )
    .sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)));

  const byCustomer = new Map<string, number>();
  const lastInvoiceByCustomer = new Map<string, string>();
  for (const inv of sales) {
    if (!inv.customer_id) continue;
    byCustomer.set(
      inv.customer_id,
      round2((byCustomer.get(inv.customer_id) ?? 0) + Number(inv.total)),
    );
    const prev = lastInvoiceByCustomer.get(inv.customer_id);
    if (!prev || inv.invoice_date > prev)
      lastInvoiceByCustomer.set(inv.customer_id, inv.invoice_date);
  }
  const custName = new Map(d.customers.map((c) => [c.id, c.name]));
  const topCustomers = [...byCustomer.entries()]
    .map(([id, total]) => ({ name: custName.get(id) ?? "عميل", total }))
    .sort((a, b) => b.total - a.total)
    .slice(0, 5);
  const dormantCutoff = new Date(Date.now() - 60 * 86400000)
    .toISOString()
    .slice(0, 10);
  const dormantCustomers = d.customers.filter((c) => {
    if (!c.is_active) return false;
    const last = lastInvoiceByCustomer.get(c.id);
    return !last || last < dormantCutoff;
  });

  const activeEmployees = d.employees.filter((e) => e.status === "active");
  const currentRun =
    d.payrollRuns.find(
      (r) => r.period_start === from && r.status !== "cancelled",
    ) ?? null;

  return {
    salesMonth: sum(salesMonthRows as unknown as { [k: string]: unknown }[], "total"),
    purchasesMonth: sum(
      purchases.filter((i) => i.invoice_date >= from) as unknown as {
        [k: string]: unknown;
      }[],
      "total",
    ),
    expensesMonth,
    revenueMonth,
    cogsMonth,
    profitMonth: round2(revenueMonth - cogsMonth - expensesMonth),
    receivables: sum(sales as unknown as { [k: string]: unknown }[], "remaining_amount"),
    payables: sum(purchases as unknown as { [k: string]: unknown }[], "remaining_amount"),
    treasuryBalance,
    overdue,
    lowStock: d.products.filter(
      (p) =>
        p.is_active &&
        p.product_type !== "service" &&
        Number(p.quantity_on_hand) <= Number(p.reorder_level),
    ),
    partials: [...sales, ...purchases].filter(
      (i) => Number(i.paid_amount) > 0 && Number(i.remaining_amount) > 0,
    ),
    topCustomers,
    dormantCustomers,
    activeEmployees,
    payrollDue: round2(
      activeEmployees.reduce((s, e) => s + Number(e.base_salary), 0),
    ),
    currentRun,
  };
}

export interface AgentResult {
  title: string;
  lines: string[];
  copyables?: { label: string; text: string }[];
}

export function agentOverdue(d: CompanyData, m: Metrics, cur: string): AgentResult {
  if (!m.overdue.length)
    return {
      title: "وكيل الفواتير المتأخرة",
      lines: ["لا توجد فواتير مبيعات متأخرة عن تاريخ استحقاقها. أحسنت!"],
    };
  const custName = new Map(d.customers.map((c) => [c.id, c.name]));
  const total = sum(m.overdue as unknown as { [k: string]: unknown }[], "remaining_amount");
  return {
    title: "وكيل الفواتير المتأخرة",
    lines: [
      `${m.overdue.length} فاتورة متأخرة بإجمالي ${money(total, cur)} مستحق:`,
      ...m.overdue
        .slice(0, 10)
        .map(
          (i) =>
            `• ${i.invoice_number} — ${custName.get(i.customer_id ?? "") ?? "عميل"}: ${money(i.remaining_amount, cur)} (استحقت ${i.due_date})`,
        ),
      "رسائل متابعة جاهزة للنسخ بالأسفل — راجعها قبل الإرسال.",
    ],
    copyables: m.overdue.slice(0, 5).map((i) => ({
      label: `رسالة ${custName.get(i.customer_id ?? "") ?? "العميل"} (${i.invoice_number})`,
      text: `أهلًا ${custName.get(i.customer_id ?? "") ?? ""}، بنفكر حضرتك بفاتورة رقم ${i.invoice_number} المستحقة من ${i.due_date} بمبلغ متبقٍ ${money(i.remaining_amount, cur)}. يسعدنا ترتيب السداد في أقرب وقت، وشكرًا لتعاونكم.`,
    })),
  };
}

export function agentStock(d: CompanyData, m: Metrics, cur: string): AgentResult {
  if (!m.lowStock.length)
    return {
      title: "وكيل المخزون",
      lines: [
        d.products.length
          ? "كل المنتجات فوق حد الطلب — لا حاجة لطلبات شراء عاجلة."
          : "لا منتجات مسجلة بعد، فلا مخزون لتحليله.",
      ],
    };
  // سرعة البيع آخر 30 يومًا لكل منتج
  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const recentSaleIds = new Set(
    active(d.sales).filter((i) => i.invoice_date >= cutoff).map((i) => i.id),
  );
  const sold30 = new Map<string, number>();
  for (const it of d.saleItems) {
    if (!it.product_id || !recentSaleIds.has(it.invoice_id)) continue;
    sold30.set(it.product_id, (sold30.get(it.product_id) ?? 0) + Number(it.quantity));
  }
  const lines = [`${m.lowStock.length} منتج عند حد الطلب أو تحته — اقتراحات إعادة طلب:`];
  let estCost = 0;
  for (const p of m.lowStock.slice(0, 10)) {
    const sold = sold30.get(p.id) ?? 0;
    const suggested = Math.max(
      Math.ceil(sold * 1.5 - Number(p.quantity_on_hand)),
      Math.ceil(Number(p.reorder_level) * 2 - Number(p.quantity_on_hand)),
      1,
    );
    estCost = round2(estCost + suggested * Number(p.cost_price));
    lines.push(
      `• ${p.name}: متوفر ${p.quantity_on_hand} ${p.unit} (حد الطلب ${p.reorder_level}، بيع آخر 30 يومًا ${sold}) — اطلب نحو ${suggested} ${p.unit}`,
    );
  }
  lines.push(`التكلفة التقديرية للطلبات المقترحة: ${money(estCost, cur)}`);
  return { title: "وكيل المخزون", lines };
}

export function agentMonthEnd(d: CompanyData, m: Metrics, cur: string): AgentResult {
  const from = monthStart();
  const checks: [boolean, string][] = [
    [
      active(d.sales).some((i) => i.invoice_date >= from),
      "فواتير مبيعات هذا الشهر مسجلة",
    ],
    [
      active(d.purchases).some((i) => i.invoice_date >= from),
      "فواتير مشتريات هذا الشهر مسجلة",
    ],
    [m.overdue.length === 0, `لا فواتير متأخرة (${m.overdue.length} متأخرة)`],
    [
      d.pendingApprovals === 0,
      `لا اعتمادات معلّقة (${d.pendingApprovals} بانتظار القرار)`,
    ],
    [
      m.currentRun !== null,
      m.currentRun
        ? `مسير رواتب الشهر موجود (حالته: ${m.currentRun.status === "paid" ? "مصروف" : "غير مصروف بعد"})`
        : "مسير رواتب الشهر لم يُنشأ بعد",
    ],
    [
      d.payments.some((p) => p.payment_date >= from && p.status === "completed"),
      "حركات خزينة هذا الشهر مسجلة",
    ],
    [m.lowStock.length === 0, `المخزون فوق حد الطلب (${m.lowStock.length} منتج منخفض)`],
  ];
  const doneCount = checks.filter(([ok]) => ok).length;
  return {
    title: "وكيل الإغلاق الشهري",
    lines: [
      `قائمة إغلاق الشهر: ${doneCount} من ${checks.length} بنود سليمة.`,
      ...checks.map(([ok, label]) => `${ok ? "✓" : "⚠"} ${label}`),
      `مستحقات العملاء ${money(m.receivables, cur)}، ومستحقات الموردين ${money(m.payables, cur)}.`,
    ],
  };
}

export function agentFinancial(d: CompanyData, m: Metrics, cur: string): AgentResult {
  if (!d.sales.length && !d.expenses.length)
    return {
      title: "وكيل القوائم المالية",
      lines: ["لا بيانات مالية بعد — سجّل فواتير ومصروفات أولًا."],
    };
  return {
    title: "وكيل القوائم المالية",
    lines: [
      `ملخص هذا الشهر (تقريبي من المستندات، والتدقيق النهائي من القيود):`,
      `• إيرادات المبيعات (قبل الضريبة): ${money(m.revenueMonth, cur)}`,
      `• تكلفة البضاعة المباعة التقديرية: ${money(m.cogsMonth, cur)}`,
      `• المصروفات: ${money(m.expensesMonth, cur)}`,
      `• صافي الربح التقديري: ${money(m.profitMonth, cur)}`,
      `• مستحقات عند العملاء: ${money(m.receivables, cur)} — مستحقات للموردين: ${money(m.payables, cur)}`,
      `• رصيد الخزينة والبنوك من الحركات المسجلة: ${money(m.treasuryBalance, cur)}`,
    ],
  };
}

export function agentReconciliation(d: CompanyData, m: Metrics, cur: string): AgentResult {
  const lines: string[] = [];
  // فروق بين paid_amount ومجموع الدفعات المسجلة
  const paidByInvoice = new Map<string, number>();
  for (const p of d.payments) {
    if (p.status !== "completed") continue;
    const invId = p.sales_invoice_id ?? p.purchase_invoice_id;
    if (invId)
      paidByInvoice.set(invId, round2((paidByInvoice.get(invId) ?? 0) + Number(p.amount)));
  }
  const mismatches = [...active(d.sales), ...active(d.purchases)].filter((i) => {
    const recorded = paidByInvoice.get(i.id) ?? 0;
    return Math.abs(recorded - Number(i.paid_amount)) > 0.005;
  });
  if (m.partials.length)
    lines.push(
      `${m.partials.length} فاتورة مدفوعة جزئيًا بمتبقٍ ${money(sum(m.partials as unknown as { [k: string]: unknown }[], "remaining_amount"), cur)}:`,
      ...m.partials
        .slice(0, 8)
        .map(
          (i) =>
            `• ${i.invoice_number}: مدفوع ${money(i.paid_amount, cur)} من ${money(i.total, cur)}`,
        ),
    );
  else lines.push("لا فواتير مدفوعة جزئيًا.");
  if (mismatches.length)
    lines.push(
      `⚠ ${mismatches.length} فاتورة يختلف مدفوعها المسجل عن مجموع دفعاتها — راجعها: ${mismatches
        .slice(0, 5)
        .map((i) => i.invoice_number)
        .join("، ")}`,
    );
  else lines.push("✓ مدفوع كل فاتورة مطابق لمجموع دفعاتها المسجلة.");
  const orphanPayments = d.payments.filter(
    (p) =>
      p.status === "completed" &&
      !p.sales_invoice_id &&
      !p.purchase_invoice_id &&
      !p.expense_id,
  );
  lines.push(
    orphanPayments.length
      ? `${orphanPayments.length} حركة خزينة يدوية بلا فاتورة مرتبطة (سندات قبض/صرف) — طبيعية إن كانت مقصودة.`
      : "لا حركات خزينة بلا مستند مرتبط.",
  );
  return { title: "وكيل التسويات", lines };
}

export function agentCustomers(d: CompanyData, m: Metrics, cur: string): AgentResult {
  if (!d.customers.length)
    return { title: "وكيل المبيعات والعملاء", lines: ["لا عملاء مسجلين بعد."] };
  const lines: string[] = [];
  if (m.topCustomers.length)
    lines.push(
      "أفضل العملاء بمجموع الفواتير:",
      ...m.topCustomers.map((c, idx) => `${idx + 1}. ${c.name}: ${money(c.total, cur)}`),
    );
  else lines.push("لا فواتير مبيعات بعد لترتيب العملاء.");
  lines.push(
    m.dormantCustomers.length
      ? `عملاء خاملون (لا فاتورة منذ 60 يومًا أو أبدًا): ${m.dormantCustomers
          .slice(0, 8)
          .map((c) => c.name)
          .join("، ")} — فرصة لإعادة التواصل.`
      : "كل العملاء النشطين اشتروا خلال آخر 60 يومًا.",
  );
  return { title: "وكيل المبيعات والعملاء", lines };
}

export function agentPayroll(d: CompanyData, m: Metrics, cur: string): AgentResult {
  if (d.employeesError)
    return {
      title: "وكيل الرواتب",
      lines: ["بيانات الموظفين غير متاحة لدورك الحالي (صلاحية الرواتب مقيدة)."],
    };
  if (!m.activeEmployees.length)
    return {
      title: "وكيل الرواتب",
      lines: ["لا موظفون على رأس العمل — أضف موظفين من صفحة الموظفين."],
    };
  const lines = [
    `${m.activeEmployees.length} موظف على رأس العمل، إجمالي الرواتب الأساسية الشهرية ${money(m.payrollDue, cur)}.`,
  ];
  if (!m.currentRun)
    lines.push("⚠ مسير رواتب هذا الشهر لم يُنشأ بعد — أنشئه من صفحة الرواتب.");
  else if (m.currentRun.status === "paid")
    lines.push(`✓ مسير رواتب هذا الشهر مصروف (صافي ${money(m.currentRun.total_net, cur)}).`);
  else
    lines.push(
      `مسير رواتب هذا الشهر موجود وغير مصروف بعد (صافي ${money(m.currentRun.total_net, cur)}) — اصرفه من صفحة الرواتب.`,
    );
  return { title: "وكيل الرواتب", lines };
}

export const AGENTS: {
  id: string;
  name: string;
  desc: string;
  steps: string[];
  run: (d: CompanyData, m: Metrics, cur: string) => AgentResult;
}[] = [
  {
    id: "overdue",
    name: "وكيل الفواتير المتأخرة",
    desc: "يرصد الفواتير فات استحقاقها ويجهز رسائل متابعة",
    steps: ["قراءة فواتير المبيعات…", "مقارنة تواريخ الاستحقاق باليوم…", "تجهيز رسائل المتابعة…"],
    run: agentOverdue,
  },
  {
    id: "stock",
    name: "وكيل المخزون",
    desc: "منتجات قربت تخلص واقتراحات كميات طلب",
    steps: ["قراءة المنتجات والكميات…", "حساب سرعة البيع آخر 30 يومًا…", "اقتراح كميات إعادة الطلب…"],
    run: agentStock,
  },
  {
    id: "monthend",
    name: "وكيل الإغلاق الشهري",
    desc: "قائمة تحقق حقيقية قبل إغلاق الشهر",
    steps: ["فحص فواتير الشهر…", "فحص الاعتمادات والرواتب…", "تجميع قائمة الإغلاق…"],
    run: agentMonthEnd,
  },
  {
    id: "financial",
    name: "وكيل القوائم المالية",
    desc: "ملخص ربح الشهر والمستحقات والخزينة",
    steps: ["تجميع إيرادات الشهر…", "تقدير تكلفة البضاعة…", "حساب صافي الربح…"],
    run: agentFinancial,
  },
  {
    id: "reconciliation",
    name: "وكيل التسويات",
    desc: "دفعات جزئية وفروق بين المدفوع والدفعات",
    steps: ["مطابقة الدفعات بالفواتير…", "رصد المدفوع جزئيًا…", "فحص الحركات بلا مستند…"],
    run: agentReconciliation,
  },
  {
    id: "customers",
    name: "وكيل المبيعات والعملاء",
    desc: "أفضل العملاء والخاملون منذ 60 يومًا",
    steps: ["تجميع فواتير كل عميل…", "ترتيب الأفضل…", "رصد الخاملين…"],
    run: agentCustomers,
  },
  {
    id: "payroll",
    name: "وكيل الرواتب",
    desc: "استحقاق رواتب الشهر وحالة المسير",
    steps: ["قراءة الموظفين النشطين…", "فحص مسير الشهر…", "حساب المستحق…"],
    run: agentPayroll,
  },
];

/** إجابة «اسأل النظام» بمطابقة كلمات عربية على أرقام حقيقية. */
export function answerQuestion(
  question: string,
  d: CompanyData,
  m: Metrics,
  cur: string,
): string {
  const q = question.trim();
  const has = (...words: string[]) => words.some((w) => q.includes(w));
  if (!q) return "اسألني عن المبيعات أو الربح أو المصروفات أو المستحقات أو المخزون أو الرواتب.";
  if (has("متأخر", "متاخر"))
    return m.overdue.length
      ? `عندك ${m.overdue.length} فاتورة متأخرة بإجمالي ${money(sum(m.overdue as unknown as { [k: string]: unknown }[], "remaining_amount"), cur)}. شغّل وكيل الفواتير المتأخرة لتفاصيل ورسائل متابعة.`
      : "لا توجد فواتير متأخرة عن استحقاقها حاليًا.";
  if (has("أفضل عميل", "افضل عميل", "اكبر عميل", "أكبر عميل"))
    return m.topCustomers.length
      ? `أفضل عميل هو ${m.topCustomers[0].name} بمجموع فواتير ${money(m.topCustomers[0].total, cur)}.`
      : "لا فواتير مبيعات بعد لتحديد أفضل عميل.";
  if (has("ربح", "أرباح", "ارباح", "مكسب"))
    return `صافي ربح هذا الشهر التقديري ${money(m.profitMonth, cur)} (إيرادات ${money(m.revenueMonth, cur)} − تكلفة بضاعة تقديرية ${money(m.cogsMonth, cur)} − مصروفات ${money(m.expensesMonth, cur)}).`;
  if (has("مبيعات", "بعت", "بيعنا"))
    return `مبيعات هذا الشهر ${money(m.salesMonth, cur)} من ${active(d.sales).filter((i) => i.invoice_date >= monthStart()).length} فاتورة، وإيرادها قبل الضريبة ${money(m.revenueMonth, cur)}.`;
  if (has("مشتريات", "اشترينا"))
    return `مشتريات هذا الشهر ${money(m.purchasesMonth, cur)}، والمستحق للموردين حاليًا ${money(m.payables, cur)}.`;
  if (has("مصروف", "مصاريف"))
    return `مصروفات هذا الشهر ${money(m.expensesMonth, cur)} (بدون المعلّقة بانتظار الاعتماد).`;
  if (has("مستحقات", "مدين", "لينا", "عند العملاء"))
    return `المستحق عند العملاء ${money(m.receivables, cur)}، والمستحق للموردين ${money(m.payables, cur)}.`;
  if (has("مورد"))
    return `المستحق للموردين ${money(m.payables, cur)} من ${active(d.purchases).filter((i) => Number(i.remaining_amount) > 0).length} فاتورة غير مسددة بالكامل.`;
  if (has("مخزون", "منتج", "يخلص", "قرب"))
    return m.lowStock.length
      ? `${m.lowStock.length} منتج عند حد الطلب أو تحته: ${m.lowStock.slice(0, 5).map((p) => `${p.name} (متوفر ${p.quantity_on_hand})`).join("، ")}.`
      : d.products.length
        ? "المخزون فوق حد الطلب لكل المنتجات."
        : "لا منتجات مسجلة بعد.";
  if (has("رواتب", "مرتب", "موظف"))
    return d.employeesError
      ? "بيانات الموظفين والرواتب غير متاحة لدورك الحالي."
      : m.activeEmployees.length
        ? `${m.activeEmployees.length} موظف على رأس العمل، رواتبهم الأساسية ${money(m.payrollDue, cur)} شهريًا. مسير هذا الشهر ${m.currentRun ? (m.currentRun.status === "paid" ? "مصروف" : "موجود وغير مصروف بعد") : "لم يُنشأ بعد"}.`
        : "لا موظفون على رأس العمل بعد.";
  if (has("خزينة", "رصيد", "كاش", "بنك"))
    return `رصيد الخزينة والبنوك من الحركات المسجلة ${money(m.treasuryBalance, cur)}.`;
  if (has("اعتماد"))
    return d.pendingApprovals
      ? `يوجد ${d.pendingApprovals} طلب اعتماد بانتظار القرار في صفحة الاعتمادات.`
      : "لا طلبات اعتماد معلّقة.";
  if (has("عميل", "عملاء"))
    return `عندك ${d.customers.length} عميل مسجل، والمستحق عندهم ${money(m.receivables, cur)}${m.topCustomers.length ? `، وأفضلهم ${m.topCustomers[0].name}` : ""}.`;
  return "أقدر أجاوب عن: مبيعات الشهر، الربح، المصروفات، المستحقات، الفواتير المتأخرة، المخزون المنخفض، أفضل عميل، الرواتب، رصيد الخزينة، والاعتمادات المعلّقة. جرّب: «كام مبيعات الشهر؟»";
}
