export function money(n: number | null | undefined, currency = "ج.م"): string {
  const v = Number(n ?? 0);
  return `${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

export function num(n: number | null | undefined): string {
  return Number(n ?? 0).toLocaleString("en-US", { maximumFractionDigits: 3 });
}

export function today(): string {
  // التاريخ المحلي (لا UTC): toISOString ترجع تاريخ أمس بين منتصف
  // الليل و02:00 بتوقيت مصر، فيُسجَّل المستند بتاريخ خاطئ.
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function monthStart(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
}

export const round2 = (n: number) => Math.round(n * 100) / 100;

/** تاريخ ISO (YYYY-MM-DD) بصيغة عربية مقروءة، بلا انزلاق منطقة زمنية */
export function dateAr(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("ar-EG", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}
