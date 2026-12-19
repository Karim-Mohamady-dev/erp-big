"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { getSupabase, isConfigured } from "@/lib/supabase";
import SetupNotice from "./SetupNotice";

export default function AuthForm({ mode }: { mode: "login" | "register" }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  if (!isConfigured) return <SetupNotice />;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setNotice("");
    if (!email.includes("@")) return setError("اكتب بريدًا إلكترونيًا صحيحًا");
    if (password.length < 6) return setError("كلمة المرور 6 أحرف على الأقل");
    setBusy(true);
    const supabase = getSupabase();
    try {
      if (mode === "register") {
        const { data, error: err } = await supabase.auth.signUp({
          email,
          password,
          options: { data: { full_name: name } },
        });
        if (err) throw err;
        if (!data.session) {
          setNotice(
            "تم إنشاء الحساب. لو وصلك بريد تأكيد، فعّل الحساب منه ثم سجّل الدخول.",
          );
          setBusy(false);
          return;
        }
        router.replace("/onboarding");
      } else {
        const { error: err } = await supabase.auth.signInWithPassword({
          email,
          password,
        });
        if (err) throw err;
        router.replace("/dashboard");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "حدث خطأ غير متوقع";
      setError(
        msg.includes("Invalid login credentials")
          ? "البريد أو كلمة المرور غير صحيحة"
          : msg.includes("already registered")
            ? "هذا البريد مسجل بالفعل — سجّل الدخول"
            : msg,
      );
      setBusy(false);
    }
  }

  return (
    <div className="auth-wrap">
      <div className="card auth-card">
        <h1>{mode === "login" ? "تسجيل الدخول" : "إنشاء حساب جديد"}</h1>
        <p className="sub">
          {mode === "login"
            ? "أهلًا بعودتك إلى نظام إدارة شركتك"
            : "ابدأ إدارة شركتك: فواتير، مخزون، محاسبة وتقارير في مكان واحد"}
        </p>
        {error && <div className="error-box">{error}</div>}
        {notice && <div className="notice-box">{notice}</div>}
        <form onSubmit={submit}>
          {mode === "register" && (
            <label className="field">
              الاسم بالكامل
              <input
                className="input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="مثال: أحمد محمد"
                required
              />
            </label>
          )}
          <label className="field">
            البريد الإلكتروني
            <input
              className="input"
              type="email"
              dir="ltr"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@company.com"
              required
            />
          </label>
          <label className="field">
            كلمة المرور
            <input
              className="input"
              type="password"
              dir="ltr"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              required
            />
          </label>
          <button className="btn" style={{ width: "100%", justifyContent: "center" }} disabled={busy}>
            {busy ? "جارٍ التنفيذ…" : mode === "login" ? "دخول" : "إنشاء الحساب"}
          </button>
        </form>
        <p style={{ textAlign: "center", marginTop: 18, fontSize: 14 }}>
          {mode === "login" ? (
            <>ليس لديك حساب؟ <Link href="/register">إنشاء حساب</Link></>
          ) : (
            <>لديك حساب بالفعل؟ <Link href="/login">تسجيل الدخول</Link></>
          )}
        </p>
      </div>
    </div>
  );
}
