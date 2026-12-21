/**
 * ترتيب حذف المصروف النقي (بلا Supabase) — الخطوات تُحقن من الشاشة.
 *
 * المصروف المدفوع له قيد مرحَّل (reference_type='expense') وحركة
 * خزينة مرتبطة. حذفه دون عكس القيد يترك أثره في القوائم المالية
 * للأبد، فالترتيب هنا:
 *   1) عكس القيود المرحَّلة بقيد عكسي (reverseJournalEntries في
 *      accounting.ts: يختار posted بلا reversed_entry_id فقط، فإعادة
 *      المحاولة بعد فشل لاحق لا تعكس مرتين).
 *   2) إلغاء حركات الخزينة المكتملة المرتبطة (تخرج من الرصيد؛
 *      إعادة المحاولة لا تجد مكتملة فلا أثر مكرر).
 *   3) حذف صف المصروف نفسه أخيرًا.
 * أي فشل قبل الحذف يوقف العملية ويبقي المصروف ظاهرًا حتى تُعاد
 * المحاولة، بدل حذف الصف وترك قيد/حركة يتيمة بلا مرجع للمراجعة.
 * المصروف غير المدفوع/بانتظار الاعتماد لا قيد ولا حركة له، فتمر
 * الخطوتان الأوليان بلا أثر ويُحذف مباشرة.
 */

export interface ExpenseDeletionSteps {
  /** يعكس القيود المرحَّلة؛ يُرجع تحذيرات بما لم يكتمل (فارغة = نجاح). */
  reverseJournal: () => Promise<string[]>;
  /** يلغي حركات الخزينة المرتبطة؛ يُرجع رسالة خطأ أو null. */
  cancelTreasury: () => Promise<string | null>;
  /** يحذف صف المصروف؛ يُرجع رسالة خطأ أو null. */
  deleteExpense: () => Promise<string | null>;
}

export interface ExpenseDeletionResult {
  ok: boolean;
  /** المرحلة التي توقفت عندها العملية عند الفشل. */
  stage?: "journal" | "treasury" | "delete";
  /** تحذيرات/أخطاء بما لم يكتمل — للعرض والمراجعة اليدوية. */
  warnings: string[];
}

export async function deleteExpenseWithReversal(
  steps: ExpenseDeletionSteps,
): Promise<ExpenseDeletionResult> {
  const journalWarnings = await steps.reverseJournal();
  if (journalWarnings.length)
    return { ok: false, stage: "journal", warnings: journalWarnings };

  const treasuryError = await steps.cancelTreasury();
  if (treasuryError)
    return { ok: false, stage: "treasury", warnings: [treasuryError] };

  const deleteError = await steps.deleteExpense();
  if (deleteError)
    return { ok: false, stage: "delete", warnings: [deleteError] };

  return { ok: true, warnings: [] };
}
