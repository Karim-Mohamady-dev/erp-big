"use client";

import { useEffect, useState, type FormEvent } from "react";
import { getSupabase } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";

export default function SettingsPage() {
  const { company, refresh, patchCompany } = useCompany();
  const [form, setForm] = useState({
    name: "",
    legal_name: "",
    tax_number: "",
    commercial_register: "",
    phone: "",
    email: "",
    city: "",
    address: "",
    currency: "EGP",
  });
  const [taxRate, setTaxRate] = useState("14");
  const [invoicePrefix, setInvoicePrefix] = useState("INV-");
  const [purchasePrefix, setPurchasePrefix] = useState("PUR-");
  const [threshold, setThreshold] = useState("50000");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!company) return;
    setForm({
      name: company.name ?? "",
      legal_name: company.legal_name ?? "",
      tax_number: company.tax_number ?? "",
      commercial_register: company.commercial_register ?? "",
      phone: company.phone ?? "",
      email: company.email ?? "",
      city: company.city ?? "",
      address: company.address ?? "",
      currency: company.currency ?? "EGP",
    });
    void (async () => {
      const { data } = await getSupabase()
        .from("settings")
        .select("key, value")
        .eq("company_id", company.id)
        .in("key", ["default_tax_rate", "expense_approval_threshold", "invoice_prefix", "purchase_invoice_prefix"]);
      for (const row of data ?? []) {
        if (row.key === "default_tax_rate") setTaxRate(String(row.value));
        if (row.key === "expense_approval_threshold")
          setThreshold(String(row.value));
        if (row.key === "invoice_prefix") setInvoicePrefix(String(row.value));
        if (row.key === "purchase_invoice_prefix")
          setPurchasePrefix(String(row.value));
      }
    })();
  }, [company]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!company) return;
    setError("");
    setNotice("");
    if (form.name.trim().length < 2) return setError("اسم الشركة مطلوب");
    setBusy(true);
    const supabase = getSupabase();
    const { error: err } = await supabase
      .from("companies")
      .update({
        name: form.name.trim(),
        legal_name: form.legal_name.trim() || null,
        tax_number: form.tax_number.trim() || null,
        commercial_register: form.commercial_register.trim() || null,
        phone: form.phone.trim() || null,
        email: form.email.trim() || null,
        city: form.city.trim() || null,
        address: form.address.trim() || null,
        currency: form.currency,
      })
      .eq("id", company.id);
    if (err) {
      setError(err.message);
      setBusy(false);
      return;
    }
    // اسم الشركة في القائمة الجانبية يتحدث فورًا دون انتظار إعادة الجلب
    patchCompany({
      name: form.name.trim(),
      legal_name: form.legal_name.trim() || null,
      tax_number: form.tax_number.trim() || null,
      commercial_register: form.commercial_register.trim() || null,
      phone: form.phone.trim() || null,
      email: form.email.trim() || null,
      city: form.city.trim() || null,
      address: form.address.trim() || null,
      currency: form.currency,
    });
    const { error: setErr } = await supabase.from("settings").upsert(
      [
        {
          company_id: company.id,
          key: "default_tax_rate",
          value: Number(taxRate) || 0,
          description: "نسبة ضريبة القيمة المضافة %",
        },
        {
          company_id: company.id,
          key: "expense_approval_threshold",
          value: Number(threshold) || 0,
          description: "حد اعتماد المصروفات",
        },
        {
          company_id: company.id,
          key: "invoice_prefix",
          value: invoicePrefix.trim() || "INV-",
          description: "بادئة ترقيم فواتير المبيعات",
        },
        {
          company_id: company.id,
          key: "purchase_invoice_prefix",
          value: purchasePrefix.trim() || "PUR-",
          description: "بادئة ترقيم فواتير المشتريات",
        },
        {
          company_id: company.id,
          key: "currency",
          value: form.currency,
          description: "العملة الافتراضية",
        },
      ],
      { onConflict: "company_id,key" },
    );
    setBusy(false);
    if (setErr) {
      setError(setErr.message);
      return;
    }
    setNotice("تم حفظ الإعدادات بنجاح");
    await refresh();
  }

  if (!company) return null;

  const field = (
    key: keyof typeof form,
    label: string,
    dir?: "ltr",
  ) => (
    <label className="field">
      {label}
      <input
        className="input"
        dir={dir}
        value={form[key]}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
      />
    </label>
  );

  return (
    <div>
      <h1 className="page">الإعدادات</h1>
      <p className="sub">بيانات شركتك وإعدادات النظام</p>
      {error && <div className="error-box">{error}</div>}
      {notice && <div className="notice-box">{notice}</div>}
      <form onSubmit={submit} className="card" style={{ maxWidth: 760 }} autoComplete="off">
        <h3 style={{ marginTop: 0 }}>بيانات الشركة</h3>
        <div className="form-grid">
          {field("name", "اسم الشركة *")}
          {field("legal_name", "الاسم القانوني")}
          {field("tax_number", "الرقم الضريبي", "ltr")}
          {field("commercial_register", "السجل التجاري", "ltr")}
          {field("phone", "الهاتف", "ltr")}
          {field("email", "البريد الإلكتروني", "ltr")}
          {field("city", "المدينة")}
          {field("address", "العنوان")}
          <label className="field">
            العملة
            <select
              className="input"
              value={form.currency}
              onChange={(e) => setForm({ ...form, currency: e.target.value })}
            >
              <option value="EGP">جنيه مصري (EGP)</option>
              <option value="SAR">ريال سعودي (SAR)</option>
              <option value="AED">درهم إماراتي (AED)</option>
              <option value="USD">دولار (USD)</option>
            </select>
          </label>
        </div>
        <h3>إعدادات النظام</h3>
        <div className="form-grid">
          <label className="field">
            نسبة ضريبة القيمة المضافة الافتراضية %
            <input
              className="input"
              type="number"
              min="0"
              step="any"
              value={taxRate}
              onChange={(e) => setTaxRate(e.target.value)}
            />
          </label>
          <label className="field">
            بادئة ترقيم فواتير المبيعات
            <input
              className="input"
              dir="ltr"
              value={invoicePrefix}
              onChange={(e) => setInvoicePrefix(e.target.value)}
            />
          </label>
          <label className="field">
            بادئة ترقيم فواتير المشتريات
            <input
              className="input"
              dir="ltr"
              value={purchasePrefix}
              onChange={(e) => setPurchasePrefix(e.target.value)}
            />
          </label>
          <label className="field">
            حد اعتماد المصروفات (أكبر منه يحتاج موافقة مدير)
            <input
              className="input"
              type="number"
              min="0"
              step="any"
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
            />
          </label>
        </div>
        <button className="btn" disabled={busy}>
          {busy ? "جارٍ الحفظ…" : "حفظ الإعدادات"}
        </button>
      </form>
    </div>
  );
}
