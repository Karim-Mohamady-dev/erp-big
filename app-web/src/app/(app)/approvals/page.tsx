"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { getSupabase } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import { money, today } from "@/lib/format";
import { overdraftWarning } from "@/lib/cash-balance";
import { postJournalEntry } from "@/lib/accounting";
import { STATUS_AR, type Approval, type Expense, type Payment } from "@/lib/types";
import { ConfirmDialog, ReasonDialog } from "@/components/Dialog";

const ENTITY_AR: Record<string, string> = {
  expense: "مصروف",
  sales_invoice: "فاتورة مبيعات",
  purchase_invoice: "فاتورة مشتريات",
  payroll_run: "مسير رواتب",
};

const ACTION_AR: Record<string, string> = {
  approve: "اعتماد",
  reject: "رفض",
  discount: "خصم",
  payment: "دفع",
  other: "أخرى",
};

function badgeClass(status: string): string {
  if (status === "pending") return "badge warn";
  if (status === "rejected" || status === "cancelled") return "badge bad";
  return "badge";
}

function fmtDateTime(iso: string | null): string {
  if (!iso) return "—";
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

export default function ApprovalsPage() {
  const { company, user } = useCompany();
  const [rows, setRows] = useState<Approval[]>([]);
  const [expenses, setExpenses] = useState<Map<string, Expense>>(new Map());
  const [payments, setPayments] = useState<Payment[]>([]);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pendingDecision, setPendingDecision] = useState<{
    row: Approval;
    decision: "approved" | "rejected";
  } | null>(null);

  const load = useCallback(async () => {
    if (!company) return;
    setLoading(true);
    const supabase = getSupabase();
    const { data, error: err } = await supabase
      .from("approvals")
      .select("*")
      .eq("company_id", company.id)
      .order("created_at", { ascending: false });
    if (err) {
      setError(err.message);
      setLoading(false);
      return;
    }
    const approvals = (data as Approval[]) ?? [];
    // حركات الخزينة لحساب رصيد النقدية/البنك قبل اعتماد صرف كبير
    const { data: pays } = await supabase
      .from("payments")
      .select("*")
      .eq("company_id", company.id);
    setPayments((pays as Payment[]) ?? []);
    // المعلّقة أولًا، ثم المحسومة — وكل مجموعة بالأحدث
    approvals.sort((a, b) =>
      a.status === b.status
        ? b.created_at.localeCompare(a.created_at)
        : a.status === "pending"
          ? -1
          : 1,
    );
    setRows(approvals);

    const expenseIds = [
      ...new Set(
        approvals
          .filter((a) => a.entity_type === "expense")
          .map((a) => a.entity_id),
      ),
    ];
    if (expenseIds.length) {
      const { data: exps } = await supabase
        .from("expenses")
        .select("*")
        .eq("company_id", company.id)
        .in("id", expenseIds);
      setExpenses(
        new Map(((exps as Expense[]) ?? []).map((e) => [e.id, e])),
      );
    } else {
      setExpenses(new Map());
    }

    const userIds = [
      ...new Set(
        approvals
          .flatMap((a) => [a.requested_by, a.approver_id])
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    if (userIds.length) {
      const { data: profiles } = await supabase
        .from("profiles")
        .select("id, full_name")
        .in("id", userIds);
      setNames(
        new Map(
          ((profiles as { id: string; full_name: string | null }[]) ?? [])
            .filter((p) => p.full_name)
            .map((p) => [p.id, p.full_name as string]),
        ),
      );
    } else {
      setNames(new Map());
    }
    setLoading(false);
  }, [company]);

  useEffect(() => {
    void load();
  }, [load]);

  function personName(id: string | null): string {
    if (!id) return "—";
    if (id === user?.id) return "أنت";
    return names.get(id) ?? "مستخدم بالشركة";
  }

  /**
   * رفض مصروف: لا توجد حالة «rejected» للمصروفات في المخطط
   * (unpaid / partially_paid / paid / cancelled)، فيُلغى المصروف،
   * ويُعكس أي قيد مرحَّل له بقيد عكسي (المبدأ: عكس بقيد، لا حذف) —
   * المصروفات الجديدة فوق الحد لا قيد لها قبل الاعتماد أصلًا،
   * والعكس هنا للقيود القديمة المرحَّلة قبل هذا التدفق فقط.
   * تُرجع قائمة تحذيرات إن فشل جزء من الخطوات.
   */
  async function rejectExpenseSideEffects(row: Approval): Promise<string[]> {
    const warnings: string[] = [];
    if (!company) return warnings;
    const supabase = getSupabase();
    const expense = expenses.get(row.entity_id);

    // إلغاء حركات الخزينة المرتبطة (القيد يُعكس أدناه بقيد عكسي)
    await supabase
      .from("payments")
      .update({ status: "cancelled" })
      .eq("company_id", company.id)
      .eq("expense_id", row.entity_id)
      .eq("status", "completed");

    const { data: updated, error: expErr } = await supabase
      .from("expenses")
      .update({ status: "cancelled" })
      .eq("id", row.entity_id)
      .eq("company_id", company.id)
      .neq("status", "cancelled")
      .select("id");
    if (expErr) warnings.push(`تعذّر إلغاء المصروف: ${expErr.message}`);
    else if (!updated?.length && expense && expense.status !== "cancelled")
      warnings.push("تعذّر إلغاء المصروف (ربما لا تملك الصلاحية).");

    const { data: entries, error: jeErr } = await supabase
      .from("journal_entries")
      .select("id, description")
      .eq("company_id", company.id)
      .eq("reference_type", "expense")
      .eq("reference_id", row.entity_id)
      .eq("status", "posted")
      .is("reversed_entry_id", null);
    if (jeErr) {
      warnings.push(`تعذّر فحص قيود المصروف: ${jeErr.message}`);
      return warnings;
    }

    for (const entry of entries ?? []) {
      const { data: lines, error: linesErr } = await supabase
        .from("journal_lines")
        .select("account_id, debit, credit, customer_id, supplier_id")
        .eq("entry_id", entry.id);
      if (linesErr || !lines?.length) {
        warnings.push(
          `تعذّرت قراءة سطور القيد الأصلي: ${linesErr?.message ?? "لا سطور"}`,
        );
        continue;
      }
      const accountIds = [...new Set(lines.map((l) => l.account_id))];
      const { data: accounts } = await supabase
        .from("chart_of_accounts")
        .select("id, code")
        .eq("company_id", company.id)
        .in("id", accountIds);
      const codeById = new Map(
        ((accounts as { id: string; code: string }[]) ?? []).map((a) => [
          a.id,
          a.code,
        ]),
      );
      if (accountIds.some((id) => !codeById.has(id))) {
        warnings.push("تعذّر عكس القيد: حساب غير موجود في دليل الحسابات.");
        continue;
      }
      const { error: revErr, entryId } = await postJournalEntry({
        companyId: company.id,
        description: `عكس قيد مصروف مرفوض: ${expense?.description ?? entry.description ?? ""}`,
        referenceType: "expense_reversal",
        referenceId: row.entity_id,
        lines: lines.map((l) => ({
          code: codeById.get(l.account_id) as string,
          debit: Number(l.credit),
          credit: Number(l.debit),
          customer_id: l.customer_id,
          supplier_id: l.supplier_id,
        })),
      });
      if (revErr || !entryId) {
        warnings.push(`تعذّر ترحيل القيد العكسي: ${revErr ?? "خطأ غير معروف"}`);
        continue;
      }
      const { error: markErr } = await supabase
        .from("journal_entries")
        .update({ status: "reversed", reversed_entry_id: entryId })
        .eq("id", entry.id);
      if (markErr)
        warnings.push(
          `رُحِّل القيد العكسي لكن تعذّر تعليم القيد الأصلي كمعكوس: ${markErr.message}`,
        );
    }
    return warnings;
  }

  /**
   * اعتماد مصروف معلّق: الآن فقط يُدفع ويُرحَّل القيد (الاعتماد يسبق
   * الدفع، لا يلحقه). نفحص أولًا ألا يوجد قيد مرحَّل حتى لا يتضاعف.
   */
  async function approveExpenseSideEffects(row: Approval): Promise<string[]> {
    const warnings: string[] = [];
    if (!company) return warnings;
    const supabase = getSupabase();
    const expense = expenses.get(row.entity_id);
    if (!expense || expense.status !== "pending_approval") return warnings;

    const { data: existing, error: checkErr } = await supabase
      .from("journal_entries")
      .select("id")
      .eq("company_id", company.id)
      .eq("reference_type", "expense")
      .eq("reference_id", row.entity_id)
      .eq("status", "posted");
    if (checkErr) {
      warnings.push(`تعذّر فحص قيود المصروف: ${checkErr.message}`);
      return warnings;
    }
    if (!existing?.length) {
      const cashCode = expense.payment_method === "cash" ? "1010" : "1020";
      const { error: jeErr } = await postJournalEntry({
        companyId: company.id,
        description: `مصروف: ${expense.description}`,
        referenceType: "expense",
        referenceId: expense.id,
        entryDate: expense.expense_date,
        lines: [
          { code: "5090", debit: Number(expense.amount), credit: 0 },
          { code: cashCode, debit: 0, credit: Number(expense.amount) },
        ],
      });
      if (jeErr) {
        warnings.push(`اعتُمد الطلب لكن فشل ترحيل القيد: ${jeErr}`);
        return warnings;
      }
    }
    const { data: updated, error: expErr } = await supabase
      .from("expenses")
      .update({ status: "paid", paid_amount: Number(expense.amount) })
      .eq("id", row.entity_id)
      .eq("company_id", company.id)
      .eq("status", "pending_approval")
      .select("id");
    if (expErr) warnings.push(`تعذّر تحديث حالة المصروف لمدفوع: ${expErr.message}`);
    else if (!updated?.length)
      warnings.push("تعذّر تحديث حالة المصروف لمدفوع (ربما لا تملك الصلاحية).");

    // حركة خزينة مرتبطة بالمصروف المعتمد حتى تظهر في الخزينة والرصيد
    // (فحص الوجود يمنع التكرار عند إعادة المحاولة)
    const { data: existingPay } = await supabase
      .from("payments")
      .select("id")
      .eq("company_id", company.id)
      .eq("expense_id", expense.id)
      .eq("status", "completed");
    if (!existingPay?.length) {
      const { error: payErr } = await supabase.from("payments").insert({
        company_id: company.id,
        direction: "payment",
        expense_id: expense.id,
        amount: Number(expense.amount),
        currency: company.currency,
        // تاريخ الحركة يوم الاعتماد/الدفع الفعلي، لا تاريخ المصروف
        payment_date: today(),
        method: expense.payment_method ?? "cash",
        status: "completed",
        notes: `مصروف: ${expense.description}`,
      });
      if (payErr)
        warnings.push(`تعذّر تسجيل حركة الخزينة للمصروف: ${payErr.message}`);
    }
    return warnings;
  }

  function decisionLabel(row: Approval): string {
    const expense = expenses.get(row.entity_id);
    return row.entity_type === "expense" && expense
      ? `مصروف «${expense.description}»`
      : `طلب ${ENTITY_AR[row.entity_type] ?? row.entity_type}`;
  }

  async function decide(
    row: Approval,
    decision: "approved" | "rejected",
    reason = "",
  ) {
    if (!company || busyId) return;
    setPendingDecision(null);
    const notes: string | null =
      decision === "rejected" ? reason.trim() || null : null;

    setError("");
    setNotice("");
    setBusyId(row.id);
    const supabase = getSupabase();
    // شرط status='pending' يمنع الحسم المزدوج؛ وRLS قد يمنع التحديث
    // بصمت (صفر صفوف) لمن لا يملك صلاحية الاعتماد، فنفحص الصفوف الراجعة.
    const { data: updated, error: err } = await supabase
      .from("approvals")
      .update({
        status: decision,
        approver_id: user?.id ?? null,
        decided_at: new Date().toISOString(),
        decision_notes: notes,
      })
      .eq("id", row.id)
      .eq("company_id", company.id)
      .eq("status", "pending")
      .select("id");
    if (err || !updated?.length) {
      setError(
        err?.message ??
          "لم يُنفَّذ القرار: إما أن الطلب حُسم بالفعل أو لا تملك صلاحية الاعتماد.",
      );
      setBusyId(null);
      window.dispatchEvent(new Event("approvals-changed"));
      await load();
      return;
    }

    if (decision === "rejected" && row.entity_type === "expense") {
      const warnings = await rejectExpenseSideEffects(row);
      if (warnings.length) {
        setError(
          `رُفض الطلب، لكن لم تكتمل الخطوات التابعة: ${warnings.join(" ")} راجع المصروف وقيوده يدويًا.`,
        );
      } else {
        setNotice("رُفض الطلب، وأُلغي المصروف وعُكس قيده إن كان مرحَّلًا.");
      }
    } else if (decision === "approved" && row.entity_type === "expense") {
      const warnings = await approveExpenseSideEffects(row);
      if (warnings.length) {
        setError(`اعتُمد الطلب، لكن لم تكتمل الخطوات التابعة: ${warnings.join(" ")}`);
      } else {
        setNotice("اعتُمد الطلب، ورُحِّل قيد المصروف وأصبح مدفوعًا الآن فقط.");
      }
    } else if (decision === "approved") {
      setNotice("اعتُمد الطلب.");
    } else {
      setNotice("رُفض الطلب.");
    }
    setBusyId(null);
    // تحديث عدّاد الاعتمادات في القائمة الجانبية فورًا دون تنقّل
    window.dispatchEvent(new Event("approvals-changed"));
    await load();
  }

  const cur = company?.currency === "EGP" ? "ج.م" : (company?.currency ?? "");
  const pending = rows.filter((r) => r.status === "pending");
  const decided = rows.filter((r) => r.status !== "pending");

  function renderTable(list: Approval[], withActions: boolean) {
    return (
      <div className="table-scroll">
        <table className="data">
          <thead>
            <tr>
              <th>النوع</th>
              <th>التفاصيل</th>
              <th>المبلغ</th>
              <th>طلبها</th>
              <th>تاريخ الطلب</th>
              <th>الحالة</th>
              {withActions ? (
                <th>إجراءات</th>
              ) : (
                <th>القرار</th>
              )}
            </tr>
          </thead>
          <tbody>
            {list.map((r) => {
              const expense =
                r.entity_type === "expense"
                  ? expenses.get(r.entity_id)
                  : undefined;
              const amount = r.amount ?? expense?.amount ?? null;
              return (
                <tr key={r.id}>
                  <td>
                    {ENTITY_AR[r.entity_type] ?? r.entity_type}
                    <div style={{ fontSize: 12, color: "var(--muted)" }}>
                      {ACTION_AR[r.action] ?? r.action}
                    </div>
                  </td>
                  <td>
                    {expense ? (
                      <>
                        {expense.description}
                        <div style={{ fontSize: 12, color: "var(--muted)" }}>
                          {expense.category ?? "—"} · {expense.expense_date} ·{" "}
                          {STATUS_AR[expense.status] ?? expense.status}
                        </div>
                      </>
                    ) : r.entity_type === "expense" ? (
                      <span style={{ color: "var(--muted)" }}>
                        المصروف غير موجود (ربما حُذف)
                      </span>
                    ) : (
                      (r.request_notes ?? "—")
                    )}
                    {expense && r.request_notes && (
                      <div style={{ fontSize: 12, color: "var(--muted)" }}>
                        {r.request_notes}
                      </div>
                    )}
                  </td>
                  <td>{amount != null ? money(amount, cur) : "—"}</td>
                  <td>{personName(r.requested_by)}</td>
                  <td>{fmtDateTime(r.created_at)}</td>
                  <td>
                    <span className={badgeClass(r.status)}>
                      {STATUS_AR[r.status] ?? r.status}
                    </span>
                  </td>
                  {withActions ? (
                    <td>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button
                          className="btn small"
                          disabled={busyId === r.id}
                          onClick={() => setPendingDecision({ row: r, decision: "approved" })}
                        >
                          {busyId === r.id ? "جارٍ التنفيذ…" : "اعتماد"}
                        </button>
                        <button
                          className="btn danger small"
                          disabled={busyId === r.id}
                          onClick={() => setPendingDecision({ row: r, decision: "rejected" })}
                        >
                          رفض
                        </button>
                      </div>
                    </td>
                  ) : (
                    <td>
                      {personName(r.approver_id)}
                      <div style={{ fontSize: 12, color: "var(--muted)" }}>
                        {fmtDateTime(r.decided_at)}
                        {r.decision_notes ? ` · ${r.decision_notes}` : ""}
                      </div>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div>
      <h1 className="page">الاعتمادات</h1>
      <p className="sub">
        طلبات تحتاج موافقة مدير — مثل المصروفات التي تتجاوز حد الاعتماد
        المضبوط في <Link href="/settings">الإعدادات</Link>
      </p>
      {error && <div className="error-box">{error}</div>}
      {notice && <div className="notice-box">{notice}</div>}

      <div className="card" style={{ marginBottom: 16 }}>
        <h3 style={{ marginTop: 0 }}>
          بانتظار القرار{pending.length > 0 ? ` (${pending.length})` : ""}
        </h3>
        {loading ? (
          <div className="empty">جارٍ التحميل…</div>
        ) : pending.length === 0 ? (
          <div className="empty">
            لا طلبات بانتظار الاعتماد. المصروفات الكبيرة ستظهر هنا تلقائيًا
            من صفحة <Link href="/expenses">المصروفات</Link>.
          </div>
        ) : (
          renderTable(pending, true)
        )}
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>طلبات محسومة</h3>
        {loading ? (
          <div className="empty">جارٍ التحميل…</div>
        ) : decided.length === 0 ? (
          <div className="empty">لا قرارات سابقة بعد</div>
        ) : (
          renderTable(decided, false)
        )}
      </div>
      {pendingDecision?.decision === "approved" && (
        <ConfirmDialog
          title="اعتماد طلب"
          message={
            `اعتماد ${decisionLabel(pendingDecision.row)}؟ سيُرحَّل قيد المصروف ويصبح مدفوعًا الآن.` +
            (() => {
              const exp = expenses.get(pendingDecision.row.entity_id);
              const w = exp
                ? overdraftWarning({
                    movements: payments,
                    method: exp.payment_method ?? "cash",
                    amount: Number(exp.amount),
                    currency: cur,
                  })
                : null;
              return w ? ` ${w}` : "";
            })()
          }
          confirmLabel="اعتماد"
          busy={busyId === pendingDecision.row.id}
          onConfirm={() =>
            void decide(pendingDecision.row, "approved")
          }
          onCancel={() => setPendingDecision(null)}
        />
      )}
      {pendingDecision?.decision === "rejected" && (
        <ReasonDialog
          title="رفض طلب"
          message={`رفض ${decisionLabel(pendingDecision.row)}؟ سيُلغى المصروف ولن يُدفع (ويُعكس قيده إن كان مرحَّلًا من قبل).`}
          confirmLabel="رفض"
          reasonLabel="سبب الرفض (اختياري)"
          danger
          busy={busyId === pendingDecision.row.id}
          onConfirm={(reason) =>
            void decide(pendingDecision.row, "rejected", reason)
          }
          onCancel={() => setPendingDecision(null)}
        />
      )}
    </div>
  );
}
