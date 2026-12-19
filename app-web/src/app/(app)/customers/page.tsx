"use client";

import EntityCrud from "@/components/EntityCrud";

export default function CustomersPage() {
  return (
    <EntityCrud
      table="customers"
      title="العملاء"
      subtitle="كل عملاء شركتك وأرصدتهم"
      searchKeys={["name", "phone", "code", "email"]}
      columns={[
        { key: "name", label: "الاسم" },
        { key: "phone", label: "الهاتف" },
        { key: "city", label: "المدينة" },
        { key: "credit_limit", label: "حد الائتمان", format: "money" },
        { key: "current_balance", label: "الرصيد الحالي", format: "money" },
      ]}
      fields={[
        { key: "name", label: "اسم العميل", required: true },
        { key: "code", label: "كود العميل" },
        { key: "phone", label: "الهاتف", type: "tel", dir: "ltr" },
        { key: "whatsapp", label: "واتساب", type: "tel", dir: "ltr" },
        { key: "email", label: "البريد الإلكتروني", type: "email", dir: "ltr" },
        { key: "tax_number", label: "الرقم الضريبي", dir: "ltr" },
        { key: "city", label: "المدينة" },
        { key: "address", label: "العنوان" },
        { key: "credit_limit", label: "حد الائتمان", type: "number" },
        { key: "opening_balance", label: "رصيد افتتاحي", type: "number" },
      ]}
    />
  );
}
