"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { getSupabase } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import { money, round2, today } from "@/lib/format";
import {
  payrollLines,
  postJournalEntry,
  reverseJournalEntries,
} from "@/lib/accounting";
import { overdraftWarning } from "@/lib/cash-balance";
import {
  PAYROLL_MONTHS_AR,
  canReversePayrollRun,
  findPayrollRunExpenses,
  payrollPeriodLabel,
  reversePayrollRunPayment,
} from "@/lib/payroll-reversal";
import {
  STATUS_AR,
  type Employee,
  type Payment,
  type PayrollItem,
  type PayrollRun,
} from "@/lib/types";
import { ConfirmDialog } from "@/components/Dialog";

function periodLabel(run: PayrollRun): string {
  return payrollPeriodLabel(run.period_start);
}

function itemGross(i: PayrollItem): number {
  return round2(
    Number(i.base_salary) +
      Number(i.allowances) +
      Number(i.overtime) +
      Number(i.bonuses),
  );
}

function itemNet(i: PayrollItem): number {
  return round2(
    itemGross(i) -
      Number(i.deductions) -
      Number(i.tax_amount) -
      Number(i.insurance_amount),
  );
}

export default function PayrollPage() {
  const { company, user } = useCompany();
  const [runs, setRuns] = useState<PayrollRun[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [items, setItems] = useState<PayrollItem[]>([]);
  const [month, setMonth] = useState(today().slice(0, 7));
  const [method, setMethod] = useState("bank");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmPay, setConfirmPay] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmReverse, setConfirmReverse] = useState(false);
  const [payments, setPayments] = useState<Payment[]>([]);

  const selected = runs.find((r) => r.id === selectedId) ?? null;
  const empName = useMemo(
    () => new Map(employees.map((e) => [e.id, e.full_name])),
    [employees],
  );
  const totals = useMemo(
    () => ({
      gross: round2(items.reduce((s, i) => s + itemGross(i), 0)),
      deductions: round2(items.reduce((s, i) => s + Number(i.deductions), 0)),
      taxInsurance: round2(
        items.reduce(
          (s, i) => s + Number(i.tax_amount) + Number(i.insurance_amount),
          0,
        ),
      ),
      net: round2(items.reduce((s, i) => s + itemNet(i), 0)),
    }),
    [items],
  );

  const load = useCallback(async () => {
    if (!company) return;
    setLoading(true);
    const supabase = getSupabase();
    const [
      { data: runRows, error: runErr },
      { data: empRows, error: empErr },
      { data: payRows },
    ] = await Promise.all([
        supabase
          .from("payroll_runs")
          .select("*")
          .eq("company_id", company.id)
          .order("period_start", { ascending: false }),
        supabase
          .from("employees")
          .select("*")
          .eq("company_id", company.id)
          .order("full_name"),
        supabase.from("payments").select("*").eq("company_id", company.id),
      ]);
    setPayments((payRows as Payment[]) ?? []);
    if (runErr || empErr) setError((runErr ?? empErr)?.message ?? "");
    const list = (runRows as PayrollRun[]) ?? [];
    setRuns(list);
    setEmployees((empRows as Employee[]) ?? []);
    setSelectedId((prev) =>
      list.some((r) => r.id === prev) ? prev : (list[0]?.id ?? ""),
    );
    setLoading(false);
  }, [company]);

  const loadItems = useCallback(async () => {
    if (!company || !selectedId) {
      setItems([]);
      return;
    }
    const { data, error: err } = await getSupabase()
      .from("payroll_items")
      .select("*")
      .eq("company_id", company.id)
      .eq("payroll_run_id", selectedId)
      .order("created_at");
    if (err) setError(err.message);
    else setItems((data as PayrollItem[]) ?? []);
  }, [company, selectedId]);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    void loadItems();
  }, [loadItems]);

  async function createRun() {
    if (!company || busy) return;
    setError("");
    setNotice("");
    const active = employees.filter((e) => e.status === "active");
    if (!active.length) {
      setError("لا يوجد موظفون على رأس العمل — أضف موظفين أولًا من صفحة الموظفين");
      return;
    }
    const [y, m] = month.split("-").map(Number);
    if (!y || !m) return setError("اختر الشهر");
    const periodStart = `${month}-01`;
    // آخر يوم بالشهر بالتاريخ المحلي — toISOString (UTC) ترجع اليوم
    // قبل الأخير بتوقيت مصر لأن منتصف الليل المحلي = 22:00 UTC أمس.
    const periodEnd = `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`;
    if (runs.some((r) => r.period_start === periodStart && r.status !== "cancelled")) {
      setError("يوجد مسير رواتب لهذا الشهر بالفعل — لا يمكن تكراره");
      return;
    }
    setBusy(true);
    const supabase = getSupabase();
    const gross = round2(active.reduce((s, e) => s + Number(e.base_salary), 0));
    const { data: run, error: runErr } = await supabase
      .from("payroll_runs")
      .insert({
        company_id: company.id,
        period_start: periodStart,
        period_end: periodEnd,
        status: "draft",
        total_gross: gross,
        total_deductions: 0,
        total_net: gross,
        created_by: user?.id ?? null,
      })
      .select("id")
      .single();
    if (runErr) {
      setError(
        runErr.message.includes("duplicate") || runErr.message.includes("unique")
          ? "يوجد مسير رواتب لهذا الشهر بالفعل — لا يمكن تكراره"
          : runErr.message,
      );
      setBusy(false);
      return;
    }
    const { error: itemsErr } = await supabase.from("payroll_items").insert(
      active.map((e) => ({
        company_id: company.id,
        payroll_run_id: run.id,
        employee_id: e.id,
        base_salary: Number(e.base_salary),
        net_salary: Number(e.base_salary),
        status: "pending",
      })),
    );
    setBusy(false);
    if (itemsErr) {
      setError(`أُنشئ المسير لكن فشلت بنوده: ${itemsErr.message}`);
      return;
    }
    setNotice(
      `أُنشئ مسير رواتب ${PAYROLL_MONTHS_AR[m - 1]} ${y} لـ${active.length} موظف — راجع البدلات والخصومات ثم اصرف.`,
    );
    await load();
    setSelectedId(run.id);
  }

  function editItem(id: string, key: keyof PayrollItem, value: string) {
    const v = Math.max(Number(value) || 0, 0);
    setItems((list) =>
      list.map((i) => (i.id === id ? { ...i, [key]: v } : i)),
    );
  }

  async function saveItems() {
    if (!company || !selected || busy) return;
    setError("");
    setNotice("");
    if (items.some((i) => itemNet(i) < 0)) {
      setError("صافي راتب أحد الموظفين سالب — راجع الخصومات");
      return;
    }
    setBusy(true);
    const supabase = getSupabase();
    for (const i of items) {
      const { error: err } = await supabase
        .from("payroll_items")
        .update({
          allowances: Number(i.allowances),
          overtime: Number(i.overtime),
          bonuses: Number(i.bonuses),
          deductions: Number(i.deductions),
          tax_amount: Number(i.tax_amount),
          insurance_amount: Number(i.insurance_amount),
          net_salary: itemNet(i),
        })
        .eq("id", i.id)
        .eq("company_id", company.id);
      if (err) {
        setError(err.message);
        setBusy(false);
        return;
      }
    }
    await supabase
      .from("payroll_runs")
      .update({
        total_gross: totals.gross,
        total_deductions: round2(totals.deductions + totals.taxInsurance),
        total_net: totals.net,
      })
      .eq("id", selected.id)
      .eq("company_id", company.id);
    setBusy(false);
    setNotice("حُفظت تعديلات المسير");
    await load();
  }

  async function markPaid() {
    if (!company || !selected || busy) return;
    if (!items.length) return setError("المسير بلا بنود");
    if (items.some((i) => itemNet(i) < 0))
      return setError("صافي راتب أحد الموظفين سالب — راجع الخصومات");
    setConfirmPay(false);
    setError("");
    setNotice("");
    setBusy(true);
    const supabase = getSupabase();

    // حارس منع الصرف المزدوج: لا قيد مرحَّل سابق لهذا المسير
    const { data: existing, error: checkErr } = await supabase
      .from("journal_entries")
      .select("id")
      .eq("company_id", company.id)
      .eq("reference_type", "payroll_run")
      .eq("reference_id", selected.id)
      .eq("status", "posted");
    if (checkErr) {
      setError(`تعذّر فحص قيود المسير: ${checkErr.message}`);
      setBusy(false);
      return;
    }
    if (existing?.length) {
      setError("هذا المسير مصروف بالفعل (يوجد قيد مرحَّل) — لم يُكرَّر الصرف");
      setBusy(false);
      return;
    }

    // حفظ أحدث البنود قبل الترحيل
    await saveItemsSilent();

    const { error: jeErr } = await postJournalEntry({
      companyId: company.id,
      description: periodLabel(selected),
      referenceType: "payroll_run",
      referenceId: selected.id,
      entryDate: today(),
      lines: payrollLines({
        totalGross: totals.gross,
        totalNet: totals.net,
        totalTaxInsurance: totals.taxInsurance,
        totalDeductions: totals.deductions,
        method,
      }),
    });
    if (jeErr) {
      setError(`فشل قيد الرواتب: ${jeErr}`);
      setBusy(false);
      return;
    }

    const warnings: string[] = [];
    const { data: payrollExpense, error: expErr } = await supabase
      .from("expenses")
      .insert({
        company_id: company.id,
        category: "رواتب",
        description: periodLabel(selected),
        amount: totals.net,
        expense_date: today(),
        payment_method: method,
        status: "paid",
        paid_amount: totals.net,
        created_by: user?.id ?? null,
      })
      .select("id")
      .single();
    if (expErr) warnings.push(`رُحِّل القيد لكن فشل تسجيل المصروف: ${expErr.message}`);

    // حركة خزينة لصرف الرواتب حتى تظهر في الخزينة والرصيد
    if (payrollExpense?.id && totals.net > 0) {
      const { error: payErr } = await supabase.from("payments").insert({
        company_id: company.id,
        direction: "payment",
        expense_id: payrollExpense.id,
        amount: totals.net,
        currency: company.currency,
        payment_date: today(),
        method,
        reference: periodLabel(selected),
        status: "completed",
        notes: periodLabel(selected),
        created_by: user?.id ?? null,
      });
      if (payErr)
        warnings.push(`تعذّر تسجيل حركة الخزينة للرواتب: ${payErr.message}`);
    }

    const now = new Date().toISOString();
    const { error: runErr } = await supabase
      .from("payroll_runs")
      .update({
        status: "paid",
        paid_at: now,
        total_gross: totals.gross,
        total_deductions: round2(totals.deductions + totals.taxInsurance),
        total_net: totals.net,
        approved_by: user?.id ?? null,
      })
      .eq("id", selected.id)
      .eq("company_id", company.id)
      .neq("status", "paid");
    if (runErr) warnings.push(`تعذّر تحديث حالة المسير: ${runErr.message}`);
    const { error: itemsErr } = await supabase
      .from("payroll_items")
      .update({ status: "paid", paid_at: now })
      .eq("payroll_run_id", selected.id)
      .eq("company_id", company.id);
    if (itemsErr) warnings.push(`تعذّر تحديث بنود المسير: ${itemsErr.message}`);

    setBusy(false);
    if (warnings.length) setError(warnings.join(" — "));
    else setNotice(`صُرف ${periodLabel(selected)} ورُحِّل قيده بنجاح`);
    await load();
    await loadItems();
  }

  async function saveItemsSilent() {
    if (!company || !selected) return;
    const supabase = getSupabase();
    for (const i of items) {
      await supabase
        .from("payroll_items")
        .update({
          allowances: Number(i.allowances),
          overtime: Number(i.overtime),
          bonuses: Number(i.bonuses),
          deductions: Number(i.deductions),
          tax_amount: Number(i.tax_amount),
          insurance_amount: Number(i.insurance_amount),
          net_salary: itemNet(i),
        })
        .eq("id", i.id)
        .eq("company_id", company.id);
    }
  }

  async function cancelRun() {
    if (!company || !selected || busy) return;
    setConfirmCancel(false);
    const { error: err } = await getSupabase()
      .from("payroll_runs")
      .update({ status: "cancelled" })
      .eq("id", selected.id)
      .eq("company_id", company.id)
      .eq("status", "draft");
    if (err) setError(err.message);
    else await load();
  }

  /**
   * عكس صرف مسير مدفوع كاملًا: قيد عكسي لقيد المسير، إلغاء حركة
   * الخزينة المرتبطة بمصروف الرواتب، حذف المصروف، إرجاع البنود
   * pending والمسير مسودة قابلة للتعديل وإعادة الصرف. الترتيب
   * وإيقاف العملية عند أي فشل في payroll-reversal.ts — المسير
   * يبقى «مدفوع» حتى الخطوة الأخيرة فتبقى إعادة المحاولة ممكنة
   * وآمنة (لا عكس قيد مرتين). لا عمود يربط المصروف بالمسير،
   * فيُعرَف ببصمته (تصنيف رواتب + وصف الفترة + صافي المسير)؛
   * أكثر من مطابق واحد يوقف العكس قبل أي كتابة للمراجعة اليدوية،
   * وصفر مطابق (حُذف المصروف سابقًا أو فشل إنشاؤه) يعكس القيد
   * وحده ويكمل.
   */
  async function reversePaidRun() {
    if (!company || !selected || busy) return;
    setConfirmReverse(false);
    setError("");
    setNotice("");
    if (!canReversePayrollRun(selected.status)) {
      setError("لا يمكن عكس صرف مسير غير مدفوع — لم يُغيَّر شيء.");
      return;
    }
    setBusy(true);
    const supabase = getSupabase();

    // قراءة طازجة: الشاشة قد تكون قديمة (عُكس الصرف من تبويب آخر)
    const { data: fresh, error: freshErr } = await supabase
      .from("payroll_runs")
      .select("id, period_start, status, total_net")
      .eq("id", selected.id)
      .eq("company_id", company.id)
      .maybeSingle();
    if (freshErr || !fresh) {
      setError(
        `تعذّر فحص حالة المسير: ${freshErr?.message ?? "المسير غير موجود"} — لم يُغيَّر شيء.`,
      );
      setBusy(false);
      await load();
      return;
    }
    if (!canReversePayrollRun(fresh.status)) {
      setError(
        `هذا المسير ليس مدفوعًا (حالته: ${STATUS_AR[fresh.status] ?? fresh.status}) — لا يمكن عكس صرفه، ولم يُغيَّر شيء.`,
      );
      setBusy(false);
      await load();
      return;
    }
    const label = payrollPeriodLabel(fresh.period_start);

    const { data: expenseRows, error: expErr } = await supabase
      .from("expenses")
      .select("id, category, description, status, amount")
      .eq("company_id", company.id)
      .eq("category", "رواتب")
      .eq("description", label)
      .eq("status", "paid");
    if (expErr) {
      setError(`تعذّر فحص مصروف الرواتب: ${expErr.message} — لم يُغيَّر شيء.`);
      setBusy(false);
      return;
    }
    const candidates = findPayrollRunExpenses(expenseRows ?? [], {
      label,
      totalNet: Number(fresh.total_net),
    });
    if (candidates.length > 1) {
      setError(
        `يوجد ${candidates.length} مصروفات رواتب مطابقة لـ«${label}» بنفس الصافي — ` +
          "العكس متوقف قبل أي تغيير حتى لا يُحذف مصروف يدوي بالخطأ. راجع شاشة المصروفات يدويًا أولًا.",
      );
      setBusy(false);
      return;
    }
    const expenseId = candidates[0]?.id ?? null;

    const result = await reversePayrollRunPayment({
      reverseJournal: () =>
        reverseJournalEntries({
          companyId: company.id,
          referenceType: "payroll_run",
          referenceId: fresh.id,
          description: `عكس صرف ${label}`,
          reversalReferenceType: "payroll_run_reversal",
        }),
      cancelTreasury: async () => {
        if (!expenseId) return null;
        const { error: payErr } = await supabase
          .from("payments")
          .update({ status: "cancelled" })
          .eq("company_id", company.id)
          .eq("expense_id", expenseId)
          .eq("status", "completed");
        return payErr?.message ?? null;
      },
      deleteExpense: async () => {
        if (!expenseId) return null;
        const { data: deleted, error: err } = await supabase
          .from("expenses")
          .delete()
          .eq("id", expenseId)
          .eq("company_id", company.id)
          .select("id");
        if (err) return err.message;
        // RLS قد يمنع الحذف بصمت (صفر صفوف) — لا ندّعي نجاحًا لم يحدث
        return deleted?.length
          ? null
          : "تعذّر حذف مصروف الرواتب (ربما لا تملك الصلاحية).";
      },
      resetItems: async () => {
        const { error: err } = await supabase
          .from("payroll_items")
          .update({ status: "pending", paid_at: null })
          .eq("payroll_run_id", fresh.id)
          .eq("company_id", company.id);
        return err?.message ?? null;
      },
      resetRun: async () => {
        const { data: updated, error: err } = await supabase
          .from("payroll_runs")
          .update({ status: "draft", paid_at: null, approved_by: null })
          .eq("id", fresh.id)
          .eq("company_id", company.id)
          .eq("status", "paid")
          .select("id");
        if (err) return err.message;
        return updated?.length
          ? null
          : "تعذّر إرجاع المسير إلى مسودة (ربما عُكس صرفه من مكان آخر أو لا تملك الصلاحية) — راجع حالته.";
      },
    });

    setBusy(false);
    if (result.ok) {
      setNotice(
        `عُكس صرف ${label}: عُكس قيد المسير بقيد عكسي` +
          (expenseId
            ? " وأُلغيت حركة الخزينة وحُذف مصروف الرواتب"
            : " (لم يوجد مصروف رواتب مطابق، فلا حركة خزينة مرتبطة)") +
          "، ورجع المسير مسودة — عدّله واصرفه من جديد عند الحاجة.",
      );
    } else {
      setError(
        `لم يكتمل عكس صرف ${label}: ${result.warnings.join(" ")} ` +
          "عالج السبب وأعد المحاولة من نفس الزر (لن يُعكس القيد مرتين)، وراجع حالة المسير قبل إعادة الصرف.",
      );
    }
    await load();
    await loadItems();
  }

  const cur = company?.currency === "EGP" ? "ج.م" : (company?.currency ?? "");
  const editable = selected?.status === "draft" || selected?.status === "approved";

  const numInput = (i: PayrollItem, key: keyof PayrollItem) => (
    <input
      className="input"
      type="number"
      min="0"
      step="any"
      style={{ minWidth: 90, padding: "6px 8px" }}
      value={Number(i[key] ?? 0)}
      disabled={!editable}
      onChange={(e) => editItem(i.id, key, e.target.value)}
    />
  );

  return (
    <div>
      <h1 className="page">الرواتب</h1>
      <p className="sub">
        مسير رواتب شهري من الموظفين على رأس العمل — الصرف يرحّل قيدًا محاسبيًا
        ويسجّل مصروف رواتب
      </p>
      {error && <div className="error-box">{error}</div>}
      {notice && <div className="notice-box">{notice}</div>}

      <div className="toolbar">
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "end" }}>
          <label className="field" style={{ margin: 0 }}>
            شهر المسير
            <input
              className="input"
              type="month"
              value={month}
              onChange={(e) => setMonth(e.target.value)}
            />
          </label>
          <button className="btn" disabled={busy} onClick={() => void createRun()}>
            + إنشاء مسير الشهر
          </button>
        </div>
        {runs.length > 0 && (
          <label className="field" style={{ margin: 0 }}>
            المسير المعروض
            <select
              className="input"
              value={selectedId}
              onChange={(e) => setSelectedId(e.target.value)}
            >
              {runs.map((r) => (
                <option key={r.id} value={r.id}>
                  {periodLabel(r)} — {STATUS_AR[r.status] ?? r.status}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {loading ? (
        <div className="card"><div className="empty">جارٍ التحميل…</div></div>
      ) : !selected ? (
        <div className="card">
          <div className="empty">
            لا توجد مسيرات رواتب بعد — أنشئ مسير الشهر من الأعلى
            {employees.filter((e) => e.status === "active").length === 0 &&
              " (أضف موظفين أولًا من صفحة الموظفين)"}
          </div>
        </div>
      ) : (
        <div className="card">
          <div className="toolbar">
            <h3 style={{ margin: 0 }}>
              {periodLabel(selected)}{" "}
              <span className={`badge ${selected.status === "paid" ? "" : selected.status === "cancelled" ? "bad" : "warn"}`}>
                {STATUS_AR[selected.status] ?? selected.status}
              </span>
            </h3>
            {editable && (
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "end" }}>
                <label className="field" style={{ margin: 0 }}>
                  طريقة الصرف
                  <select
                    className="input"
                    value={method}
                    onChange={(e) => setMethod(e.target.value)}
                  >
                    <option value="bank">بنك</option>
                    <option value="cash">نقدي</option>
                    <option value="transfer">تحويل</option>
                  </select>
                </label>
                <button className="btn ghost" disabled={busy} onClick={() => void saveItems()}>
                  حفظ التعديلات
                </button>
                <button className="btn" disabled={busy} onClick={() => {
                    if (!items.length) return setError("المسير بلا بنود");
                    if (items.some((i) => itemNet(i) < 0))
                      return setError(
                        "صافي راتب أحد الموظفين سالب — راجع الخصومات",
                      );
                    setError("");
                    setConfirmPay(true);
                  }}>
                  صرف الرواتب
                </button>
                {selected.status === "draft" && (
                  <button className="btn danger" disabled={busy} onClick={() => setConfirmCancel(true)}>
                    إلغاء المسير
                  </button>
                )}
              </div>
            )}
            {canReversePayrollRun(selected.status) && (
              <button
                className="btn danger"
                disabled={busy}
                onClick={() => {
                  setError("");
                  setConfirmReverse(true);
                }}
              >
                {busy ? "جارٍ التنفيذ…" : "عكس صرف الرواتب"}
              </button>
            )}
          </div>
          {items.length === 0 ? (
            <div className="empty">هذا المسير بلا بنود</div>
          ) : (
            <div className="table-scroll">
              <table className="data">
                <thead>
                  <tr>
                    <th>الموظف</th>
                    <th>الأساسي</th>
                    <th>بدلات</th>
                    <th>إضافي</th>
                    <th>مكافآت</th>
                    <th>خصومات</th>
                    <th>ضريبة</th>
                    <th>تأمينات</th>
                    <th>الصافي</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((i) => (
                    <tr key={i.id}>
                      <td>{empName.get(i.employee_id) ?? "موظف"}</td>
                      <td>{money(i.base_salary, cur)}</td>
                      <td>{numInput(i, "allowances")}</td>
                      <td>{numInput(i, "overtime")}</td>
                      <td>{numInput(i, "bonuses")}</td>
                      <td>{numInput(i, "deductions")}</td>
                      <td>{numInput(i, "tax_amount")}</td>
                      <td>{numInput(i, "insurance_amount")}</td>
                      <td><b>{money(itemNet(i), cur)}</b></td>
                    </tr>
                  ))}
                  <tr>
                    <td><b>الإجمالي</b></td>
                    <td colSpan={4}><b>إجمالي الاستحقاق: {money(totals.gross, cur)}</b></td>
                    <td colSpan={3}>
                      <b>
                        خصومات وضريبة وتأمينات:{" "}
                        {money(totals.deductions + totals.taxInsurance, cur)}
                      </b>
                    </td>
                    <td><b>{money(totals.net, cur)}</b></td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
      {confirmPay && selected && (
        <ConfirmDialog
          title="صرف الرواتب"
          message={
            `صرف ${periodLabel(selected)} بإجمالي صافي ${money(totals.net, cur)}؟ سيُرحَّل قيد الرواتب ويُسجَّل مصروف، ولا يمكن تكرار الصرف.` +
            (() => {
              const w = overdraftWarning({
                movements: payments,
                method,
                amount: totals.net,
                currency: cur,
              });
              return w ? ` ${w}` : "";
            })()
          }
          confirmLabel="صرف الرواتب"
          busy={busy}
          onConfirm={() => void markPaid()}
          onCancel={() => setConfirmPay(false)}
        />
      )}
      {confirmCancel && selected && (
        <ConfirmDialog
          title="إلغاء مسير رواتب"
          message={`إلغاء ${periodLabel(selected)}؟ سيُلغى المسير المسودة ولن يُصرف.`}
          confirmLabel="إلغاء المسير"
          danger
          busy={busy}
          onConfirm={() => void cancelRun()}
          onCancel={() => setConfirmCancel(false)}
        />
      )}
      {confirmReverse && selected && (
        <ConfirmDialog
          title="عكس صرف الرواتب"
          message={
            `عكس صرف ${periodLabel(selected)} بإجمالي صافي ${money(selected.total_net, cur)}؟ ` +
            "سيُعكس قيد المسير بقيد عكسي (لا حذف للقيد الأصلي)، وتُلغى حركة الخزينة المرتبطة، " +
            "ويُحذف مصروف الرواتب، ويرجع المسير مسودة قابلة للتعديل والصرف من جديد."
          }
          confirmLabel="عكس الصرف"
          danger
          busy={busy}
          onConfirm={() => void reversePaidRun()}
          onCancel={() => setConfirmReverse(false)}
        />
      )}
    </div>
  );
}
