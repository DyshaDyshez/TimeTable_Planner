// employee-view.js
// Просмотр зарплаты сотрудником (только чтение).
//
// ЛОГИКА (совпадает с admin-dashboard.js):
// - Для каждого дня отдельно:
//     • adminEditedDays[i] === true → данные админа (в т.ч. 0ч = отмена дня)
//     • иначе → данные из отметок
// - Ничего в БД НЕ записываем.
//
// ★ ДОБАВЛЕНО ОТОБРАЖЕНИЕ НАДБАВКИ ЗА ВОСКРЕСЕНЬЕ

import { calculateWeekPay } from './modules/calculator.js';
import { calculateDayHoursFromLogs } from './modules/attendance.js';
import { DEFAULT_PAYROLL_SETTINGS, normalizePayrollSettings, getMonthRange, getWeekKeyUTC, getWeeksForMonth, getPayoutDate, getPayoutStatus, PAYOUT_STATUS_LABELS, computePeriodPay } from './modules/payroll.js?v=20261209b';

const { db, doc, getDoc, collection, query, where, getDocs } = window;

const urlParams = new URLSearchParams(window.location.search);
const EMPLOYEE_ID = urlParams.get('id');

if (!EMPLOYEE_ID) {
    document.body.innerHTML = `
        <div style="padding:50px;text-align:center;color:var(--red);">
            <h1>❌ Ошибка!</h1>
            <p>Не указан ID сотрудника.</p>
        </div>
    `;
    throw new Error('No employee ID');
}

// ============================================
// СОСТОЯНИЕ
// ============================================
let currentWeekOffset = 0;
let currentMonthOffset = 0;
let monthlyRenderSeq = 0;
let lastMonthlyCopy = '';
const weekDataCache = new Map();
let advancesPromise = null;
let currentData = null;
let employeeName = 'Сотрудник';
let employeeCompanyId = null; // ★ Компания сотрудника — сужает все запросы
let employeeBlockedByCompany = false; // ★ Deep-link с чужой компанией → блокировка
let allAttendance = {};  // ключ 'YYYY-MM-DD' → [logs]
let companyPayroll = { ...DEFAULT_PAYROLL_SETTINGS }; // ★ Настройки выплат компании (monthly mode)
let settings = { 
    rDay: 3000, 
    rExtra: 3500, 
    rOt1: 400, 
    rOt2: 800, 
    otLimit: 5, 
    hpd: 8,
    sundayBonusEnabled: false,
    sundayBonusAmount: 1000
};
let cur = '₽'; // ★ Символ валюты (настройка компании / сотрудника)

const DAY_NAMES = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

// ============================================
// УТИЛИТЫ
// ============================================
function getUTCDateStr(date) { return new Date(date).toISOString().slice(0, 10); }

function getWeekDatesUTC(offset) {
    const today = new Date();
    const utcToday = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
    const dayOfWeek = new Date(utcToday).getUTCDay();
    const daysToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const mondayUTC = new Date(utcToday - daysToMonday * 86400000 + offset * 7 * 86400000);
    const dates = [];
    for (let i = 0; i < 7; i++) {
        const d = new Date(mondayUTC);
        d.setUTCDate(d.getUTCDate() + i);
        dates.push(d);
    }
    return dates;
}

function formatDateDisplay(d) {
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
}
function formatDateFull(d) {
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short', year: 'numeric' });
}
function formatHours(h) {
    return Number(h).toFixed(2).replace('.', ',');
}

// ============================================
// ЗАГРУЗКА
// ============================================
async function loadEmployeeInfo() {
    try {
        const d = await getDoc(doc(db, 'salaryEmployees', EMPLOYEE_ID));
        if (d.exists()) {
            const data = d.data();
            employeeName = data.name || 'Сотрудник';
            employeeCompanyId = data.companyId || null; // ★ Сфокусируем запросы на свою компанию

            // ★ Deep-link с указанием чужой компании → блокируем просмотр
            const preCompanyId = urlParams.get('company');
            if (preCompanyId && employeeCompanyId && preCompanyId !== employeeCompanyId) {
                employeeBlockedByCompany = true;
                document.body.innerHTML = `
                    <div style="max-width:520px;margin:90px auto;text-align:center;padding:40px;border:1px solid rgba(229,72,77,.4);border-radius:16px;background:rgba(229,72,77,.06);">
                        <div style="font-size:3rem;">⛔</div>
                        <h2 style="color:var(--red);margin:14px 0;">Сотрудник не относится к этой компании</h2>
                        <p style="color:var(--mut);line-height:1.6;">Доступ к данным сотрудника другого тенанта запрещён.</p>
                    </div>`;
                return;
            }

            const badge = document.getElementById('userBadge');
            const nameEl = document.getElementById('userName');
            const avatarEl = document.getElementById('userAvatar');
            const idLabelEl = document.getElementById('userIdLabel');
            if (badge) { badge.style.display = 'flex'; badge.title = `ID: ${EMPLOYEE_ID}`; }
            if (nameEl) nameEl.textContent = employeeName;
            if (avatarEl) avatarEl.textContent = employeeName.charAt(0).toUpperCase();
            if (idLabelEl) idLabelEl.textContent = `ID: ${EMPLOYEE_ID.substring(0, 8)}...`;
        }
    } catch (e) { console.warn(e); }
}

async function loadCompanyFinance() {
    try {
        const cid = employeeCompanyId;
        if (!cid) return;
        const snap = await getDoc(doc(db, 'companies', cid));
        if (!snap.exists()) return;
        const data = snap.data() || {};
        const s = data.settings || {};
        const fin = s.finance || data.finance || {};
        const ccy = (s.structure && s.structure.currency) || data.currency || '';
        if (ccy) cur = ccy;

        // ★ Компания — база настроек, персональные значения применяются ниже
        // и имеют приоритет. Так расчёт сотрудника совпадает с админ-панелью.
        settings = {
            ...settings,
            rDay: fin.rDay !== undefined ? fin.rDay : settings.rDay,
            rExtra: fin.rExtra !== undefined ? fin.rExtra : settings.rExtra,
            rOt1: fin.rOt1 !== undefined ? fin.rOt1 : settings.rOt1,
            rOt2: fin.rOt2 !== undefined ? fin.rOt2 : settings.rOt2,
            otLimit: fin.otLimit !== undefined ? fin.otLimit : settings.otLimit,
            hpd: fin.hpd !== undefined ? fin.hpd : settings.hpd,
            sundayBonusEnabled: fin.sundayBonusEnabled !== undefined ? fin.sundayBonusEnabled === true : settings.sundayBonusEnabled,
            sundayBonusAmount: fin.sundayBonusAmount !== undefined ? fin.sundayBonusAmount : settings.sundayBonusAmount,
            deductRate: fin.deductRate !== undefined ? Number(fin.deductRate) : settings.deductRate,
            deductionDisabled: fin.deductionDisabled !== undefined ? fin.deductionDisabled === true : settings.deductionDisabled
        };
    } catch (e) { console.warn('Настройки компании недоступны:', e); }
}

async function loadSettings() {
    try {
        const d = await getDoc(doc(db, 'salarySettings', EMPLOYEE_ID));
        if (d.exists()) {
            const data = d.data();
            settings = {
                ...settings,
                rDay: data.rDay || settings.rDay,
                rExtra: data.rExtra || settings.rExtra,
                rOt1: data.rOt1 || settings.rOt1,
                rOt2: data.rOt2 || settings.rOt2,
                otLimit: data.otLimit || settings.otLimit,
                hpd: data.hpd || settings.hpd,
                // ★ НОВЫЕ ПОЛЯ
                currency: data.currency || cur || '₽',
                sundayBonusEnabled: data.sundayBonusEnabled !== undefined ? data.sundayBonusEnabled === true : settings.sundayBonusEnabled,
                sundayBonusAmount: data.sundayBonusAmount || settings.sundayBonusAmount,
                deductRate: data.deductRate !== undefined ? Number(data.deductRate) : settings.deductRate,
                deductionDisabled: data.deductionDisabled !== undefined ? data.deductionDisabled === true : settings.deductionDisabled
            };
            cur = settings.currency || '₽';
            settings.payroll = data.payroll || null;
        }
        const ids = ['rDay','rExtra','rOt1','rOt2','otLimit'];
        ids.forEach(id => {
            const el = document.getElementById(id);
            if (el) el.value = settings[id];
        });
    } catch (e) { console.warn(e); }
}

/** Настройки выплат с персональным переопределением сотрудника. */
function getEmployeePayroll() {
    const companyP = normalizePayrollSettings(companyPayroll);
    const empP = settings.payroll ? normalizePayrollSettings(settings.payroll, companyP) : companyP;
    const mergedRaw = {
        ...companyP,
        ...empP,
        advance: { ...companyP.advance, ...(empP.advance || {}) },
        remainder: { ...companyP.remainder, ...(empP.remainder || {}) }
    };
    return normalizePayrollSettings(mergedRaw);
}

async function loadCompanyPayrollForEmployee() {
    try {
        const cid = employeeCompanyId;
        if (!cid) return;
        const snap = await getDoc(doc(db, 'companyPayroll', cid));
        companyPayroll = normalizePayrollSettings(snap.exists() ? snap.data() : {});
    } catch (e) {
        companyPayroll = { ...DEFAULT_PAYROLL_SETTINGS };
    }
}

function isMonthlyPayroll() {
    return getEmployeePayroll().mode === 'monthly';
}

async function loadAttendance() {
    try {
        // ★ Запрос отметок только внутри компании сотрудника (защита от межкомпанийских данных)
        const q = employeeCompanyId
            ? query(collection(db, 'attendance'), where('employeeId', '==', EMPLOYEE_ID), where('companyId', '==', employeeCompanyId))
            : query(collection(db, 'attendance'), where('employeeId', '==', EMPLOYEE_ID));
        const snap = await getDocs(q);
        allAttendance = {};
        snap.forEach(d => {
            const data = d.data();
            const date = data.date || 'unknown';
            if (!allAttendance[date]) allAttendance[date] = [];
            allAttendance[date].push({ id: d.id, ...data });
        });
        console.log('📋 Загружено отметок:', snap.size);
    } catch (e) {
        console.error(e);
        allAttendance = {};
    }
}

async function loadWeekFromDB(weekKey) {
    try {
        const d = await getDoc(doc(db, 'salaryWeeks', `${EMPLOYEE_ID}_${weekKey}`));
        if (!d.exists()) return null;
        const data = d.data();
        // ★ Неделя из чужой компании не должна подставляться
        if (employeeCompanyId && data.companyId && data.companyId !== employeeCompanyId) return null;
        return { id: d.id, ...data };
    } catch (e) { return null; }
}

// ============================================
// ★ ГЛАВНАЯ: смешивание по дням
// ============================================
async function getWeekDataUncached(weekKey, weekDates) {
    const dbWeek = await loadWeekFromDB(weekKey);

    const adminEditedDays = dbWeek?.adminEditedDays || null;
    const adminHours = dbWeek?.hours || null;
    const adminWorkDays = dbWeek?.workDays || null;
    const adminWorkStart = dbWeek?.workStart || null;
    const adminWorkEnd = dbWeek?.workEnd || null;

    const workDays = [false, false, false, false, false, false, false];
    const hours = [0, 0, 0, 0, 0, 0, 0];
    const workStart = ['', '', '', '', '', '', ''];
    const workEnd = ['', '', '', '', '', '', ''];
    const daySource = ['empty', 'empty', 'empty', 'empty', 'empty', 'empty', 'empty'];

    let anyData = false;

    weekDates.forEach((dateObj, i) => {
        const dateStr = getUTCDateStr(dateObj);
        const logs = allAttendance[dateStr] || [];

        // 1. Админ правил этот день?
        if (adminEditedDays && adminEditedDays[i] === true) {
            const h = Number(adminHours?.[i]) || 0;
            workDays[i] = h > 0;
            hours[i] = h;
            workStart[i] = adminWorkStart?.[i] || '';
            workEnd[i] = adminWorkEnd?.[i] || '';
            daySource[i] = 'admin';
            anyData = true;
            return;
        }

        // 2. Из отметок
        if (logs.length > 0) {
            const dayInfo = calculateDayHoursFromLogs(logs);
            const h = dayInfo.totalHoursDecimal || 0;
            workDays[i] = h > 0;
            hours[i] = h;
            daySource[i] = 'attendance';
            anyData = true;

            const sorted = [...logs].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
            const firstIn = sorted.find(l => l.type === 'in');
            const lastOut = [...sorted].reverse().find(l => l.type === 'out');
            if (firstIn) workStart[i] = new Date(firstIn.timestamp).toTimeString().slice(0, 5);
            if (lastOut && firstIn && lastOut.timestamp > firstIn.timestamp) {
                workEnd[i] = new Date(lastOut.timestamp).toTimeString().slice(0, 5);
            } else if (firstIn) {
                workEnd[i] = new Date().toTimeString().slice(0, 5);
            }
        }
    });

    let source = 'empty';
    if (daySource.includes('admin')) source = 'admin';
    else if (daySource.includes('attendance')) source = 'attendance';

    const result = { workDays, hours, workStart, workEnd, daySource, source, anyData };
    return result;
}

// ★ Кэш на время жизни страницы: переход между месяцами/неделями
// не перечитывает уже загруженные недели из Firestore.
function getWeekData(weekKey, weekDates) {
    if (!weekDataCache.has(weekKey)) {
        const p = getWeekDataUncached(weekKey, weekDates).catch((err) => {
            weekDataCache.delete(weekKey);
            throw err;
        });
        weekDataCache.set(weekKey, p);
    }
    return weekDataCache.get(weekKey);
}

// ============================================
// UI
// ============================================
function buildUI() {
    const daysBox = document.getElementById('days');
    daysBox.innerHTML = '';
    DAY_NAMES.forEach((n, i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'day';
        b.dataset.i = i;
        b.innerHTML = `<b>${n}</b><i></i>`;
        b.disabled = true;
        b.style.cursor = 'default';
        b.style.opacity = '0.6';
        daysBox.appendChild(b);
    });

    const timeGroup = document.getElementById('dayTimeGroup');
    timeGroup.innerHTML = '';
    DAY_NAMES.forEach((n, i) => {
        const div = document.createElement('div');
        div.className = 'day-time-item';
        div.innerHTML = `
            <span class="day-label">${n}</span>
            <input type="time" class="time-start" disabled>
            <input type="time" class="time-end" disabled>
            <span class="time-hours">⏱ <strong>0</strong> ч</span>
            <span class="time-from-attendance" style="font-size:.45rem;color:var(--teal);font-family:var(--mono);margin-top:1px;display:none;"></span>
        `;
        timeGroup.appendChild(div);
    });
}

function updateWeekLabel(dates) {
    const mon = dates[0], sun = dates[6];
    const weekKey = getWeekKeyUTC(mon);
    const todayWeek = getWeekKeyUTC(new Date());
    const isCurrent = weekKey === todayWeek;
    document.getElementById('weekRange').textContent = `${formatDateDisplay(mon)} – ${formatDateDisplay(sun)}`;
    document.getElementById('weekSub').textContent = isCurrent ? 'текущая неделя' : weekKey;
}

function updateTimeInputs() {
    if (!currentData) return;
    const { workDays, hours, workStart, workEnd, daySource } = currentData;
    const items = document.querySelectorAll('.day-time-item');
    const dates = getWeekDatesUTC(currentWeekOffset);

    items.forEach((item, i) => {
        const startInput = item.querySelector('.time-start');
        const endInput = item.querySelector('.time-end');
        const hoursDisplay = item.querySelector('.time-hours strong');
        const attDisplay = item.querySelector('.time-from-attendance');

        // ★ Сбрасываем все классы
        item.classList.remove('work-day', 'extra-day', 'sunday-bonus-day');
        attDisplay.style.display = 'none';
        attDisplay.textContent = '';

        const dateStr = getUTCDateStr(dates[i]);
        const attLogs = allAttendance[dateStr] || [];

        // Показываем отметки, если они есть — всегда
        if (attLogs.length > 0) {
            const sorted = [...attLogs].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
            const times = sorted.map(l => {
                const t = new Date(l.timestamp);
                const icon = l.type === 'in' ? '✅' : '🚪';
                const label = l.type === 'in' ? 'пришёл' : 'ушёл';
                return `${icon} ${t.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })} (${label})`;
            });
            attDisplay.textContent = `📌 ${times.join(' → ')}`;
            attDisplay.style.display = 'block';
            attDisplay.style.color = 'var(--teal)';
        }

        const isWorkDay = workDays[i] === true;
        const plannedHrs = Number(hours[i]) || 0;

        if (isWorkDay && plannedHrs > 0) {
            startInput.value = workStart[i] || '';
            endInput.value = workEnd[i] || '';
            hoursDisplay.textContent = formatHours(plannedHrs);

            if (daySource[i] === 'admin' && !attDisplay.textContent) {
                attDisplay.textContent = '🔒 правка администратора';
                attDisplay.style.display = 'block';
                attDisplay.style.color = 'var(--amber)';
            } else if (daySource[i] === 'attendance' && !attDisplay.textContent) {
                attDisplay.textContent = '📊 из отметок';
                attDisplay.style.display = 'block';
                attDisplay.style.color = 'var(--teal)';
            }

            const dayIndex = workDays.slice(0, i).filter(Boolean).length;
            item.classList.add('work-day');
            // ★ 6-й рабочий день имеет индекс 5 (0-based) и уже считается «доп.».
            // Было `> 5`, из-за чего 6-й день ошибочно шёл по обычной ставке.
            if (dayIndex >= 5) item.classList.add('extra-day');

            // ★ ПОДСВЕТКА ВОСКРЕСЕНЬЯ С НАДБАВКОЙ
            if (i === 6 && settings.sundayBonusEnabled) {
                item.classList.add('sunday-bonus-day');
            }
        } else {
            startInput.value = '';
            endInput.value = '';
            hoursDisplay.textContent = '0';
            if (daySource[i] === 'admin') {
                attDisplay.textContent = '🔒 отменён админом';
                attDisplay.style.display = 'block';
                attDisplay.style.color = 'var(--amber)';
            } else if (!attDisplay.textContent) {
                attDisplay.textContent = '🚫 выходной';
                attDisplay.style.display = 'block';
                attDisplay.style.color = 'var(--mut)';
            }
        }
    });
}

function update() {
    if (!currentData) return;
    const dates = getWeekDatesUTC(currentWeekOffset);
    const weekKey = getWeekKeyUTC(dates[0]);

    console.log('════════ ОТЛАДКА update() ════════');
    console.log('weekKey:', weekKey);
    console.log('source:', currentData.source);
    console.log('workDays:', JSON.stringify(currentData.workDays));
    console.log('hours:', JSON.stringify(currentData.hours));
    console.log('daySource:', JSON.stringify(currentData.daySource));
    console.log('settings:', JSON.stringify(settings));

    const stats = calculateWeekPay(currentData, settings);
    console.log('stats:', JSON.stringify(stats));
    console.log('══════════════════════════════════');

    const { days, totalHours, norm, ot, ot1, ot2, payBase, payExtra, payOt1, payOt2, total } = stats;

    document.querySelectorAll('#days .day').forEach((b, i) => {
        const on = currentData.workDays[i];
        b.classList.toggle('on', on);
        const dayIndex = currentData.workDays.slice(0, i).filter(Boolean).length;
        const isExtra = on && dayIndex >= 5;
        b.classList.toggle('extra', isExtra);
        const rate = isExtra ? settings.rExtra : settings.rDay;
        b.querySelector('i').textContent = rate.toLocaleString() + ' ' + cur;
    });

    updateTimeInputs();

    document.getElementById('dOut').textContent = days;
    document.getElementById('normOut').textContent =
        `норма: ${norm.toFixed(1).replace('.', ',')} ч (${days} дн × ${settings.hpd} ч)`;

    const otB = document.getElementById('otBadge');
    const uwB = document.getElementById('uwBadge');
    if (ot > 0) {
        otB.hidden = false;
        otB.textContent = `переработка +${formatHours(ot)} ч`;
        otB.className = 'badge ' + (ot2 > 0 ? 'hot' : 'ot');
    } else otB.hidden = true;
    if (days > 0 && totalHours < norm) {
        uwB.hidden = false;
        uwB.textContent = `меньше нормы на ${formatHours(norm - totalHours)} ч`;
    } else uwB.hidden = true;

    document.getElementById('qBase').textContent =
        `${days} дн × ${settings.rDay.toLocaleString()} ${cur} (пропорционально)`;
    document.getElementById('vBase').textContent = payBase.toLocaleString() + ' ' + cur;

    const rowExtra = document.getElementById('rowExtra');
    const extraDaysCount = Math.max(0, Math.min(2, days - 5));
    if (extraDaysCount === 0) rowExtra.classList.add('gone');
    else {
        rowExtra.classList.remove('gone');
        document.getElementById('qExtra').textContent =
            `${extraDaysCount} дн × ${settings.rExtra.toLocaleString()} ${cur}`;
        document.getElementById('vExtra').textContent = payExtra.toLocaleString() + ' ' + cur;
    }

    const rowOt1 = document.getElementById('rowOt1');
    if (ot1 === 0) rowOt1.classList.add('gone');
    else {
        rowOt1.classList.remove('gone');
        document.getElementById('qOt1').textContent =
            `${formatHours(ot1)} ч × ${settings.rOt1.toLocaleString()} ${cur}`;
        document.getElementById('vOt1').textContent = payOt1.toLocaleString() + ' ' + cur;
    }

    const rowOt2 = document.getElementById('rowOt2');
    if (ot2 === 0) rowOt2.classList.add('gone');
    else {
        rowOt2.classList.remove('gone');
        document.getElementById('qOt2').textContent =
            `${formatHours(ot2)} ч × ${settings.rOt2.toLocaleString()} ${cur}`;
        document.getElementById('vOt2').textContent = payOt2.toLocaleString() + ' ' + cur;
    }

    // ★ НАДБАВКА ЗА ВОСКРЕСЕНЬЕ
    const rowSundayBonus = document.getElementById('rowSundayBonus');
    if (rowSundayBonus) {
        if (stats.sundayBonus > 0) {
            rowSundayBonus.classList.remove('gone');
            document.getElementById('qSundayBonus').textContent = 'работа в воскресенье';
            document.getElementById('vSundayBonus').textContent = '+' + stats.sundayBonus.toLocaleString() + ' ' + cur;
        } else {
            rowSundayBonus.classList.add('gone');
        }
    }

    const scale = Math.max(totalHours, norm, 1);
    document.getElementById('bNorm').style.width = (Math.min(totalHours, norm) / scale * 100) + '%';
    document.getElementById('bOt1').style.width = (ot1 / scale * 100) + '%';
    document.getElementById('bOt2').style.width = (ot2 / scale * 100) + '%';
    document.getElementById('lNorm').textContent = formatHours(Math.min(totalHours, norm)) + ' ч';
    document.getElementById('lOt1').textContent = formatHours(ot1) + ' ч';
    document.getElementById('lOt2').textContent = formatHours(ot2) + ' ч';

    document.getElementById('totalOut').textContent = total.toLocaleString();
    const stamp = document.getElementById('stamp');
    stamp.classList.remove('pop');
    void stamp.offsetWidth;
    stamp.classList.add('pop');

    const parts = [];
    if (payBase > 0) parts.push(`<b class="f-n">${days}×${settings.rDay.toLocaleString()}</b>`);
    if (payExtra > 0) parts.push(`<b class="f-n">${extraDaysCount}×${settings.rExtra.toLocaleString()}</b>`);
    if (ot1 > 0) parts.push(`<b class="f-1">${formatHours(ot1)}×${settings.rOt1.toLocaleString()}</b>`);
    if (ot2 > 0) parts.push(`<b class="f-2">${formatHours(ot2)}×${settings.rOt2.toLocaleString()}</b>`);
    // ★ Добавляем надбавку в формулу
    if (stats.sundayBonus > 0) {
        parts.push(`<b style="color:var(--amber);">${stats.sundayBonus.toLocaleString()}${cur} (Вс)</b>`);
    }
    document.getElementById('formula').innerHTML = parts.length
        ? parts.join(' + ') + ` = ${total.toLocaleString()} ${cur}`
        : '—';

    document.getElementById('metaLine').textContent =
        `отработано ${formatHours(totalHours)} ч · норма ${formatHours(norm)} ч`;

    document.getElementById('chip1').textContent = `1–5 день · ${settings.rDay.toLocaleString()} ${cur}`;
    document.getElementById('chip2').textContent = `6–7 день · ${settings.rExtra.toLocaleString()} ${cur}`;
    document.getElementById('chip3').textContent =
        `переработка · ${settings.rOt1.toLocaleString()} / ${settings.rOt2.toLocaleString()} ${cur}/ч`;

    const weekLabel = `неделя №${weekKey.replace('W', '')} · ${formatDateDisplay(dates[0])} – ${formatDateDisplay(dates[6])}`;
    document.getElementById('eyebrow').textContent = `Табель · ${weekLabel}`;
    document.getElementById('wk').textContent = weekLabel;

    // Подпись источника
    const subEl = document.querySelector('.sub');
    if (subEl) {
        const hasAdmin = currentData.daySource.includes('admin');
        const hasAtt = currentData.daySource.includes('attendance');
        let text = '';
        if (hasAdmin && hasAtt) text = '📊 Смешанные данные: правки администратора + отметки.';
        else if (hasAdmin) text = '📋 Данные правлены администратором.';
        else if (hasAtt) text = '📊 Данные построены из отметок. ✅ Актуально';
        else text = '📋 Отметок за эту неделю нет. Обратитесь к руководителю.';
        subEl.innerHTML = `${text} <span class="view-only-badge">🔒 Только просмотр</span>`;
    }
}

// ============================================
// ФИНАНСЫ
// ============================================
async function getEmployeeAdvances() {
    if (!advancesPromise) {
        advancesPromise = (async () => {
            const q = query(collection(db, 'salaryAdvances'), where('employeeId', '==', EMPLOYEE_ID));
            const snap = await getDocs(q);
            const arr = [];
            snap.forEach(d => arr.push({ id: d.id, ...d.data() }));
            return arr.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
        })().catch(() => []);
    }
    return advancesPromise;
}

async function renderEmployeeFinance() {
    const container = document.getElementById('employeeFinanceContent');
    if (!container) return;
    try {
        const advances = await getEmployeeAdvances();
        const active = advances.filter(a => a.status === 'active');
        const totalDebt = active.reduce((s, a) => s + (a.amount || 0), 0);
        const totalRepaid = advances.filter(a => a.status === 'repaid')
            .reduce((s, a) => s + (a.repaidAmount || a.amount || 0), 0);

        container.innerHTML = `
            <div class="debt-summary">
                <div class="debt-item"><div class="label">Активных авансов</div><div class="value count">${active.length}</div></div>
                <div class="debt-item"><div class="label">Общий долг</div><div class="value debt">${totalDebt.toLocaleString()} ${cur}</div></div>
                <div class="debt-item"><div class="label">Погашено</div><div class="value paid">${totalRepaid.toLocaleString()} ${cur}</div></div>
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                <span style="font-weight:600; font-size:.85rem;">📋 История авансов</span>
                <span style="font-size:.7rem; color:var(--mut);">${advances.length} записей</span>
            </div>
            <div class="advance-list">
                ${advances.length === 0 ? '<div class="no-advances">Нет авансов</div>' :
                advances.slice(0, 10).map(a => `
                    <div class="advance-row">
                        <div class="info">
                            <div>${a.type === 'advance' ? '📤' : '📥'} ${a.status === 'active' ? 'Аванс' : 'Погашен'}</div>
                            <div class="comment">${a.comment || 'Без комментария'} · ${a.date ? formatDateFull(new Date(a.date)) : ''}</div>
                        </div>
                        <div class="amount ${a.status === 'active' ? 'active' : 'repaid'}">${(a.amount || 0).toLocaleString()} ${cur}</div>
                    </div>
                `).join('')}
            </div>
        `;
    } catch (e) {
        container.innerHTML = `<div style="text-align:center;padding:20px;color:var(--red);">❌ Ошибка загрузки финансов</div>`;
    }
}

function updateStatsLink() {
    const el = document.getElementById('statsLink');
    if (el && EMPLOYEE_ID) el.href = `employee-stats.html?id=${EMPLOYEE_ID}${employeeCompanyId ? '&company=' + employeeCompanyId : ''}`;
}

// ============================================
// НАВИГАЦИЯ
// ============================================
async function refreshWeek() {
    const dates = getWeekDatesUTC(currentWeekOffset);
    const weekKey = getWeekKeyUTC(dates[0]);
    updateWeekLabel(dates);
    currentData = await getWeekData(weekKey, dates);
    console.log('🔄 Неделя', weekKey, 'источник:', currentData.source);
    update();
}

// ============================================
// ★ МЕСЯЧНЫЙ РЕЖИМ (просмотр сотрудником)
// ============================================
// Посещаемость по дням месяца: берём недельные данные (админ/отметки)
// и раскладываем их по календарной сетке.
async function buildMonthAttendance(monthInfo, weekCache) {
    const last = monthInfo.end.getUTCDate();
    const days = [];
    for (let d = 1; d <= last; d++) {
        const date = new Date(Date.UTC(monthInfo.year, monthInfo.month - 1, d));
        const weekKey = getWeekKeyUTC(date);
        let wd = weekCache.get(weekKey);
        if (!wd) {
            const dow = (date.getUTCDay() + 6) % 7;
            const monday = new Date(date.getTime() - dow * 86400000);
            const dates = [];
            for (let i = 0; i < 7; i++) dates.push(new Date(monday.getTime() + i * 86400000));
            wd = await getWeekData(weekKey, dates);
            weekCache.set(weekKey, wd);
        }
        const idx = (date.getUTCDay() + 6) % 7;
        const hours = Number(wd.hours[idx]) || 0;
        days.push({
            day: d,
            date,
            weekday: idx,
            hours,
            work: hours > 0,
            start: wd.workStart[idx] || '',
            end: wd.workEnd[idx] || '',
            source: wd.daySource[idx] || 'empty'
        });
    }
    return days;
}

async function renderEmployeeMonthly(offset = currentMonthOffset) {
    const container = document.getElementById('employeeMonthlyPay');
    if (!container) return;
    const seq = ++monthlyRenderSeq;
    container.style.display = '';

    const payroll = getEmployeePayroll();
    const monthInfo = getMonthRange(offset);
    const weeks = getWeeksForMonth(offset);
    const monthKey = monthInfo.monthKey;
    const monthLabel = monthInfo.start.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });
    const calcSettings = { ...settings, ...(payroll || {}) };

    const weekStats = [];
    const weekRows = [];
    const weekCache = new Map();
    // ★ Все недели месяца читаем параллельно (getWeekData кэширует по weekKey).
    const weekDataList = await Promise.all(weeks.map(w => getWeekData(w.weekKey, w.dates)));
    weeks.forEach((w, i) => {
        const weekData = weekDataList[i];
        weekCache.set(w.weekKey, weekData);
        const s = calculateWeekPay(weekData, calcSettings);
        s.mondayDay = w.dates[0].getUTCDate();
        weekStats.push(s);
        weekRows.push({ weekKey: w.weekKey, dates: w.dates, stats: s });
    });

    // ★ Посещаемость по всем дням месяца (включая дни до первого пн)
    const monthDays = await buildMonthAttendance(monthInfo, weekCache);
    const workedDays = monthDays.filter(d => d.work);
    const attHours = workedDays.reduce((sum, d) => sum + d.hours, 0);
    const attOt = workedDays.reduce((sum, d) => sum + Math.max(0, d.hours - settings.hpd), 0);
    const todayStr = getUTCDateStr(new Date());
    const firstWeekday = (new Date(Date.UTC(monthInfo.year, monthInfo.month - 1, 1)).getUTCDay() + 6) % 7;
    const leadBlanks = '<div class="att-cell blank"></div>'.repeat(firstWeekday);
    const trailBlanks = '<div class="att-cell blank"></div>'.repeat((7 - ((firstWeekday + monthDays.length) % 7)) % 7);
    const attCells = monthDays.map(d => {
        const cls = ['att-cell'];
        if (d.work) cls.push('worked');
        else cls.push('off');
        if (d.source === 'admin' && d.work) cls.push('admin');
        if (getUTCDateStr(d.date) === todayStr) cls.push('today');
        const timeLine = d.work && d.start && d.end
            ? `<span class="att-time">${d.start}–${d.end}</span>`
            : '';
        return `<div class="${cls.join(' ')}" title="${formatDateFull(d.date)}${d.work ? ' · ' + formatHours(d.hours) + ' ч' : ' · выходной'}">
            <span class="att-num">${d.day}</span>
            ${d.work ? `<span class="att-hours">${formatHours(d.hours)} ч</span>` : ''}
            ${timeLine}
        </div>`;
    }).join('');
    const attendanceHtml = `
        <div class="month-attendance">
            <div class="ma-head">
                <b>Посещаемость за месяц</b>
                <span>${workedDays.length} дн · ${formatHours(attHours)} ч${attOt > 0 ? ' · перераб. ' + formatHours(attOt) + ' ч' : ''}</span>
            </div>
            <div class="att-weekdays">${DAY_NAMES.map(n => `<span>${n}</span>`).join('')}</div>
            <div class="att-grid">${leadBlanks}${attCells}${trailBlanks}</div>
            <div class="att-legend">
                <span><i class="att-dot worked"></i>из отметок / админа</span>
                <span><i class="att-dot admin"></i>правка администратора</span>
            </div>
        </div>`;

    // ★ Активные долги — как в админ-панели: гасятся из остатка.
    let activeDebt = 0;
    if (payroll.includeDebts) {
        const advances = await getEmployeeAdvances();
        activeDebt = advances
            .filter(a => a.status === 'active')
            .reduce((sum, a) => {
                const left = a.remainingAmount !== undefined ? a.remainingAmount : a.amount;
                return sum + (Number(left) || 0);
            }, 0);
    }

    const pay = computePeriodPay({ weekStats, settings: calcSettings, payroll, activeDebt });
    const advPlannedDate = getPayoutDate(monthKey, payroll.advance.day, payroll.advance.monthOffset);
    const remPlannedDate = getPayoutDate(monthKey, payroll.remainder.day, payroll.remainder.monthOffset);

    let periodRec = null;
    try {
        const d = await getDoc(doc(db, 'salaryPeriods', `${EMPLOYEE_ID}_${monthKey}`));
        if (d.exists()) {
            const data = d.data();
            periodRec = {
                ...data,
                advance: data.advance || null,
                remainder: data.remainder || null,
                status: data.status || null,
                debtRepaid: data.debtRepaid
            };
        }
    } catch (e) { /* период может не существовать */ }

    // ★ Статус выплаченной части — из сохранённого периода,
    // неоплаченную часть считаем по актуальным данным.
    const storedAdvanceAmount = Number(periodRec?.advance?.amount) || 0;
    const storedRemainderAmount = Number(periodRec?.remainder?.amount) || 0;
    const advancePaid = Number(periodRec?.advance?.paidAmount) || 0;
    const remainderPaid = Number(periodRec?.remainder?.paidAmount) || 0;
    if (periodRec && (remainderPaid > 0 || (Number(pay.accrued) || 0) <= 0)) {
        pay.accrued = Number(periodRec.accrued) || pay.accrued;
        pay.netAccrued = Number(periodRec.netAccrued) || pay.netAccrued;
        pay.days = Number(periodRec.days) || pay.days;
        pay.hours = Number(periodRec.hours) || pay.hours;
        pay.ot = Number(periodRec.ot) || pay.ot;
    }
    const advanceAmount = advancePaid > 0
        ? storedAdvanceAmount
        : (pay.advanceAmount > 0 ? pay.advanceAmount : storedAdvanceAmount);
    const debtDeduction = Number(pay.debtDeduction) || 0;
    const computedRemainder = storedAdvanceAmount > 0
        ? Math.max(0, (Number(pay.netAccrued) || 0) - storedAdvanceAmount - debtDeduction)
        : pay.remainderAmount;
    const remainderAmount = remainderPaid > 0
        ? storedRemainderAmount
        : (computedRemainder > 0 ? computedRemainder : storedRemainderAmount);

    const advanceStatus = getPayoutStatus(advanceAmount, periodRec?.advance, advPlannedDate);
    const remainderStatus = getPayoutStatus(remainderAmount, periodRec?.remainder, remPlannedDate);
    const isCurrentMonth = offset === 0;
    const money = (n) => `${Math.round(Number(n) || 0).toLocaleString('ru-RU')} ${cur}`;

    const payoutCard = (title, amount, planned, status, record, tone) => {
        const paid = Number(record?.paidAmount) || 0;
        const paidLine = paid > 0 && paid < amount - 1e-9
            ? `<div class="pc-paid">выплачено ${money(paid)}</div>`
            : '';
        const dateLine = planned && !Number.isNaN(planned.getTime())
            ? `дата выплаты: ${formatDateFull(planned)}`
            : 'дата не задана';
        return `
            <div class="payout-card ${tone}">
                <div class="pc-top"><span>${title}</span><span>${PAYOUT_STATUS_LABELS[status] || '—'}</span></div>
                <div class="pc-amount">${money(amount)}</div>
                <div class="pc-date">${dateLine}</div>
                ${paidLine}
            </div>`;
    };

    const weekRowsHtml = weekRows.map(w => {
        const st = w.stats;
        const empty = !(Number(st.days) > 0);
        const otLine = Number(st.ot) > 0 ? ` · перераб. ${formatHours(st.ot)} ч` : '';
        return `
            <div class="wb-row${empty ? ' empty' : ''}">
                <span class="wb-range">${formatDateDisplay(w.dates[0])} – ${formatDateDisplay(w.dates[6])}</span>
                <span class="wb-meta">${st.days} дн · ${formatHours(st.totalHours)} ч${otLine}</span>
                <b>${money(st.total)}</b>
            </div>`;
    }).join('');
    const hasWeekData = weekStats.some(s => Number(s.days) > 0 || Number(s.total) > 0);

    if (seq !== monthlyRenderSeq) return; // ★ устаревший рендер не перетирает новый

    container.innerHTML = `
        <div class="calendar-nav monthly-nav">
            <button id="monthPrev" aria-label="Предыдущий месяц">◀</button>
            <div class="week-label">
                <span>${monthLabel}</span>
                <small>${isCurrentMonth ? 'текущий месяц' : monthKey}</small>
            </div>
            <button id="monthNext" aria-label="Следующий месяц">▶</button>
            <button id="monthToday" style="font-size:.75rem;padding:4px 12px;border-color:var(--amber);color:var(--amber)">Текущий</button>
        </div>

        <section class="receipt monthly-receipt" aria-live="polite">
            <div class="holes l" aria-hidden="true"></div>
            <div class="holes r" aria-hidden="true"></div>

            <div class="r-head">
                <b>Расчёт за месяц</b>
                <span>${monthKey.replace('-', '.')}</span>
            </div>

            <div class="month-hero">
                <div class="mh-label">Начислено за месяц</div>
                <div class="mh-value">${money(pay.accrued)}</div>
                <div class="mh-meta">${Math.round(pay.days)} дн · ${formatHours(pay.hours)} ч · переработка ${formatHours(pay.ot)} ч</div>
                ${pay.deduction > 0 ? `<div class="mh-sub">удержание ${money(pay.deduction)} · к выплате после удержания ${money(pay.netAccrued)}</div>` : ''}
            </div>

            ${pay.deduction > 0 ? `
            <div class="row">
                <span class="lbl">Удержание</span>
                <span class="qty"></span>
                <span class="dots"></span>
                <span class="val">−${money(pay.deduction)}</span>
            </div>` : ''}
            ${debtDeduction > 0 ? `
            <div class="row">
                <span class="lbl">Погашение долга</span>
                <span class="qty"></span>
                <span class="dots"></span>
                <span class="val">−${money(debtDeduction)}</span>
            </div>` : ''}

            <div class="payout-grid">
                ${payoutCard('Аванс', advanceAmount, advPlannedDate, advanceStatus, periodRec?.advance, 'advance')}
                ${payoutCard('Остаток', remainderAmount, remPlannedDate, remainderStatus, periodRec?.remainder, 'remainder')}
            </div>

            <div class="sep"></div>

            <div class="total-row">
                <div class="t-label">К выплате<br>за месяц</div>
                <div class="t-val"><span>${Math.round(remainderAmount).toLocaleString('ru-RU')}</span><span class="cur">${cur}</span></div>
                <div class="stamp">К выплате</div>
            </div>

            <div class="r-meta">${hasWeekData
                ? 'расчёт по неделям, чьи понедельники попадают в месяц'
                : 'детализация по неделям недоступна — суммы зафиксированы при выплате'}</div>
        </section>

        ${attendanceHtml}

        ${hasWeekData ? `
        <div class="week-breakdown">
            <div class="wb-head"><b>Недели месяца</b><span>${weekRows.length}</span></div>
            ${weekRowsHtml}
        </div>` : ''}
    `;

    lastMonthlyCopy = `Зарплата за ${monthLabel.replace(' г.', '')}: начислено ${money(pay.accrued)}, аванс ${money(advanceAmount)}, остаток ${money(remainderAmount)}`;

    const eyebrow = document.getElementById('eyebrow');
    if (eyebrow) eyebrow.textContent = `Табель · ${monthLabel}`;

    container.querySelector('#monthPrev')?.addEventListener('click', () => {
        currentMonthOffset = offset - 1;
        renderEmployeeMonthly(currentMonthOffset);
    });
    container.querySelector('#monthNext')?.addEventListener('click', () => {
        currentMonthOffset = offset + 1;
        renderEmployeeMonthly(currentMonthOffset);
    });
    container.querySelector('#monthToday')?.addEventListener('click', () => {
        currentMonthOffset = 0;
        renderEmployeeMonthly(0);
    });
}

function applyMonthlyLayout(monthly) {
    document.body.classList.toggle('monthly-mode', monthly);
    const title = document.getElementById('pageTitle');
    if (title) {
        title.innerHTML = monthly
            ? 'Расчёт <em>зарплаты</em> за месяц'
            : 'Расчёт <em>зарплаты</em> за неделю';
    }
    const eyebrow = document.getElementById('eyebrow');
    if (eyebrow) eyebrow.textContent = monthly ? 'Табель · месяц' : 'Табель · неделя';
    const sub = document.querySelector('.sub');
    if (sub) {
        sub.innerHTML = monthly
            ? `📅 Расчёт за календарный месяц. <span style="color:var(--amber);">Все изменения вносятся администратором.</span> <span class="view-only-badge">🔒 Только просмотр</span>`
            : `📋 Ваши данные за неделю. <span style="color:var(--amber);">Все изменения вносятся администратором.</span> <span class="view-only-badge">🔒 Только просмотр</span>`;
    }
}

async function init() {
    console.log('🚀 employee-view init. EMPLOYEE_ID:', EMPLOYEE_ID);
    await loadEmployeeInfo();
    if (employeeBlockedByCompany) return; // ★ Данные чужой компании не грузим
    // ★ Независимые чтения — параллельно, а не по очереди.
    await Promise.all([
        loadCompanyFinance(),
        loadSettings(),
        loadAttendance(),
        loadCompanyPayrollForEmployee()
    ]);
    buildUI();
    updateStatsLink();

    const monthly = isMonthlyPayroll();
    applyMonthlyLayout(monthly);

    if (monthly) {
        await renderEmployeeMonthly(0);
    } else {
        await refreshWeek();
    }
    await renderEmployeeFinance();

    document.getElementById('weekPrev').addEventListener('click', async () => {
        if (isMonthlyPayroll()) { currentMonthOffset--; await renderEmployeeMonthly(currentMonthOffset); return; }
        currentWeekOffset--; await refreshWeek();
    });
    document.getElementById('weekNext').addEventListener('click', async () => {
        if (isMonthlyPayroll()) { currentMonthOffset++; await renderEmployeeMonthly(currentMonthOffset); return; }
        currentWeekOffset++; await refreshWeek();
    });
    document.getElementById('weekToday').addEventListener('click', async () => {
        if (isMonthlyPayroll()) { currentMonthOffset = 0; await renderEmployeeMonthly(0); return; }
        currentWeekOffset = 0; await refreshWeek();
    });

    document.getElementById('copyBtn').addEventListener('click', async () => {
        let text;
        if (isMonthlyPayroll()) {
            text = lastMonthlyCopy || 'Зарплата за месяц';
        } else {
            const total = document.getElementById('totalOut').textContent;
            const dates = getWeekDatesUTC(currentWeekOffset);
            text = `Зарплата за неделю ${formatDateDisplay(dates[0])}–${formatDateDisplay(dates[6])}: ${total} ${cur}`;
        }
        try { await navigator.clipboard.writeText(text); } catch (e) {}
    });
    console.log('✅ employee-view готов');
}

const style = document.createElement('style');
style.textContent = `
    .day-time-item .time-from-attendance { font-size: .45rem; font-family: var(--mono); margin-top: 1px; }
    .day-time-item.work-day { border-color: rgba(62,207,168,.3); background: rgba(62,207,168,.05); }
    .day-time-item.extra-day { border-color: var(--amber); background: rgba(255,181,46,.08); }
    .day-time-item.work-day .day-label { color: var(--teal); }
    .day-time-item.extra-day .day-label { color: var(--amber); }
    
    /* ★ ПОДСВЕТКА ВОСКРЕСЕНЬЯ С НАДБАВКОЙ */
    .day-time-item.sunday-bonus-day {
        border-color: var(--amber) !important;
        background: rgba(255,181,46,.15) !important;
        box-shadow: 0 0 12px rgba(255,181,46,.35);
        position: relative;
    }
    .day-time-item.sunday-bonus-day::after {
        content: '🌟';
        position: absolute;
        top: -6px;
        right: -4px;
        font-size: .8rem;
        animation: pulse 1.5s ease-in-out infinite;
    }
    @keyframes pulse {
        0%, 100% { transform: scale(1); opacity: 1; }
        50% { transform: scale(1.2); opacity: 0.7; }
    }
    .day-time-item.sunday-bonus-day .day-label {
        color: var(--amber) !important;
        font-weight: bold;
    }

    /* ★ МЕСЯЧНЫЙ РЕЖИМ */
    body.monthly-mode #weekPanel,
    body.monthly-mode #weekReceipt { display: none !important; }
    body.monthly-mode .grid { grid-template-columns: 1fr; }
    body.monthly-mode .doc { animation: none; }

    .monthly-nav { margin-bottom: 18px; }
    .monthly-receipt { margin-bottom: 16px; }

    .month-hero { text-align: center; padding: 18px 6px 12px; }
    .month-hero .mh-label {
        font-size: .7rem; letter-spacing: .08em; text-transform: uppercase;
        color: var(--mut); font-weight: 700;
    }
    .month-hero .mh-value {
        font-family: var(--display); font-size: clamp(2rem, 6vw, 2.8rem);
        color: var(--amber); line-height: 1.1; margin: 6px 0 4px;
    }
    .month-hero .mh-meta {
        font-size: .76rem; color: var(--mut); font-family: var(--mono);
    }
    .month-hero .mh-sub {
        margin-top: 6px; font-size: .76rem; color: var(--amber2);
        font-family: var(--mono);
    }

    .payout-grid {
        display: grid; grid-template-columns: 1fr 1fr;
        gap: 10px; margin: 16px 0 4px;
    }
    .payout-card {
        border: 1px solid var(--line); border-radius: 10px;
        padding: 12px 14px; background: rgba(255,255,255,.02);
    }
    .payout-card.advance { border-color: rgba(255,181,46,.35); background: rgba(255,181,46,.05); }
    .payout-card.remainder { border-color: rgba(62,207,168,.35); background: rgba(62,207,168,.05); }
    .pc-top {
        display: flex; justify-content: space-between; align-items: baseline; gap: 8px;
        font-size: .68rem; text-transform: uppercase; letter-spacing: .05em;
        color: var(--mut); font-weight: 700;
    }
    .pc-top span:last-child { text-transform: none; letter-spacing: 0; font-weight: 600; }
    .pc-amount {
        font-family: var(--display); font-size: 1.55rem;
        color: var(--txt); margin: 6px 0 2px;
    }
    .pc-date { font-size: .7rem; color: var(--mut); font-family: var(--mono); }
    .pc-paid { font-size: .7rem; color: var(--teal); margin-top: 4px; font-family: var(--mono); }

    /* ★ Квитанция — «бумага», поэтому внутри неё нужны тёмные чернила,
       а не светлые цвета тёмной темы. */
    .monthly-receipt .month-hero .mh-label,
    .monthly-receipt .month-hero .mh-meta { color: var(--inkp2); }
    .monthly-receipt .month-hero .mh-value { color: #8a5a00; }
    .monthly-receipt .month-hero .mh-sub { color: #8a5a00; }
    .monthly-receipt .pc-top { color: var(--inkp2); }
    .monthly-receipt .pc-amount { color: var(--inkp); }
    .monthly-receipt .pc-date { color: var(--inkp2); }
    .monthly-receipt .pc-paid { color: var(--n); }

    .week-breakdown {
        border: 1px solid var(--line); border-radius: 12px;
        padding: 12px 14px; background: rgba(255,255,255,.02); margin-bottom: 12px;
    }
    .wb-head {
        display: flex; justify-content: space-between;
        font-size: .68rem; text-transform: uppercase; letter-spacing: .06em;
        color: var(--mut); font-weight: 700; margin-bottom: 8px;
    }
    .wb-row {
        display: grid; grid-template-columns: 1fr auto auto;
        gap: 10px; align-items: center;
        padding: 8px 0; border-top: 1px dashed var(--line);
        font-size: .82rem;
    }
    .wb-row:first-of-type { border-top: 0; }
    .wb-row.empty { opacity: .45; }
    .wb-range { font-family: var(--mono); color: var(--txt); }
    .wb-meta { font-size: .7rem; color: var(--mut); font-family: var(--mono); text-align: right; }
    .wb-row b { color: var(--amber2); font-family: var(--mono); white-space: nowrap; }

    /* ★ Посещаемость в месячном режиме */
    .month-attendance {
        border: 1px solid var(--line); border-radius: 12px;
        padding: 12px 14px; background: rgba(255,255,255,.02); margin-bottom: 12px;
    }
    .ma-head {
        display: flex; justify-content: space-between; align-items: baseline; gap: 10px;
        font-size: .68rem; text-transform: uppercase; letter-spacing: .06em;
        color: var(--mut); font-weight: 700; margin-bottom: 10px;
    }
    .ma-head span {
        text-transform: none; letter-spacing: 0; font-weight: 600;
        color: var(--txt); font-family: var(--mono); font-size: .72rem;
    }
    .att-weekdays, .att-grid {
        display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 6px;
    }
    .att-weekdays { margin-bottom: 5px; }
    .att-weekdays span {
        text-align: center; font-size: .62rem; color: var(--mut);
        font-family: var(--mono); text-transform: uppercase;
    }
    .att-cell {
        min-height: 54px; border: 1px solid var(--line); border-radius: 8px;
        padding: 5px 6px; display: flex; flex-direction: column; gap: 2px;
        background: rgba(255,255,255,.01); overflow: hidden;
    }
    .att-cell.blank { border-color: transparent; background: transparent; }
    .att-cell.off { opacity: .5; }
    .att-cell.worked { border-color: rgba(62,207,168,.35); background: rgba(62,207,168,.06); }
    .att-cell.admin { border-color: rgba(255,181,46,.4); background: rgba(255,181,46,.06); }
    .att-cell.today { box-shadow: inset 0 0 0 1px var(--amber); }
    .att-num { font-family: var(--mono); font-size: .72rem; color: var(--mut); }
    .att-cell.worked .att-num { color: var(--txt); font-weight: 700; }
    .att-hours {
        font-family: var(--mono); font-size: .68rem; color: var(--teal);
        margin-top: auto; white-space: nowrap;
    }
    .att-cell.admin .att-hours { color: var(--amber); }
    .att-time {
        font-family: var(--mono); font-size: .58rem; color: var(--mut);
        white-space: nowrap;
    }
    .att-legend {
        display: flex; gap: 14px; flex-wrap: wrap; margin-top: 9px;
        font-size: .64rem; color: var(--mut); font-family: var(--mono);
    }
    .att-legend .att-dot {
        display: inline-block; width: 8px; height: 8px; border-radius: 2px;
        margin-right: 5px; vertical-align: middle;
    }
    .att-legend .att-dot.worked { background: rgba(62,207,168,.7); }
    .att-legend .att-dot.admin { background: rgba(255,181,46,.8); }

    @media (max-width: 560px) {
        .payout-grid { grid-template-columns: 1fr; }
        .wb-row { grid-template-columns: 1fr auto; }
        .wb-meta { grid-column: 1; grid-row: 2; text-align: left; }
        .wb-row b { grid-column: 2; grid-row: 1 / span 2; }
        .month-attendance { padding: 10px; }
        .att-weekdays, .att-grid { gap: 4px; }
        .att-cell { min-height: 44px; padding: 4px; border-radius: 6px; }
        .att-time { display: none; }
        .att-hours { font-size: .62rem; }
    }
`;
document.head.appendChild(style);

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();