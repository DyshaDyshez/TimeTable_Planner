// modules/payroll.js
// ★ Помесячный режим расчёта зарплаты + настройки выплат (аванс / остаток).
//
// Логика:
//   • Недельный режим (mode = 'weekly') — существующее поведение, не меняем.
//   • Месячный режим (mode = 'monthly') — начисление = сумма недельных расчётов
//     за календарный месяц (недели, чей понедельник попадает в месяц).
//   • Аванс — доля от начисленного (или фикс / факт первой половины).
//   • Остаток — начисленное минус аванс (минус погасленные долги при включённом
//     includeDebts) — это и есть «к выплате».
//
// Настройки живут в companies/{id}.settings.finance.payroll,
// персональные переопределения — в salarySettings/{employeeId}.payroll.

export const DEFAULT_PAYROLL_SETTINGS = {
    mode: 'weekly',
    periodStartDay: 1,
    advance: {
        enabled: true,
        basis: 'percent', // 'percent' | 'fixed' | 'halfMonth' | 'none'
        percent: 40,
        fixedAmount: 0,
        day: 25,          // день месяца, когда аванс выплачен
        monthOffset: 0   // смещение месяца относительно расчётного (0 = тот же)
    },
    remainder: {
        day: 10,          // день месяца, когда остаток выплачен
        monthOffset: 1    // смещение месяца относительно расчётного (0 = тот же)
    },
    includeDebts: true
};

const PAYOUT_BASES = ['percent', 'fixed', 'halfMonth', 'none'];

function clampInt(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * Нормализация настроек выплат. deep-мерж с базовыми значениями.
 */
export function normalizePayrollSettings(raw = {}, base = DEFAULT_PAYROLL_SETTINGS) {
    const b = {
        mode: base.mode === 'monthly' ? 'monthly' : 'weekly',
        periodStartDay: base.periodStartDay || 1,
        advance: { ...(base.advance || {}), ...(raw.advance || {}) },
        remainder: { ...(base.remainder || {}), ...(raw.remainder || {}) },
        includeDebts: raw.includeDebts !== undefined ? raw.includeDebts !== false : (base.includeDebts !== false)
    };
    const modeRaw = String(raw.mode || base.mode || 'weekly');
    b.mode = modeRaw === 'monthly' ? 'monthly' : 'weekly';
    b.periodStartDay = clampInt(b.periodStartDay, 1, 31, 1);

    const advSrc = b.advance || {};
    b.advance = {
        ...advSrc,
        enabled: advSrc.enabled !== false,
        basis: PAYOUT_BASES.includes(advSrc.basis) ? advSrc.basis : 'percent',
        percent: clampInt(advSrc.percent, 0, 100, 40),
        fixedAmount: Math.max(0, Number(advSrc.fixedAmount) || 0),
        day: clampInt(advSrc.day, 1, 28, 25),
        monthOffset: clampInt(advSrc.monthOffset, -2, 2, 0)
    };
    const remSrc = b.remainder || {};
    b.remainder = {
        ...remSrc,
        day: clampInt(remSrc.day, 1, 28, 10),
        monthOffset: clampInt(remSrc.monthOffset, -2, 2, 1)
    };
    return b;
}

/** Ключ месяца вида 'YYYY-MM' (UTC). */
export function getMonthKeyFromDate(date) {
    const d = new Date(date);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Диапазон расчётного месяца (UTC). offset = месяцы от текущего. */
export function getMonthRange(offset = 0, now = new Date()) {
    const ref = now instanceof Date ? now : new Date();
    const y = ref.getUTCFullYear();
    const m = ref.getUTCMonth() + offset;
    const start = new Date(Date.UTC(y, m, 1));
    const end = new Date(Date.UTC(y, m + 1, 0));
    const monthKey = `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, '0')}`;
    return { start, end, monthKey, year: start.getUTCFullYear(), month: start.getUTCMonth() + 1 };
}

/** ISO-неделя вида 'YYYY-Www' (UTC). Совпадает с прежней реализацией. */
export function getWeekKeyUTC(date) {
    const d = new Date(date);
    const day = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - day);
    const y = d.getUTCFullYear();
    const week = Math.ceil(((d - Date.UTC(y, 0, 1)) / 864e5 + 1) / 7);
    return `${y}-W${String(week).padStart(2, '0')}`;
}

/**
 * Недели, «попадающие» в месяц (понедельный день недели входит в месяц).
 * Возвращает [{ weekKey, dates: [Date x7], monday, weekEnd }].
 */
export function getWeeksForMonth(offset = 0, now = new Date()) {
    const { start, end } = getMonthRange(offset, now);
    const startDay = start.getUTCDay();
    const add = startDay === 1 ? 0 : (startDay === 0 ? 1 : 8 - startDay);
    let cur = new Date(start.getTime() + add * 86400000);
    const weeks = [];
    while (cur <= end) {
        const dates = [];
        for (let i = 0; i < 7; i++) dates.push(new Date(cur.getTime() + i * 86400000));
        weeks.push({ weekKey: getWeekKeyUTC(cur), dates, monday: new Date(cur.getTime()), weekEnd: new Date(cur.getTime() + 6 * 86400000) });
        cur = new Date(cur.getTime() + 7 * 86400000);
    }
    return weeks;
}

/**
 * Дата выплаты по правилу месяца (monthKey вида 'YYYY-MM'):
 * day + monthOffset от месяца-расчётника.
 */
export function getPayoutDate(monthKey, day, monthOffset = 0) {
    const [y, m] = String(monthKey || '').split('-').map(Number);
    if (!y || !m) return new Date(NaN);
    const target = new Date(Date.UTC(y, (m - 1) + monthOffset, 1));
    const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
    target.setUTCDate(Math.min(Math.max(1, day || 1), last));
    return target;
}

export const PAYOUT_STATUS_LABELS = {
    paid: '✅ Оплачено',
    partial: 'Частично оплачено',
    overdue: 'Просрочено',
    planned: 'Ожидает выплаты',
    none: '—'
};

/**
 * Статус выплаты: paid / partial / overdue / planned / none.
 */
export function getPayoutStatus(amount, record, plannedDate) {
    if (!(Number(amount) > 0)) return 'none';
    const paidAmount = Number(record?.paidAmount) || 0;
    if (paidAmount >= Number(amount) - 1e-9) return 'paid';
    if (paidAmount > 0) return 'partial';
    if (plannedDate) {
        const pd = plannedDate instanceof Date ? plannedDate : new Date(plannedDate);
        if (!Number.isNaN(pd.getTime()) && pd < new Date()) return 'overdue';
    }
    return 'planned';
}

/** Половина месяца для аванса «по факту отработки». */
export const HALF_MONTH_CUTOFF_DAY = 15;

/**
 * Суммарный расчёт за период (месяц) из недельных статистик.
 */
export function computePeriodPay({ weekStats = [], settings = {}, payroll = {}, activeDebt = 0 }) {
    const p = normalizePayrollSettings(payroll);
    let accrued = 0, days = 0, hours = 0, ot = 0;
    let firstHalfGross = 0;

    for (const s of weekStats || []) {
        accrued += Number(s.total) || 0;
        days += Number(s.days) || 0;
        hours += Number(s.totalHours) || 0;
        ot += Number(s.ot) || 0;
        if (Number(s.mondayDay) <= HALF_MONTH_CUTOFF_DAY) firstHalfGross += Number(s.total) || 0;
    }

    const hasDed = !settings || settings.deductionDisabled !== true;
    const deductRate = hasDed ? Number(settings?.deductRate) || 0 : 0;
    const deduction = hasDed ? accrued * deductRate : 0;
    const netAccrued = Math.max(0, accrued - deduction);

    const firstHalfDeduction = hasDed ? firstHalfGross * deductRate : 0;
    const firstHalfNet = Math.max(0, firstHalfGross - firstHalfDeduction);

    let advanceAmount = 0;
    if (p.advance.enabled) {
        const adv = p.advance;
        if (adv.basis === 'percent') advanceAmount = netAccrued * (Number(adv.percent) || 0) / 100;
        else if (adv.basis === 'fixed') advanceAmount = Math.max(0, Number(adv.fixedAmount) || 0);
        else if (adv.basis === 'halfMonth') advanceAmount = firstHalfNet;
    }
    advanceAmount = Math.min(netAccrued, Math.max(0, advanceAmount));

    const debt = Number(activeDebt) || 0;
    const debtDeduction = p.includeDebts ? Math.min(debt, Math.max(0, netAccrued - advanceAmount)) : 0;
    const remainderAmount = Math.max(0, netAccrued - advanceAmount - debtDeduction);

    return {
        accrued, days, hours, ot, deduction, netAccrued,
        firstHalfGross, firstHalfNet,
        advanceAmount, debtDeduction, remainderAmount,
        payroll: p
    };
}

/** Вспомогательная: сумма к выплате (остаток после аванса и долгов). */
export function computePayableAmount(result) {
    return Math.max(0, Number(result?.remainderAmount) || 0);
}

/** Ключ документа period: employeeId_YYYY-MM */
export function periodDocId(employeeId, periodKey) {
    return `${employeeId}_${periodKey}`;
}
