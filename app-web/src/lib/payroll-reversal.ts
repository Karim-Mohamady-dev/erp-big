/**
 * منطق عكس صرف الرواتب النقي (بلا Supabase) — الخطوات تُحقن من الشاشة.
 *
 * الثغرة: صرف مسير الرواتب يرحّل قيدًا مرجعه المسير
 * (journal_entries.reference_type='payroll_run') وينشئ مصروفًا
 * منفصلًا (تصنيف «رواتب»، وصف «رواتب <الشهر> <السنة>») وحركة خزينة
 * مرتبطة بالمصروف — ولا عمود في المخطط يربط المصروف بالمسير أو
 * بقيده. حذف ذلك المصروف من شاشة المصروفات كان يلغي حركة الخزينة
 * ويحذف الصف دون عكس قيد المسير (حذف المصروف يعكس قيود
 * reference_type='expense' فقط)، فيبقى أثر الرواتب في القوائم
 * المالية ويختفي من الخزينة.
 *
 * الإصلاح بلا migration (الحالات الحالية تكفي: payroll_runs
 * draft/approved/paid/cancelled، وpayroll_items pending/paid/cancelled):
 *   1) منع حذف مصروف الرواتب من شاشة المصروفات وتوجيه المستخدم
 *      لشاشة الرواتب (isPayrollRunExpense أدناه).
 *   2) «عكس صرف الرواتب» من شاشة الرواتب لمسير مدفوع فقط، بترتيب
 *      آمن قابل لإعادة المحاولة (reversePayrollRunPayment أدناه).
 *
 * حدّ التعرف: بلا عمود رابط، التعرف بالبصمة التي ينشئها الصرف
 * نفسه (تصنيف «رواتب» + وصف «رواتب <شهر> <سنة>» بالضبط + حالة
 * مدفوع). مصروف يدوي مطابق تمامًا لهذه البصمة سيُعامل كمصروف
 * مسير ويُمنع حذفه من المصروفات — مقايضة مقصودة لصالح سلامة
 * القوائم، والربط الصريح بعمود يبقى الحل الجذري مستقبلًا.
 */

export const PAYROLL_MONTHS_AR = [
  "يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو",
  "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر",
];

/** وصف مصروف/مرجع حركة صرف المسير كما ينشئه الصرف: «رواتب يناير 2026». */
export function payrollPeriodLabel(periodStart: string): string {
  const [y, m] = periodStart.split("-").map(Number);
  return `رواتب ${PAYROLL_MONTHS_AR[(m ?? 1) - 1]} ${y}`;
}

const PAYROLL_LABEL_RE = new RegExp(
  `^رواتب (${PAYROLL_MONTHS_AR.join("|")}) \\d{4}$`,
);

export interface PayrollExpenseLike {
  category: string | null;
  description: string;
  status: string;
  amount: number;
}

/**
 * هل هذا المصروف هو مصروف صرف مسير رواتب؟ البصمة الكاملة التي
 * ينشئها markPaid: تصنيف «رواتب» ووصف «رواتب <شهر> <سنة>» وحالة
 * «مدفوع» (الصرف ينشئه مدفوعًا دائمًا). المصروف اليدوي بتصنيف
 * رواتب ووصف حر (مثل «رواتب موظفين») لا يطابق فلا يُمنع حذفه.
 */
export function isPayrollRunExpense(expense: PayrollExpenseLike): boolean {
  return (
    (expense.category ?? "").trim() === "رواتب" &&
    expense.status === "paid" &&
    PAYROLL_LABEL_RE.test(expense.description.trim())
  );
}

/** رسالة منع الحذف من شاشة المصروفات — توجّه لعكس الصرف من الرواتب. */
export function payrollExpenseDeleteBlockMessage(description: string): string {
  return (
    `«${description.trim()}» مصروف صرف مسير رواتب، وحذفه من هنا يلغي ` +
    "حركة الخزينة دون عكس قيد المسير فيتناقض الخزينة مع القوائم المالية — " +
    "لم يُحذف شيء. لعكس الصرف كاملًا (القيد والخزينة والمصروف) افتح " +
    "شاشة الرواتب واختر المسير ثم «عكس صرف الرواتب»."
  );
}

/** العكس لمسير مدفوع فقط — المسودة/المعتمد/الملغي لا صرف له ليعكس. */
export function canReversePayrollRun(status: string): boolean {
  return status === "paid";
}

/**
 * مصروف/مصروفات صرف مسير بعينه من قائمة مصروفات: نفس بصمة
 * isPayrollRunExpense + وصف يساوي تسمية فترة المسير + مبلغ يساوي
 * صافي المسير (مقارنة بالسنتات). النتيجة المتوقعة صفر أو واحد:
 * صفر يعني أن المصروف حُذف سابقًا بالثغرة القديمة أو فشل إنشاؤه
 * عند الصرف (فيُعكس القيد وحده)، وأكثر من واحد التباس يوقف العكس
 * قبل أي كتابة للمراجعة اليدوية بدل حذف مصروف قد يكون يدويًا.
 */
export function findPayrollRunExpenses<T extends PayrollExpenseLike>(
  expenses: T[],
  opts: { label: string; totalNet: number },
): T[] {
  const netCents = Math.round(Number(opts.totalNet) * 100);
  return expenses.filter(
    (e) =>
      isPayrollRunExpense(e) &&
      e.description.trim() === opts.label &&
      Math.round(Number(e.amount) * 100) === netCents,
  );
}

export interface PayrollReversalSteps {
  /** يعكس قيد المسير المرحَّل؛ يُرجع تحذيرات بما لم يكتمل (فارغة = نجاح). */
  reverseJournal: () => Promise<string[]>;
  /** يلغي حركات الخزينة المرتبطة بمصروف الرواتب؛ خطأ أو null. */
  cancelTreasury: () => Promise<string | null>;
  /** يحذف صف مصروف الرواتب؛ خطأ أو null (لا مصروف = null). */
  deleteExpense: () => Promise<string | null>;
  /** يرجع بنود المسير إلى pending ويمسح paid_at؛ خطأ أو null. */
  resetItems: () => Promise<string | null>;
  /**
   * يرجع المسير إلى draft ويمسح paid_at، مشروطًا ببقائه paid
   * (حارس العكس المزدوج الأخير)؛ خطأ أو null.
   */
  resetRun: () => Promise<string | null>;
}

export interface PayrollReversalResult {
  ok: boolean;
  /** المرحلة التي توقفت عندها العملية عند الفشل. */
  stage?: "journal" | "treasury" | "expense" | "items" | "run";
  /** تحذيرات/أخطاء بما لم يكتمل — للعرض والمراجعة اليدوية. */
  warnings: string[];
}

/**
 * ترتيب عكس صرف الرواتب: عكس القيد أولًا (reverseJournalEntries
 * يعكس posted بلا reversed_entry_id فقط، فإعادة المحاولة لا تعكس
 * مرتين)، ثم إلغاء حركات الخزينة المرتبطة بالمصروف (قبل حذف
 * المصروف وإلا فُقد رابط expense_id بـ on delete set null وبقيت
 * حركة مكتملة يتيمة)، ثم حذف المصروف، ثم إرجاع البنود pending،
 * وأخيرًا إرجاع المسير draft. المسير يبقى «مدفوع» حتى الخطوة
 * الأخيرة عمدًا: أي فشل قبلها يبقي زر العكس ظاهرًا وإعادة
 * المحاولة آمنة لأن كل خطوة سابقة idempotent، بينما إرجاعه
 * مسودة مبكرًا كان سيخفي العكس ويترك قيدًا مرحَّلًا يمنع إعادة
 * الصرف. بعد النجاح يمكن تعديل المسير وصرفه من جديد (حارس منع
 * الصرف المزدوج يفحص قيد payroll_run مرحَّلًا، والأصل صار
 * reversed والعكسي مرجعه payroll_run_reversal).
 */
export async function reversePayrollRunPayment(
  steps: PayrollReversalSteps,
): Promise<PayrollReversalResult> {
  const journalWarnings = await steps.reverseJournal();
  if (journalWarnings.length)
    return { ok: false, stage: "journal", warnings: journalWarnings };

  const treasuryError = await steps.cancelTreasury();
  if (treasuryError)
    return { ok: false, stage: "treasury", warnings: [treasuryError] };

  const expenseError = await steps.deleteExpense();
  if (expenseError)
    return { ok: false, stage: "expense", warnings: [expenseError] };

  const itemsError = await steps.resetItems();
  if (itemsError)
    return { ok: false, stage: "items", warnings: [itemsError] };

  const runError = await steps.resetRun();
  if (runError) return { ok: false, stage: "run", warnings: [runError] };

  return { ok: true, warnings: [] };
}
