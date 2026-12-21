"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { getSupabase } from "@/lib/supabase";
import { useCompany } from "@/lib/company-context";
import { money, num } from "@/lib/format";
import { ConfirmDialog } from "@/components/Dialog";

export interface FieldDef {
  key: string;
  label: string;
  type?: "text" | "number" | "email" | "tel" | "select" | "date";
  required?: boolean;
  options?: { value: string; label: string }[];
  /** قيمة تُرسل عند ترك الحقل فارغًا بدل null (لأعمدة NOT NULL ذات قيمة افتراضية في المخطط) */
  defaultValue?: string;
  /** قيمة رقمية افتراضية عند ترك الحقل فارغًا (بدل صفر) وتُعبَّأ في نموذج الإنشاء */
  defaultNumber?: number;
  placeholder?: string;
  dir?: "ltr" | "rtl";
}

export interface ColumnDef {
  key: string;
  label: string;
  format?: "money" | "number" | "text";
  labels?: Record<string, string>;
}

type Row = Record<string, string | number | boolean | null>;

export default function EntityCrud({
  table,
  title,
  subtitle,
  fields,
  columns,
  searchKeys,
}: {
  table: string;
  title: string;
  subtitle: string;
  fields: FieldDef[];
  columns: ColumnDef[];
  searchKeys: string[];
}) {
  const { company } = useCompany();
  const [rows, setRows] = useState<Row[]>([]);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<Row | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Row | null>(null);

  const load = useCallback(async () => {
    if (!company) return;
    setLoading(true);
    const { data, error: err } = await getSupabase()
      .from(table)
      .select("*")
      .eq("company_id", company.id)
      .order("created_at", { ascending: false });
    if (err) setError(err.message);
    else setRows((data as Row[]) ?? []);
    setLoading(false);
  }, [company, table]);

  useEffect(() => {
    void load();
  }, [load]);

  function openCreate() {
    setEditing(null);
    const f: Record<string, string> = {};
    for (const field of fields)
      if (field.defaultNumber != null) f[field.key] = String(field.defaultNumber);
    setForm(f);
    setShowForm(true);
  }

  function openEdit(row: Row) {
    setEditing(row);
    const f: Record<string, string> = {};
    for (const field of fields) f[field.key] = String(row[field.key] ?? "");
    setForm(f);
    setShowForm(true);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!company) return;
    setError("");
    const payload: Record<string, string | number | null> = {
      company_id: company.id,
    };
    for (const field of fields) {
      const raw = (form[field.key] ?? "").trim();
      if (field.required && !raw) {
        setError(`${field.label} مطلوب`);
        return;
      }
      if (field.type === "number") {
        const v = raw === "" ? (field.defaultNumber ?? 0) : Number(raw);
        if (Number.isNaN(v) || v < 0) {
          setError(`${field.label}: اكتب رقمًا صحيحًا غير سالب`);
          return;
        }
        payload[field.key] = v;
      } else if (field.type === "select") {
        payload[field.key] = raw || field.options?.[0]?.value || null;
      } else {
        payload[field.key] = raw === "" ? (field.defaultValue ?? null) : raw;
      }
    }
    setBusy(true);
    const supabase = getSupabase();
    const { error: err } = editing
      ? await supabase.from(table).update(payload).eq("id", editing.id as string)
      : await supabase.from(table).insert(payload);
    setBusy(false);
    if (err) {
      setError(err.message);
      return;
    }
    setShowForm(false);
    await load();
  }

  async function remove(row: Row) {
    setPendingDelete(null);
    const { error: err } = await getSupabase()
      .from(table)
      .delete()
      .eq("id", row.id as string);
    if (err) {
      setError(
        err.message.includes("foreign key")
          ? "لا يمكن الحذف: توجد فواتير أو حركات مرتبطة بهذا السجل"
          : err.message,
      );
      return;
    }
    await load();
  }

  const filtered = rows.filter((r) =>
    searchKeys.some((k) =>
      String(r[k] ?? "").toLowerCase().includes(search.trim().toLowerCase()),
    ),
  );
  const cur = company?.currency === "EGP" ? "ج.م" : (company?.currency ?? "");

  return (
    <div>
      <h1 className="page">{title}</h1>
      <p className="sub">{subtitle}</p>
      {error && <div className="error-box">{error}</div>}
      <div className="toolbar">
        <input
          className="input search"
          placeholder="ابحث بالاسم أو الهاتف أو الكود…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <button className="btn" onClick={openCreate}>
          + إضافة جديد
        </button>
      </div>
      <div className="card">
        {loading ? (
          <div className="empty">جارٍ التحميل…</div>
        ) : filtered.length === 0 ? (
          <div className="empty">
            {rows.length === 0
              ? "لا توجد بيانات بعد — اضغط «إضافة جديد» للبدء"
              : "لا نتائج مطابقة لبحثك"}
          </div>
        ) : (
          <div className="table-scroll">
            <table className="data">
              <thead>
                <tr>
                  {columns.map((c) => (
                    <th key={c.key}>{c.label}</th>
                  ))}
                  <th>إجراءات</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((row) => (
                  <tr key={String(row.id)}>
                    {columns.map((c) => (
                      <td key={c.key}>
                        {c.labels
                          ? (c.labels[String(row[c.key] ?? "")] ??
                            String(row[c.key] ?? "—"))
                          : c.format === "money"
                            ? money(Number(row[c.key] ?? 0), cur)
                            : c.format === "number"
                              ? num(Number(row[c.key] ?? 0))
                              : String(row[c.key] ?? "—")}
                      </td>
                    ))}
                    <td style={{ whiteSpace: "nowrap" }}>
                      <button className="btn ghost small" onClick={() => openEdit(row)}>
                        تعديل
                      </button>{" "}
                      <button className="btn danger small" onClick={() => setPendingDelete(row)}>
                        حذف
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
          title="حذف نهائي"
          message={`حذف «${String(pendingDelete.name ?? pendingDelete.full_name ?? "")}» نهائيًا؟ لا يمكن التراجع عن الحذف.`}
          confirmLabel="حذف"
          danger
          onConfirm={() => void remove(pendingDelete)}
          onCancel={() => setPendingDelete(null)}
        />
      )}

      {showForm && (
        <div className="modal-backdrop" onClick={() => setShowForm(false)}>
          <div className="card modal" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginTop: 0 }}>
              {editing ? `تعديل: ${String(editing.name ?? editing.full_name ?? "")}` : `إضافة إلى ${title}`}
            </h3>
            <form onSubmit={submit}>
              <div className="form-grid">
                {fields.map((field) => (
                  <label className="field" key={field.key}>
                    {field.label}
                    {field.required ? " *" : ""}
                    {field.type === "select" ? (
                      <select
                        className="input"
                        value={form[field.key] ?? field.options?.[0]?.value ?? ""}
                        onChange={(e) =>
                          setForm({ ...form, [field.key]: e.target.value })
                        }
                      >
                        {field.options?.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        className="input"
                        type={field.type === "number" ? "number" : (field.type ?? "text")}
                        step={field.type === "number" ? "any" : undefined}
                        min={field.type === "number" ? "0" : undefined}
                        dir={field.dir}
                        placeholder={field.placeholder}
                        value={form[field.key] ?? ""}
                        onChange={(e) =>
                          setForm({ ...form, [field.key]: e.target.value })
                        }
                        required={field.required}
                      />
                    )}
                  </label>
                ))}
              </div>
              <div style={{ display: "flex", gap: 10 }}>
                <button className="btn" disabled={busy}>
                  {busy ? "جارٍ الحفظ…" : "حفظ"}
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
