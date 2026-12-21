/**
 * القوائم المالية من القيود المحاسبية الفعلية (منطق نقي بلا Supabase):
 * ميزان مراجعة، قائمة دخل، ميزانية عمومية مبسطة — كلها من سطور
 * journal_lines المرتبطة بدليل الحسابات chart_of_accounts.
 *
 * قواعد الاحتساب:
 * - تُحتسب القيود المرحَّلة فقط: status = 'posted' أو 'reversed'.
 *   القيد المعكوس أصله يبقى 'reversed' ويُرحَّل قيد عكسي 'posted'
 *   (انظر reverseJournalEntries في accounting.ts)، فاحتساب الاثنين
 *   معًا يجعل أثرهما الصافي صفرًا كما يجب؛ احتساب 'posted' وحده
 *   كان سيُبقي القيد العكسي بلا أصل فيقلب الأرصدة. المسودات
 *   والملغاة ('draft'/'cancelled') لا تدخل أي قائمة.
 * - تكلفة البضاعة المباعة هي حساب 5010 المزروع في دليل الحسابات؛
 *   بقية حسابات المصروفات (5020 رواتب، 5030 إيجار، 5090 أخرى…)
 *   مصروفات تشغيلية في قائمة الدخل.
 * - الميزانية كما في تاريخ نهاية الفترة (تراكمي حتى ذلك التاريخ)،
 *   والأرباح المرحلة فيها = صافي الربح التراكمي (إيرادات − مصروفات)
 *   حتى التاريخ نفسه، فتتوازن الميزانية ما دامت القيود متوازنة.
 *   إن رُحِّل قيد إقفال إلى حساب 3020 «أرباح مرحلة» صُفِّرت
 *   الإيرادات والمصروفات فلا ازدواج في الاحتساب.
 * - سطر يشير لحساب غير موجود في الدليل يُتجاهل (المفتاح الخارجي
 *   المركّب في المخطط يمنع حدوثه أصلًا).
 */

export type AccountType =
  | "asset"
  | "liability"
  | "equity"
  | "revenue"
  | "expense";

export interface StatementAccount {
  id: string;
  code: string;
  name_ar: string;
  account_type: AccountType;
  normal_balance: "debit" | "credit";
}

export interface StatementLine {
  account_id: string;
  debit: number;
  credit: number;
  /** تاريخ القيد YYYY-MM-DD */
  entry_date: string;
  /** حالة القيد؛ غيابها يعني مرحَّلًا (للاختبارات والاستدعاءات الداخلية) */
  status?: string;
}

export const COGS_ACCOUNT_CODE = "5010";

const round2 = (n: number) => Math.round(n * 100) / 100;
const BALANCE_TOLERANCE = 0.005;

export function isCountedStatus(status: string | undefined): boolean {
  return status === undefined || status === "posted" || status === "reversed";
}

export interface AccountBalance {
  account: StatementAccount;
  debitTotal: number;
  creditTotal: number;
  /** المدين − الدائن (موجب = رصيد مدين) */
  netDebit: number;
  /** الرصيد في خانة المدين (صفر إن كان الرصيد دائنًا) */
  balanceDebit: number;
  /** الرصيد في خانة الدائن (صفر إن كان الرصيد مدينًا) */
  balanceCredit: number;
}

/**
 * تجميع سطور القيود المحتسبة لكل حساب، مرتبة بكود الحساب.
 * from/to اختياريان (شاملان الطرفين)؛ بدونهما التجميع تراكمي.
 */
export function aggregateByAccount(
  accounts: StatementAccount[],
  lines: StatementLine[],
  range: { from?: string; to?: string } = {},
): AccountBalance[] {
  const totals = new Map<string, { debit: number; credit: number }>();
  for (const line of lines) {
    if (!isCountedStatus(line.status)) continue;
    if (range.from && line.entry_date < range.from) continue;
    if (range.to && line.entry_date > range.to) continue;
    const t = totals.get(line.account_id) ?? { debit: 0, credit: 0 };
    t.debit += Number(line.debit) || 0;
    t.credit += Number(line.credit) || 0;
    totals.set(line.account_id, t);
  }
  return [...accounts]
    .sort((a, b) => a.code.localeCompare(b.code))
    .map((account) => {
      const t = totals.get(account.id) ?? { debit: 0, credit: 0 };
      const debitTotal = round2(t.debit);
      const creditTotal = round2(t.credit);
      const netDebit = round2(debitTotal - creditTotal);
      return {
        account,
        debitTotal,
        creditTotal,
        netDebit,
        balanceDebit: netDebit > 0 ? netDebit : 0,
        balanceCredit: netDebit < 0 ? round2(-netDebit) : 0,
      };
    });
}

export interface TrialBalance {
  /** الحسابات ذات الحركة فقط في الفترة، مرتبة بالكود */
  rows: AccountBalance[];
  totalDebit: number;
  totalCredit: number;
  totalBalanceDebit: number;
  totalBalanceCredit: number;
  /** إجمالي المدين = إجمالي الدائن (وأرصدة المدين = أرصدة الدائن) */
  balanced: boolean;
}

/** ميزان المراجعة عن فترة: حركة كل حساب ورصيده، وإجماليات متوازنة. */
export function trialBalance(
  accounts: StatementAccount[],
  lines: StatementLine[],
  period: { from: string; to: string },
): TrialBalance {
  const rows = aggregateByAccount(accounts, lines, period).filter(
    (r) => r.debitTotal > 0 || r.creditTotal > 0,
  );
  const totalDebit = round2(rows.reduce((s, r) => s + r.debitTotal, 0));
  const totalCredit = round2(rows.reduce((s, r) => s + r.creditTotal, 0));
  const totalBalanceDebit = round2(
    rows.reduce((s, r) => s + r.balanceDebit, 0),
  );
  const totalBalanceCredit = round2(
    rows.reduce((s, r) => s + r.balanceCredit, 0),
  );
  return {
    rows,
    totalDebit,
    totalCredit,
    totalBalanceDebit,
    totalBalanceCredit,
    balanced:
      Math.abs(totalDebit - totalCredit) <= BALANCE_TOLERANCE &&
      Math.abs(totalBalanceDebit - totalBalanceCredit) <= BALANCE_TOLERANCE,
  };
}

export interface StatementRow {
  account: StatementAccount;
  /** المبلغ بطبيعة الحساب: الإيراد دائن−مدين، والمصروف/الأصل مدين−دائن… */
  amount: number;
}

export interface IncomeStatement {
  revenueRows: StatementRow[];
  totalRevenue: number;
  /** تكلفة البضاعة المباعة (حساب 5010) */
  cogs: number;
  grossProfit: number;
  operatingExpenseRows: StatementRow[];
  totalOperatingExpenses: number;
  netProfit: number;
}

/** قائمة الدخل عن فترة: إيرادات − تكلفة بضاعة = مجمل ربح − مصروفات تشغيلية = صافي. */
export function incomeStatement(
  accounts: StatementAccount[],
  lines: StatementLine[],
  period: { from: string; to: string },
): IncomeStatement {
  const balances = aggregateByAccount(accounts, lines, period);
  const revenueRows = balances
    .filter((b) => b.account.account_type === "revenue")
    .map((b) => ({ account: b.account, amount: round2(-b.netDebit) }))
    .filter((r) => r.amount !== 0);
  const totalRevenue = round2(revenueRows.reduce((s, r) => s + r.amount, 0));

  const cogsBalance = balances.find(
    (b) => b.account.code === COGS_ACCOUNT_CODE,
  );
  const cogs = cogsBalance ? cogsBalance.netDebit : 0;

  const operatingExpenseRows = balances
    .filter(
      (b) =>
        b.account.account_type === "expense" &&
        b.account.code !== COGS_ACCOUNT_CODE,
    )
    .map((b) => ({ account: b.account, amount: b.netDebit }))
    .filter((r) => r.amount !== 0);
  const totalOperatingExpenses = round2(
    operatingExpenseRows.reduce((s, r) => s + r.amount, 0),
  );

  const grossProfit = round2(totalRevenue - cogs);
  return {
    revenueRows,
    totalRevenue,
    cogs,
    grossProfit,
    operatingExpenseRows,
    totalOperatingExpenses,
    netProfit: round2(grossProfit - totalOperatingExpenses),
  };
}

export interface BalanceSheet {
  /** كما في هذا التاريخ (تراكمي) */
  asOf: string;
  assetRows: StatementRow[];
  totalAssets: number;
  liabilityRows: StatementRow[];
  totalLiabilities: number;
  equityRows: StatementRow[];
  /** مجموع حسابات حقوق الملكية (رأس مال، أرباح مرحلة 3020…) */
  totalEquityAccounts: number;
  /** صافي الربح التراكمي حتى التاريخ (إيرادات − كل المصروفات) */
  retainedEarnings: number;
  totalLiabilitiesAndEquity: number;
  /** الأصول − (الخصوم + حقوق الملكية + الأرباح المرحلة)؛ صفر عند التوازن */
  difference: number;
  balanced: boolean;
}

/** ميزانية عمومية مبسطة كما في تاريخ: أصول = خصوم + حقوق ملكية + أرباح مرحلة. */
export function balanceSheet(
  accounts: StatementAccount[],
  lines: StatementLine[],
  asOf: string,
): BalanceSheet {
  const balances = aggregateByAccount(accounts, lines, { to: asOf });
  const rowsOf = (type: AccountType, sign: 1 | -1): StatementRow[] =>
    balances
      .filter((b) => b.account.account_type === type)
      .map((b) => ({
        account: b.account,
        amount: round2(sign * b.netDebit),
      }))
      .filter((r) => r.amount !== 0);
  const sum = (rows: StatementRow[]) =>
    round2(rows.reduce((s, r) => s + r.amount, 0));

  const assetRows = rowsOf("asset", 1);
  const liabilityRows = rowsOf("liability", -1);
  const equityRows = rowsOf("equity", -1);
  const totalAssets = sum(assetRows);
  const totalLiabilities = sum(liabilityRows);
  const totalEquityAccounts = sum(equityRows);

  const cumulativeRevenue = round2(
    balances
      .filter((b) => b.account.account_type === "revenue")
      .reduce((s, b) => s - b.netDebit, 0),
  );
  const cumulativeExpenses = round2(
    balances
      .filter((b) => b.account.account_type === "expense")
      .reduce((s, b) => s + b.netDebit, 0),
  );
  const retainedEarnings = round2(cumulativeRevenue - cumulativeExpenses);

  const totalLiabilitiesAndEquity = round2(
    totalLiabilities + totalEquityAccounts + retainedEarnings,
  );
  const difference = round2(totalAssets - totalLiabilitiesAndEquity);
  return {
    asOf,
    assetRows,
    totalAssets,
    liabilityRows,
    totalLiabilities,
    equityRows,
    totalEquityAccounts,
    retainedEarnings,
    totalLiabilitiesAndEquity,
    difference,
    balanced: Math.abs(difference) <= BALANCE_TOLERANCE,
  };
}
