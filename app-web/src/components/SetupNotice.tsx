export default function SetupNotice() {
  return (
    <div className="auth-wrap">
      <div className="card auth-card">
        <h1>خطوة إعداد واحدة باقية</h1>
        <p className="sub">
          التطبيق مربوط بقاعدة البيانات، لكن المفتاح العام (anon key) غير مضبوط بعد.
        </p>
        <ol style={{ lineHeight: 2, paddingInlineStart: 20 }}>
          <li>افتح Supabase Dashboard ← مشروع «Karim Mohamady»</li>
          <li>Project Settings ← API ← انسخ مفتاح <b>anon / publishable</b></li>
          <li>
            حطه في متغير البيئة <code>NEXT_PUBLIC_SUPABASE_ANON_KEY</code>
            (في ملف <code>.env.local</code> محليًا، أو إعدادات الاستضافة)
          </li>
          <li>أعد تشغيل التطبيق</li>
        </ol>
        <div className="notice-box">
          لا تستخدم مفتاح <b>service_role</b> أبدًا في الواجهة — المفتاح العام فقط،
          والحماية الحقيقية من سياسات RLS في قاعدة البيانات.
        </div>
      </div>
    </div>
  );
}
