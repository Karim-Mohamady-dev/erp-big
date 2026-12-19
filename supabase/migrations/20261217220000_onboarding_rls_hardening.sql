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
