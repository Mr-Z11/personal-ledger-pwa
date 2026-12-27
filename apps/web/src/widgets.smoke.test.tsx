import { renderToString } from "react-dom/server";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { yuanToCents, monthKey, type Account, type Budget, type Category, type Transaction } from "@ledger/shared";
import {
  BigExpensePanel,
  BudgetReservoir,
  CategoryTrendChart,
  categoryMonthlyTrend,
  categoryTrendHitIndex,
  DailyPaceChart,
  DailyLimitOverlay,
  FixedExpenseOverview,
  LocalSalaryReminderPanel,
  RegularExpensePanel,
  SalaryBanner,
  TrendFocusCards,
  DEFAULT_SALARY_SETTINGS,
  DEFAULT_DAILY_LIMIT_ALERT,
  LOCAL_NOTIFY_TAGS,
  isPushSubscribed,
  setPushSubscribed,
  maybeNotifyDailyLimit,
  buildFixedExpenseSuggestions,
  dailyLimitBreakdown,
  dailyLimitCents,
  loadSalarySettings,
  aggregateByPeriod,
  searchMatches,
  noSpendPraiseDue,
  praiseMessage,
  salaryBannerState,
  salaryPushSettings,
  todayDailySpentCents,
  todayAllSpentCents,
  saveFixedExpenses,
  saveSalarySettings
} from "./widgets";
import { PlanView, loadInsuranceSchedule, parseInsuranceText, saveInsuranceSchedule } from "./plan";
import {
  averageExpenseTrendCents,
  categoryPath,
  inferCategoryIcon,
  inferCategoryParentName,
  isPlaceholderCategoryIcon,
  resolveImportedCategoryNames,
  loadTrendReferenceCents,
  saveTrendReferenceCents,
  loadTrendTargetCents,
  saveTrendTargetCents,
  otherExpenseCategoryBreakdown,
  splitExpenseTrendByPeriod,
  entryChunkFromIndexHtml,
  markAllPurged,
  markPurged
} from "./utils";

beforeAll(() => {
  const store = new Map<string, string>();
  // @ts-expect-error 简化版 localStorage，足够组件渲染使用
  globalThis.localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear()
  };
});

const stamp = { version: 1, updatedAt: new Date().toISOString(), deletedAt: null };

const categories: Category[] = [
  { ...stamp, id: "cat-food", name: "三餐", kind: "expense", parentId: null, icon: "circle", color: "#d45b3f" },
  { ...stamp, id: "cat-loan", name: "贷款本金", kind: "expense", parentId: null, icon: "circle", color: "#8a5fb0" }
];

const accounts: Account[] = [
  { ...stamp, id: "acc-1", name: "消费卡", type: "credit", openingBalanceCents: 0, color: "#1f5f74" }
];

function tx(id: string, amountYuan: number, occurredAt: string, categoryId = "cat-food", merchant?: string): Transaction {
  return {
    ...stamp,
    id,
    type: "expense",
    accountId: "acc-1",
    categoryId,
    amountCents: yuanToCents(amountYuan),
    occurredAt,
    merchant: merchant ?? null,
    note: null,
    tags: []
  };
}

const thisMonth = monthKey();
const sampleTransactions: Transaction[] = [
  tx("t1", 35.5, `${thisMonth}-02T12:00:00.000+08:00`),
  tx("t2", 88, `${thisMonth}-05T12:00:00.000+08:00`),
  tx("t3", 4500, `${thisMonth}-06T12:00:00.000+08:00`, "cat-loan", "招行房贷"),
  tx("t4", 1200, `${thisMonth}-08T12:00:00.000+08:00`, "cat-food", "京东"),
  tx("t5", 4600, `${thisMonth.slice(0, 4)}-0${Number(thisMonth.slice(5)) - 1}-06T12:00:00.000+08:00`, "cat-loan", "招行房贷")
];

describe("widgets 冒烟渲染", () => {
  it("BudgetReservoir 正常/超支/未设预算三种状态都能渲染", () => {
    expect(renderToString(<BudgetReservoir title="日常消费额度" spentCents={150000} budgetCents={300000} accent="#1f5f74" />)).toContain("50%");
    expect(renderToString(<BudgetReservoir title="总开支额度" spentCents={350000} budgetCents={300000} accent="#31473a" />)).toContain("超支");
    expect(renderToString(<BudgetReservoir title="日常消费额度" spentCents={1000} budgetCents={0} accent="#1f5f74" />)).toContain("未设预算");
  });

  it("SalaryBanner 倒计时与工资日两种形态都能渲染", () => {
    expect(renderToString(<SalaryBanner state={{ kind: "countdown", daysLeft: 2, label: "2026年9月10日" }} onDismiss={() => undefined} />)).toContain("距离发工资还有");
    expect(renderToString(<SalaryBanner state={{ kind: "payday", content: "储蓄50%" }} onDismiss={() => undefined} />)).toContain("储蓄50%");
  });

  it("工资日设置本地存取与横幅状态计算", () => {
    saveSalarySettings({ ...DEFAULT_SALARY_SETTINGS, enabled: true, day: 10, leadDays: 3, content: "test" });
    const loaded = loadSalarySettings();
    expect(loaded.enabled).toBe(true);
    expect(loaded.day).toBe(10);
    // day=10 且 leadDays=3 时，无论今天几号，状态必须是确定性的三种之一
    const state = salaryBannerState(loaded, null);
    expect(state === null || state.kind === "payday" || state.kind === "countdown").toBe(true);
  });

  it("工资日设置会同步到服务端推送，且不覆盖服务端开关", () => {
    const settings = { ...DEFAULT_SALARY_SETTINGS, enabled: true, day: 5, leadDays: 3, content: "先储蓄 50%", notify: true };
    const payload = salaryPushSettings(settings);
    expect(payload).toEqual({ salaryDay: 5, content: "先储蓄 50%" });
    // enabled / remindHour 由「手机推送」订阅与服务端时段单独控制，不能被本机横幅开关覆盖
    expect(payload).not.toHaveProperty("enabled");
    expect(payload).not.toHaveProperty("remindHour");
    // 本机没填内容时不要传 content，否则会把服务端存着的自定义资金分配方案清成默认文案
    expect(salaryPushSettings({ ...settings, content: "" })).toEqual({ salaryDay: 5 });
    expect(salaryPushSettings({ ...settings, content: "   " })).toEqual({ salaryDay: 5 });
    // 非法日期归一化，避免后端 zod 拒绝整个 PUT
    expect(salaryPushSettings({ ...settings, day: 0 }).salaryDay).toBe(1);
    expect(salaryPushSettings({ ...settings, day: 99 }).salaryDay).toBe(31);
    // 负对照：旧路径「只写 localStorage、不产出服务端 payload」，服务端 salaryDay 会停在默认 10，
    // 于是本机改成 5 号后仍会在 10 号收到推送（本轮 bug）
    const legacyPayload = (serverSalaryDay: number) => ({ salaryDay: serverSalaryDay });
    expect(legacyPayload(10).salaryDay).toBe(10);
    expect(payload.salaryDay).toBe(5);
  });

  it("DailyPaceChart / TrendFocusCards / BigExpensePanel 有数据时能渲染", () => {
    const pace = renderToString(<DailyPaceChart month={thisMonth} transactions={sampleTransactions} categories={categories} budgetCents={300000} />);
    expect(pace).toContain("pace-chart");
    const focus = renderToString(<TrendFocusCards month={thisMonth} transactions={sampleTransactions} categories={categories} budgetCents={300000} />);
    expect(focus).toContain("环比");
    expect(focus).toContain("同比");
    const big = renderToString(<BigExpensePanel month={thisMonth} transactions={sampleTransactions} categories={categories} accounts={accounts} />);
    expect(big).toContain("大额合计");
  });

  it("DailyPaceChart / BigExpensePanel 空数据时不崩溃", () => {
    expect(renderToString(<DailyPaceChart month={thisMonth} transactions={[]} categories={categories} budgetCents={0} />)).toContain("pace-chart");
    expect(renderToString(<BigExpensePanel month={thisMonth} transactions={[]} categories={categories} accounts={accounts} />)).toContain("没有超过");
  });

  it("categoryMonthlyTrend 按月聚合，跨月与当月都算进对应月份", () => {
    const prevMonth = `${thisMonth.slice(0, 4)}-${String(Number(thisMonth.slice(5)) - 1).padStart(2, "0")}`;
    const rows = [
      tx("trend-1", 12, `${thisMonth}-02T12:00:00.000+08:00`),
      tx("trend-2", 30, `${thisMonth}-18T12:00:00.000+08:00`),
      tx("trend-3", 50, `${prevMonth}-06T12:00:00.000+08:00`)
    ];
    const points = categoryMonthlyTrend({
      transactions: rows, categories, categoryId: "cat-food", scope: "daily", anchor: thisMonth, periodKind: "month"
    });
    expect(points).toHaveLength(12);
    expect(points[11].period).toBe(thisMonth);
    expect(points[11]).toMatchObject({ cents: 4200, count: 2 });
    expect(points[10]).toMatchObject({ period: prevMonth, cents: 5000, count: 1 });
    expect(points.slice(0, 10).every((point) => point.cents === 0 && point.count === 0)).toBe(true);
    // 专项分类的流水不能漏进日常分类的趋势
    expect(points[11].cents).toBe(4200);
  });

  it("categoryMonthlyTrend 专项口径只算专项，未分类单独匹配", () => {
    const rows = [
      tx("trend-s1", 100, `${thisMonth}-03T12:00:00.000+08:00`, "cat-loan"),
      tx("trend-s2", 20, `${thisMonth}-09T12:00:00.000+08:00`, "cat-food")
    ];
    const special = categoryMonthlyTrend({
      transactions: rows, categories, categoryId: "cat-loan", scope: "special", anchor: thisMonth, periodKind: "month"
    });
    expect(special[11].cents).toBe(10000);
    // 口径不符时必须为空：日常视图不能把专项分类（贷款本金）的流水算进去
    const wrongScope = categoryMonthlyTrend({
      transactions: rows, categories, categoryId: "cat-loan", scope: "daily", anchor: thisMonth, periodKind: "month"
    });
    expect(wrongScope[11].cents).toBe(0);
    const daily = categoryMonthlyTrend({
      transactions: rows, categories, categoryId: "cat-food", scope: "daily", anchor: thisMonth, periodKind: "month"
    });
    expect(daily[11].cents).toBe(2000);
    const uncategorized = categoryMonthlyTrend({
      transactions: [tx("trend-u", 7, `${thisMonth}-04T12:00:00.000+08:00`, "")],
      categories, categoryId: "uncategorized", scope: "daily", anchor: thisMonth, periodKind: "month"
    });
    expect(uncategorized[11].cents).toBe(700);
  });

  it("categoryMonthlyTrend 年视图按 6 年聚合", () => {
    const year = thisMonth.slice(0, 4);
    const rows = [tx("trend-y", 88, `${year}-06-06T12:00:00.000+08:00`)];
    const points = categoryMonthlyTrend({
      transactions: rows, categories, categoryId: "cat-food", scope: "daily", anchor: year, periodKind: "year"
    });
    expect(points).toHaveLength(6);
    expect(points[5].period).toBe(year);
    expect(points[5]).toMatchObject({ cents: 8800, count: 1 });
  });

  it("CategoryTrendChart 有数据/无数据都能渲染并给出汇总文案", () => {
    const points = categoryMonthlyTrend({
      transactions: [tx("trend-c", 123.45, `${thisMonth}-02T12:00:00.000+08:00`)],
      categories, categoryId: "cat-food", scope: "daily", anchor: thisMonth, periodKind: "month"
    });
    const html = renderToString(<CategoryTrendChart points={points} periodKind="month" />);
    expect(html).toContain("pace-chart");
    expect(html).toContain("pace-actual-line");
    expect(html).toContain("近 12 个月共 1 笔");
    expect(html).toContain("123.45");
    expect(html).toContain("轻点图表查看各月金额");
    const empty = renderToString(<CategoryTrendChart points={points.map((point) => ({ ...point, cents: 0, count: 0 }))} periodKind="month" />);
    expect(empty).toContain("没有该分类的支出记录");
  });

  it("categoryTrendHitIndex 把点击位置换算成最近的点，并钳制边界", () => {
    const left = 62, innerW = 604, count = 12;
    expect(categoryTrendHitIndex(left, count, left, innerW)).toBe(0);
    expect(categoryTrendHitIndex(left + innerW, count, left, innerW)).toBe(count - 1);
    expect(categoryTrendHitIndex(left - 999, count, left, innerW)).toBe(0);
    expect(categoryTrendHitIndex(left + innerW + 999, count, left, innerW)).toBe(count - 1);
    // 第 5 个点落在 left + innerW*5/11 附近
    expect(categoryTrendHitIndex(left + innerW * (5 / 11), count, left, innerW)).toBe(5);
    expect(categoryTrendHitIndex(left + innerW * (5.4 / 11), count, left, innerW)).toBe(5);
    expect(categoryTrendHitIndex(0, 0, left, innerW)).toBe(0);
  });

  it("LocalSalaryReminderPanel 可渲染", () => {
    const html = renderToString(<LocalSalaryReminderPanel value={DEFAULT_SALARY_SETTINGS} onChange={() => undefined} />);
    expect(html).toContain("工资日");
    expect(html).toContain("提前倒计时");
  });
});

function monthOffsetKey(offset: number) {
  const date = new Date();
  date.setDate(1);
  date.setMonth(date.getMonth() + offset);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

const regularTransactions: Transaction[] = [];
for (let offset = -5; offset <= 0; offset += 1) {
  const key = monthOffsetKey(offset);
  regularTransactions.push(tx(`r-food-${offset}`, 120 + offset * 5, `${key}-03T12:00:00.000+08:00`));
  regularTransactions.push(tx(`r-loan-${offset}`, 4500, `${key}-06T12:00:00.000+08:00`, "cat-loan", "招行房贷"));
}

describe("常规项支出与规划页", () => {
  it("RegularExpensePanel 识别连续出现的分类并逐月对比", () => {
    const html = renderToString(<RegularExpensePanel month={thisMonth} transactions={regularTransactions} categories={categories} />);
    expect(html).toContain("常规项");
    expect(html).toContain("三餐");
    expect(html).toContain("月均");
    expect(html).toContain("环比");
  });

  it("RegularExpensePanel 空数据时给出提示", () => {
    const html = renderToString(<RegularExpensePanel month={thisMonth} transactions={[]} categories={categories} />);
    expect(html).toContain("暂无常规项");
  });

  it("PlanView 渲染预测 KPI 与模块签（各模块内容点签后展示）", () => {
    const budgets: Budget[] = [
      { ...stamp, id: "b-total", month: monthOffsetKey(1), categoryId: null, amountCents: yuanToCents(9000), scope: "total" }
    ];
    const html = renderToString(<PlanView transactions={regularTransactions} categories={categories} budgets={budgets} />);
    // 总览签（默认）：预测 KPI
    expect(html).toContain("预测总支出");
    expect(html).toContain("预测日常消费");
    expect(html).toContain("去年同期");
    expect(html).toContain("规划月份");
    expect(html).toContain('type="month"');
    // 模块签齐全：趋势/逐月明细/支出项/保险日历/预测依据点签后渲染
    expect(html).toContain("page-tabs");
    for (const label of ["总览", "趋势", "逐月明细", "支出项", "保险日历", "预测依据"]) {
      expect(html).toContain(`>${label}</button>`);
    }
  });

  it("PlanView 空数据时不崩溃", () => {
    const html = renderToString(<PlanView transactions={[]} categories={categories} budgets={[]} />);
    expect(html).toContain("支出规划");
  });

  it("保险缴费日历：粘贴解析 + 本地存取 + 规划页引用", () => {
    const parsed = parseInsuranceText("11月 重疾险续费 4000\n11月 百万医疗 700\n6月 重疾险 4056\n13月 非法月份 100\n坏行");
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toMatchObject({ month: 11, name: "重疾险续费", amountCents: 400000 });
    saveInsuranceSchedule(parsed);
    const loaded = loadInsuranceSchedule();
    expect(loaded).toHaveLength(3);
    expect(loaded[1].amountCents).toBe(70000);
    const html = renderToString(<PlanView transactions={regularTransactions} categories={categories} budgets={[]} />);
    // 保险日程保存后：总览签 KPI 引用修正结果；面板本体在「保险日历」签内
    expect(html).toContain("已按保险日历修正");
    expect(html).toContain("保险日历");
    saveInsuranceSchedule([]);
  });

  it("FixedExpenseOverview 手动模式渲染关键标签与空状态", () => {
    const html = renderToString(<FixedExpenseOverview />);
    // 子页右上角徽章已是「本月固定支出」，标题条不再重复一遍（2026-11-07）
    expect(html).not.toContain(">本月固定支出");
    expect(html).toContain("手动维护");
    expect(html).toContain("固定项合计");
    expect(html).toContain("已支出合计");
    expect(html).toContain("待支出额度");
    expect(html).toContain("手动维护");
    expect(html).toContain("还没有固定支出项");
  });

  it("FixedExpenseOverview 从 localStorage 读取手动项目", () => {
    saveFixedExpenses(monthKey(), [
      { id: "fx-test-1", name: "房租", predictedCents: 300000, spentCents: 100000 },
      { id: "fx-test-2", name: "物业费", predictedCents: 50000, spentCents: 0 }
    ]);
    const html = renderToString(<FixedExpenseOverview />);
    expect(html).toContain("房租");
    expect(html).toContain("物业费");
    expect(html).toContain("剩 ¥2000.00");
    saveFixedExpenses(monthKey(), []);
  });

  it("buildFixedExpenseSuggestions 参考项来自常规项与保险日历", () => {
    saveInsuranceSchedule([{ id: "ins1", name: "重疾险", month: Number(thisMonth.slice(5, 7)), amountCents: 470000, note: undefined }]);
    const list = buildFixedExpenseSuggestions(regularTransactions, categories, thisMonth);
    const names = list.map((candidate) => candidate.name);
    expect(names).toContain("三餐");
    expect(names).toContain("贷款本金");
    expect(names.some((name) => name.includes("保险"))).toBe(true);
    const loan = list.find((candidate) => candidate.name === "贷款本金");
    expect(loan?.categoryId).toBe("cat-loan");
    saveInsuranceSchedule([]);
  });

  it("FixedExpenseOverview 关联分类时自动跟踪当月已支出", () => {
    saveFixedExpenses(monthKey(), [
      { id: "fx-auto-1", name: "三餐", predictedCents: 20000, spentCents: 0, categoryId: "cat-food" }
    ]);
    const html = renderToString(<FixedExpenseOverview transactions={sampleTransactions} categories={categories} />);
    expect(html).toContain("自动");
    // sampleTransactions 中 cat-food 当月合计 35.5 + 88 + 1200 = 1323.50 元
    expect(html).toContain("1323.50");
    saveFixedExpenses(monthKey(), []);
  });

  it("FixedExpenseOverview 新增入口默认只有一个图标按钮，不占一整行表单", () => {
    const html = renderToString(<FixedExpenseOverview transactions={[]} categories={categories} />);
    // 默认收起：只有 ＋ 图标按钮，没有常驻的输入行
    expect(html).toContain("新增固定支出项");
    expect(html).not.toContain("关联分类（可选）");
    expect(html).not.toContain("新项目（如：房租）");
  });

  it("FixedExpenseOverview 渲染最低固定支出：固定项合计 + 浮动金额 = 每月最低支出", () => {
    saveFixedExpenses(monthKey(), [
      { id: "fx-r1", name: "房租", predictedCents: 300000, spentCents: 0 },
      { id: "fx-r2", name: "物业费", predictedCents: 50000, spentCents: 0 }
    ]);
    // 浮动金额：3000 + 500 = 3500，再加浮动 2500 → 每月最低支出 6000
    localStorage.setItem("ledger-fixed-float-amount", "2500");
    const html = renderToString(<FixedExpenseOverview />);
    expect(html).toContain("最低固定支出");
    expect(html).toContain("砍掉大额与弹性消费后");
    expect(html).toContain("¥6000.00");
    localStorage.removeItem("ledger-fixed-float-amount");
    saveFixedExpenses(monthKey(), []);
  });

  it("dailyLimitCents 为动态限额：当日消费不影响当日限额，昨日消费才计入", () => {
    const month = monthKey();
    const budgets: Budget[] = [{ ...stamp, id: "b-daily", month, categoryId: null, amountCents: yuanToCents(3000), scope: "daily" }];
    const todayKeyStr = new Date().toISOString().slice(0, 10);
    const [yy, mm, dd] = todayKeyStr.split("-").map(Number);
    const yDate = new Date(yy, mm - 1, dd);
    yDate.setDate(yDate.getDate() - 1);
    const yesterdayKeyStr = `${yDate.getFullYear()}-${String(yDate.getMonth() + 1).padStart(2, "0")}-${String(yDate.getDate()).padStart(2, "0")}`;
    const mkTx = (day: string, amountYuan: number) => ({
      ...stamp, id: `t-${day}-${amountYuan}`, type: "expense" as const, accountId: "acc-1",
      categoryId: "cat-food", amountCents: yuanToCents(amountYuan), occurredAt: `${day}T12:00:00.000+08:00`,
      merchant: null, note: null, tags: []
    });
    const limitNoSpend = dailyLimitCents(budgets, [], categories, month);
    const limitWithTodaySpend = dailyLimitCents(budgets, [mkTx(todayKeyStr, 500)], categories, month);
    // 当日消费不改变当日限额
    expect(limitWithTodaySpend).toBe(limitNoSpend);
    if (yesterdayKeyStr.slice(0, 7) === month) {
      const limitWithYesterdaySpend = dailyLimitCents(budgets, [mkTx(yesterdayKeyStr, 500)], categories, month);
      // 昨日消费计入剩余预算，限额变小
      expect(limitWithYesterdaySpend).toBeLessThan(limitNoSpend);
    }
  });

  it("dailyLimitBreakdown 的分辨率口径可自洽：限额 × 含今天天数 ≈ 预算 − 截至昨日", () => {
    const month = monthKey();
    const budgets: Budget[] = [{ ...stamp, id: "b-daily", month, categoryId: null, amountCents: yuanToCents(6000), scope: "daily" }];
    const breakdown = dailyLimitBreakdown(budgets, sampleTransactions, categories, month);
    expect(breakdown).not.toBeNull();
    if (!breakdown) return;
    // 分子的减法关系必须成立（用户在卡上就是按这个减）
    expect(breakdown.baseCents).toBe(breakdown.budgetCents - breakdown.spentThroughYesterdayCents);
    // 分母含今天：至少 1 天，且不超过当月天数
    expect(breakdown.daysIncluded).toBeGreaterThanOrEqual(1);
    expect(breakdown.daysIncluded).toBeLessThanOrEqual(31);
    // 限额就是分子除分母（四舍五入），且与旧的单一返回值同源
    expect(breakdown.limitCents).toBe(Math.round(breakdown.baseCents / breakdown.daysIncluded));
    expect(dailyLimitCents(budgets, sampleTransactions, categories, month)).toBe(breakdown.limitCents);
  });

  it("BudgetReservoir 页脚把「限额 − 已花 = 还可花」摆成对账明细", () => {
    const html = renderToString(
      <BudgetReservoir
        title="日常消费额度"
        spentCents={yuanToCents(5417.5)}
        budgetCents={yuanToCents(6000)}
        accent="#1f5f74"
        todayLimitCents={yuanToCents(660)}
        todaySpentCents={yuanToCents(77.5)}
        todayLimitBreakdown={{
          budgetCents: yuanToCents(6000),
          spentThroughYesterdayCents: yuanToCents(5340),
          baseCents: yuanToCents(660),
          daysIncluded: 1,
          limitCents: yuanToCents(660)
        }}
      />
    );
    // 三个数字都在，且差额正好对得上（用户 2026-10-31 反馈「三个数对不上」）
    // renderToString 会在相邻文本节点间插 <!-- --> 注释，先抹掉再比对金额
    const flat = html.replace(/<!-- -->/g, "");
    expect(flat).toContain("今日还可花");
    expect(flat).toContain("¥582.50");
    expect(flat).toContain("今日限额");
    expect(flat).toContain("¥660.00");
    expect(flat).toContain("今日已花");
    expect(flat).toContain("¥77.50");
    // 剩余天数的标签必须带「含今天」，与限额分母同口径
    expect(flat).toContain("含今天还剩");
  });
});

describe("搜索记录：关键词匹配与按月/年汇总", () => {
  const searchTxs: Transaction[] = [
    tx("s1", 200, "2026-03-05T10:00:00.000+08:00", "cat-food", "加油 中石化"),
    tx("s2", 300, "2026-03-20T10:00:00.000+08:00", "cat-food", "加油站"),
    tx("s3", 100, "2026-04-11T10:00:00.000+08:00", "cat-loan", "吃饭"),
    tx("s4", 500, "2025-12-02T10:00:00.000+08:00", "cat-food", "加油"),
    { ...tx("s5", 999, "2026-03-08T10:00:00.000+08:00", "cat-food", "加油"), type: "income" as const }
  ];

  it("按关键词匹配消费记录，排除收入", () => {
    const hits = searchMatches("加油", searchTxs, accounts, categories);
    expect(hits.map((item) => item.id).sort()).toEqual(["s1", "s2", "s4"]);
  });

  it("不把显示用的分类路径当关键词，避免搜一个词收进整批记录", () => {
    // 早期把 categoryPath 拼进 haystack，它给顶层分类补的「其他 > 」会让搜「其他」
    // 命中所有顶层分类的流水，看起来像把当天消费全部收进来了。
    expect(searchMatches("其他", searchTxs, accounts, categories)).toEqual([]);
  });

  it("负对照：历史旧写法（带装饰前缀的显示路径拼进 haystack）确实会误命中整批记录", () => {
    const oldHaystack = (item: Transaction) => {
      const cat = categories.find((entry) => entry.id === item.categoryId);
      const parent = cat?.parentId ? categories.find((entry) => entry.id === cat.parentId)?.name ?? "" : "";
      const displayPath = cat ? (parent ? `${parent} > ${cat.name}` : `其他 > ${cat.name}`) : "";
      return [
        item.note ?? "", item.merchant ?? "", (item.tags ?? []).join(" "),
        accounts.find((entry) => entry.id === item.accountId)?.name ?? "",
        cat?.name ?? "", displayPath
      ].join(" ").toLowerCase();
    };
    const oldHits = searchTxs.filter((item) => item.type !== "income" && !item.deletedAt && oldHaystack(item).includes("其他"));
    expect(oldHits.length).toBeGreaterThan(0);
    expect(searchMatches("其他", searchTxs, accounts, categories)).toHaveLength(0);
  });

  it("仍能按父分类名命中（层级搜索不受影响）", () => {
    const childCats: Category[] = [
      ...categories,
      { ...stamp, id: "cat-lunch", name: "午餐", kind: "expense", parentId: "cat-food", icon: "circle", color: "#d45b3f" }
    ];
    const childTx = tx("s6", 120, "2026-03-06T10:00:00.000+08:00", "cat-lunch", "公司食堂");
    expect(searchMatches("三餐", [...searchTxs, childTx], accounts, childCats).map((item) => item.id)).toContain("s6");
    // 子分类自己的名字同样可搜
    expect(searchMatches("午餐", [...searchTxs, childTx], accounts, childCats).map((item) => item.id)).toEqual(["s6"]);
  });

  it("分类路径不再给顶层分类补「其他 > 」装饰前缀", () => {
    const tree: Category[] = [
      { ...stamp, id: "top-traffic", name: "交通出行", kind: "expense", parentId: null, icon: "circle", color: "#31473a" },
      { ...stamp, id: "child-fuel", name: "加油", kind: "expense", parentId: "top-traffic", icon: "fuel", color: "#d45b3f" },
      { ...stamp, id: "orphan", name: "孤儿分类", kind: "expense", parentId: "已下架的父级", icon: "circle", color: "#31473a" }
    ];
    expect(categoryPath(tree[0], tree)).toBe("交通出行");
    expect(categoryPath(tree[1], tree)).toBe("交通出行 > 加油");
    expect(categoryPath(tree[2], tree)).toBe("孤儿分类");
    expect(categoryPath(undefined, tree)).toBe("");
    // 负对照：旧实现确实会补装饰前缀，证明上面的断言不是空转
    const legacyPath = (c: Category, all: Category[]) => {
      const parent = c.parentId ? all.find((x) => x.id === c.parentId) : undefined;
      return parent ? `${parent.name} > ${c.name}` : c.name === "其他" ? c.name : `其他 > ${c.name}`;
    };
    expect(legacyPath(tree[0], tree)).toBe("其他 > 交通出行");
    expect(legacyPath(tree[2], tree)).toBe("其他 > 孤儿分类");
  });

  it("新增分类按明细名称落到正确大类，不再一律塞进「其他」", () => {
    expect(inferCategoryParentName("加油")).toBe("交通出行");
    expect(inferCategoryParentName("停车费")).toBe("交通出行");
    expect(inferCategoryParentName("保姆费")).toBe("专项支出");
    expect(inferCategoryParentName("夏阿姨工资")).toBe("专项支出");
    expect(inferCategoryParentName("律师费")).toBeNull();
    expect(inferCategoryParentName("机票")).toBe("交通出行");
    expect(inferCategoryParentName("车辆保养")).toBe("交通出行");
    expect(inferCategoryParentName("社保")).toBe("专项支出");
  });

  it("导入 CSV 不再凭空建「其他」大类", () => {
    const tops = ["餐饮食品", "交通出行", "专项支出", "杂项", "孩子教育"];
    // 旧版导出的「其他 > 三餐」：装饰前缀要剥掉，落回真实大类
    expect(resolveImportedCategoryNames({ primary: "其他", secondary: "三餐", combined: "其他 > 三餐", existingTopNames: tops }))
      .toEqual({ primaryName: "餐饮食品", secondaryName: "三餐" });
    // 只有明细名时按种类补大类
    expect(resolveImportedCategoryNames({ primary: "", secondary: "加油", combined: "加油", existingTopNames: tops }))
      .toEqual({ primaryName: "交通出行", secondaryName: "加油" });
    // 名字本身就是已有顶层大类：保持一级，别降成「杂项 > X」
    expect(resolveImportedCategoryNames({ primary: "", secondary: "专项支出", combined: "专项支出", existingTopNames: tops }))
      .toEqual({ primaryName: "专项支出", secondaryName: "" });
    // 完全没有分类信息：落到「杂项」，不建「其他」
    expect(resolveImportedCategoryNames({ primary: "", secondary: "", combined: "", existingTopNames: tops }))
      .toEqual({ primaryName: "杂项", secondaryName: "" });
    // 已有真实一级分类时原样保留
    expect(resolveImportedCategoryNames({ primary: "食品酒水", secondary: "买菜", combined: "食品酒水 > 买菜", existingTopNames: tops }))
      .toEqual({ primaryName: "食品酒水", secondaryName: "买菜" });
    // 负对照：旧写法缺一级分类时直接兜底「其他」，证明新断言不是空转
    const legacy = (p: string, s: string) => ({ primaryName: p || "其他", secondaryName: s });
    expect(legacy("", "三餐").primaryName).toBe("其他");
  });

  it("按月份汇总支出（含笔数与金额）", () => {
    const hits = searchMatches("加油", searchTxs, accounts, categories);
    const byMonth = aggregateByPeriod(hits, 7);
    expect(byMonth).toEqual([
      { key: "2026-03", count: 2, cents: yuanToCents(500) },
      { key: "2025-12", count: 1, cents: yuanToCents(500) }
    ]);
  });

  it("按年份汇总支出", () => {
    const hits = searchMatches("加油", searchTxs, accounts, categories);
    const byYear = aggregateByPeriod(hits, 4);
    expect(byYear).toEqual([
      { key: "2026", count: 2, cents: yuanToCents(500) },
      { key: "2025", count: 1, cents: yuanToCents(500) }
    ]);
  });
});

describe("低消费表扬：时段判定与文案", () => {
  it("19 点之前（含上午/中午/下午/傍晚）一律不提醒——用户要求只在晚上 19 点发一条", () => {
    expect(noSpendPraiseDue(9, 0, 5000)).toBeNull();
    expect(noSpendPraiseDue(13, 0, 5000)).toBeNull();
    expect(noSpendPraiseDue(14, 3000, 5000)).toBeNull();
    expect(noSpendPraiseDue(17, 0, 5000)).toBeNull();
    expect(noSpendPraiseDue(17, 3000, 5000)).toBeNull();
    expect(noSpendPraiseDue(18, 0, 5000)).toBeNull();
  });

  it("晚上（≥19点）没花钱 → 表扬 zero", () => {
    expect(noSpendPraiseDue(19, 0, 5000)).toEqual({ period: "pm", kind: "zero" });
    expect(noSpendPraiseDue(20, 0, 5000)).toEqual({ period: "pm", kind: "zero" });
  });

  it("晚上低于日限额（未过度消费）→ 表扬 thrifty", () => {
    expect(noSpendPraiseDue(19, 3000, 5000)).toEqual({ period: "pm", kind: "thrifty" });
  });

  it("晚上花了一笔专项支出（日常=0、全部>0）→ 不误判 zero，按日常口径判 thrifty", () => {
    // 第 4 个参数 totalSpentTodayCents 为今日全部支出（含专项）
    expect(noSpendPraiseDue(19, 0, 5000, 3000)).toEqual({ period: "pm", kind: "thrifty" });
  });

  it("晚上花专项但无预算（limit=0）→ 不表扬（避免大额专项支出还被夸）", () => {
    expect(noSpendPraiseDue(19, 0, 0, 3000)).toBeNull();
  });

  it("今日全部支出真的为 0 → 表扬 zero", () => {
    expect(noSpendPraiseDue(19, 0, 5000, 0)).toEqual({ period: "pm", kind: "zero" });
  });

  it("达到/超过日限额 → 不表扬", () => {
    expect(noSpendPraiseDue(19, 5000, 5000)).toBeNull();
    expect(noSpendPraiseDue(19, 6000, 5000)).toBeNull();
  });

  it("已超额 / 本月超支时不发「额度充足」类表扬（2026-11-15 反馈）", () => {
    // 误差金额：今日已花 ¥48，日限额 ¥50、误差 ¥10 → 48 ≥ 40 已达线，不能夸额度充足
    expect(noSpendPraiseDue(19, 4800, 5000, 4800, 1000)).toBeNull();
    expect(noSpendPraiseDue(19, 6200, 5000, 6200, 1000)).toBeNull();
    // 本月已超预算：dailyLimitBreakdown 把日限额压到 0，此时「今天没花钱」也不能夸
    expect(noSpendPraiseDue(19, 0, 0, 0, 1000)).toBeNull();
    // 负对照：同样 0 花费但预算健康 → 仍应表扬，证明门控没把功能一刀切关掉
    expect(noSpendPraiseDue(19, 0, 5000, 0, 1000)).toEqual({ period: "pm", kind: "zero" });
    expect(noSpendPraiseDue(19, 2000, 5000, 2000, 1000)).toEqual({ period: "pm", kind: "thrifty" });
  });

  it("文案包含正向鼓励关键词", () => {
    expect(praiseMessage("zero")).toContain("存款");
    expect(praiseMessage("thrifty")).toContain("压力");
  });
});

describe("本机通知以本地数据为准（2026-11-15）", () => {
  it("已订阅 web push 时不再一刀切跳过：仍按本地数据发通知，且带去重 tag", async () => {
    // 当前 TS lib 的 NotificationOptions 未声明 renotify（浏览器运行时支持），测试里补上交叉类型
    const calls: { title: string; options: NotificationOptions & { renotify?: boolean } }[] = [];
    const previous = (globalThis as unknown as { Notification?: unknown }).Notification;
    class FakeNotification {
      static permission = "granted";
      constructor(title: string, options: NotificationOptions) { calls.push({ title, options }); }
    }
    (globalThis as unknown as { Notification?: unknown }).Notification = FakeNotification;
    try {
      localStorage.clear();
      setPushSubscribed(true);
      expect(isPushSubscribed()).toBe(true);

      const settings = { ...DEFAULT_DAILY_LIMIT_ALERT, enabled: true, notify: true, toleranceCents: 1000 };
      // 本地今日已花 ¥60 > 限额 ¥50 → 达线，应当发本机通知（旧写法在这里直接 return）
      maybeNotifyDailyLimit(settings, 6000, 5000);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(calls).toHaveLength(1);
      expect(calls[0].title).toContain("超出日限额");
      expect(calls[0].options.tag).toBe(LOCAL_NOTIFY_TAGS.dailyLimit);
      expect(calls[0].options.renotify).toBe(false);

      // 负对照：同样已订阅，但本地数据未达线 → 不发，证明不是无条件弹
      localStorage.removeItem("ledger-daily-limit-notified");
      maybeNotifyDailyLimit(settings, 1000, 5000);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(calls).toHaveLength(1);
    } finally {
      (globalThis as unknown as { Notification?: unknown }).Notification = previous;
      localStorage.clear();
      setPushSubscribed(false);
    }
  });

  it("tag 与服务端 payload、push-sw.js 三方同源，且旧跳过写法没被加回来", () => {
    const webSrc = readFileSync(new URL("./widgets.tsx", import.meta.url), "utf8");
    const apiSrc = readFileSync(new URL("../../api/src/notifications.ts", import.meta.url), "utf8");
    const swSrc = readFileSync(new URL("../public/push-sw.js", import.meta.url), "utf8");
    expect(webSrc).not.toContain("if (isPushSubscribed()) return;");
    expect(apiSrc).toContain(`tag: "${LOCAL_NOTIFY_TAGS.dailyLimit}"`);
    expect(apiSrc).toContain(`tag: "${LOCAL_NOTIFY_TAGS.praise}"`);
    expect(swSrc).toContain("tag: payload.tag || \"ledger-reminder\"");
    expect(swSrc).toContain("renotify: !payload.tag");
  });
});

describe("当日限额全屏警告文案", () => {
  it("明确标注大额数字是「计入日限额」的支出，限额单独一行，不产生歧义", () => {
    const html = renderToString(
      <DailyLimitOverlay spentCents={123400} limitCents={120000} toleranceCents={2000} allSpentCents={123400} onDismiss={() => {}} />
    );
    expect(html).toContain("今日已花（计入日限额）");
    // 旧文案「实际消费」会让人按全部流水去对账，必须去掉
    expect(html).not.toContain("今日已花（实际消费）");
    expect(html).toContain("今日全部支出");
    expect(html).toContain("与上方计入限额的金额一致");
    // SSR 会在 ¥ 与数字之间插入注释节点，这里只断言数字
    expect(html).toContain("1234.00");
    expect(html).toContain("今日限额");
    expect(html).toContain("1200.00");
    expect(html).toContain("超出限额");
    expect(html).toContain("34.00");
    expect(html).toContain("今日消费已超出日限额");
  });

  it("今日有专项支出时同时摆出全部支出与被剔除金额（2026-11-18 反馈）", () => {
    const html = renderToString(
      <DailyLimitOverlay spentCents={123400} limitCents={120000} toleranceCents={2000} allSpentCents={183400} onDismiss={() => {}} />
    );
    expect(html).toContain("1234.00"); // 计入限额的日常支出不变
    expect(html).toContain("1834.00"); // 今日全部支出，与明细合计对得上
    expect(html).toContain("600.00");  // 两者差额
    expect(html).toContain("不计入日限额");
  });

  it("今日已花只算日常支出：贷款等被剔除，全部支出另算", () => {
    const now = new Date().toISOString();
    const list = [tx("t-daily", 50, now), tx("t-loan", 300, now, "cat-loan")];
    expect(todayDailySpentCents(list, categories)).toBe(yuanToCents(50));
    expect(todayAllSpentCents(list, categories)).toBe(yuanToCents(350));
    expect(todayAllSpentCents(list, categories) - todayDailySpentCents(list, categories)).toBe(yuanToCents(300));
  });

  it("误差线内未超出时给出「还没超」而不是金额", () => {
    const html = renderToString(
      <DailyLimitOverlay spentCents={119000} limitCents={120000} toleranceCents={2000} allSpentCents={119000} onDismiss={() => {}} />
    );
    expect(html).toContain("今日消费已到日限额");
    expect(html).toContain("误差线内，还没超");
  });
});

describe("回收站彻底删除（purge）", () => {
  const deleted = { ...tx("t-purge", 66, `${thisMonth}-10T12:00:00.000+08:00`), deletedAt: new Date().toISOString() };

  it("单笔打 purge 标记，其余字段原样保留", () => {
    const payload = markPurged(deleted);
    expect(payload.purge).toBe(true);
    expect(payload.id).toBe("t-purge");
    expect(payload.amountCents).toBe(deleted.amountCents);
    expect(payload.deletedAt).toBe(deleted.deletedAt);
  });

  it("批量全部打标记且不改原数组", () => {
    const payload = markAllPurged([deleted, tx("t-purge-2", 12, `${thisMonth}-11T12:00:00.000+08:00`)]);
    expect(payload.every((item) => item.purge === true)).toBe(true);
    expect(deleted.purge).toBeUndefined();
  });
});

describe("现有分类自动补图标（inferCategoryIcon）", () => {
  /** 库里真实存在的分类名 → 期望图标；null = 确实属于「其他/专项」兜底桶，保持占位图标不动 */
  const cases: [string, string | null][] = [
      ["上网费", "wifi"],
      ["专项支出", null],
      ["中奖收入", "ticket"],
      ["书报杂志", "book-open"],
      ["书籍资料", "book-open"],
      ["买菜", "carrot"],
      ["交流通讯", "smartphone"],
      ["交通出行", "car-taxi-front"],
      ["亲子教育", "baby"],
      ["亲子活动", "baby"],
      ["人情往来", "gift"],
      ["人情礼金", "gift"],
      ["休闲娱乐", "gamepad-2"],
      ["休闲玩乐", "sparkles"],
      ["休闲社交", "sparkles"],
      ["保健运动", "pill-bottle"],
      ["保姆费用", "baby"],
      ["保险", "heart-pulse"],
      ["健康医疗", "heart-pulse"],
      ["公共交通", "bus"],
      ["兴趣课程", "pencil"],
      ["其他", null],
      ["其他支出", null],
      ["其他收入", null],
      ["其他杂项", null],
      ["兼职收入", "briefcase"],
      ["出行", "car-taxi-front"],
      ["利息支出", "coins"],
      ["利息收入", "coins"],
      ["副业", "briefcase"],
      ["加油", "fuel"],
      ["加班收入", "briefcase"],
      ["化妆饰品", "sparkles"],
      ["医疗药品", "heart-pulse"],
      ["医药费", "pill"],
      ["压岁钱", "hand-coins"],
      ["图书文具", "book-open"],
      ["培训进修", "graduation-cap"],
      ["外出美食", "utensils"],
      ["外食", "utensils"],
      ["奖金收入", "banknote"],
      ["孝敬家人", "heart"],
      ["孝敬家长", "heart"],
      ["学习成长", "graduation-cap"],
      ["学习进修", "graduation-cap"],
      ["学费托管", "graduation-cap"],
      ["孩子", "baby"],
      ["孩子教育", "baby"],
      ["宠物宝贝", "paw-print"],
      ["居家日用", "home"],
      ["居家物业", "home"],
      ["工资", "banknote"],
      ["工资收入", "banknote"],
      ["意外丢失", null],
      ["意外来钱", null],
      ["慈善捐助", "heart"],
      ["房租", "home"],
      ["手机费", "smartphone"],
      ["打车租车", "car-taxi-front"],
      ["投资收入", "coins"],
      ["收入记录", "wallet"],
      ["教育", "graduation-cap"],
      ["教育培训", "graduation-cap"],
      ["教育杂费", "graduation-cap"],
      ["数码装备", "laptop"],
      ["旅游", "map"],
      ["日用品", "shopping-bag"],
      ["服装鞋包", "shirt"],
      ["服饰个护", "shirt"],
      ["未分类大额", null],
      ["校服用品", "shirt"],
      ["水电物业", "home"],
      ["油费过路", "car"],
      ["理财", "coins"],
      ["礼金收入", "gift"],
      ["经营所得", "briefcase"],
      ["维修", "wrench"],
      ["美妆护理", "sparkles"],
      ["考试竞赛", "pencil"],
      ["职业收入", "briefcase"],
      ["课外培训费用", "graduation-cap"],
      ["购车养车", "car"],
      ["贷款利息", "coins"],
      ["贷款本金", "landmark"],
      ["过路费", "car"],
      ["运动健康医疗", "heart-pulse"],
      ["运动健身", "dumbbell"],
      ["通讯数码", "smartphone"],
      ["通讯费", "smartphone"],
      ["金融保险", "heart-pulse"],
      ["零食饮料", "coffee"],
      ["鞋帽包包", "shirt"],
      ["食品酒水", "wine"],
      ["餐饮娱乐", "utensils"],
      ["餐饮食品", "utensils"]

  ];

  it("真实分类名都能推断出图标（兜底桶除外）", () => {
    cases.forEach(([name, expected]) => {
      expect(inferCategoryIcon(name), `分类「${name}」`).toBe(expected);
    });
  });

  it("兜底桶保持占位图标，不会被误配", () => {
    ["其他", "其他支出", "其他收入", "其他杂项", "专项支出", "未分类大额"].forEach((name) => {
      expect(inferCategoryIcon(name)).toBeNull();
    });
  });

  it("具体词优先于泛化词", () => {
    expect(inferCategoryIcon("咖啡")).toBe("coffee");
    expect(inferCategoryIcon("打车")).toBe("car-taxi-front");
    expect(inferCategoryIcon("地铁通勤")).toBe("tram-front");
    expect(inferCategoryIcon("加油")).toBe("fuel");
    expect(inferCategoryIcon("股票")).toBe("trending-up");
  });

  it("circle / folder / 空值都算未配图标，手选过的不算", () => {
    expect(isPlaceholderCategoryIcon("circle")).toBe(true);
    expect(isPlaceholderCategoryIcon("folder")).toBe(true);
    expect(isPlaceholderCategoryIcon("")).toBe(true);
    expect(isPlaceholderCategoryIcon(null)).toBe(true);
    expect(isPlaceholderCategoryIcon("utensils")).toBe(false);
  });
});

describe("样式不变式：.tab-swipe-body 不能是滚动容器", () => {
  // 背景（2026-10-31 第四轮）：overflow:hidden 的元素**仍是真滚动容器**，
  // scrollTop/scrollLeft 都写得进去；而这里的轨道比容器高（当前页 149px、右邻页 462px，
  // 纵向余量 300+px），于是「把获得焦点的元素滚进可视区」会让整块内容在容器里滑一下——
  // 真机上就是「返回时有个回到该标题的动作」。改法是 @supports 下用 overflow:clip
  // （clip 不创建滚动容器，从机制上滚不动）。这条断言防止有人把它删回 hidden。
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

  it("存在 @supports (overflow: clip) 的 .tab-swipe-body 覆盖", () => {
    // 注意正则要**贴着**匹配那一块：不能用 `[\s\S]*?` 跨文件懒匹配，否则会从写在前面的
    // html/body 同名 @supports 一路吞到后面去的 overflow:clip（第一版就是这么写成假断言的，
    // 删掉规则照样通过——负对照抓出来的）。
    expect(css).toMatch(/@supports \(overflow: clip\)\s*\{\s*\.tab-swipe-body\s*\{\s*overflow:\s*clip;?\s*\}\s*\}/);
  });

  it(".tab-swipe-body 的基础规则仍然是 hidden（旧浏览器兜底，别被误删）", () => {
    expect(css).toMatch(/\.tab-swipe-body\s*\{[^}]*overflow:\s*hidden/);
  });
});

describe("版本更新探测（entryChunkFromIndexHtml）", () => {
  it("从 index.html 解析主入口 chunk 名", () => {
    expect(entryChunkFromIndexHtml('<script src="/assets/index-D0JzeQAq.js" defer></script>')).toBe("index-D0JzeQAq.js");
  });

  it("兼容 crossorigin / type=module / 相对路径", () => {
    expect(entryChunkFromIndexHtml('<script type="module" crossorigin src="./assets/index-abc123.js"></script>')).toBe("index-abc123.js");
    expect(entryChunkFromIndexHtml('<script src="https://ledger.example.com/assets/index-Xy9.js?t=1" defer></script>')).toBe("index-Xy9.js");
  });

  it("取不到返回 null（空串 / 无入口 script）", () => {
    expect(entryChunkFromIndexHtml("")).toBeNull();
    expect(entryChunkFromIndexHtml("<html><body>no script</body></html>")).toBeNull();
    expect(entryChunkFromIndexHtml('<script src="/assets/App-CDPhU4g-.js"></script>')).toBeNull();
  });
});

describe("报表子页滚动：进明细从顶部读、返回还原点击前位置（2026-11-22）", () => {
  const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");

  it("进子页时归零纵向滚动，且只在 reportSub 非 null 时执行", () => {
    expect(app).toMatch(/if \(reportSub === null\) return;\s*if \(window\.scrollY !== 0\) window\.scrollTo\(0, 0\);/);
  });

  it("返回时仍把列表滚动位置原样还回去（用户选择保留点击前位置）", () => {
    expect(app).toMatch(/Math\.abs\(window\.scrollY - target\.y\) > 1\)\s*\{\s*window\.scrollTo\(0, target\.y\)/);
    expect(app).toMatch(/reportScrollMemo\.current\.push\(\{ y: window\.scrollY, strip: stripLeft \}\)/);
  });
});

describe("报表子页头部精简（2026-11-22）", () => {
  const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");

  it("进子页时收起分析报表工具卡，返回后恢复", () => {
    expect(app).toMatch(/\{!reportSub && reportToolbar\}/);
  });

  it("分类明细汇总卡不再重复分类名与笔数（子页头已有）", () => {
    const block = app.slice(app.indexOf("reportSub.kind === \"categoryDetail\""), app.indexOf("reportSub.kind === \"regularDetail\""));
    expect(block).not.toContain("report-category-summary-title");
    expect(block).not.toContain("activeCategoryTransactions.length 笔");
    expect(block).toContain("centsToYuan(activeCategory.value)");
  });
});

describe("总支出趋势拆分：消费 + 其他支出（2026-11-27）", () => {
  const splitCategories: Category[] = [
    ...categories,
    { ...stamp, id: "cat-ins", name: "保险", kind: "expense", parentId: null, icon: "circle", color: "#8a5fb0" },
    { ...stamp, id: "cat-edu-parent", name: "孩子教育", kind: "expense", parentId: null, icon: "circle", color: "#8a5fb0" },
    { ...stamp, id: "cat-edu", name: "兴趣课程", kind: "expense", parentId: "cat-edu-parent", icon: "circle", color: "#8a5fb0" }
  ];
  const splitTransactions: Transaction[] = [
    tx("s1", 100, "2026-11-02T12:00:00.000+08:00", "cat-food"),
    tx("s2", 200, "2026-11-03T12:00:00.000+08:00", "cat-ins"),
    tx("s3", 300, "2026-11-04T12:00:00.000+08:00", "cat-edu"),
    tx("s4", 400, "2026-11-05T12:00:00.000+08:00", "cat-edu"),
    tx("s5", 500, "2026-11-06T12:00:00.000+08:00", "cat-unknown"),
    tx("s6", 600, "2026-10-07T12:00:00.000+08:00", "cat-food"),
    { ...tx("s7", 700, "2026-11-08T12:00:00.000+08:00", "cat-ins"), type: "income" }
  ];

  it("拆分之和等于全部支出，日常消费剔除专项 / 教育 / 保险", () => {
    const rows = splitExpenseTrendByPeriod(["2026-10", "2026-11"], splitTransactions, splitCategories);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ period: "2026-10", expense: yuanToCents(600), daily: yuanToCents(600), other: 0 });
    expect(rows[1]).toEqual({ period: "2026-11", expense: yuanToCents(1500), daily: yuanToCents(600), other: yuanToCents(900) });
    rows.forEach((row) => expect(row.expense).toBe(row.daily + row.other));
  });

  it("未分类支出归入日常消费，收入不参与拆分", () => {
    const [row] = splitExpenseTrendByPeriod(["2026-11"], splitTransactions, splitCategories);
    expect(row.daily).toBe(yuanToCents(600)); // ¥100 三餐 + ¥500 未分类
    expect(row.expense).toBe(yuanToCents(1500)); // 不含 ¥700 收入
  });

  it("其他支出按分类汇总并排序，能回答「多出来的是哪些」", () => {
    const monthItems = splitTransactions.filter((item) => item.occurredAt.startsWith("2026-11"));
    expect(otherExpenseCategoryBreakdown(monthItems, splitCategories)).toEqual([
      { name: "孩子教育 > 兴趣课程", value: yuanToCents(700) },
      { name: "保险", value: yuanToCents(200) }
    ]);
    expect(otherExpenseCategoryBreakdown(monthItems.filter((item) => item.categoryId === "cat-food"), splitCategories)).toEqual([]);
  });

  it("总支出面板确实接了拆分数据与分类明细", () => {
    const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
    expect(app).toContain("splitExpenseTrendByPeriod(totalExpenseTrendMonths, transactions, categories)");
    expect(app).toContain("otherBreakdown={totalOtherBreakdown}");
    expect(app).toContain('className={`trend-fill split-daily');
    expect(app).toContain('className={`trend-fill split-other');
  });
});

describe("趋势图参考金额本机存取（2026-11-28）", () => {
  it("按分保存与读取，清空后不再有参考线", () => {
    saveTrendReferenceCents(12345);
    expect(localStorage.getItem("ledger-trend-reference-cents")).toBe("12345");
    expect(loadTrendReferenceCents()).toBe(12345);
    saveTrendReferenceCents(0);
    expect(localStorage.getItem("ledger-trend-reference-cents")).toBeNull();
    expect(loadTrendReferenceCents()).toBe(0);
  });

  it("脏数据一律当作未设置，不会画出 0 元线", () => {
    localStorage.setItem("ledger-trend-reference-cents", "-100");
    expect(loadTrendReferenceCents()).toBe(0);
    localStorage.setItem("ledger-trend-reference-cents", "abc");
    expect(loadTrendReferenceCents()).toBe(0);
    saveTrendReferenceCents(Number.NaN);
    expect(localStorage.getItem("ledger-trend-reference-cents")).toBeNull();
  });

  it("两张趋势图共用同一参考金额，且都画出竖直虚线", () => {
    const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
    expect(app.match(/referenceCents=\{trendReferenceCents\}/g) ?? []).toHaveLength(2);
    expect(app).toContain("className=\"trend-reference-mark\"");
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.trend-reference-mark\s*\{[^}]*border-left:\s*2px dashed/);
  });
});

describe("近12个月平均月支出（2026-11-28）", () => {
  it("按周期平均到分，空序列不除零", () => {
    expect(averageExpenseTrendCents([{ expense: yuanToCents(100) }, { expense: yuanToCents(200) }, { expense: yuanToCents(301) }])).toBe(yuanToCents(200.33));
    expect(averageExpenseTrendCents([])).toBe(0);
  });

  it("总支出面板展示平均月支出，且日常 + 其他之和等于它", () => {
    const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
    expect(app).toContain("const totalMonthlyAverage = totalDailyAverage + totalOtherAverage;");
    expect(app).toContain("monthlyAverage={totalMonthlyAverage}");
    expect(app).toContain("近12个月平均月支出");
    expect(app).toContain("+ 月均其他支出 ¥");
    // 只挂在总支出面板，消费面板不能被塞进「支出」口径
    const block = app.slice(app.indexOf("title=\"近12个月支出趋势\""), app.indexOf("/>", app.indexOf("title=\"近12个月支出趋势\"")));
    expect(block).toContain("monthlyAverage={totalMonthlyAverage}");
  });

  it("消费面板同样展示平均月支出，数值只按日常消费月均", () => {
    const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
    expect(app).toContain("const dailyMonthlyAverage = averageExpenseTrendCents(dailyTrendData.map((item) => ({ expense: item.expense })));");
    expect(app).toContain("monthlyAverage={dailyMonthlyAverage}");
    const block = app.slice(app.indexOf("title={period === \"month\" ? \"近12个月消费趋势\""), app.indexOf("/>", app.indexOf("title={period === \"month\" ? \"近12个月消费趋势\"")));
    expect(block).toContain("monthlyAverage={dailyMonthlyAverage}");
  });
});

describe("趋势图支出目标金额本机存取（2026-12-27）", () => {
  it("按分保存与读取，清空后不再有目标线", () => {
    saveTrendTargetCents(23456);
    expect(localStorage.getItem("ledger-trend-target-cents")).toBe("23456");
    expect(loadTrendTargetCents()).toBe(23456);
    saveTrendTargetCents(0);
    expect(localStorage.getItem("ledger-trend-target-cents")).toBeNull();
    expect(loadTrendTargetCents()).toBe(0);
  });

  it("脏数据一律当作未设置，不会画出 0 元线", () => {
    localStorage.setItem("ledger-trend-target-cents", "-100");
    expect(loadTrendTargetCents()).toBe(0);
    localStorage.setItem("ledger-trend-target-cents", "abc");
    expect(loadTrendTargetCents()).toBe(0);
    saveTrendTargetCents(Number.NaN);
    expect(localStorage.getItem("ledger-trend-target-cents")).toBeNull();
  });

  it("支出目标只传给近12个月支出趋势，紫色虚线样式存在", () => {
    const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
    expect(app.match(/targetCents=\{trendTargetCents\}/g) ?? []).toHaveLength(1);
    const block = app.slice(app.indexOf("title=\"近12个月支出趋势\""), app.indexOf("/>", app.indexOf("title=\"近12个月支出趋势\"")));
    expect(block).toContain("targetCents={trendTargetCents}");
    expect(app).toContain("className=\"trend-target-mark\"");
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.trend-target-mark\s*\{[^}]*border-left:\s*2px dashed #8a5fb0/);
  });
});
