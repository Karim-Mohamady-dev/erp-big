"use client";

import EntityCrud from "@/components/EntityCrud";

export default function ProductsPage() {
  return (
    <EntityCrud
      table="products"
      title="المنتجات والمخزون"
      subtitle="أصنافك وأسعارها والكميات المتوفرة"
      searchKeys={["name", "sku", "barcode", "category"]}
      columns={[
        { key: "name", label: "المنتج" },
        { key: "sku", label: "الكود" },
        { key: "category", label: "التصنيف" },
        { key: "cost_price", label: "سعر التكلفة", format: "money" },
        { key: "sale_price", label: "سعر البيع", format: "money" },
        { key: "quantity_on_hand", label: "المتوفر", format: "number" },
        { key: "reorder_level", label: "حد الطلب", format: "number" },
      ]}
      fields={[
        { key: "name", label: "اسم المنتج", required: true },
        { key: "sku", label: "كود الصنف (SKU)" },
        { key: "barcode", label: "الباركود", dir: "ltr" },
        { key: "category", label: "التصنيف" },
        {
          key: "product_type",
          label: "النوع",
          type: "select",
          options: [
            { value: "product", label: "منتج" },
            { value: "service", label: "خدمة" },
            { value: "raw_material", label: "مادة خام" },
          ],
        },
        // unit في المخطط NOT NULL بقيمة افتراضية 'قطعة' — إرسال null يفشل الحفظ
        { key: "unit", label: "الوحدة", placeholder: "قطعة", defaultValue: "قطعة" },
        { key: "cost_price", label: "سعر التكلفة", type: "number" },
        { key: "sale_price", label: "سعر البيع", type: "number" },
        { key: "tax_rate", label: "نسبة الضريبة %", type: "number", defaultNumber: 14, placeholder: "14" },
        { key: "quantity_on_hand", label: "الكمية المتوفرة", type: "number" },
        { key: "reorder_level", label: "حد إعادة الطلب", type: "number" },
      ]}
    />
  );
}
