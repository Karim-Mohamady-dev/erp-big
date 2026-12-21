"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { getSupabase } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import { money, round2, today } from "@/lib/format";
import {
  postJournalEntry,
  reverseJournalEntries,
  reversePayment,
} from "@/lib/accounting";
import { canReversePayment } from "@/lib/payment-reversal";
import { overdraftWarning } from "@/lib/cash-balance";
import { ConfirmDialog, ModalShell, ReasonDialog } from "@/components/Dialog";
import {
  PAYMENT_METHOD_AR,
  STATUS_AR,
  type Invoice,
  type Payment,
} from "@/lib/types";

export default function InvoiceList({ kind }: { kind: "sales" | "purchases" }) {
  const { company } = useCompany();
  const [rows, setRows] = useState<(Invoice & { party_name: string })[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [expandedId, setExpandedId] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busyId, setBusyId] = useState("");
  const [busyPaymentId, setBusyPaymentId] = useState("");
  const [loading, setLoading] = useState(true);
  const [payTarget, setPayTarget] = useState<Invoice | null>(null);
  const [payAmount, setPayAmount] = useState("");
  const [payMethod, setPayMethod] = useState("cash");
  const [payError, setPayError] = useState("");
  const [payBusy, setPayBusy] = useState(false);
  const [reverseTarget, setReverseTarget] = useState<{
    inv: Invoice;
    payment: Payment;
  } | null>(null);
  const [cancelTarget, setCancelTarget] = useState<Invoice | null>(null);

  const table = kind === "sales" ? "sales_invoices" : "purchase_invoices";
  const partyTable = kind === "sales" ? "customers" : "suppliers";
  const partyKey = kind === "sales" ? "customer_id" : "supplier_id";
  const invoiceKey =
    kind === "sales" ? "sales_invoice_id" : "purchase_invoice_id";

  const load = useCallback(async () => {
    if (!company) return;
    setLoading(true);
    const supabase = getSupabase();
    const [
      { data: invoices, error: err },
      { data: parties },
      { data: pays },
    ] = await Promise.all([
      supabase
        .from(table)
        .select("*")
        .eq("company_id", company.id)
        .order("created_at", { ascending: false }),
      supabase.from(partyTable).select("id, name").eq("company_id", company.id),
      // كل الحركات: دفعات الفواتير للعرض، والكل لحساب رصيد النقدية/البنك
      supabase
        .from("payments")
        .select("*")
        .eq("company_id", company.id)
        .order("payment_date", { ascending: true })
        .order("created_at", { ascending: true }),
    ]);
    if (err) setError(err.message);
    setPayments((pays as Payment[]) ?? []);
    const names = new Map(
      (parties ?? []).map((p: { id: string; name: string }) => [p.id, p.name]),
    );
    setRows(
      ((invoices as Invoice[]) ?? []).map((inv) => ({
        ...inv,
        party_name:
          names.get(String(inv[partyKey as keyof Invoice] ?? "")) ?? "—",
      })),
    );
    setLoading(false);
  }, [company, table, partyTable, partyKey, invoiceKey]);

  useEffect(() => {
    void load();
  }, [load]);

  function openPayment(inv: Invoice) {
    const remaining = round2(Number(inv.total) - Number(inv.paid_amount));
    setPayTarget(inv);
    setPayAmount(String(remaining));
    setPayMethod("cash");
    setPayError("");
  }

  async function recordPayment() {
    if (!company || !payTarget || payBusy) return;
    const inv = payTarget;
    const remaining = round2(Number(inv.total) - Number(inv.paid_amount));
    const amount = round2(Number(payAmount));
    if (!amount || amount <= 0 || amount > remaining + 0.005) {
      setPayError(
        `مبلغ غير صحيح — اكتب مبلغًا أكبر من صفر ولا يتجاوز المتبقي ${money(remaining)}`,
      );
      return;
    }
    const method = payMethod;
    setPayBusy(true);
    const supabase = getSupabase();
    const partyId = String(inv[partyKey as keyof Invoice]);
    const { data: payment, error: payErr } = await supabase
      .from("payments")
      .insert({
        company_id: company.id,
        direction: kind === "sales" ? "receipt" : "payment",
        [partyKey]: partyId,
        [kind === "sales" ? "sales_invoice_id" : "purchase_invoice_id"]: inv.id,
        amount,
        payment_date: today(),
        method,
        status: "completed",
      })
      .select("id")
      .single();
    if (payErr) {
      setPayBusy(false);
      setPayError(payErr.message);
      return;
    }
    const newPaid = round2(Number(inv.paid_amount) + amount);
    const status =
      newPaid >= Number(inv.total) - 0.005 ? "paid" : "partially_paid";
    await supabase
      .from(table)
      .update({ paid_amount: newPaid, status })
      .eq("id", inv.id);

    const cashCode = method === "cash" ? "1010" : "1020";
    const { error: jeErr } = await postJournalEntry({
      companyId: company.id,
      description: `${kind === "sales" ? "تحصيل" : "سداد"} فاتورة ${inv.invoice_number}`,
      referenceType: "payment",
      referenceId: payment.id,
      lines:
        kind === "sales"
          ? [
              { code: cashCode, debit: amount, credit: 0 },
              { code: "1030", debit: 0, credit: amount, customer_id: partyId },
            ]
          : [
              { code: "2010", debit: amount, credit: 0, supplier_id: partyId },
              { code: cashCode, debit: 0, credit: amount },
            ],
    });
    setPayBusy(false);
    setPayTarget(null);
    if (jeErr) setError(`سُجلت الدفعة لكن فشل القيد: ${jeErr}`);
    else
      setNotice(
        `سُجلت دفعة ${money(amount)} على فاتورة ${inv.invoice_number}`,
      );
    await load();
  }


  /**
   * عكس دفعة: تُعلَّم ملغاة (لا حذف)، ويُعكس قيدها بقيد عكسي، وينقص
   * مدفوع الفاتورة — بعد عكس كل دفعاتها يمكن إلغاء الفاتورة نفسها.
   */
  async function reverseOnePayment(
    inv: Invoice,
    payment: Payment,
    reason: string,
  ) {
    if (!company || busyPaymentId) return;
    setReverseTarget(null);
    setError("");
    setNotice("");
    setBusyPaymentId(payment.id);
    const result = await reversePayment({
      companyId: company.id,
      paymentId: payment.id,
      reason: reason || undefined,
    });
    setBusyPaymentId("");
    if (!result.ok) setError(result.error ?? "تعذّر عكس الدفعة");
    else if (result.warnings.length) setError(result.warnings.join(" — "));
    else
      setNotice(
        `عُكست دفعة ${money(payment.amount)} على فاتورة ${inv.invoice_number} ورُحِّل قيدها العكسي`,
      );
    await load();
  }

  /**
   * إلغاء فاتورة: لا حذف — تُعكس قيودها بقيد عكسي، وتُستعاد كميات
   * المخزون بحركة مرتجع، وتُعلَّم ملغاة. فاتورة عليها دفعات لا تُلغى
   * قبل عكس دفعاتها (مبدأ طبقة الدومين).
   */
  async function cancelInvoice(inv: Invoice) {
    if (!company || busyId) return;
    setError("");
    setNotice("");
    if (Number(inv.paid_amount) > 0) {
      setError(
        `فاتورة ${inv.invoice_number} عليها دفعات ${money(inv.paid_amount)} — اعكس دفعاتها من زر «الدفعات» أولًا ثم ألغِ الفاتورة`,
      );
      return;
    }
    setCancelTarget(null);
    setBusyId(inv.id);
    const supabase = getSupabase();
    const warnings: string[] = [];

    // 1) عكس القيود المرحَّلة للفاتورة
    warnings.push(
      ...(await reverseJournalEntries({
        companyId: company.id,
        referenceType: kind === "sales" ? "sales_invoice" : "purchase_invoice",
        referenceId: inv.id,
        description: `عكس قيد فاتورة ملغاة ${inv.invoice_number}`,
      })),
    );

    // 2) استعادة المخزون بحركة مرتجع
    const itemsTable =
      kind === "sales" ? "sales_invoice_items" : "purchase_invoice_items";
    // عمود سعر الوحدة في المخطط: unit_price للمبيعات وunit_cost للمشتريات
    const unitColumn = kind === "sales" ? "unit_price" : "unit_cost";
    const { data: items, error: itemsErr } = await supabase
      .from(itemsTable)
      .select(`product_id, quantity, ${unitColumn}`)
      .eq("company_id", company.id)
      .eq("invoice_id", inv.id);
    if (itemsErr) warnings.push(`تعذّرت قراءة بنود الفاتورة: ${itemsErr.message}`);
    const { data: warehouse } = await supabase
      .from("warehouses")
      .select("id")
      .eq("company_id", company.id)
      .eq("is_default", true)
      .limit(1)
      .maybeSingle();
    for (const item of items ?? []) {
      if (!item.product_id) continue;
      const { data: product } = await supabase
        .from("products")
        .select("id, quantity_on_hand, cost_price, product_type")
        .eq("id", item.product_id)
        .maybeSingle();
      if (!product || product.product_type === "service") continue;
      const delta = kind === "sales" ? Number(item.quantity) : -Number(item.quantity);
      const { error: qtyErr } = await supabase
        .from("products")
        .update({
          quantity_on_hand: round2(Number(product.quantity_on_hand) + delta),
        })
        .eq("id", product.id);
      if (qtyErr) warnings.push(`تعذّرت استعادة كمية منتج: ${qtyErr.message}`);
      if (warehouse?.id) {
        const { error: moveErr } = await supabase.from("stock_movements").insert({
          company_id: company.id,
          product_id: product.id,
          warehouse_id: warehouse.id,
          movement_type: kind === "sales" ? "sale_return" : "purchase_return",
          quantity: delta,
          unit_cost:
            kind === "sales"
              ? Number(product.cost_price)
              : Number((item as Record<string, unknown>)[unitColumn]),
          reference_type: kind === "sales" ? "sales_invoice" : "purchase_invoice",
          reference_id: inv.id,
          notes: `إلغاء فاتورة ${inv.invoice_number}`,
        });
        if (moveErr) warnings.push(`تعذّر تسجيل حركة المرتجع: ${moveErr.message}`);
      }
    }

    // 3) تعليم الفاتورة ملغاة
    const { data: updated, error: updErr } = await supabase
      .from(table)
      .update({ status: "cancelled" })
      .eq("id", inv.id)
      .eq("company_id", company.id)
      .neq("status", "cancelled")
      .select("id");
    if (updErr) warnings.push(`تعذّر تعليم الفاتورة ملغاة: ${updErr.message}`);
    else if (!updated?.length)
      warnings.push("تعذّر تعليم الفاتورة ملغاة (ربما لا تملك الصلاحية).");

    setBusyId("");
    if (warnings.length) setError(warnings.join(" — "));
    else setNotice(`أُلغيت فاتورة ${inv.invoice_number} وعُكس قيدها واستُعيد مخزونها`);
    await load();
  }

  const title = kind === "sales" ? "فواتير المبيعات" : "فواتير المشتريات";
  const cur = company?.currency === "EGP" ? "ج.م" : (company?.currency ?? "");

  return (
    <div>
      <h1 className="page">{title}</h1>
      <p className="sub">
        {kind === "sales"
          ? "فواتيرك لعملائك وحالة تحصيلها"
          : "فواتير مورديك وحالة سدادها"}
      </p>
      {error && <div className="error-box">{error}</div>}
      {notice && <div className="notice-box">{notice}</div>}
      <div className="toolbar">
        <span />
        <Link className="btn" href={`/${kind}/new`}>
          + فاتورة جديدة
        </Link>
      </div>
      <div className="card">
        {loading ? (
          <div className="empty">جارٍ التحميل…</div>
        ) : rows.length === 0 ? (
          <div className="empty">لا توجد فواتير بعد — أنشئ أول فاتورة</div>
        ) : (
          <div className="table-scroll">
            <table className="data">
              <thead>
                <tr>
                  <th>الرقم</th>
                  <th>{kind === "sales" ? "العميل" : "المورد"}</th>
                  <th>التاريخ</th>
                  <th>الإجمالي</th>
                  <th>المدفوع</th>
                  <th>المتبقي</th>
                  <th>الحالة</th>
                  <th>إجراءات</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((inv) => {
                  const invPayments = payments.filter(
                    (p) => p[invoiceKey] === inv.id,
                  );
                  return (
                    <Fragment key={inv.id}>
                      <tr>
                        <td>{inv.invoice_number}</td>
                        <td>{inv.party_name}</td>
                        <td>{inv.invoice_date}</td>
                        <td>{money(inv.total, cur)}</td>
                        <td>{money(inv.paid_amount, cur)}</td>
                        <td>
                          {inv.status === "cancelled" ? (
                            <>
                              {money(0, cur)}{" "}
                              <span style={{ color: "var(--muted)", fontSize: 12 }}>
                                (ملغاة)
                              </span>
                            </>
                          ) : (
                            money(inv.remaining_amount, cur)
                          )}
                        </td>
                        <td>
                          <span
                            className={`badge ${inv.status === "paid" ? "" : inv.status === "cancelled" ? "bad" : "warn"}`}
                          >
                            {STATUS_AR[inv.status] ?? inv.status}
                          </span>
                        </td>
                        <td>
                          <Link
                            className="btn ghost small"
                            href={`/${kind}/${inv.id}/print`}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            طباعة
                          </Link>{" "}
                          {Number(inv.remaining_amount) > 0 &&
                            inv.status !== "cancelled" && (
                              <button
                                className="btn ghost small"
                                onClick={() => openPayment(inv)}
                              >
                                تسجيل دفعة
                              </button>
                            )}{" "}
                          {invPayments.length > 0 && (
                            <button
                              className="btn ghost small"
                              onClick={() =>
                                setExpandedId(
                                  expandedId === inv.id ? "" : inv.id,
                                )
                              }
                            >
                              الدفعات ({invPayments.length})
                            </button>
                          )}{" "}
                          {inv.status !== "cancelled" && (
                            <button
                              className="btn danger small"
                              disabled={busyId === inv.id}
                              onClick={() => setCancelTarget(inv)}
                            >
                              {busyId === inv.id
                                ? "جارٍ الإلغاء…"
                                : "إلغاء الفاتورة"}
                            </button>
                          )}
                        </td>
                      </tr>
                      {expandedId === inv.id &&
                        invPayments.map((p) => (
                          <tr key={p.id}>
                            <td colSpan={8}>
                              <span style={{ marginInlineStart: 24 }}>
                                دفعة {p.payment_date} —{" "}
                                {PAYMENT_METHOD_AR[p.method] ?? p.method} —{" "}
                                {money(p.amount, cur)} —{" "}
                                <span
                                  className={`badge ${p.status === "completed" ? "" : "bad"}`}
                                >
                                  {p.status === "cancelled"
                                    ? "معكوسة"
                                    : (STATUS_AR[p.status] ?? p.status)}
                                </span>
                                {p.notes ? ` — ${p.notes}` : ""}
                              </span>{" "}
                              {canReversePayment(p) && (
                                <button
                                  className="btn danger small"
                                  disabled={busyPaymentId === p.id}
                                  onClick={() =>
                                    setReverseTarget({ inv, payment: p })
                                  }
                                >
                                  {busyPaymentId === p.id
                                    ? "جارٍ العكس…"
                                    : "عكس الدفعة"}
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                    </Fragment>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={3}>
                    <b>الإجمالي (بدون الملغاة)</b>
                  </td>
                  <td>
                    <b>
                      {money(
                        rows
                          .filter((r) => r.status !== "cancelled")
                          .reduce((s, r) => s + Number(r.total), 0),
                        cur,
                      )}
                    </b>
                  </td>
                  <td>
                    <b>
                      {money(
                        rows
                          .filter((r) => r.status !== "cancelled")
                          .reduce((s, r) => s + Number(r.paid_amount), 0),
                        cur,
                      )}
                    </b>
                  </td>
                  <td>
                    <b>
                      {money(
                        rows
                          .filter((r) => r.status !== "cancelled")
                          .reduce((s, r) => s + Number(r.remaining_amount), 0),
                        cur,
                      )}
                    </b>
                  </td>
                  <td colSpan={2} />
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>
      {payTarget && (
        <ModalShell
          title={`تسجيل دفعة — فاتورة ${payTarget.invoice_number}`}
          onCancel={() => setPayTarget(null)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void recordPayment();
            }}
          >
            <p style={{ margin: "0 0 14px", lineHeight: 1.8 }}>
              المتبقي على الفاتورة:{" "}
              <b>
                {money(
                  round2(
                    Number(payTarget.total) - Number(payTarget.paid_amount),
                  ),
                  cur,
                )}
              </b>
            </p>
            {payError && <div className="error-box">{payError}</div>}
            {kind === "purchases" &&
              (() => {
                const w = overdraftWarning({
                  movements: payments,
                  method: payMethod,
                  amount: Number(payAmount) || 0,
                  currency: cur,
                });
                return w ? <div className="notice-box">{w}</div> : null;
              })()}
            <div className="form-grid">
              <label className="field">
                مبلغ الدفعة *
                <input
                  className="input"
                  type="number"
                  min="0"
                  step="any"
                  value={payAmount}
                  onChange={(e) => setPayAmount(e.target.value)}
                  required
                  autoFocus
                />
              </label>
              <label className="field">
                طريقة الدفع
                <select
                  className="input"
                  value={payMethod}
                  onChange={(e) => setPayMethod(e.target.value)}
                >
                  <option value="cash">نقدي</option>
                  <option value="bank">تحويل بنكي</option>
                </select>
              </label>
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <button className="btn" disabled={payBusy}>
                {payBusy ? "جارٍ التسجيل…" : "تسجيل الدفعة"}
              </button>
              <button
                type="button"
                className="btn ghost"
                disabled={payBusy}
                onClick={() => setPayTarget(null)}
              >
                إلغاء
              </button>
            </div>
          </form>
        </ModalShell>
      )}

      {reverseTarget && (
        <ReasonDialog
          title="عكس دفعة"
          message={`عكس دفعة ${money(reverseTarget.payment.amount, cur)} على فاتورة ${reverseTarget.inv.invoice_number}؟ سيُرحَّل قيد عكسي وينقص مدفوع الفاتورة، ولن تُحذف الدفعة من السجلات.`}
          confirmLabel="عكس الدفعة"
          reasonLabel="سبب العكس (اختياري)"
          danger
          busy={busyPaymentId === reverseTarget.payment.id}
          onConfirm={(reason) =>
            void reverseOnePayment(
              reverseTarget.inv,
              reverseTarget.payment,
              reason,
            )
          }
          onCancel={() => setReverseTarget(null)}
        />
      )}

      {cancelTarget && (
        <ConfirmDialog
          title="إلغاء فاتورة"
          message={`إلغاء فاتورة ${cancelTarget.invoice_number}؟ سيُعكس قيدها المحاسبي وتُستعاد كميات المخزون، ولن تُحذف من السجلات.`}
          confirmLabel="إلغاء الفاتورة"
          danger
          busy={busyId === cancelTarget.id}
          onConfirm={() => void cancelInvoice(cancelTarget)}
          onCancel={() => setCancelTarget(null)}
        />
      )}
    </div>
  );
}
