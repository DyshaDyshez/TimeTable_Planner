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
import { DEFAULT_PAYROLL_SETTINGS, normalizePayrollSettings, getMonthKeyFromDate, getMonthRange, getWeekKeyUTC, getWeeksForMonth, getPayoutDate, getPayoutStatus, PAYOUT_STATUS_LABELS, computePeriodPay } from './modules/payroll.js?v=20261209b';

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

async function loadSettings() {
    try {
        const d = await getDoc(doc(db, 'salarySettings', EMPLOYEE_ID));
        if (d.exists()) {
            const data = d.data();
            settings = {
                rDay: data.rDay || 3000,
                rExtra: data.rExtra || 3500,
                rOt1: data.rOt1 || 400,
                rOt2: data.rOt2 || 800,
                otLimit: data.otLimit || 5,
                hpd: data.hpd || 8,
                // ★ НОВЫЕ ПОЛЯ
                currency: data.currency || '₽',
                sundayBonusEnabled: data.sundayBonusEnabled === true,
                sundayBonusAmount: data.sundayBonusAmount || 1000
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
        const cid = employeeCompanyId || currentCompanyId;
        const snap = await getDoc(doc(db, 'companyPayroll', cid));
        companyPayroll = normalizePayrollSettings(snap.exists() ? snap.data() : {});
    } catch (e) {
        companyPayroll = { ...DEFAULT_PAYROLL_SETTINGS };
    }
}

function isMonthlyPayroll() {
    return normalizePayrollSettings(companyPayroll).mode === 'monthly';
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
async function getWeekData(weekKey, weekDates) {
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

    return { workDays, hours, workStart, workEnd, daySource, source, anyData };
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
    try {
        const q = query(collection(db, 'salaryAdvances'), where('employeeId', '==', EMPLOYEE_ID));
        const snap = await getDocs(q);
        const arr = [];
        snap.forEach(d => arr.push({ id: d.id, ...d.data() }));
        return arr.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    } catch (e) { return []; }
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
async function renderEmployeeMonthly() {
    const container = document.getElementById('employeeMonthlyPay');
    if (!container) return;

    const payroll = getEmployeePayroll();
    const monthInfo = getMonthRange(0);
    const weeks = getWeeksForMonth(0);
    const monthKey = getMonthKeyFromDate(monthInfo.start);

    const weekStats = [];
    for (const w of weeks) {
        const weekData = await getWeekData(w.weekKey, w.dates);
        const calcSettings = { ...settings, ...(payroll || {}) };
        const s = calculateWeekPay(weekData, calcSettings);
        s.mondayDay = w.dates[0].getUTCDate();
        weekStats.push(s);
    }

    const pay = computePeriodPay({ weekStats, settings: { ...settings, ...(payroll || {}) }, payroll, activeDebt: 0 });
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
    if (remainderPaid > 0 || (Number(pay.accrued) || 0) <= 0) {
        pay.accrued = Number(periodRec.accrued) || pay.accrued;
        pay.days = Number(periodRec.days) || pay.days;
        pay.hours = Number(periodRec.hours) || pay.hours;
        pay.ot = Number(periodRec.ot) || pay.ot;
    }
    const advanceAmount = advancePaid > 0
        ? storedAdvanceAmount
        : (pay.advanceAmount > 0 ? pay.advanceAmount : storedAdvanceAmount);
    const computedRemainder = storedAdvanceAmount > 0
        ? Math.max(0, (Number(pay.netAccrued) || 0) - storedAdvanceAmount)
        : pay.remainderAmount;
    const remainderAmount = remainderPaid > 0
        ? storedRemainderAmount
        : (computedRemainder > 0 ? computedRemainder : storedRemainderAmount);

    const advanceStatus = getPayoutStatus(advanceAmount, periodRec?.advance, advPlannedDate);
    const remainderStatus = getPayoutStatus(remainderAmount, periodRec?.remainder, remPlannedDate);

    container.innerHTML = `
        <div style="margin-bottom:14px;padding:16px;border:1px solid var(--line);border-radius:12px;background:rgba(255,181,46,.04);">
            <div style="font-size:.75rem;color:var(--mut);text-transform:uppercase;letter-spacing:.06em;font-weight:700;margin-bottom:8px;">📅 Расчёт за месяц</div>
            <div style="font-size:1.6rem;font-weight:800;color:var(--amber);">${Math.round(pay.accrued).toLocaleString()} ${cur}</div>
            <div style="font-size:.8rem;color:var(--mut);margin-top:4px;">
                начислено за ${monthKey.replace('-', '.')} · ${Math.round(pay.days)} дн · ${Number(pay.hours).toFixed(1).replace('.', ',')} ч · перераб. ${Number(pay.ot).toFixed(1).replace('.', ',')} ч
            </div>
            <div style="display:flex; gap:18px; flex-wrap:wrap; margin-top:12px; font-size:.85rem;">
                <div>Аванс: <b>${Math.round(advanceAmount).toLocaleString()} ${cur}</b> <span style="color:var(--mut)">(${PAYOUT_STATUS_LABELS[advanceStatus] || ''})</span></div>
                <div>Остаток: <b>${Math.round(remainderAmount).toLocaleString()} ${cur}</b> <span style="color:var(--mut)">(${PAYOUT_STATUS_LABELS[remainderStatus] || ''})</span></div>
                <div>К выплате: <b style="color:var(--teal)">${Math.round(remainderAmount).toLocaleString()} ${cur}</b></div>
            </div>
        </div>
    `;
}

async function init() {
    console.log('🚀 employee-view init. EMPLOYEE_ID:', EMPLOYEE_ID);
    await loadEmployeeInfo();
    if (employeeBlockedByCompany) return; // ★ Данные чужой компании не грузим
    await loadSettings();
    await loadAttendance();
    await loadCompanyPayrollForEmployee();
    buildUI();
    updateStatsLink();

    if (isMonthlyPayroll()) {
        await renderEmployeeMonthly();
    } else {
        await refreshWeek();
    }
    await renderEmployeeFinance();

    document.getElementById('weekPrev').addEventListener('click', async () => { if (!isMonthlyPayroll()) { currentWeekOffset--; await refreshWeek(); } });
    document.getElementById('weekNext').addEventListener('click', async () => { if (!isMonthlyPayroll()) { currentWeekOffset++; await refreshWeek(); } });
    document.getElementById('weekToday').addEventListener('click', async () => { currentWeekOffset = 0; await refreshWeek(); });

    document.getElementById('copyBtn').addEventListener('click', async () => {
        const total = document.getElementById('totalOut').textContent;
        const dates = getWeekDatesUTC(currentWeekOffset);
        const text = `Зарплата за неделю ${formatDateDisplay(dates[0])}–${formatDateDisplay(dates[6])}: ${total} ${cur}`;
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
`;
document.head.appendChild(style);

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();