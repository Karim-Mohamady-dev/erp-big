-- ============================================================================
-- نظام ERP متعدد الشركات (Multi-Tenant) — شركات صغيرة ومتوسطة في مصر
-- قاعدة البيانات: PostgreSQL على Supabase
-- ----------------------------------------------------------------------------
-- طريقة الاستخدام:
--   1) افتح Supabase Dashboard → SQL Editor والصق هذا الملف كاملاً ثم Run.
--      (أو شغّله بأي عميل psql متصل بقاعدة Supabase.)
--   2) بعد إنشاء شركة جديدة، استدعِ الدالة:
--        select public.seed_company_defaults('<company-uuid>');
--      لزرع دليل الحسابات المصري القياسي + الأدوار الافتراضية + مخزن رئيسي.
--
-- ملاحظات معمارية:
--   * كل جدول خاص بشركة (tenant table) فيه company_id مرتبط بـ companies،
--     وRow Level Security مفعّلة عليه: المستخدم لا يرى إلا شركاته
--     (عبر company_members و auth.uid()).
--   * profiles مرتبطة بـ auth.users الخاصة بـ Supabase Auth؛ لذلك هذا
--     الملف يفترض وجود schema باسم auth (موجودة افتراضياً في Supabase).
--   * المبالغ numeric(14,2)، والكميات numeric(14,3)، والعملة الافتراضية EGP.
--   * مفاتيح مركّبة (id, company_id) على الجداول الأم، ومفاتيح خارجية
--     مركّبة في الجداول التابعة، حتى يستحيل ربط سجل بشركة وسجل تابع
--     بشركة أخرى حتى لو تجاوز التطبيق فحوصاته.
--   * يتطلب PostgreSQL 15+ (إصدارات Supabase الحالية) بسبب صيغة
--     ON DELETE SET NULL (column) في المفاتيح المركّبة.
--   * مفتاح service_role في Supabase يتجاوز RLS — استخدمه في الخادم فقط،
--     ولا تعرّضه أبداً في المتصفح.
-- ============================================================================

create extension if not exists pgcrypto;   -- gen_random_uuid()

-- ============================================================================
-- 1) الشركات والمستخدمون والأدوار والعضويات
-- ============================================================================

create table public.companies (
    id                      uuid primary key default gen_random_uuid(),
    name                    text not null,
    legal_name              text,                          -- الاسم القانوني
    owner_id                uuid references auth.users (id) on delete set null,
    tax_number              text,                          -- الرقم الضريبي / رقم التسجيل الضريبي
    commercial_register     text,                          -- السجل التجاري
    email                   text,
    phone                   text,
    address                 text,
    city                    text,
    country                 text not null default 'EG',
    currency                char(3) not null default 'EGP',
    fiscal_year_start_month smallint not null default 1
                            check (fiscal_year_start_month between 1 and 12),
    is_active               boolean not null default true,
    created_at              timestamptz not null default now(),
    updated_at              timestamptz not null default now()
);
create unique index companies_tax_number_key
    on public.companies (tax_number) where tax_number is not null;
create index companies_owner_id_idx on public.companies (owner_id);

-- ملف المستخدم: صف واحد لكل مستخدم في Supabase Auth
create table public.profiles (
    id          uuid primary key references auth.users (id) on delete cascade,
    full_name   text,
    phone       text,
    avatar_url  text,
    locale      text not null default 'ar-EG',
    is_active   boolean not null default true,
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now()
);

-- الأدوار لكل شركة (مالك، مدير، محاسب، مبيعات...) مع صلاحيات JSON
create table public.roles (
    id              uuid primary key default gen_random_uuid(),
    company_id      uuid not null references public.companies (id) on delete cascade,
    name            text not null,               -- slug: owner / admin / accountant ...
    display_name_ar text,                        -- الاسم المعروض بالعربية
    description     text,
    permissions     jsonb not null default '[]'::jsonb,  -- مثال: ["invoices.create","reports.view"]
    is_system       boolean not null default false,
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now(),
    unique (company_id, name),
    unique (id, company_id)
);
create index roles_company_id_idx on public.roles (company_id);

-- عضوية مستخدم في شركة بدور معيّن (قلب نظام تعدد الشركات)
create table public.company_members (
    id          uuid primary key default gen_random_uuid(),
    company_id  uuid not null references public.companies (id) on delete cascade,
    user_id     uuid not null references public.profiles (id) on delete cascade,
    role_id     uuid,
    status      text not null default 'active'
                check (status in ('invited', 'active', 'suspended')),
    invited_by  uuid references public.profiles (id) on delete set null,
    joined_at   timestamptz,
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now(),
    unique (company_id, user_id),
    -- الدور يجب أن ينتمي لنفس الشركة
    foreign key (role_id, company_id)
        references public.roles (id, company_id) on delete set null (role_id)
);
create index company_members_company_id_idx on public.company_members (company_id);
create index company_members_user_id_idx    on public.company_members (user_id);
create index company_members_role_id_idx    on public.company_members (role_id);

-- ============================================================================
-- 2) المحاسبة: دليل الحسابات والقيود اليومية
-- ============================================================================

create table public.chart_of_accounts (
    id             uuid primary key default gen_random_uuid(),
    company_id     uuid not null references public.companies (id) on delete cascade,
    code           text not null,                -- كود الحساب: 1010، 1020 ...
    name_ar        text not null,                -- اسم الحساب بالعربية
    name_en        text,
    account_type   text not null
                   check (account_type in ('asset', 'liability', 'equity', 'revenue', 'expense')),
    normal_balance text not null
                   check (normal_balance in ('debit', 'credit')),
    parent_id      uuid,
    level          smallint not null default 1 check (level >= 1),
    is_system      boolean not null default false,
    is_active      boolean not null default true,
    created_at     timestamptz not null default now(),
    updated_at     timestamptz not null default now(),
    unique (company_id, code),
    unique (id, company_id),
    check (parent_id is null or parent_id <> id),
    foreign key (parent_id, company_id)
        references public.chart_of_accounts (id, company_id) on delete set null (parent_id)
);
create index chart_of_accounts_company_id_idx on public.chart_of_accounts (company_id);
create index chart_of_accounts_parent_id_idx  on public.chart_of_accounts (parent_id);
create index chart_of_accounts_type_idx       on public.chart_of_accounts (company_id, account_type);

create table public.journal_entries (
    id                uuid primary key default gen_random_uuid(),
    company_id        uuid not null references public.companies (id) on delete cascade,
    entry_number      text not null,             -- رقم القيد داخل الشركة
    entry_date        date not null default current_date,
    description       text,                      -- البيان
    reference_type    text,                      -- مصدر القيد: sales_invoice / payment / manual ...
    reference_id      uuid,                      -- معرف المستند المصدر (بدون FK لأنه متعدد الأنواع)
    status            text not null default 'draft'
                      check (status in ('draft', 'posted', 'reversed', 'cancelled')),
    total_debit       numeric(14,2) not null default 0 check (total_debit >= 0),
    total_credit      numeric(14,2) not null default 0 check (total_credit >= 0),
    reversed_entry_id uuid,                      -- القيد العكسي إن وُجد
    created_by        uuid references public.profiles (id) on delete set null,
    posted_by         uuid references public.profiles (id) on delete set null,
    posted_at         timestamptz,
    created_at        timestamptz not null default now(),
    updated_at        timestamptz not null default now(),
    unique (company_id, entry_number),
    unique (id, company_id),
    foreign key (reversed_entry_id, company_id)
        references public.journal_entries (id, company_id) on delete set null (reversed_entry_id)
);
create index journal_entries_company_id_idx on public.journal_entries (company_id);
create index journal_entries_date_idx       on public.journal_entries (company_id, entry_date);
create index journal_entries_status_idx     on public.journal_entries (company_id, status);
create index journal_entries_reference_idx  on public.journal_entries (reference_type, reference_id);

-- سطور القيد: مدين أو دائن، ولا يمكن أن يكونا معاً أكبر من صفر.
-- توازن القيد (مجموع المدين = مجموع الدائن) مسؤولية التطبيق أساساً عند
-- الحفظ، ويوجد trigger اختياري أسفل الملف يتحقق منه لحظة الترحيل (post)
-- فيرفض ترحيل أي قيد غير متوازن أو بلا سطور.
create table public.journal_lines (
    id          uuid primary key default gen_random_uuid(),
    company_id  uuid not null references public.companies (id) on delete cascade,
    entry_id    uuid not null,
    account_id  uuid not null,
    debit       numeric(14,2) not null default 0 check (debit >= 0),
    credit      numeric(14,2) not null default 0 check (credit >= 0),
    description text,
    customer_id uuid,                            -- اختياري: ربط السطر بعميل/مورد للتحليل
    supplier_id uuid,
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now(),
    check (not (debit > 0 and credit > 0)),     -- ليس مديناً ودائناً معاً
    check (debit > 0 or credit > 0),            -- سطر صفري ممنوع
    foreign key (entry_id, company_id)
        references public.journal_entries (id, company_id) on delete cascade,
    foreign key (account_id, company_id)
        references public.chart_of_accounts (id, company_id) on delete restrict
);
create index journal_lines_company_id_idx on public.journal_lines (company_id);
create index journal_lines_entry_id_idx   on public.journal_lines (entry_id);
create index journal_lines_account_id_idx on public.journal_lines (account_id);

-- ============================================================================
-- 3) العملاء والموردون
-- ============================================================================

create table public.customers (
    id                  uuid primary key default gen_random_uuid(),
    company_id          uuid not null references public.companies (id) on delete cascade,
    code                text,                    -- كود العميل داخل الشركة
    name                text not null,
    phone               text,
    whatsapp            text,
    email               text,
    tax_number          text,
    commercial_register text,
    address             text,
    city                text,
    credit_limit        numeric(14,2) not null default 0 check (credit_limit >= 0),
    opening_balance     numeric(14,2) not null default 0,
    current_balance     numeric(14,2) not null default 0,  -- موجب = مدين للشركة
    is_active           boolean not null default true,
    notes               text,
    created_at          timestamptz not null default now(),
    updated_at          timestamptz not null default now(),
    unique (id, company_id)
);
create unique index customers_code_key
    on public.customers (company_id, code) where code is not null;
create unique index customers_tax_number_key
    on public.customers (company_id, tax_number) where tax_number is not null;
create index customers_company_id_idx on public.customers (company_id);
create index customers_phone_idx      on public.customers (company_id, phone);

create table public.suppliers (
    id                  uuid primary key default gen_random_uuid(),
    company_id          uuid not null references public.companies (id) on delete cascade,
    code                text,
    name                text not null,
    contact_person      text,
    phone               text,
    whatsapp            text,
    email               text,
    tax_number          text,
    commercial_register text,
    address             text,
    city                text,
    opening_balance     numeric(14,2) not null default 0,
    current_balance     numeric(14,2) not null default 0,  -- موجب = مستحق للمورد
    is_active           boolean not null default true,
    notes               text,
    created_at          timestamptz not null default now(),
    updated_at          timestamptz not null default now(),
    unique (id, company_id)
);
create unique index suppliers_code_key
    on public.suppliers (company_id, code) where code is not null;
create unique index suppliers_tax_number_key
    on public.suppliers (company_id, tax_number) where tax_number is not null;
create index suppliers_company_id_idx on public.suppliers (company_id);
create index suppliers_phone_idx      on public.suppliers (company_id, phone);

-- ربط سطور القيود بعميل/مورد من نفس الشركة (بعد إنشاء الجدولين)
alter table public.journal_lines
    add constraint journal_lines_customer_fk
        foreign key (customer_id, company_id)
        references public.customers (id, company_id) on delete set null (customer_id),
    add constraint journal_lines_supplier_fk
        foreign key (supplier_id, company_id)
        references public.suppliers (id, company_id) on delete set null (supplier_id);
create index journal_lines_customer_id_idx on public.journal_lines (customer_id);
create index journal_lines_supplier_id_idx on public.journal_lines (supplier_id);

-- ============================================================================
-- 4) المنتجات والمخازن وحركات المخزون
-- ============================================================================

create table public.products (
    id               uuid primary key default gen_random_uuid(),
    company_id       uuid not null references public.companies (id) on delete cascade,
    sku              text,                       -- كود الصنف
    barcode          text,
    name             text not null,
    description      text,
    category         text,
    product_type     text not null default 'product'
                     check (product_type in ('product', 'service', 'raw_material')),
    unit             text not null default 'قطعة',
    cost_price       numeric(14,2) not null default 0 check (cost_price >= 0),
    sale_price       numeric(14,2) not null default 0 check (sale_price >= 0),
    tax_rate         numeric(5,2) not null default 14.00 check (tax_rate >= 0),  -- ضريبة القيمة المضافة %
    quantity_on_hand numeric(14,3) not null default 0,
    reorder_level    numeric(14,3) not null default 0 check (reorder_level >= 0),
    is_active        boolean not null default true,
    created_at       timestamptz not null default now(),
    updated_at       timestamptz not null default now(),
    unique (id, company_id)
);
create unique index products_sku_key
    on public.products (company_id, sku) where sku is not null;
create unique index products_barcode_key
    on public.products (company_id, barcode) where barcode is not null;
create index products_company_id_idx on public.products (company_id);
create index products_category_idx   on public.products (company_id, category);

create table public.warehouses (
    id          uuid primary key default gen_random_uuid(),
    company_id  uuid not null references public.companies (id) on delete cascade,
    code        text,
    name        text not null,
    address     text,
    city        text,
    is_default  boolean not null default false,
    is_active   boolean not null default true,
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now(),
    unique (id, company_id)
);
create unique index warehouses_code_key
    on public.warehouses (company_id, code) where code is not null;
-- مخزن افتراضي واحد فقط لكل شركة
create unique index warehouses_one_default_key
    on public.warehouses (company_id) where is_default;
create index warehouses_company_id_idx on public.warehouses (company_id);

create table public.stock_movements (
    id             uuid primary key default gen_random_uuid(),
    company_id     uuid not null references public.companies (id) on delete cascade,
    product_id     uuid not null,
    warehouse_id   uuid not null,
    movement_type  text not null
                   check (movement_type in ('in', 'out', 'adjustment',
                                            'transfer_in', 'transfer_out',
                                            'sale', 'purchase',
                                            'sale_return', 'purchase_return')),
    quantity       numeric(14,3) not null check (quantity <> 0),  -- الإشارة حسب نوع الحركة
    unit_cost      numeric(14,2) not null default 0 check (unit_cost >= 0),
    total_cost     numeric(14,2) generated always as (abs(quantity) * unit_cost) stored,
    reference_type text,                         -- sales_invoice / purchase_invoice / manual ...
    reference_id   uuid,
    movement_date  timestamptz not null default now(),
    notes          text,
    created_by     uuid references public.profiles (id) on delete set null,
    created_at     timestamptz not null default now(),
    updated_at     timestamptz not null default now(),
    foreign key (product_id, company_id)
        references public.products (id, company_id) on delete restrict,
    foreign key (warehouse_id, company_id)
        references public.warehouses (id, company_id) on delete restrict
);
create index stock_movements_company_id_idx   on public.stock_movements (company_id);
create index stock_movements_product_id_idx   on public.stock_movements (product_id);
create index stock_movements_warehouse_id_idx on public.stock_movements (warehouse_id);
create index stock_movements_date_idx         on public.stock_movements (company_id, movement_date);
create index stock_movements_reference_idx    on public.stock_movements (reference_type, reference_id);

-- ============================================================================
-- 5) فواتير المبيعات والمشتريات
-- ============================================================================

create table public.sales_invoices (
    id             uuid primary key default gen_random_uuid(),
    company_id     uuid not null references public.companies (id) on delete cascade,
    customer_id    uuid not null,
    warehouse_id   uuid,
    invoice_number text not null,
    invoice_date   date not null default current_date,
    due_date       date,
    status         text not null default 'draft'
                   check (status in ('draft', 'issued', 'partially_paid',
                                     'paid', 'overdue', 'cancelled', 'returned')),
    currency       char(3) not null default 'EGP',
    subtotal       numeric(14,2) not null default 0 check (subtotal >= 0),
    discount_amount numeric(14,2) not null default 0 check (discount_amount >= 0),
    tax_amount     numeric(14,2) not null default 0 check (tax_amount >= 0),
    total          numeric(14,2) not null default 0 check (total >= 0),
    paid_amount    numeric(14,2) not null default 0 check (paid_amount >= 0),
    remaining_amount numeric(14,2) generated always as (total - paid_amount) stored,
    notes          text,
    created_by     uuid references public.profiles (id) on delete set null,
    created_at     timestamptz not null default now(),
    updated_at     timestamptz not null default now(),
    unique (company_id, invoice_number),
    unique (id, company_id),
    check (due_date is null or due_date >= invoice_date),
    foreign key (customer_id, company_id)
        references public.customers (id, company_id) on delete restrict,
    foreign key (warehouse_id, company_id)
        references public.warehouses (id, company_id) on delete set null (warehouse_id)
);
create index sales_invoices_company_id_idx  on public.sales_invoices (company_id);
create index sales_invoices_customer_id_idx on public.sales_invoices (customer_id);
create index sales_invoices_warehouse_id_idx on public.sales_invoices (warehouse_id);
create index sales_invoices_date_idx        on public.sales_invoices (company_id, invoice_date);
create index sales_invoices_status_idx      on public.sales_invoices (company_id, status);
create index sales_invoices_due_date_idx    on public.sales_invoices (company_id, due_date);

create table public.sales_invoice_items (
    id              uuid primary key default gen_random_uuid(),
    company_id      uuid not null references public.companies (id) on delete cascade,
    invoice_id      uuid not null,
    product_id      uuid,                        -- فارغ لسطر خدمة/وصف حر
    description     text not null,
    quantity        numeric(14,3) not null check (quantity > 0),
    unit_price      numeric(14,2) not null default 0 check (unit_price >= 0),
    discount_amount numeric(14,2) not null default 0 check (discount_amount >= 0),
    tax_rate        numeric(5,2) not null default 0 check (tax_rate >= 0),
    tax_amount      numeric(14,2) not null default 0 check (tax_amount >= 0),
    line_total      numeric(14,2) not null default 0,  -- يحسبه التطبيق: الكمية×السعر − الخصم + الضريبة
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now(),
    foreign key (invoice_id, company_id)
        references public.sales_invoices (id, company_id) on delete cascade,
    foreign key (product_id, company_id)
        references public.products (id, company_id) on delete set null (product_id)
);
create index sales_invoice_items_company_id_idx on public.sales_invoice_items (company_id);
create index sales_invoice_items_invoice_id_idx on public.sales_invoice_items (invoice_id);
create index sales_invoice_items_product_id_idx on public.sales_invoice_items (product_id);

create table public.purchase_invoices (
    id              uuid primary key default gen_random_uuid(),
    company_id      uuid not null references public.companies (id) on delete cascade,
    supplier_id     uuid not null,
    warehouse_id    uuid,
    invoice_number  text not null,               -- رقم فاتورة المورد أو رقم داخلي
    invoice_date    date not null default current_date,
    due_date        date,
    status          text not null default 'draft'
                    check (status in ('draft', 'received', 'partially_paid',
                                      'paid', 'overdue', 'cancelled', 'returned')),
    currency        char(3) not null default 'EGP',
    subtotal        numeric(14,2) not null default 0 check (subtotal >= 0),
    discount_amount numeric(14,2) not null default 0 check (discount_amount >= 0),
    tax_amount      numeric(14,2) not null default 0 check (tax_amount >= 0),
    total           numeric(14,2) not null default 0 check (total >= 0),
    paid_amount     numeric(14,2) not null default 0 check (paid_amount >= 0),
    remaining_amount numeric(14,2) generated always as (total - paid_amount) stored,
    notes           text,
    created_by      uuid references public.profiles (id) on delete set null,
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now(),
    unique (company_id, invoice_number),
    unique (id, company_id),
    check (due_date is null or due_date >= invoice_date),
    foreign key (supplier_id, company_id)
        references public.suppliers (id, company_id) on delete restrict,
    foreign key (warehouse_id, company_id)
        references public.warehouses (id, company_id) on delete set null (warehouse_id)
);
create index purchase_invoices_company_id_idx   on public.purchase_invoices (company_id);
create index purchase_invoices_supplier_id_idx  on public.purchase_invoices (supplier_id);
create index purchase_invoices_warehouse_id_idx on public.purchase_invoices (warehouse_id);
create index purchase_invoices_date_idx         on public.purchase_invoices (company_id, invoice_date);
create index purchase_invoices_status_idx       on public.purchase_invoices (company_id, status);
create index purchase_invoices_due_date_idx     on public.purchase_invoices (company_id, due_date);

create table public.purchase_invoice_items (
    id              uuid primary key default gen_random_uuid(),
    company_id      uuid not null references public.companies (id) on delete cascade,
    invoice_id      uuid not null,
    product_id      uuid,
    description     text not null,
    quantity        numeric(14,3) not null check (quantity > 0),
    unit_cost       numeric(14,2) not null default 0 check (unit_cost >= 0),
    discount_amount numeric(14,2) not null default 0 check (discount_amount >= 0),
    tax_rate        numeric(5,2) not null default 0 check (tax_rate >= 0),
    tax_amount      numeric(14,2) not null default 0 check (tax_amount >= 0),
    line_total      numeric(14,2) not null default 0,
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now(),
    foreign key (invoice_id, company_id)
        references public.purchase_invoices (id, company_id) on delete cascade,
    foreign key (product_id, company_id)
        references public.products (id, company_id) on delete set null (product_id)
);
create index purchase_invoice_items_company_id_idx on public.purchase_invoice_items (company_id);
create index purchase_invoice_items_invoice_id_idx on public.purchase_invoice_items (invoice_id);
create index purchase_invoice_items_product_id_idx on public.purchase_invoice_items (product_id);

-- ============================================================================
-- 6) المصروفات والمدفوعات (قبض وصرف)
-- ============================================================================

create table public.expenses (
    id              uuid primary key default gen_random_uuid(),
    company_id      uuid not null references public.companies (id) on delete cascade,
    account_id      uuid,                        -- حساب المصروف في دليل الحسابات
    supplier_id     uuid,
    category        text,                        -- إيجار / مرافق / نقل / تسويق ...
    description     text not null,
    amount          numeric(14,2) not null check (amount > 0),
    tax_amount      numeric(14,2) not null default 0 check (tax_amount >= 0),
    expense_date    date not null default current_date,
    payment_method  text check (payment_method in ('cash', 'bank', 'transfer',
                                                   'card', 'cheque', 'wallet', 'other')),
    status          text not null default 'unpaid'
                    check (status in ('pending_approval', 'unpaid', 'partially_paid', 'paid', 'cancelled')),
    paid_amount     numeric(14,2) not null default 0 check (paid_amount >= 0),
    attachment_url  text,                        -- صورة الفاتورة/الإيصال في Supabase Storage
    created_by      uuid references public.profiles (id) on delete set null,
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now(),
    unique (id, company_id),
    foreign key (account_id, company_id)
        references public.chart_of_accounts (id, company_id) on delete set null (account_id),
    foreign key (supplier_id, company_id)
        references public.suppliers (id, company_id) on delete set null (supplier_id)
);
create index expenses_company_id_idx  on public.expenses (company_id);
create index expenses_account_id_idx  on public.expenses (account_id);
create index expenses_supplier_id_idx on public.expenses (supplier_id);
create index expenses_date_idx        on public.expenses (company_id, expense_date);
create index expenses_status_idx      on public.expenses (company_id, status);
create index expenses_category_idx    on public.expenses (company_id, category);

create table public.payments (
    id                  uuid primary key default gen_random_uuid(),
    company_id          uuid not null references public.companies (id) on delete cascade,
    direction           text not null
                        check (direction in ('receipt', 'payment')),  -- قبض من عميل / صرف لمورد
    customer_id         uuid,
    supplier_id         uuid,
    sales_invoice_id    uuid,
    purchase_invoice_id uuid,
    expense_id          uuid,
    amount              numeric(14,2) not null check (amount > 0),
    currency            char(3) not null default 'EGP',
    payment_date        date not null default current_date,
    method              text not null default 'cash'
                        check (method in ('cash', 'bank', 'transfer',
                                          'card', 'cheque', 'wallet', 'other')),
    reference           text,                    -- رقم الشيك / رقم التحويل / رقم الإيصال
    status              text not null default 'completed'
                        check (status in ('pending', 'completed', 'cancelled', 'bounced')),
    notes               text,
    created_by          uuid references public.profiles (id) on delete set null,
    created_at          timestamptz not null default now(),
    updated_at          timestamptz not null default now(),
    -- القبض لعميل والصرف لمورد (عند تحديد الطرف)
    check (direction <> 'receipt' or supplier_id is null),
    check (direction <> 'payment' or customer_id is null),
    foreign key (customer_id, company_id)
        references public.customers (id, company_id) on delete restrict,
    foreign key (supplier_id, company_id)
        references public.suppliers (id, company_id) on delete restrict,
    foreign key (sales_invoice_id, company_id)
        references public.sales_invoices (id, company_id) on delete set null (sales_invoice_id),
    foreign key (purchase_invoice_id, company_id)
        references public.purchase_invoices (id, company_id) on delete set null (purchase_invoice_id),
    foreign key (expense_id, company_id)
        references public.expenses (id, company_id) on delete set null (expense_id)
);
create index payments_company_id_idx          on public.payments (company_id);
create index payments_customer_id_idx         on public.payments (customer_id);
create index payments_supplier_id_idx         on public.payments (supplier_id);
create index payments_sales_invoice_id_idx    on public.payments (sales_invoice_id);
create index payments_purchase_invoice_id_idx on public.payments (purchase_invoice_id);
create index payments_expense_id_idx          on public.payments (expense_id);
create index payments_date_idx                on public.payments (company_id, payment_date);
create index payments_status_idx              on public.payments (company_id, status);

-- ============================================================================
-- 7) الموظفون والرواتب
-- ============================================================================

create table public.employees (
    id              uuid primary key default gen_random_uuid(),
    company_id      uuid not null references public.companies (id) on delete cascade,
    code            text,                        -- الكود الوظيفي
    full_name       text not null,
    national_id     text,                        -- الرقم القومي
    phone           text,
    email           text,
    job_title       text,
    department      text,
    hire_date       date,
    termination_date date,
    base_salary     numeric(14,2) not null default 0 check (base_salary >= 0),
    status          text not null default 'active'
                    check (status in ('active', 'on_leave', 'suspended', 'terminated')),
    bank_name       text,
    bank_account    text,
    notes           text,
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now(),
    unique (id, company_id),
    check (termination_date is null or hire_date is null
           or termination_date >= hire_date)
);
create unique index employees_code_key
    on public.employees (company_id, code) where code is not null;
create unique index employees_national_id_key
    on public.employees (company_id, national_id) where national_id is not null;
create index employees_company_id_idx on public.employees (company_id);
create index employees_status_idx     on public.employees (company_id, status);
create index employees_department_idx on public.employees (company_id, department);

create table public.payroll_runs (
    id               uuid primary key default gen_random_uuid(),
    company_id       uuid not null references public.companies (id) on delete cascade,
    period_start     date not null,
    period_end       date not null,
    status           text not null default 'draft'
                     check (status in ('draft', 'approved', 'paid', 'cancelled')),
    total_gross      numeric(14,2) not null default 0 check (total_gross >= 0),
    total_deductions numeric(14,2) not null default 0 check (total_deductions >= 0),
    total_net        numeric(14,2) not null default 0 check (total_net >= 0),
    paid_at          timestamptz,
    created_by       uuid references public.profiles (id) on delete set null,
    approved_by      uuid references public.profiles (id) on delete set null,
    created_at       timestamptz not null default now(),
    updated_at       timestamptz not null default now(),
    unique (company_id, period_start, period_end),
    unique (id, company_id),
    check (period_end >= period_start)
);
create index payroll_runs_company_id_idx on public.payroll_runs (company_id);
create index payroll_runs_period_idx     on public.payroll_runs (company_id, period_start);
create index payroll_runs_status_idx     on public.payroll_runs (company_id, status);

create table public.payroll_items (
    id               uuid primary key default gen_random_uuid(),
    company_id       uuid not null references public.companies (id) on delete cascade,
    payroll_run_id   uuid not null,
    employee_id      uuid not null,
    base_salary      numeric(14,2) not null default 0 check (base_salary >= 0),
    allowances       numeric(14,2) not null default 0 check (allowances >= 0),
    overtime         numeric(14,2) not null default 0 check (overtime >= 0),
    bonuses          numeric(14,2) not null default 0 check (bonuses >= 0),
    deductions       numeric(14,2) not null default 0 check (deductions >= 0),
    tax_amount       numeric(14,2) not null default 0 check (tax_amount >= 0),      -- ضريبة كسب العمل
    insurance_amount numeric(14,2) not null default 0 check (insurance_amount >= 0), -- التأمينات الاجتماعية
    net_salary       numeric(14,2) not null default 0 check (net_salary >= 0),
    status           text not null default 'pending'
                     check (status in ('pending', 'paid', 'cancelled')),
    paid_at          timestamptz,
    notes            text,
    created_at       timestamptz not null default now(),
    updated_at       timestamptz not null default now(),
    unique (payroll_run_id, employee_id),
    foreign key (payroll_run_id, company_id)
        references public.payroll_runs (id, company_id) on delete cascade,
    foreign key (employee_id, company_id)
        references public.employees (id, company_id) on delete restrict
);
create index payroll_items_company_id_idx     on public.payroll_items (company_id);
create index payroll_items_payroll_run_id_idx on public.payroll_items (payroll_run_id);
create index payroll_items_employee_id_idx    on public.payroll_items (employee_id);

-- ============================================================================
-- 8) الموافقات وسجل التدقيق والإعدادات
-- ============================================================================

create table public.approvals (
    id            uuid primary key default gen_random_uuid(),
    company_id    uuid not null references public.companies (id) on delete cascade,
    entity_type   text not null,                 -- sales_invoice / purchase_invoice / expense / payroll_run ...
    entity_id     uuid not null,                 -- معرف المستند (بدون FK لأنه متعدد الأنواع)
    action        text not null default 'approve'
                  check (action in ('approve', 'reject', 'discount', 'payment', 'other')),
    amount        numeric(14,2) check (amount is null or amount >= 0),
    status        text not null default 'pending'
                  check (status in ('pending', 'approved', 'rejected', 'cancelled')),
    requested_by  uuid references public.profiles (id) on delete set null,
    approver_id   uuid references public.profiles (id) on delete set null,
    request_notes text,
    decision_notes text,
    decided_at    timestamptz,
    created_at    timestamptz not null default now(),
    updated_at    timestamptz not null default now(),
    check (status in ('pending', 'cancelled') or decided_at is not null)
);
create index approvals_company_id_idx on public.approvals (company_id);
create index approvals_entity_idx     on public.approvals (entity_type, entity_id);
create index approvals_status_idx     on public.approvals (company_id, status);
create index approvals_approver_idx   on public.approvals (approver_id);

-- سجل تدقيق: إضافة فقط (لا تحديث ولا حذف من التطبيق)
create table public.audit_log (
    id          uuid primary key default gen_random_uuid(),
    company_id  uuid not null references public.companies (id) on delete cascade,
    actor_id    uuid references public.profiles (id) on delete set null,
    action      text not null,                   -- create / update / delete / post / approve ...
    entity_type text not null,
    entity_id   uuid,
    old_data    jsonb,
    new_data    jsonb,
    ip_address  inet,
    created_at  timestamptz not null default now()
);
create index audit_log_company_id_idx on public.audit_log (company_id);
create index audit_log_entity_idx     on public.audit_log (entity_type, entity_id);
create index audit_log_actor_idx      on public.audit_log (actor_id);
create index audit_log_created_idx    on public.audit_log (company_id, created_at desc);

-- إعدادات الشركة: مفتاح/قيمة JSON (ضريبة افتراضية، ترقيم الفواتير، شعار...)
create table public.settings (
    id          uuid primary key default gen_random_uuid(),
    company_id  uuid not null references public.companies (id) on delete cascade,
    key         text not null,
    value       jsonb not null default '{}'::jsonb,
    description text,
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now(),
    unique (company_id, key)
);
create index settings_company_id_idx on public.settings (company_id);

-- ============================================================================
-- 9) Triggers: تحديث updated_at تلقائياً + التحقق من توازن القيد عند الترحيل
-- ============================================================================

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
    new.updated_at := now();
    return new;
end;
$$;

do $$
declare
    t text;
begin
    foreach t in array array[
        'companies', 'profiles', 'roles', 'company_members',
        'chart_of_accounts', 'journal_entries', 'journal_lines',
        'customers', 'suppliers', 'products', 'warehouses', 'stock_movements',
        'sales_invoices', 'sales_invoice_items',
        'purchase_invoices', 'purchase_invoice_items',
        'payments', 'expenses', 'employees', 'payroll_runs', 'payroll_items',
        'approvals', 'settings'
        -- audit_log بلا updated_at عمداً: سجل إضافة فقط
    ]
    loop
        execute format('drop trigger if exists %I on public.%I',
                       t || '_set_updated_at', t);
        execute format(
            'create trigger %I before update on public.%I '
            'for each row execute function public.set_updated_at()',
            t || '_set_updated_at', t);
    end loop;
end;
$$;

-- توازن القيد: التطبيق مسؤول عن بناء قيد متوازن، وهذا الـ trigger شبكة
-- أمان أخيرة لحظة الترحيل: الانتقال draft → posted مرفوض إن كان القيد
-- بلا سطور أو مجموع المدين لا يساوي مجموع الدائن. لذلك يُنشأ القيد
-- مسودة أولاً، تُضاف سطوره، ثم يُرحَّل بتحديث status إلى 'posted'.
create or replace function public.validate_journal_entry_balance()
returns trigger
language plpgsql
as $$
declare
    v_debit  numeric(14,2);
    v_credit numeric(14,2);
    v_lines  integer;
begin
    if new.status = 'posted' then
        select count(*), coalesce(sum(debit), 0), coalesce(sum(credit), 0)
          into v_lines, v_debit, v_credit
          from public.journal_lines
         where entry_id = new.id;

        if v_lines = 0 then
            raise exception 'لا يمكن ترحيل قيد بلا سطور (entry %)', new.entry_number;
        end if;
        if v_debit <> v_credit then
            raise exception 'قيد غير متوازن: المدين % لا يساوي الدائن % (entry %)',
                v_debit, v_credit, new.entry_number;
        end if;

        new.total_debit  := v_debit;
        new.total_credit := v_credit;
        new.posted_at    := coalesce(new.posted_at, now());
    end if;
    return new;
end;
$$;

drop trigger if exists journal_entries_validate_balance on public.journal_entries;
create trigger journal_entries_validate_balance
    before update of status on public.journal_entries
    for each row execute function public.validate_journal_entry_balance();

-- ============================================================================
-- 10) Row Level Security — عزل الشركات عن بعضها
-- ----------------------------------------------------------------------------
-- current_company_ids(): شركات المستخدم الحالي (auth.uid()) النشطة.
-- security definer حتى تقرأ company_members دون الدخول في تكرار RLS.
-- السياسات التالية خط أساس آمن (العضو يرى شركته فقط)؛ في الإنتاج شدّدها
-- حسب الدور: مثلاً settings وroles وcompany_members للمدير فقط،
-- واعتماد القيود والرواتب للمحاسب/المدير، باستخدام roles.permissions.
-- ============================================================================

create or replace function public.current_company_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
    select company_id
      from public.company_members
     where user_id = auth.uid()
       and status = 'active';
$$;

create or replace function public.is_company_member(p_company_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
    select exists (
        select 1
          from public.company_members
         where company_id = p_company_id
           and user_id = auth.uid()
           and status = 'active'
    );
$$;

create or replace function public.company_owner_id(p_company_id uuid)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
    select owner_id from public.companies where id = p_company_id;
$$;

revoke all on function public.current_company_ids() from public;
revoke all on function public.is_company_member(uuid) from public;
grant execute on function public.current_company_ids() to authenticated;
grant execute on function public.is_company_member(uuid) to authenticated;
revoke all on function public.company_owner_id(uuid) from public;
grant execute on function public.company_owner_id(uuid) to authenticated;

-- تفعيل RLS على كل الجداول
do $$
declare
    t text;
begin
    foreach t in array array[
        'companies', 'profiles', 'roles', 'company_members',
        'chart_of_accounts', 'journal_entries', 'journal_lines',
        'customers', 'suppliers', 'products', 'warehouses', 'stock_movements',
        'sales_invoices', 'sales_invoice_items',
        'purchase_invoices', 'purchase_invoice_items',
        'payments', 'expenses', 'employees', 'payroll_runs', 'payroll_items',
        'approvals', 'audit_log', 'settings'
    ]
    loop
        execute format('alter table public.%I enable row level security', t);
    end loop;
end;
$$;

-- الشركات: العضو يرى شركته، والمالك يراها حتى قبل إضافة عضويته
create policy companies_select on public.companies
    for select to authenticated
    using (id in (select public.current_company_ids()) or owner_id = auth.uid());
create policy companies_insert on public.companies
    for insert to authenticated
    with check (owner_id = auth.uid());
create policy companies_update on public.companies
    for update to authenticated
    using (owner_id = auth.uid() or id in (select public.current_company_ids()))
    with check (
        (owner_id = auth.uid() or id in (select public.current_company_ids()))
        and owner_id is not distinct from public.company_owner_id(id)
    );
create policy companies_delete on public.companies
    for delete to authenticated
    using (owner_id = auth.uid());

-- الملفات الشخصية: المستخدم يرى نفسه وزملاءه في نفس الشركة
create policy profiles_select on public.profiles
    for select to authenticated
    using (
        id = auth.uid()
        or exists (
            select 1
              from public.company_members mine
              join public.company_members theirs
                on theirs.company_id = mine.company_id
             where mine.user_id = auth.uid()
               and mine.status = 'active'
               and theirs.user_id = profiles.id
        )
    );
create policy profiles_insert on public.profiles
    for insert to authenticated
    with check (id = auth.uid());
create policy profiles_update on public.profiles
    for update to authenticated
    using (id = auth.uid())
    with check (id = auth.uid());

-- العضويات: حالة خاصة — مالك الشركة يضيف أول عضو (نفسه) قبل أن توجد
-- أي عضوية، وبعدها يدير الأعضاءَ أعضاءُ الشركة الحاليون
-- (شدّدها في الإنتاج: الإدارة للمالك/المدير فقط).
create policy company_members_select on public.company_members
    for select to authenticated
    using (
        company_id in (select public.current_company_ids())
        or exists (select 1 from public.companies c
                    where c.id = company_id and c.owner_id = auth.uid())
    );
create policy company_members_insert on public.company_members
    for insert to authenticated
    with check (
        company_id in (select public.current_company_ids())
        or exists (select 1 from public.companies c
                    where c.id = company_id and c.owner_id = auth.uid())
    );
create policy company_members_update on public.company_members
    for update to authenticated
    using (
        company_id in (select public.current_company_ids())
        or exists (select 1 from public.companies c
                    where c.id = company_id and c.owner_id = auth.uid())
    )
    with check (
        company_id in (select public.current_company_ids())
        or exists (select 1 from public.companies c
                    where c.id = company_id and c.owner_id = auth.uid())
    );
create policy company_members_delete on public.company_members
    for delete to authenticated
    using (
        company_id in (select public.current_company_ids())
        or exists (select 1 from public.companies c
                    where c.id = company_id and c.owner_id = auth.uid())
    );

-- سجل التدقيق: قراءة وإضافة فقط لأعضاء الشركة، بلا تحديث أو حذف
create policy audit_log_select on public.audit_log
    for select to authenticated
    using (company_id in (select public.current_company_ids()));
create policy audit_log_insert on public.audit_log
    for insert to authenticated
    with check (
        company_id in (select public.current_company_ids())
        and actor_id = auth.uid()
    );

-- باقي جداول الشركات: سياسات موحدة — العضو يتعامل مع شركته فقط
do $$
declare
    t text;
begin
    foreach t in array array[
        'roles', 'chart_of_accounts', 'journal_entries', 'journal_lines',
        'customers', 'suppliers', 'products', 'warehouses', 'stock_movements',
        'sales_invoices', 'sales_invoice_items',
        'purchase_invoices', 'purchase_invoice_items',
        'payments', 'expenses', 'employees', 'payroll_runs', 'payroll_items',
        'approvals', 'settings'
    ]
    loop
        execute format(
            'create policy %I on public.%I for select to authenticated '
            'using (company_id in (select public.current_company_ids()))',
            t || '_select', t);
        execute format(
            'create policy %I on public.%I for insert to authenticated '
            'with check (company_id in (select public.current_company_ids()))',
            t || '_insert', t);
        execute format(
            'create policy %I on public.%I for update to authenticated '
            'using (company_id in (select public.current_company_ids())) '
            'with check (company_id in (select public.current_company_ids()))',
            t || '_update', t);
        execute format(
            'create policy %I on public.%I for delete to authenticated '
            'using (company_id in (select public.current_company_ids()))',
            t || '_delete', t);
    end loop;
end;
$$;

-- صلاحيات الجداول لواجهة Supabase (RLS أعلاه هي الحارس الفعلي)
grant select, insert, update, delete on table
    public.companies, public.profiles, public.roles, public.company_members,
    public.chart_of_accounts, public.journal_entries, public.journal_lines,
    public.customers, public.suppliers, public.products, public.warehouses,
    public.stock_movements, public.sales_invoices, public.sales_invoice_items,
    public.purchase_invoices, public.purchase_invoice_items, public.payments,
    public.expenses, public.employees, public.payroll_runs,
    public.payroll_items, public.approvals, public.settings
to authenticated;
grant select, insert on table public.audit_log to authenticated;
-- لا منح لـ anon: لا وصول مجهولاً لبيانات الشركات

-- ============================================================================
-- 11) زرع البيانات الافتراضية: دليل حسابات مصري قياسي + أدوار + إعدادات
-- ----------------------------------------------------------------------------
-- الاستدعاء بعد إنشاء الشركة:
--     select public.seed_company_defaults('<company-uuid>');
-- الدالتان security definer لتجاوز RLS أثناء التهيئة، لكنهما تتحققان أن
-- المستدعي مالك الشركة أو عضو نشط فيها (أو service_role / SQL Editor
-- حيث auth.uid() فارغة). آمنة للتكرار: on conflict do nothing.
-- ============================================================================

create or replace function public.seed_chart_of_accounts(p_company_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
    if auth.uid() is not null
       and not exists (select 1 from public.companies
                        where id = p_company_id and owner_id = auth.uid())
       and not public.is_company_member(p_company_id) then
        raise exception 'غير مصرح بتهيئة حسابات هذه الشركة';
    end if;

    insert into public.chart_of_accounts
        (company_id, code, name_ar, name_en, account_type, normal_balance, is_system)
    values
        -- أصول
        (p_company_id, '1010', 'نقدية بالصندوق',    'Cash on Hand',        'asset',     'debit',  true),
        (p_company_id, '1020', 'بنوك',              'Banks',               'asset',     'debit',  true),
        (p_company_id, '1030', 'عملاء',             'Accounts Receivable', 'asset',     'debit',  true),
        (p_company_id, '1040', 'مخزون',             'Inventory',           'asset',     'debit',  true),
        (p_company_id, '1050', 'أصول ثابتة',        'Fixed Assets',        'asset',     'debit',  true),
        -- خصوم
        (p_company_id, '2010', 'موردون',            'Accounts Payable',    'liability', 'credit', true),
        (p_company_id, '2020', 'ضرائب مستحقة',      'Taxes Payable',       'liability', 'credit', true),
        (p_company_id, '2030', 'رواتب مستحقة',      'Salaries Payable',    'liability', 'credit', true),
        -- حقوق ملكية
        (p_company_id, '3010', 'رأس المال',         'Capital',             'equity',    'credit', true),
        (p_company_id, '3020', 'أرباح مرحلة',       'Retained Earnings',   'equity',    'credit', true),
        -- إيرادات
        (p_company_id, '4010', 'مبيعات',            'Sales Revenue',       'revenue',   'credit', true),
        -- مصروفات
        (p_company_id, '5010', 'تكلفة بضاعة مباعة', 'Cost of Goods Sold',  'expense',   'debit',  true),
        (p_company_id, '5020', 'رواتب',             'Salaries Expense',    'expense',   'debit',  true),
        (p_company_id, '5030', 'إيجار',             'Rent Expense',        'expense',   'debit',  true),
        (p_company_id, '5040', 'مرافق',             'Utilities Expense',   'expense',   'debit',  true),
        (p_company_id, '5090', 'مصروفات أخرى',      'Other Expenses',      'expense',   'debit',  true)
    on conflict (company_id, code) do nothing;
end;
$$;

create or replace function public.seed_company_defaults(p_company_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
    if auth.uid() is not null
       and not exists (select 1 from public.companies
                        where id = p_company_id and owner_id = auth.uid())
       and not public.is_company_member(p_company_id) then
        raise exception 'غير مصرح بتهيئة هذه الشركة';
    end if;

    -- دليل الحسابات
    perform public.seed_chart_of_accounts(p_company_id);

    -- أدوار افتراضية
    insert into public.roles (company_id, name, display_name_ar, permissions, is_system)
    values
        (p_company_id, 'owner',      'مالك',         '["*"]'::jsonb, true),
        (p_company_id, 'admin',      'مدير',         '["*"]'::jsonb, true),
        (p_company_id, 'accountant', 'محاسب',
            '["journal.*","invoices.*","payments.*","expenses.*","reports.view"]'::jsonb, true),
        (p_company_id, 'sales',      'مبيعات',
            '["customers.*","sales_invoices.*","products.view"]'::jsonb, true),
        (p_company_id, 'warehouse',  'مخازن',
            '["products.*","warehouses.*","stock_movements.*"]'::jsonb, true),
        (p_company_id, 'hr',         'موارد بشرية',
            '["employees.*","payroll.*"]'::jsonb, true),
        (p_company_id, 'viewer',     'مشاهدة فقط',
            '["*.view"]'::jsonb, true)
    on conflict (company_id, name) do nothing;

    -- مخزن رئيسي افتراضي
    insert into public.warehouses (company_id, code, name, is_default)
    select p_company_id, 'MAIN', 'المخزن الرئيسي', true
     where not exists (select 1 from public.warehouses
                        where company_id = p_company_id and is_default)
    on conflict (company_id, code) where code is not null do nothing;

    -- إعدادات افتراضية (ضريبة القيمة المضافة في مصر 14%)
    insert into public.settings (company_id, key, value, description)
    values
        (p_company_id, 'currency',         '"EGP"'::jsonb, 'العملة الافتراضية'),
        (p_company_id, 'default_tax_rate', '14'::jsonb,    'نسبة ضريبة القيمة المضافة %'),
        (p_company_id, 'invoice_prefix',   '"INV-"'::jsonb,'بادئة ترقيم فواتير المبيعات')
    on conflict (company_id, key) do nothing;
end;
$$;

revoke all on function public.seed_chart_of_accounts(uuid) from public;
revoke all on function public.seed_company_defaults(uuid) from public;
grant execute on function public.seed_chart_of_accounts(uuid) to authenticated;
grant execute on function public.seed_company_defaults(uuid) to authenticated;

-- ============================================================================
-- نهاية المخطط — 24 جدولاً:
-- companies, profiles, roles, company_members, chart_of_accounts,
-- journal_entries, journal_lines, customers, suppliers, products,
-- warehouses, stock_movements, sales_invoices, sales_invoice_items,
-- purchase_invoices, purchase_invoice_items, payments, expenses,
-- employees, payroll_runs, payroll_items, approvals, audit_log, settings
-- ============================================================================

-- ============================================================================
-- 12) تهيئة الشركة + تشديد RLS (نفس ترحيل 20261217220000 — للتركيب الجديد)
-- ============================================================================

-- ============================================================================
-- تهيئة الشركة (Onboarding) + تشديد صلاحيات RLS
-- ----------------------------------------------------------------------------
-- لماذا هذا الترحيل قبل بناء الواجهات؟
--   1) إنشاء شركة كان خطوات متفرقة من العميل (شركة ← زرع افتراضيات ← عضوية)
--      بلا معاملة واحدة: أي فشل في المنتصف يترك شركة يتيمة بلا مالك عضو.
--      الآن: دالة واحدة ذرّية public.create_company(...) تنفّذ الكل أو لا شيء.
--   2) لا يوجد Trigger ينشئ صف profiles عند تسجيل مستخدم جديد، وعضوية
--      الشركة مرتبطة بـ profiles بمفتاح خارجي — أول عضوية كانت ستفشل إن
--      نسي التطبيق إنشاء الملف. الآن: Trigger على auth.users + تعبئة رجعية.
--   3) سياسات الأساس كانت تسمح لأي عضو نشط (حتى «مشاهد») بالكتابة والحذف
--      في كل جداول الشركة، وإدارة الأعضاء وتغيير الأدوار — تصعيد صلاحيات
--      صريح. الآن: الكتابة حسب صلاحيات الدور (roles.permissions)، وإدارة
--      الأعضاء للمالك/المدير فقط، ودور «مالك» لا يمنحه إلا مالك الشركة،
--      وبيانات الموظفين والرواتب لا يقرأها إلا أصحاب صلاحيتها.
--
-- ملاحظة معمارية: هذه السياسات تحكم الوصول المباشر للجداول. العمليات
-- العابرة للوحدات (ترحيل فاتورة يولّد قيدًا وحركة مخزون) ستتم لاحقًا عبر
-- دوال RPC مخصصة (security definer) تتحقق من الصلاحية وتنفّذ بمعاملة واحدة،
-- لا بتوسيع صلاحيات الجداول للمستخدمين.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) فحص الصلاحية حسب الدور
--    granted: '*' | 'journal.*' | '*.view' | 'reports.view'
--    required: 'journal.write' ونحوها. نفس منطق permissionMatches في
--    core/domain.js حتى لا تتباعد الطبقتان.
-- ----------------------------------------------------------------------------
create or replace function public.has_permission(p_company_id uuid, p_permission text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
    select exists (
        select 1
          from public.company_members m
          join public.roles r
            on r.id = m.role_id and r.company_id = m.company_id
          cross join lateral jsonb_array_elements_text(
              case when jsonb_typeof(r.permissions) = 'array'
                   then r.permissions else '[]'::jsonb end
          ) as granted(perm)
         where m.company_id = p_company_id
           and m.user_id = auth.uid()
           and m.status = 'active'
           and (
                granted.perm = '*'
             or granted.perm = p_permission
             or (right(granted.perm, 2) = '.*'
                 and starts_with(p_permission, left(granted.perm, -1)))
             or (left(granted.perm, 2) = '*.'
                 and right(p_permission, length(granted.perm) - 1)
                     = substring(granted.perm from 2))
           )
    );
$$;

create or replace function public.has_any_permission(p_company_id uuid, p_permissions text[])
returns boolean
language sql
stable
security definer
set search_path = public
as $$
    select exists (
        select 1 from unnest(p_permissions) as p(perm)
         where public.has_permission(p_company_id, p.perm)
    );
$$;

-- اسم الدور من معرّفه (security definer: سياسات الأعضاء تحتاجه قبل أن
-- يكون المستدعي عضوًا، حيث قراءة roles نفسها محجوبة بـ RLS)
create or replace function public.role_name(p_role_id uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
    select name from public.roles where id = p_role_id;
$$;

revoke all on function public.has_permission(uuid, text) from public;
revoke all on function public.has_any_permission(uuid, text[]) from public;
revoke all on function public.role_name(uuid) from public;
grant execute on function public.has_permission(uuid, text) to authenticated;
grant execute on function public.has_any_permission(uuid, text[]) to authenticated;
grant execute on function public.role_name(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 2) ملف شخصي تلقائي لكل مستخدم جديد + تعبئة رجعية للمستخدمين الحاليين
-- ----------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    insert into public.profiles (id, full_name, phone)
    values (
        new.id,
        coalesce(new.raw_user_meta_data ->> 'full_name',
                 new.raw_user_meta_data ->> 'name'),
        coalesce(new.phone, new.raw_user_meta_data ->> 'phone')
    )
    on conflict (id) do nothing;
    return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
    after insert on auth.users
    for each row execute function public.handle_new_user();

insert into public.profiles (id, full_name, phone)
select u.id,
       coalesce(u.raw_user_meta_data ->> 'full_name',
                u.raw_user_meta_data ->> 'name'),
       coalesce(u.phone, u.raw_user_meta_data ->> 'phone')
  from auth.users u
on conflict (id) do nothing;

-- ----------------------------------------------------------------------------
-- 3) إنشاء شركة ذرّيًا: ملف ← شركة ← افتراضيات ← عضوية مالك ← سجل تدقيق
--    الاستدعاء من التطبيق بعد تسجيل الدخول:
--      select public.create_company('اسم الشركة');
-- ----------------------------------------------------------------------------
create or replace function public.create_company(
    p_name text,
    p_legal_name text default null,
    p_tax_number text default null,
    p_commercial_register text default null,
    p_email text default null,
    p_phone text default null,
    p_address text default null,
    p_city text default null,
    p_currency char(3) default 'EGP',
    p_fiscal_year_start_month smallint default 1
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
    v_user_id uuid := auth.uid();
    v_company_id uuid;
    v_owner_role_id uuid;
begin
    if v_user_id is null then
        raise exception 'يجب تسجيل الدخول أولًا لإنشاء شركة'
            using errcode = '42501';
    end if;
    if p_name is null or length(btrim(p_name)) < 2 then
        raise exception 'اسم الشركة مطلوب (حرفان على الأقل)'
            using errcode = '22023';
    end if;
    if p_fiscal_year_start_month is null
       or p_fiscal_year_start_month not between 1 and 12 then
        raise exception 'شهر بداية السنة المالية يجب أن يكون بين 1 و12'
            using errcode = '22023';
    end if;

    -- الملف الشخصي (الـ Trigger ينشئه عادةً؛ هذا حارس للحسابات الأقدم)
    insert into public.profiles (id, full_name, phone)
    select u.id,
           coalesce(u.raw_user_meta_data ->> 'full_name',
                    u.raw_user_meta_data ->> 'name'),
           coalesce(u.phone, u.raw_user_meta_data ->> 'phone')
      from auth.users u
     where u.id = v_user_id
    on conflict (id) do nothing;

    insert into public.companies (
        name, legal_name, owner_id, tax_number, commercial_register,
        email, phone, address, city, currency, fiscal_year_start_month
    ) values (
        btrim(p_name), nullif(btrim(coalesce(p_legal_name, '')), ''),
        v_user_id,
        nullif(btrim(coalesce(p_tax_number, '')), ''),
        nullif(btrim(coalesce(p_commercial_register, '')), ''),
        nullif(btrim(coalesce(p_email, '')), ''),
        nullif(btrim(coalesce(p_phone, '')), ''),
        nullif(btrim(coalesce(p_address, '')), ''),
        nullif(btrim(coalesce(p_city, '')), ''),
        coalesce(nullif(btrim(coalesce(p_currency, '')), ''), 'EGP'),
        p_fiscal_year_start_month
    )
    returning id into v_company_id;

    -- دليل الحسابات + الأدوار + مخزن رئيسي + إعدادات (idempotent)
    perform public.seed_company_defaults(v_company_id);

    select id into v_owner_role_id
      from public.roles
     where company_id = v_company_id and name = 'owner';

    insert into public.company_members
        (company_id, user_id, role_id, status, joined_at)
    values (v_company_id, v_user_id, v_owner_role_id, 'active', now())
    on conflict (company_id, user_id) do update
        set role_id = excluded.role_id, status = 'active';

    insert into public.audit_log
        (company_id, actor_id, action, entity_type, entity_id, new_data)
    values (v_company_id, v_user_id, 'create', 'company', v_company_id,
            jsonb_build_object('name', btrim(p_name)));

    return v_company_id;
end;
$$;

revoke all on function public.create_company(
    text, text, text, text, text, text, text, text, char, smallint) from public;
grant execute on function public.create_company(
    text, text, text, text, text, text, text, text, char, smallint)
    to authenticated;

-- ----------------------------------------------------------------------------
-- 4) صلاحيات الأدوار الافتراضية: «مشاهد» لا يرى رواتب ولا موظفين.
--    '*.view' كانت تطابق employees.view وpayroll.view. قائمة صريحة الآن،
--    وتُحدَّث الأدوار القائمة ويُعاد تعريف الزرع للشركات الجديدة.
--    (نفس القائمة في core/domain.js — ROLE_PERMISSIONS.viewer)
-- ----------------------------------------------------------------------------
update public.roles
   set permissions = '["reports.view","customers.view","suppliers.view",
                       "products.view","sales_invoices.view",
                       "purchase_invoices.view","journal.view"]'::jsonb
 where name = 'viewer' and is_system;

create or replace function public.seed_company_defaults(p_company_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
    if auth.uid() is not null
       and not exists (select 1 from public.companies
                        where id = p_company_id and owner_id = auth.uid())
       and not public.is_company_member(p_company_id) then
        raise exception 'غير مصرح بتهيئة هذه الشركة';
    end if;

    perform public.seed_chart_of_accounts(p_company_id);

    insert into public.roles (company_id, name, display_name_ar, permissions, is_system)
    values
        (p_company_id, 'owner',      'مالك',         '["*"]'::jsonb, true),
        (p_company_id, 'admin',      'مدير',         '["*"]'::jsonb, true),
        (p_company_id, 'accountant', 'محاسب',
            '["journal.*","invoices.*","payments.*","expenses.*","reports.view"]'::jsonb, true),
        (p_company_id, 'sales',      'مبيعات',
            '["customers.*","sales_invoices.*","products.view"]'::jsonb, true),
        (p_company_id, 'warehouse',  'مخازن',
            '["products.*","warehouses.*","stock_movements.*"]'::jsonb, true),
        (p_company_id, 'hr',         'موارد بشرية',
            '["employees.*","payroll.*"]'::jsonb, true),
        (p_company_id, 'viewer',     'مشاهدة فقط',
            '["reports.view","customers.view","suppliers.view","products.view",
              "sales_invoices.view","purchase_invoices.view","journal.view"]'::jsonb, true)
    on conflict (company_id, name) do nothing;

    insert into public.warehouses (company_id, code, name, is_default)
    select p_company_id, 'MAIN', 'المخزن الرئيسي', true
     where not exists (select 1 from public.warehouses
                        where company_id = p_company_id and is_default)
    on conflict (company_id, code) where code is not null do nothing;

    insert into public.settings (company_id, key, value, description)
    values
        (p_company_id, 'currency',         '"EGP"'::jsonb, 'العملة الافتراضية'),
        (p_company_id, 'default_tax_rate', '14'::jsonb,    'نسبة ضريبة القيمة المضافة %'),
        (p_company_id, 'invoice_prefix',   '"INV-"'::jsonb,'بادئة ترقيم فواتير المبيعات')
    on conflict (company_id, key) do nothing;
end;
$$;

revoke all on function public.seed_company_defaults(uuid) from public;
grant execute on function public.seed_company_defaults(uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 5) تشديد السياسات
-- ----------------------------------------------------------------------------

-- 5أ) تعديل بيانات الشركة: المالك أو صاحب settings.write (المدير) فقط،
--     وowner_id لا يتغير من هذا المسار (نقل الملكية عملية مستقلة لاحقًا)
drop policy if exists companies_update on public.companies;
create policy companies_update on public.companies
    for update to authenticated
    using (owner_id = auth.uid()
           or public.has_permission(id, 'settings.write'))
    with check (
        (owner_id = auth.uid()
         or public.has_permission(id, 'settings.write'))
        and owner_id is not distinct from public.company_owner_id(id)
    );

-- 5ب) إدارة الأعضاء: المالك/المدير فقط (members.write لا يملكها إلا '*')،
--     ودور «مالك» لا يُمنح ولا يُعدَّل ولا يُحذف إلا بيد مالك الشركة نفسه
drop policy if exists company_members_insert on public.company_members;
drop policy if exists company_members_update on public.company_members;
drop policy if exists company_members_delete on public.company_members;

create policy company_members_insert on public.company_members
    for insert to authenticated
    with check (
        (public.has_permission(company_id, 'members.write')
         or exists (select 1 from public.companies c
                     where c.id = company_id and c.owner_id = auth.uid()))
        and (public.role_name(role_id) is distinct from 'owner'
             or exists (select 1 from public.companies c
                         where c.id = company_id and c.owner_id = auth.uid()))
    );

create policy company_members_update on public.company_members
    for update to authenticated
    using (
        (public.has_permission(company_id, 'members.write')
         or exists (select 1 from public.companies c
                     where c.id = company_id and c.owner_id = auth.uid()))
        and (public.role_name(role_id) is distinct from 'owner'
             or exists (select 1 from public.companies c
                         where c.id = company_id and c.owner_id = auth.uid()))
    )
    with check (
        (public.has_permission(company_id, 'members.write')
         or exists (select 1 from public.companies c
                     where c.id = company_id and c.owner_id = auth.uid()))
        and (public.role_name(role_id) is distinct from 'owner'
             or exists (select 1 from public.companies c
                         where c.id = company_id and c.owner_id = auth.uid()))
    );

create policy company_members_delete on public.company_members
    for delete to authenticated
    using (
        (public.has_permission(company_id, 'members.write')
         or exists (select 1 from public.companies c
                     where c.id = company_id and c.owner_id = auth.uid()))
        and (public.role_name(role_id) is distinct from 'owner'
             or exists (select 1 from public.companies c
                         where c.id = company_id and c.owner_id = auth.uid()))
    );

-- 5ج) كتابة جداول الشركة حسب صلاحية المورد، لا بمجرد العضوية.
--     القراءة تبقى للأعضاء (عدا الموظفين/الرواتب في 5د).
--     الحذف أضيق: المستندات المالية مسودة فقط (المرحّل يُلغى بقيد عكسي).
do $$
declare
    m record;
begin
    for m in
        select * from (values
            ('roles',                 array['roles.write']),
            ('chart_of_accounts',     array['journal.write']),
            ('journal_entries',       array['journal.write']),
            ('journal_lines',         array['journal.write']),
            ('customers',             array['customers.write', 'invoices.write']),
            ('suppliers',             array['suppliers.write', 'invoices.write']),
            ('products',              array['products.write']),
            ('warehouses',            array['warehouses.write']),
            ('stock_movements',       array['stock_movements.write']),
            ('sales_invoices',        array['sales_invoices.write', 'invoices.write']),
            ('sales_invoice_items',   array['sales_invoices.write', 'invoices.write']),
            ('purchase_invoices',     array['purchase_invoices.write', 'invoices.write']),
            ('purchase_invoice_items',array['purchase_invoices.write', 'invoices.write']),
            ('payments',              array['payments.write']),
            ('expenses',              array['expenses.write']),
            ('employees',             array['employees.write']),
            ('payroll_runs',          array['payroll.write']),
            ('payroll_items',         array['payroll.write']),
            ('settings',              array['settings.write'])
        ) as t(tbl, perms)
    loop
        execute format('drop policy if exists %I on public.%I',
                       m.tbl || '_insert', m.tbl);
        execute format('drop policy if exists %I on public.%I',
                       m.tbl || '_update', m.tbl);
        execute format('drop policy if exists %I on public.%I',
                       m.tbl || '_delete', m.tbl);
        execute format(
            'create policy %I on public.%I for insert to authenticated '
            'with check (public.has_any_permission(company_id, %L::text[]))',
            m.tbl || '_insert', m.tbl, m.perms);
        execute format(
            'create policy %I on public.%I for update to authenticated '
            'using (public.has_any_permission(company_id, %L::text[])) '
            'with check (public.has_any_permission(company_id, %L::text[]))',
            m.tbl || '_update', m.tbl, m.perms, m.perms);
        execute format(
            'create policy %I on public.%I for delete to authenticated '
            'using (public.has_any_permission(company_id, %L::text[]))',
            m.tbl || '_delete', m.tbl, m.perms);
    end loop;
end;
$$;

-- حذف المستندات المالية: مسودة فقط (أو ملغاة للقيود)
drop policy if exists journal_entries_delete on public.journal_entries;
create policy journal_entries_delete on public.journal_entries
    for delete to authenticated
    using (public.has_permission(company_id, 'journal.write')
           and status in ('draft', 'cancelled'));

drop policy if exists sales_invoices_delete on public.sales_invoices;
create policy sales_invoices_delete on public.sales_invoices
    for delete to authenticated
    using (public.has_any_permission(
               company_id, array['sales_invoices.write', 'invoices.write'])
           and status = 'draft');

drop policy if exists purchase_invoices_delete on public.purchase_invoices;
create policy purchase_invoices_delete on public.purchase_invoices
    for delete to authenticated
    using (public.has_any_permission(
               company_id, array['purchase_invoices.write', 'invoices.write'])
           and status = 'draft');

-- 5د) قراءة الموظفين والرواتب لأصحاب صلاحيتها فقط (خصوصية الرواتب)
drop policy if exists employees_select on public.employees;
create policy employees_select on public.employees
    for select to authenticated
    using (public.has_any_permission(
        company_id, array['employees.view', 'payroll.view']));

drop policy if exists payroll_runs_select on public.payroll_runs;
create policy payroll_runs_select on public.payroll_runs
    for select to authenticated
    using (public.has_permission(company_id, 'payroll.view'));

drop policy if exists payroll_items_select on public.payroll_items;
create policy payroll_items_select on public.payroll_items
    for select to authenticated
    using (public.has_permission(company_id, 'payroll.view'));

-- 5هـ) الاعتمادات: أي عضو يطلب (باسمه)، والقرار لأصحاب approvals.write
--      (المالك/المدير عبر '*') — لا يعتمد الطالب طلبه بنفسه عبر هذا المسار
drop policy if exists approvals_insert on public.approvals;
drop policy if exists approvals_update on public.approvals;
drop policy if exists approvals_delete on public.approvals;
create policy approvals_insert on public.approvals
    for insert to authenticated
    with check (company_id in (select public.current_company_ids())
                and requested_by = auth.uid()
                and status = 'pending');
create policy approvals_update on public.approvals
    for update to authenticated
    using (public.has_permission(company_id, 'approvals.write'))
    with check (public.has_permission(company_id, 'approvals.write'));
create policy approvals_delete on public.approvals
    for delete to authenticated
    using (public.has_permission(company_id, 'approvals.write')
           and status = 'pending');
