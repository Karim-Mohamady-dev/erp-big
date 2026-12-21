"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { getSupabase } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import { money, today } from "@/lib/format";
import { postJournalEntry, reverseJournalEntries } from "@/lib/accounting";
import { deleteExpenseWithReversal } from "@/lib/expense-deletion";
import {
  isPayrollRunExpense,
  payrollExpenseDeleteBlockMessage,
} from "@/lib/payroll-reversal";
import { overdraftWarning } from "@/lib/cash-balance";
import { STATUS_AR, type Expense, type Payment } from "@/lib/types";
import { ConfirmDialog } from "@/components/Dialog";

const CATEGORIES = ["إيجار", "مرافق", "رواتب", "نقل وشحن", "تسويق", "صيانة", "أخرى"];

export default function ExpensesPage() {
  const { company, user } = useCompany();
  const [rows, setRows] = useState<Expense[]>([]);
  const [threshold, setThreshold] = useState(50000);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Expense | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    description: "",
    category: "أخرى",
    amount: "",
    expense_date: today(),
    payment_method: "cash",
    paid: true,
  });

  const load = useCallback(async () => {
    if (!company) return;
    setLoading(true);
    const supabase = getSupabase();
    const [{ data, error: err }, { data: settings }, { data: pays }] =
      await Promise.all([
      supabase
        .from("expenses")
        .select("*")
        .eq("company_id", company.id)
        .order("expense_date", { ascending: false }),
      supabase
        .from("settings")
        .select("value")
        .eq("company_id", company.id)
        .eq("key", "expense_approval_threshold")
        .maybeSingle(),
        supabase.from("payments").select("*").eq("company_id", company.id),
      ]);
    setPayments((pays as Payment[]) ?? []);
    if (err) setError(err.message);
    else setRows((data as Expense[]) ?? []);
    if (settings?.value != null) setThreshold(Number(settings.value));
    setLoading(false);
  }, [company]);

  useEffect(() => {
    void load();
  }, [load]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!company) return;
    setError("");
    setNotice("");
    const amount = Number(form.amount);
    if (!form.description.trim()) return setError("وصف المصروف مطلوب");
    if (!amount || amount <= 0) return setError("اكتب مبلغًا صحيحًا أكبر من صفر");
    // expense_date في المخطط NOT NULL — إرسال "" يفشل بخطأ تاريخ خام
    if (!form.expense_date) return setError("اختر تاريخ المصروف");
    setBusy(true);
    const supabase = getSupabase();
    const needsApproval = amount > threshold;
    const { data: expense, error: err } = await supabase
      .from("expenses")
      .insert({
        company_id: company.id,
        description: form.description.trim(),
        category: form.category,
        amount,
        expense_date: form.expense_date,
        payment_method: form.payment_method,
        // فوق حد الاعتماد: لا دفع ولا قيد قبل موافقة المدير
        status: needsApproval ? "pending_approval" : form.paid ? "paid" : "unpaid",
        paid_amount: !needsApproval && form.paid ? amount : 0,
        created_by: user?.id ?? null,
      })
      .select("id")
      .single();
    if (err) {
      setError(err.message);
      setBusy(false);
      return;
    }

    if (needsApproval) {
      await supabase.from("approvals").insert({
        company_id: company.id,
        entity_type: "expense",
        entity_id: expense.id,
        action: "approve",
        amount,
        status: "pending",
        requested_by: user?.id ?? null,
        request_notes: `مصروف ${form.description.trim()} يتجاوز حد الاعتماد ${money(threshold)}`,
      });
      window.dispatchEvent(new Event("approvals-changed"));
      setNotice(
        `هذا المصروف أكبر من حد الاعتماد (${money(threshold)})، فأُنشئ طلب اعتماد — لن يُدفع ولن يُرحَّل قيده إلا بعد موافقة المدير.`,
      );
    }

    if (form.paid && !needsApproval) {
      // حركة خزينة مرتبطة بالمصروف حتى تظهر في الخزينة والرصيد
      const { error: payErr } = await supabase.from("payments").insert({
        company_id: company.id,
        direction: "payment",
        expense_id: expense.id,
        amount,
        currency: company.currency,
        payment_date: form.expense_date,
        method: form.payment_method,
        status: "completed",
        notes: `مصروف: ${form.description.trim()}`,
        created_by: user?.id ?? null,
      });
      if (payErr) setError(`حُفظ المصروف لكن فشل تسجيل حركة الخزينة: ${payErr.message}`);
      const cashCode = form.payment_method === "cash" ? "1010" : "1020";
      const { error: jeErr } = await postJournalEntry({
        companyId: company.id,
        description: `مصروف: ${form.description.trim()}`,
        referenceType: "expense",
        referenceId: expense.id,
        entryDate: form.expense_date,
        lines: [
          { code: "5090", debit: amount, credit: 0 },
          { code: cashCode, debit: 0, credit: amount },
        ],
      });
      if (jeErr) setError(`حُفظ المصروف لكن فشل القيد: ${jeErr}`);
    }
    setBusy(false);
    setShowForm(false);
    setForm({ ...form, description: "", amount: "" });
    await load();
  }

  /**
   * حذف مصروف: عكس قيده المرحَّل بقيد عكسي أولًا (وإلا بقي أثره في
   * القوائم المالية بعد حذف الصف)، ثم إلغاء حركات الخزينة المرتبطة،
   * ثم حذف الصف أخيرًا — الترتيب وإيقاف العملية عند أي فشل في
   * expense-deletion.ts. العكس idempotent: إعادة المحاولة بعد فشل
   * لاحق لا تعكس قيدًا عُكس من قبل (reverseJournalEntries يختار
   * posted بلا reversed_entry_id فقط، على نمط رفض الاعتماد).
   */
  async function remove(row: Expense) {
    if (!company || deletingId) return;
    setPendingDelete(null);
    // مصروف صرف مسير الرواتب قيده مرجعه المسير لا المصروف، فحذفه
    // هنا يلغي الخزينة دون عكس قيد المسير — يُمنع ويُوجَّه للرواتب
    // (انظر payroll-reversal.ts). حارس ثانٍ بعد حارس زر الحذف.
    if (isPayrollRunExpense(row)) {
      setNotice("");
      setError(payrollExpenseDeleteBlockMessage(row.description));
      return;
    }
    setError("");
    setNotice("");
    setDeletingId(row.id);
    const supabase = getSupabase();
    const result = await deleteExpenseWithReversal({
      reverseJournal: () =>
        reverseJournalEntries({
          companyId: company.id,
          referenceType: "expense",
          referenceId: row.id,
          description: `عكس قيد مصروف محذوف: ${row.description}`,
          reversalReferenceType: "expense_reversal",
        }),
      cancelTreasury: async () => {
        const { error: payErr } = await supabase
          .from("payments")
          .update({ status: "cancelled" })
          .eq("company_id", company.id)
          .eq("expense_id", row.id)
          .eq("status", "completed");
        return payErr?.message ?? null;
      },
      deleteExpense: async () => {
        const { data: deleted, error: err } = await supabase
          .from("expenses")
          .delete()
          .eq("id", row.id)
          .eq("company_id", company.id)
          .select("id");
        if (err) return err.message;
        // RLS قد يمنع الحذف بصمت (صفر صفوف) — لا ندّعي نجاحًا لم يحدث
        return deleted?.length
          ? null
          : "تعذّر حذف المصروف (ربما لا تملك الصلاحية).";
      },
    });
    setDeletingId(null);
    if (result.ok) {
      setNotice(
        `حُذف مصروف «${row.description}» وعُكس قيده إن كان مرحَّلًا وأُلغيت حركة خزينته إن وُجدت.`,
      );
    } else {
      setError(
        `لم يُحذف المصروف «${row.description}»: ${result.warnings.join(" ")} ` +
          "صف المصروف باقٍ — عالج السبب وأعد المحاولة (لن يُعكس القيد مرتين).",
      );
    }
    await load();
  }

  const cur = company?.currency === "EGP" ? "ج.م" : (company?.currency ?? "");
  const total = rows
    .filter((r) => r.status !== "cancelled" && r.status !== "pending_approval")
    .reduce((s, r) => s + Number(r.amount), 0);

  return (
    <div>
      <h1 className="page">المصروفات</h1>
      <p className="sub">
        مصروفات التشغيل — أي مصروف أكبر من {money(threshold, cur)} يحتاج اعتماد
        مدير (يُضبط الحد من الإعدادات)
      </p>
      {error && <div className="error-box">{error}</div>}
      {notice && <div className="notice-box">{notice}</div>}
      <div className="toolbar">
        <b>الإجمالي: {money(total, cur)}</b>
        <button className="btn" onClick={() => setShowForm(true)}>
          + مصروف جديد
        </button>
      </div>
      <div className="card">
        {loading ? (
          <div className="empty">جارٍ التحميل…</div>
        ) : rows.length === 0 ? (
          <div className="empty">لا مصروفات مسجلة بعد</div>
        ) : (
          <div className="table-scroll">
            <table className="data">
              <thead>
                <tr>
                  <th>الوصف</th>
                  <th>التصنيف</th>
                  <th>التاريخ</th>
                  <th>المبلغ</th>
                  <th>الحالة</th>
                  <th>إجراءات</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td>{r.description}</td>
                    <td>{r.category ?? "—"}</td>
                    <td>{r.expense_date}</td>
                    <td>{money(r.amount, cur)}</td>
                    <td>
                      <span className={`badge ${r.status === "paid" ? "" : "warn"}`}>
                        {STATUS_AR[r.status] ?? r.status}
                      </span>
                    </td>
                    <td>
                      <button
                        className="btn danger small"
                        disabled={deletingId === r.id}
                        onClick={() => {
                          // مصروف مسير رواتب: لا حوار حذف أصلًا، بل
                          // توجيه صريح لعكس الصرف من شاشة الرواتب
                          if (isPayrollRunExpense(r)) {
                            setNotice("");
                            setError(
                              payrollExpenseDeleteBlockMessage(r.description),
                            );
                          } else {
                            setPendingDelete(r);
                          }
                        }}
                      >
                        {deletingId === r.id ? "جارٍ الحذف…" : "حذف"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {pendingDelete && (
        <ConfirmDialog
          title="حذف مصروف"
          message={`حذف مصروف «${pendingDelete.description}» بمبلغ ${money(pendingDelete.amount, cur)} نهائيًا؟ سيُعكس قيده المحاسبي بقيد عكسي وتُلغى حركة الخزينة المرتبطة إن وُجدت.`}
          confirmLabel="حذف"
          danger
          onConfirm={() => void remove(pendingDelete)}
          onCancel={() => setPendingDelete(null)}
        />
      )}

      {showForm && (
        <div className="modal-backdrop" onClick={() => setShowForm(false)}>
          <div className="card modal" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginTop: 0 }}>مصروف جديد</h3>
            <form onSubmit={submit}>
              <label className="field">
                الوصف *
                <input
                  className="input"
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder="مثال: إيجار المحل"
                  required
                />
              </label>
              <div className="form-grid">
                <label className="field">
                  التصنيف
                  <select
                    className="input"
                    value={form.category}
                    onChange={(e) => setForm({ ...form, category: e.target.value })}
                  >
                    {CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  المبلغ ({cur}) *
                  <input
                    className="input"
                    type="number"
                    min="0"
                    step="any"
                    value={form.amount}
                    onChange={(e) => setForm({ ...form, amount: e.target.value })}
                    required
                  />
                </label>
                <label className="field">
                  التاريخ
                  <input
                    className="input"
                    type="date"
                    value={form.expense_date}
                    onChange={(e) =>
                      setForm({ ...form, expense_date: e.target.value })
                    }
                  />
                </label>
                <label className="field">
                  طريقة الدفع
                  <select
                    className="input"
                    value={form.payment_method}
                    onChange={(e) =>
                      setForm({ ...form, payment_method: e.target.value })
                    }
                  >
                    <option value="cash">نقدي</option>
                    <option value="bank">بنك</option>
                    <option value="transfer">تحويل</option>
                    <option value="card">بطاقة</option>
                    <option value="wallet">محفظة</option>
                  </select>
                </label>
              </div>
              <label style={{ display: "flex", gap: 8, marginBottom: 16 }}>
                <input
                  type="checkbox"
                  checked={form.paid}
                  onChange={(e) => setForm({ ...form, paid: e.target.checked })}
                />
                مدفوع بالفعل (يُرحَّل قيد محاسبي فورًا)
              </label>
              {form.paid &&
                Number(form.amount) <= threshold &&
                (() => {
                  const w = overdraftWarning({
                    movements: payments,
                    method: form.payment_method,
                    amount: Number(form.amount) || 0,
                    currency: cur,
                  });
                  return w ? <div className="notice-box">{w}</div> : null;
                })()}
              {Number(form.amount) > threshold && (
                <div className="notice-box">
                  هذا المبلغ يتجاوز حد الاعتماد {money(threshold, cur)} — سيُنشأ
                  طلب اعتماد للمدير، ولن يُدفع أو يُرحَّل قيده إلا بعد الموافقة.
                </div>
              )}
              <div style={{ display: "flex", gap: 10 }}>
                <button className="btn" disabled={busy}>
                  {busy ? "جارٍ الحفظ…" : "حفظ المصروف"}
                </button>
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => setShowForm(false)}
                >
                  إلغاء
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
