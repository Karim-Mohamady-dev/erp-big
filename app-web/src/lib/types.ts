export interface Company {
  id: string;
  name: string;
  legal_name: string | null;
  owner_id: string | null;
  tax_number: string | null;
  commercial_register: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  currency: string;
  fiscal_year_start_month: number;
  is_active: boolean;
}

export interface Party {
  id: string;
  company_id: string;
  code: string | null;
  name: string;
  contact_person?: string | null;
  phone: string | null;
  whatsapp: string | null;
  email: string | null;
  tax_number: string | null;
  address: string | null;
  city: string | null;
  credit_limit?: number;
  opening_balance: number;
  current_balance: number;
  is_active: boolean;
  notes: string | null;
}

export interface Product {
  id: string;
  company_id: string;
  sku: string | null;
  barcode: string | null;
  name: string;
  category: string | null;
  product_type: "product" | "service" | "raw_material";
  unit: string;
  cost_price: number;
  sale_price: number;
  tax_rate: number;
  quantity_on_hand: number;
  reorder_level: number;
  is_active: boolean;
}

export interface Invoice {
  id: string;
  company_id: string;
  customer_id?: string;
  supplier_id?: string;
  invoice_number: string;
  invoice_date: string;
  due_date: string | null;
  status: string;
  subtotal: number;
  discount_amount: number;
  tax_amount: number;
  total: number;
  paid_amount: number;
  remaining_amount: number;
  notes: string | null;
}

export interface Expense {
  id: string;
  company_id: string;
  category: string | null;
  description: string;
  amount: number;
  tax_amount: number;
  expense_date: string;
  payment_method: string | null;
  status: string;
  paid_amount: number;
}

export interface Approval {
  id: string;
  company_id: string;
  entity_type: string;
  entity_id: string;
  action: string;
  amount: number | null;
  status: string; // pending / approved / rejected / cancelled
  requested_by: string | null;
  approver_id: string | null;
  request_notes: string | null;
  decision_notes: string | null;
  decided_at: string | null;
  created_at: string;
}

export const STATUS_AR: Record<string, string> = {
  pending: "بانتظار الاعتماد",
  pending_approval: "بانتظار الاعتماد",
  approved: "معتمد",
  rejected: "مرفوض",
  draft: "مسودة",
  issued: "صادرة",
  received: "مستلمة",
  partially_paid: "مدفوعة جزئيًا",
  paid: "مدفوعة",
  unpaid: "غير مدفوعة",
  overdue: "متأخرة",
  cancelled: "ملغاة",
  returned: "مرتجعة",
};
