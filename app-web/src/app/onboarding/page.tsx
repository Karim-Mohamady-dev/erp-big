"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { getSupabase, isConfigured } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import SetupNotice from "@/components/SetupNotice";

export default function OnboardingPage() {
  const router = useRouter();
  const { loading, user, company, refresh, setCompanyId } = useCompany();
  const [name, setName] = useState("");
  const [taxNumber, setTaxNumber] = useState("");
  const [phone, setPhone] = useState("");
  const [city, setCity] = useState("");
  const [currency, setCurrency] = useState("EGP");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isConfigured || loading) return;
    if (!user) router.replace("/login");
    else if (company) router.replace("/dashboard");
  }, [loading, user, company, router]);

  if (!isConfigured) return <SetupNotice />;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    if (name.trim().length < 2) return setError("اسم الشركة مطلوب");
    setBusy(true);
    const supabase = getSupabase();
    // create_company: تنشئ الشركة + الملف الشخصي + عضوية المالك
    // + دليل الحسابات والأدوار والمخزن الرئيسي والإعدادات (seed_company_defaults)
    const { data, error: err } = await supabase.rpc("create_company", {
      p_name: name.trim(),
      p_tax_number: taxNumber.trim() || null,
      p_phone: phone.trim() || null,
      p_city: city.trim() || null,
      p_currency: currency,
    });
    if (err) {
      setError(err.message);
      setBusy(false);
      return;
    }
    if (typeof data === "string") setCompanyId(data);
    await refresh();
    router.replace("/dashboard");
  }

  return (
    <div className="auth-wrap">
      <div className="card auth-card">
        <h1>إنشاء شركتك</h1>
        <p className="sub">
          خطوة واحدة ويصبح النظام جاهزًا: دليل حسابات مصري، أدوار وصلاحيات،
          ومخزن رئيسي يُجهَّز تلقائيًا.
        </p>
        {error && <div className="error-box">{error}</div>}
        <form onSubmit={submit} autoComplete="off">
          <label className="field">
            اسم الشركة *
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="مثال: شركة النور للتجارة"
              required
            />
          </label>
          <div className="form-grid">
            <label className="field">
              الرقم الضريبي
              <input
                className="input"
                dir="ltr"
                value={taxNumber}
                onChange={(e) => setTaxNumber(e.target.value)}
                placeholder="123-456-789"
              />
            </label>
            <label className="field">
              رقم الهاتف
              <input
                className="input"
                dir="ltr"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="01xxxxxxxxx"
              />
            </label>
            <label className="field">
              المدينة
              <input
                className="input"
                value={city}
                onChange={(e) => setCity(e.target.value)}
                placeholder="القاهرة"
              />
            </label>
            <label className="field">
              العملة
              <select
                className="input"
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
              >
                <option value="EGP">جنيه مصري (EGP)</option>
                <option value="SAR">ريال سعودي (SAR)</option>
                <option value="AED">درهم إماراتي (AED)</option>
                <option value="USD">دولار (USD)</option>
              </select>
            </label>
          </div>
          <button
            className="btn"
            style={{ width: "100%", justifyContent: "center" }}
            disabled={busy}
          >
            {busy ? "جارٍ إنشاء الشركة…" : "إنشاء الشركة والبدء"}
          </button>
        </form>
      </div>
    </div>
  );
}
