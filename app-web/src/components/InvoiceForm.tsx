"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { getSupabase } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import { money, round2, today } from "@/lib/format";
import {
  nextInvoiceNumber,
  postJournalEntry,
  purchaseInvoiceLines,
  salesInvoiceLines,
} from "@/lib/accounting";
import type { Party, Product } from "@/lib/types";
import { resolveLineTax } from "@/lib/invoice-tax";

interface Line {
  product_id: string;
  description: string;
  quantity: number;
  unit_price: number;
  tax_rate: number;
}

export default function InvoiceForm({ kind }: { kind: "sales" | "purchases" }) {
  const router = useRouter();
  const { company } = useCompany();
  const [parties, setParties] = useState<Party[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [partyId, setPartyId] = useState("");
  const [date, setDate] = useState(today());
  const [dueDate, setDueDate] = useState("");
  const [discount, setDiscount] = useState(0);
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<Line[]>([
    { product_id: "", description: "", quantity: 1, unit_price: 0, tax_rate: 14 },
  ]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadingData, setLoadingData] = useState(true);
  const [companyTax, setCompanyTax] = useState(14);

  const partyTable = kind === "sales" ? "customers" : "suppliers";

  useEffect(() => {
    if (!company) return;
    setLoadingData(true);
    const supabase = getSupabase();
    void (async () => {
      const [{ data: ps }, { data: prs }, { data: settings }] =
        await Promise.all([
          supabase
            .from(partyTable)
            .select("*")
            .eq("company_id", company.id)
            .eq("is_active", true)
            .order("name"),
          supabase
            .from("products")
            .select("*")
            .eq("company_id", company.id)
            .eq("is_active", true)
            .order("name"),
          supabase
            .from("settings")
            .select("key, value")
            .eq("company_id", company.id)
            .eq("key", "default_tax_rate"),
        ]);
      setParties((ps as Party[]) ?? []);
      setProducts((prs as Product[]) ?? []);
      const tax = Number(settings?.[0]?.value ?? 14);
      if (!Number.isNaN(tax) && tax >= 0) {
        setCompanyTax(tax);
        // السطور الحرة فقط تأخذ ضريبة الشركة؛ سطر منتج مضبوط لا يُلمس
        setLines((ls) =>
          ls.map((l) => (l.product_id ? l : { ...l, tax_rate: tax })),
        );
      }
      setLoadingData(false);
    })();
  }, [company, partyTable]);

  const totals = useMemo(() => {
    const subtotal = round2(
      lines.reduce((s, l) => s + l.quantity * l.unit_price, 0),
    );
    const net = round2(Math.max(subtotal - discount, 0));
    const tax = round2(
      lines.reduce((s, l) => {
        const share = subtotal > 0 ? (l.quantity * l.unit_price) / subtotal : 0;
        return s + net * share * (l.tax_rate / 100);
      }, 0),
    );
    return { subtotal, net, tax, total: round2(net + tax) };
  }, [lines, discount]);

  function pickProduct(idx: number, productId: string) {
    const product = products.find((p) => p.id === productId);
    setLines((ls) =>
      ls.map((l, i) =>
        i === idx
          ? {
              ...l,
              product_id: productId,
              description: product?.name ?? l.description,
              unit_price: product
                ? Number(kind === "sales" ? product.sale_price : product.cost_price)
                : l.unit_price,
              tax_rate: product
                ? resolveLineTax(product.tax_rate, companyTax)
                : l.tax_rate,
            }
          : l,
      ),
    );
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!company) return;
    setError("");
    if (!partyId) {
      setError(kind === "sales" ? "اختر العميل أولًا" : "اختر المورد أولًا");
      return;
    }
    // حرّاس تطابق قيود المخطط حتى لا يفشل الحفظ بخطأ قاعدة بيانات خام:
    // invoice_date NOT NULL، وdue_date >= invoice_date،
    // وdiscount_amount/tax_rate >= 0.
    if (!date) {
      setError("اختر تاريخ الفاتورة");
      return;
    }
    if (dueDate && dueDate < date) {
      setError("تاريخ الاستحقاق لا يمكن أن يسبق تاريخ الفاتورة");
      return;
    }
    if (discount < 0 || discount > totals.subtotal) {
      setError("الخصم لا يمكن أن يكون سالبًا أو أكبر من إجمالي السطور");
      return;
    }
    const valid = lines.filter(
      (l) =>
        l.description.trim() &&
        l.quantity > 0 &&
        l.unit_price >= 0 &&
        l.tax_rate >= 0,
    );
    if (!valid.length) {
      setError("أضف سطرًا واحدًا على الأقل بوصف وكمية");
      return;
    }
    if (totals.total <= 0) {
      setError("إجمالي الفاتورة صفر — لا يمكن ترحيلها محاسبيًا");
      return;
    }
    setBusy(true);
    const supabase = getSupabase();
    const table = kind === "sales" ? "sales_invoices" : "purchase_invoices";
    const itemsTable =
      kind === "sales" ? "sales_invoice_items" : "purchase_invoice_items";
    // ترقيم تسلسلي لكل شركة (بادئة من الإعدادات) مع إعادة محاولة عند التعارض
    let invoice: { id: string } | null = null;
    let invoiceNumber = "";
    let invErr: { message: string } | null = null;
    for (let attempt = 0; attempt < 5 && !invoice; attempt++) {
      invoiceNumber = await nextInvoiceNumber(company.id, kind);
      const res = await supabase
        .from(table)
        .insert({
          company_id: company.id,
          [kind === "sales" ? "customer_id" : "supplier_id"]: partyId,
          invoice_number: invoiceNumber,
          invoice_date: date,
          due_date: dueDate || null,
          status: kind === "sales" ? "issued" : "received",
          currency: company.currency,
          subtotal: totals.subtotal,
          discount_amount: round2(discount),
          tax_amount: totals.tax,
          total: totals.total,
          paid_amount: 0,
          notes: notes || null,
        })
        .select("id")
        .single();
      if (!res.error) invoice = res.data;
      else {
        invErr = res.error;
        const duplicate =
          res.error.message.includes("duplicate") ||
          res.error.message.includes("unique");
        if (!duplicate) break;
      }
    }
    if (!invoice) {
      setError(invErr?.message ?? "تعذّر إنشاء الفاتورة");
      setBusy(false);
      return;
    }

    const { error: itemsErr } = await supabase.from(itemsTable).insert(
      valid.map((l) => {
        const lineNet = round2(l.quantity * l.unit_price);
        const lineTax = round2(lineNet * (l.tax_rate / 100));
        return {
          company_id: company.id,
          invoice_id: invoice.id,
          product_id: l.product_id || null,
          description: l.description.trim(),
          quantity: l.quantity,
          // عمود سعر الوحدة في المخطط: unit_price للمبيعات وunit_cost للمشتريات
          [kind === "sales" ? "unit_price" : "unit_cost"]: l.unit_price,
          discount_amount: 0,
          tax_rate: l.tax_rate,
          tax_amount: lineTax,
          line_total: round2(lineNet + lineTax),
        };
      }),
    );
    if (itemsErr) {
      setError(`حُفظت الفاتورة لكن فشلت السطور: ${itemsErr.message}`);
      setBusy(false);
      return;
    }

    // حركة المخزون + تحديث الكمية
    const { data: warehouse } = await supabase
      .from("warehouses")
      .select("id")
      .eq("company_id", company.id)
      .eq("is_default", true)
      .limit(1)
      .maybeSingle();
    let cogs = 0;
    for (const l of valid) {
      if (!l.product_id) continue;
      const product = products.find((p) => p.id === l.product_id);
      if (!product || product.product_type === "service") continue;
      const delta = kind === "sales" ? -l.quantity : l.quantity;
      if (kind === "sales") cogs = round2(cogs + l.quantity * Number(product.cost_price));
      await supabase
        .from("products")
        .update({
          quantity_on_hand: round2(Number(product.quantity_on_hand) + delta),
        })
        .eq("id", product.id);
      if (warehouse?.id) {
        await supabase.from("stock_movements").insert({
          company_id: company.id,
          product_id: product.id,
          warehouse_id: warehouse.id,
          movement_type: kind === "sales" ? "sale" : "purchase",
          quantity: delta,
          unit_cost:
            kind === "sales" ? Number(product.cost_price) : l.unit_price,
          reference_type: kind === "sales" ? "sales_invoice" : "purchase_invoice",
          reference_id: invoice.id,
        });
      }
    }

    // القيد المحاسبي
    const { error: jeErr } = await postJournalEntry({
      companyId: company.id,
      description: `${kind === "sales" ? "فاتورة مبيعات" : "فاتورة مشتريات"} ${invoiceNumber}`,
      referenceType: kind === "sales" ? "sales_invoice" : "purchase_invoice",
      referenceId: invoice.id,
      entryDate: date,
      lines:
        kind === "sales"
          ? salesInvoiceLines({
              total: totals.total,
              netSubtotal: totals.net,
              tax: totals.tax,
              cogs,
              customerId: partyId,
            })
          : purchaseInvoiceLines({
              total: totals.total,
              netSubtotal: totals.net,
              tax: totals.tax,
              supplierId: partyId,
            }),
    });
    if (jeErr) {
      setError(`حُفظت الفاتورة لكن فشل القيد المحاسبي: ${jeErr}`);
      setBusy(false);
      return;
    }
    router.replace(`/${kind}`);
  }

  const cur = company?.currency === "EGP" ? "ج.م" : (company?.currency ?? "");

  return (
    <div>
      <h1 className="page">
        {kind === "sales" ? "فاتورة مبيعات جديدة" : "فاتورة مشتريات جديدة"}
      </h1>
      <p className="sub">
        عند الحفظ تُرحَّل الفاتورة محاسبيًا وتتحرك كميات المخزون تلقائيًا
      </p>
      {error && <div className="error-box">{error}</div>}
      <form onSubmit={submit} className="card">
        <div className="form-grid">
          <label className="field">
            {kind === "sales" ? "العميل *" : "المورد *"}
            <select
              className="input"
              value={partyId}
              onChange={(e) => setPartyId(e.target.value)}
              required
            >
              <option value="">
                {loadingData
                  ? "جارٍ تحميل البيانات…"
                  : parties.length
                    ? "— اختر —"
                    : kind === "sales"
                      ? "لا عملاء بعد: أضف عميلًا أولًا"
                      : "لا موردين بعد: أضف موردًا أولًا"}
              </option>
              {parties.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            تاريخ الفاتورة
            <input
              className="input"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              required
            />
          </label>
          <label className="field">
            تاريخ الاستحقاق
            <input
              className="input"
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
            />
          </label>
          <label className="field">
            خصم على الفاتورة ({cur})
            <input
              className="input"
              type="number"
              min="0"
              step="any"
              value={discount}
              onChange={(e) => setDiscount(Number(e.target.value) || 0)}
            />
          </label>
        </div>

        <h3>بنود الفاتورة</h3>
        <div className="table-scroll">
          <table className="data">
            <thead>
              <tr>
                <th>المنتج</th>
                <th>الوصف</th>
                <th>الكمية</th>
                <th>سعر الوحدة</th>
                <th>ضريبة %</th>
                <th>الإجمالي</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, idx) => (
                <tr key={idx}>
                  <td>
                    <select
                      className="input"
                      value={l.product_id}
                      onChange={(e) => pickProduct(idx, e.target.value)}
                    >
                      <option value="">{loadingData ? "جارٍ تحميل المنتجات…" : "— بند حر —"}</option>
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} (متوفر {p.quantity_on_hand})
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <input
                      className="input"
                      value={l.description}
                      onChange={(e) =>
                        setLines((ls) =>
                          ls.map((x, i) =>
                            i === idx ? { ...x, description: e.target.value } : x,
                          ),
                        )
                      }
                      placeholder="وصف البند"
                    />
                  </td>
                  <td>
                    <input
                      className="input"
                      type="number"
                      min="0"
                      step="any"
                      value={l.quantity}
                      onChange={(e) =>
                        setLines((ls) =>
                          ls.map((x, i) =>
                            i === idx
                              ? { ...x, quantity: Number(e.target.value) || 0 }
                              : x,
                          ),
                        )
                      }
                    />
                  </td>
                  <td>
                    <input
                      className="input"
                      type="number"
                      min="0"
                      step="any"
                      value={l.unit_price}
                      onChange={(e) =>
                        setLines((ls) =>
                          ls.map((x, i) =>
                            i === idx
                              ? { ...x, unit_price: Number(e.target.value) || 0 }
                              : x,
                          ),
                        )
                      }
                    />
                  </td>
                  <td>
                    <input
                      className="input"
                      type="number"
                      min="0"
                      step="any"
                      value={l.tax_rate}
                      onChange={(e) =>
                        setLines((ls) =>
                          ls.map((x, i) =>
                            i === idx
                              ? { ...x, tax_rate: Number(e.target.value) || 0 }
                              : x,
                          ),
                        )
                      }
                    />
                  </td>
                  <td>{money(round2(l.quantity * l.unit_price), cur)}</td>
                  <td>
                    <button
                      type="button"
                      className="btn danger small"
                      onClick={() =>
                        setLines((ls) => ls.filter((_, i) => i !== idx))
                      }
                    >
                      حذف
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <button
          type="button"
          className="btn ghost small"
          style={{ marginTop: 10 }}
          onClick={() =>
            setLines((ls) => [
              ...ls,
              { product_id: "", description: "", quantity: 1, unit_price: 0, tax_rate: companyTax },
            ])
          }
        >
          + إضافة بند
        </button>

        <div
          style={{
            marginTop: 20,
            display: "grid",
            gap: 6,
            maxWidth: 340,
            marginInlineStart: "auto",
            fontSize: 15,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <span>المجموع قبل الخصم والضريبة</span>
            <b>{money(totals.subtotal, cur)}</b>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <span>الخصم</span>
            <b>{money(discount, cur)}</b>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <span>ضريبة القيمة المضافة</span>
            <b>{money(totals.tax, cur)}</b>
          </div>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              fontSize: 19,
              borderTop: "2px solid var(--line)",
              paddingTop: 8,
            }}
          >
            <span>الإجمالي المستحق</span>
            <b>{money(totals.total, cur)}</b>
          </div>
        </div>

        <label className="field" style={{ marginTop: 16 }}>
          ملاحظات
          <textarea
            className="input"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            rows={2}
          />
        </label>
        <button className="btn" disabled={busy || loadingData}>
          {loadingData
            ? "جارٍ تحميل البيانات…"
            : busy
              ? "جارٍ الحفظ والترحيل…"
              : "حفظ الفاتورة وترحيلها"}
        </button>
      </form>
    </div>
  );
}
