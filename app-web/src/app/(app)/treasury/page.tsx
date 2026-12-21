"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { getSupabase } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import { money, round2, today } from "@/lib/format";
import {
  cashCodeForMethod,
  postJournalEntry,
  reversePayment,
} from "@/lib/accounting";
import { canReversePayment } from "@/lib/payment-reversal";
import { overdraftWarning } from "@/lib/cash-balance";
import {
  PAYMENT_METHOD_AR,
  STATUS_AR,
  type Party,
  type Payment,
} from "@/lib/types";
import { ReasonDialog } from "@/components/Dialog";

const RECEIPT_ACCOUNTS = [
  { code: "4010", label: "إيراد / مبيعات أخرى" },
  { code: "1030", label: "تحصيل من عميل (ذمم عملاء)" },
  { code: "3010", label: "رأس مال / تمويل من المالك" },
];
const PAYMENT_ACCOUNTS = [
  { code: "5090", label: "مصروفات أخرى" },
  { code: "5030", label: "إيجار" },
  { code: "5040", label: "مرافق" },
  { code: "5020", label: "رواتب" },
  { code: "2010", label: "سداد لمورد (ذمم موردين)" },
];

export default function TreasuryPage() {
  const { company, user } = useCompany();
  const [rows, setRows] = useState<Payment[]>([]);
  const [customers, setCustomers] = useState<Party[]>([]);
  const [suppliers, setSuppliers] = useState<Party[]>([]);
  const [expenseCats, setExpenseCats] = useState<Map<string, string>>(new Map());
  const [direction, setDirection] = useState<"all" | "receipt" | "payment">("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyPaymentId, setBusyPaymentId] = useState("");
  const [reverseTarget, setReverseTarget] = useState<Payment | null>(null);
  const [form, setForm] = useState({
    direction: "receipt" as "receipt" | "payment",
    amount: "",
    payment_date: today(),
    method: "cash",
    party_id: "",
    account_code: "4010",
    reference: "",
    notes: "",
  });

  const load = useCallback(async () => {
    if (!company) return;
    setLoading(true);
    const supabase = getSupabase();
    const [{ data, error: err }, { data: cs }, { data: ss }, { data: exps }] =
      await Promise.all([
        supabase
          .from("payments")
          .select("*")
          .eq("company_id", company.id)
          .order("payment_date", { ascending: true })
          .order("created_at", { ascending: true }),
        supabase.from("customers").select("*").eq("company_id", company.id),
        supabase.from("suppliers").select("*").eq("company_id", company.id),
        supabase
          .from("expenses")
          .select("id, category")
          .eq("company_id", company.id),
      ]);
    if (err) setError(err.message);
    else setRows((data as Payment[]) ?? []);
    setCustomers((cs as Party[]) ?? []);
    setSuppliers((ss as Party[]) ?? []);
    setExpenseCats(
      new Map(
        ((exps as { id: string; category: string | null }[]) ?? []).map(
          (e) => [e.id, e.category ?? ""],
        ),
      ),
    );
    setLoading(false);
  }, [company]);

  useEffect(() => {
    void load();
  }, [load]);

  const partyName = useCallback(
    (p: Payment): string => {
      if (p.customer_id)
        return customers.find((c) => c.id === p.customer_id)?.name ?? "عميل";
      if (p.supplier_id)
        return suppliers.find((s) => s.id === p.supplier_id)?.name ?? "مورد";
      if (p.expense_id) {
        // حركة صرف الرواتب مرتبطة بمصروف رواتب — طرفها الموظفون لا «مصروف»
        const isPayroll =
          expenseCats.get(p.expense_id) === "رواتب" ||
          (p.notes ?? "").startsWith("رواتب") ||
          (p.reference ?? "").startsWith("رواتب");
        return isPayroll ? "رواتب/موظفون" : "مصروف";
      }
      return "—";
    },
    [customers, suppliers, expenseCats],
  );

  // رصيد جارٍ على كل الحركات المكتملة بترتيبها الزمني
  const withBalance = useMemo(() => {
    let balance = 0;
    return rows.map((p) => {
      if (p.status === "completed") {
        balance = round2(
          balance + (p.direction === "receipt" ? Number(p.amount) : -Number(p.amount)),
        );
      }
      return { ...p, balance_after: balance };
    });
  }, [rows]);

  const filtered = withBalance
    .filter((p) => direction === "all" || p.direction === direction)
    .filter((p) => !from || p.payment_date >= from)
    .filter((p) => !to || p.payment_date <= to)
    .filter((p) => {
      const q = search.trim().toLowerCase();
      if (!q) return true;
      return [partyName(p), p.reference ?? "", p.notes ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(q);
    })
    .slice()
    .reverse();

  const totals = useMemo(() => {
    const done = rows.filter((p) => p.status === "completed");
    const inflow = round2(
      done.filter((p) => p.direction === "receipt").reduce((s, p) => s + Number(p.amount), 0),
    );
    const outflow = round2(
      done.filter((p) => p.direction === "payment").reduce((s, p) => s + Number(p.amount), 0),
    );
    return { inflow, outflow, balance: round2(inflow - outflow) };
  }, [rows]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!company || busy) return;
    setError("");
    setNotice("");
    const amount = round2(Number(form.amount));
    if (!amount || amount <= 0) return setError("اكتب مبلغًا صحيحًا أكبر من صفر");
    // payment_date في المخطط NOT NULL — إرسال "" يفشل بخطأ تاريخ خام
    if (!form.payment_date) return setError("اختر تاريخ الحركة");
    setBusy(true);
    const supabase = getSupabase();
    const isReceipt = form.direction === "receipt";
    const { data: payment, error: payErr } = await supabase
      .from("payments")
      .insert({
        company_id: company.id,
        direction: form.direction,
        customer_id: isReceipt && form.party_id ? form.party_id : null,
        supplier_id: !isReceipt && form.party_id ? form.party_id : null,
        amount,
        currency: company.currency,
        payment_date: form.payment_date,
        method: form.method,
        reference: form.reference.trim() || null,
        status: "completed",
        notes: form.notes.trim() || null,
        created_by: user?.id ?? null,
      })
      .select("id")
      .single();
    if (payErr) {
      setError(payErr.message);
      setBusy(false);
      return;
    }
    const cashCode = cashCodeForMethod(form.method);
    const partyFields =
      form.account_code === "1030" && form.party_id
        ? { customer_id: form.party_id }
        : form.account_code === "2010" && form.party_id
          ? { supplier_id: form.party_id }
          : {};
    const { error: jeErr } = await postJournalEntry({
      companyId: company.id,
      description:
        form.notes.trim() ||
        (isReceipt ? "سند قبض يدوي" : "سند صرف يدوي"),
      referenceType: "payment",
      referenceId: payment.id,
      entryDate: form.payment_date,
      lines: isReceipt
        ? [
            { code: cashCode, debit: amount, credit: 0 },
            { code: form.account_code, debit: 0, credit: amount, ...partyFields },
          ]
        : [
            { code: form.account_code, debit: amount, credit: 0, ...partyFields },
            { code: cashCode, debit: 0, credit: amount },
          ],
    });
    setBusy(false);
    if (jeErr) setError(`سُجلت الحركة لكن فشل القيد: ${jeErr}`);
    else setNotice(isReceipt ? "سُجّل سند القبض ورُحِّل قيده" : "سُجّل سند الصرف ورُحِّل قيده");
    setShowForm(false);
    setForm({ ...form, amount: "", reference: "", notes: "", party_id: "" });
    await load();
  }

  /**
   * عكس حركة: تُعلَّم ملغاة (لا حذف)، ويُعكس قيدها بقيد عكسي، وتخرج
   * من رصيد الخزينة، وينقص مدفوع الفاتورة المرتبطة إن وجدت.
   */
  async function reverseOnePayment(p: Payment, reason: string) {
    if (!company || busyPaymentId) return;
    setReverseTarget(null);
    setError("");
    setNotice("");
    setBusyPaymentId(p.id);
    const result = await reversePayment({
      companyId: company.id,
      paymentId: p.id,
      reason: reason || undefined,
    });
    setBusyPaymentId("");
    if (!result.ok) setError(result.error ?? "تعذّر عكس الحركة");
    else if (result.warnings.length) setError(result.warnings.join(" — "));
    else setNotice("عُكست الحركة ورُحِّل قيدها العكسي");
    await load();
  }

  const cur = company?.currency === "EGP" ? "ج.م" : (company?.currency ?? "");
  const accountOptions =
    form.direction === "receipt" ? RECEIPT_ACCOUNTS : PAYMENT_ACCOUNTS;
  const partyOptions = form.direction === "receipt" ? customers : suppliers;

  return (
    <div>
      <h1 className="page">الخزينة والمدفوعات</h1>
      <p className="sub">كل حركات القبض والصرف برصيد جارٍ — تشمل دفعات الفواتير والسندات اليدوية</p>
      {error && <div className="error-box">{error}</div>}
      {notice && <div className="notice-box">{notice}</div>}

      <div className="grid-kpi" style={{ marginBottom: 16 }}>
        <div className="card kpi">
          <div className="label">إجمالي المقبوضات</div>
          <div className="value">{money(totals.inflow, cur)}</div>
        </div>
        <div className="card kpi">
          <div className="label">إجمالي المدفوعات</div>
          <div className="value">{money(totals.outflow, cur)}</div>
        </div>
        <div className="card kpi">
          <div className="label">رصيد الخزينة والبنوك</div>
          <div className="value" style={totals.balance < 0 ? { color: "var(--danger)" } : undefined}>
            {money(totals.balance, cur)}
          </div>
        </div>
      </div>

      <div className="toolbar">
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "end" }}>
          <input
            className="input search"
            placeholder="ابحث بالطرف أو المرجع أو ملاحظة…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            className="input"
            style={{ width: "auto" }}
            value={direction}
            onChange={(e) => setDirection(e.target.value as typeof direction)}
          >
            <option value="all">الكل</option>
            <option value="receipt">قبض فقط</option>
            <option value="payment">صرف فقط</option>
          </select>
          <label className="field" style={{ margin: 0 }}>
            من
            <input className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="field" style={{ margin: 0 }}>
            إلى
            <input className="input" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
        </div>
        <button className="btn" onClick={() => setShowForm(true)}>
          + سند قبض / صرف
        </button>
      </div>

      <div className="card">
        {loading ? (
          <div className="empty">جارٍ التحميل…</div>
        ) : filtered.length === 0 ? (
          <div className="empty">
            {rows.length === 0
              ? "لا حركات بعد — سجّل أول سند قبض أو صرف، أو ادفع فاتورة"
              : "لا حركات مطابقة للفلاتر"}
          </div>
        ) : (
          <div className="table-scroll">
            <table className="data">
              <thead>
                <tr>
                  <th>التاريخ</th>
                  <th>النوع</th>
                  <th>الطرف</th>
                  <th>الطريقة</th>
                  <th>المبلغ</th>
                  <th>الرصيد بعدها</th>
                  <th>الحالة</th>
                  <th>ملاحظات</th>
                  <th>إجراءات</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((p) => (
                  <tr key={p.id}>
                    <td>{p.payment_date}</td>
                    <td>
                      <span className={`badge ${p.direction === "receipt" ? "" : "warn"}`}>
                        {p.direction === "receipt" ? "قبض" : "صرف"}
                      </span>
                    </td>
                    <td>{partyName(p)}</td>
                    <td>{PAYMENT_METHOD_AR[p.method] ?? p.method}</td>
                    <td style={{ color: p.direction === "receipt" ? "var(--brand)" : "var(--danger)", fontWeight: 700 }}>
                      {p.direction === "receipt" ? "+" : "−"}
                      {money(p.amount, cur)}
                    </td>
                    <td>{money(p.balance_after, cur)}</td>
                    <td>
                      {p.status === "cancelled"
                        ? "معكوسة"
                        : (STATUS_AR[p.status] ?? p.status)}
                    </td>
                    <td>{p.notes ?? p.reference ?? "—"}</td>
                    <td>
                      {canReversePayment(p) && (
                        <button
                          className="btn danger small"
                          disabled={busyPaymentId === p.id}
                          onClick={() => setReverseTarget(p)}
                        >
                          {busyPaymentId === p.id
                            ? "جارٍ العكس…"
                            : "عكس الحركة"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {showForm && (
        <div className="modal-backdrop" onClick={() => setShowForm(false)}>
          <div className="card modal" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginTop: 0 }}>سند قبض / صرف يدوي</h3>
            <form onSubmit={submit}>
              <div className="form-grid">
                <label className="field">
                  النوع
                  <select
                    className="input"
                    value={form.direction}
                    onChange={(e) => {
                      const d = e.target.value as "receipt" | "payment";
                      setForm({
                        ...form,
                        direction: d,
                        party_id: "",
                        account_code: d === "receipt" ? "4010" : "5090",
                      });
                    }}
                  >
                    <option value="receipt">قبض (فلوس داخلة)</option>
                    <option value="payment">صرف (فلوس خارجة)</option>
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
                    value={form.payment_date}
                    onChange={(e) => setForm({ ...form, payment_date: e.target.value })}
                    required
                  />
                </label>
                <label className="field">
                  الطريقة
                  <select
                    className="input"
                    value={form.method}
                    onChange={(e) => setForm({ ...form, method: e.target.value })}
                  >
                    {Object.entries(PAYMENT_METHOD_AR).map(([v, l]) => (
                      <option key={v} value={v}>{l}</option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  {form.direction === "receipt" ? "العميل (اختياري)" : "المورد (اختياري)"}
                  <select
                    className="input"
                    value={form.party_id}
                    onChange={(e) => setForm({ ...form, party_id: e.target.value })}
                  >
                    <option value="">— بدون طرف —</option>
                    {partyOptions.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  الحساب المقابل
                  <select
                    className="input"
                    value={form.account_code}
                    onChange={(e) => setForm({ ...form, account_code: e.target.value })}
                  >
                    {accountOptions.map((a) => (
                      <option key={a.code} value={a.code}>{a.label}</option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  مرجع (رقم شيك / تحويل)
                  <input
                    className="input"
                    value={form.reference}
                    onChange={(e) => setForm({ ...form, reference: e.target.value })}
                  />
                </label>
                <label className="field">
                  ملاحظات
                  <input
                    className="input"
                    value={form.notes}
                    onChange={(e) => setForm({ ...form, notes: e.target.value })}
                  />
                </label>
              </div>
              {form.direction === "payment" &&
                (() => {
                  const w = overdraftWarning({
                    movements: rows,
                    method: form.method,
                    amount: Number(form.amount) || 0,
                    currency: cur,
                  });
                  return w ? <div className="notice-box">{w}</div> : null;
                })()}
              <div style={{ display: "flex", gap: 10 }}>
                <button className="btn" disabled={busy}>
                  {busy ? "جارٍ الحفظ…" : "حفظ وترحيل القيد"}
                </button>
                <button type="button" className="btn ghost" onClick={() => setShowForm(false)}>
                  إلغاء
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {reverseTarget && (
        <ReasonDialog
          title="عكس حركة خزينة"
          message={`عكس ${reverseTarget.direction === "receipt" ? "قبض" : "صرف"} ${money(reverseTarget.amount, cur)} بتاريخ ${reverseTarget.payment_date}؟ سيُرحَّل قيد عكسي وتخرج الحركة من رصيد الخزينة، ولن تُحذف من السجلات.`}
          confirmLabel="عكس الحركة"
          reasonLabel="سبب العكس (اختياري)"
          danger
          busy={busyPaymentId === reverseTarget.id}
          onConfirm={(reason) => void reverseOnePayment(reverseTarget, reason)}
          onCancel={() => setReverseTarget(null)}
        />
      )}
    </div>
  );
}
