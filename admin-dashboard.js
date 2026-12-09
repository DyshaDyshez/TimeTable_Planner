// admin-dashboard.js
// Источник истины для рабочих дней.
//
// ЛОГИКА (совпадает с employee-view.js):
// - Для каждого дня отдельно:
//     • adminEditedDays[i] === true → данные админа (в т.ч. 0ч = отмена дня)
//     • иначе → данные из отметок
// - updatedBy: 'admin' ставится, если админ вообще трогал неделю.
//
// + КНОПКА ОТПРАВКИ В BITRIX24
// + ★ ВКЛАДКА РАСПИСАНИЕ
// + ★ КОЛОНКА СТАТУС (Ожидает / Оплачено)
// + ★ КОЛОНКА «−20%» и скрытое управление вычетом

import { firebaseConfig } from './config.js';
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { 
    getFirestore, 
    collection, doc, getDocs, addDoc, updateDoc, deleteDoc, setDoc,
    query, where, onSnapshot, getDoc
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { 
    getAuth, 
    onAuthStateChanged, 
    signOut 
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { calculateWeekPay } from './modules/calculator.js';
import { calculateDayHoursFromLogs } from './modules/attendance.js';
import { initAudit, logAction } from './modules/audit.js';
import { DEDUCTION_RATE, hasDeduction } from './modules/deductions.js';
import {
    normalizeCompany, isSuspended, currencySymbol, moduleEnabled, lightenHex,
    normalizeCompanyId, LEGACY_FALLBACK_COMPANY_ID
} from './modules/company.js?v=20261203b';
import {
    DEFAULT_PAYROLL_SETTINGS, normalizePayrollSettings,
    getMonthKeyFromDate, getMonthRange, getWeekKeyUTC, getWeeksForMonth,
    getPayoutDate, getPayoutStatus, PAYOUT_STATUS_LABELS, computePeriodPay,
    periodDocId
} from './modules/payroll.js?v=20261209b';

// ============================================
// ИНИЦИАЛИЗАЦИЯ
// ============================================
const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const auth = getAuth(app);
initAudit(app); // ★ инициализируем аудит

// ★ Экранирование пользовательских строк (имена, телефоны) перед вставкой в
// innerHTML — защита от XSS через имя сотрудника.
function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
const esc = escapeHtml;

// ★ Компании с прежним (legacy) поведением: для них ничего не меняем —
// ни ссылки, ни доступ. Сейчас это Kaudin_Igor.
const LEGACY_COMPANY_NAMES = ['kaudin_igor', 'kaudin igor'];
const LEGACY_COMPANY_IDS = []; // при необходимости добавьте сюда ID компании

function isLegacyCompany(companyId, companyName) {
    if (companyId && LEGACY_COMPANY_IDS.includes(companyId)) return true;
    const id = String(companyId || '').toLowerCase();
    const normalized = String(companyName || '').trim().toLowerCase().replace(/[_\s]+/g, ' ');
    return LEGACY_COMPANY_NAMES.includes(normalized)
        || (id.includes('kaudin') && id.includes('igor'))
        || (normalized.includes('kaudin') && normalized.includes('igor'));
}

// ★ Ссылка на панель содержит ?company=<id> (кроме legacy-компаний).
function ensureCompanyInUrl(companyId) {
    if (!companyId) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('company') !== companyId) {
        url.searchParams.set('company', companyId);
        window.history.replaceState({}, '', url.toString());
    }
}

// ★ Экран блокировки: попытка открыть чужую компанию.
function showCompanyAccessBlock(message, linkHref, linkText) {
    document.body.innerHTML = `
        <div style="max-width:560px;margin:90px auto;text-align:center;padding:40px;border:1px solid rgba(229,72,77,.4);border-radius:16px;background:rgba(229,72,77,.06);font-family:var(--body);">
            <div style="font-size:3rem;">🔐</div>
            <h2 style="color:var(--red);margin:14px 0;">Доступ к компании закрыт</h2>
            <p style="color:var(--mut);line-height:1.6;">${escapeHtml(message)}</p>
            ${linkHref ? `<a href="${linkHref}" style="display:inline-block;margin-top:16px;padding:12px 20px;border-radius:10px;background:var(--amber);color:#241d10;font-weight:700;text-decoration:none;">${escapeHtml(linkText)}</a>` : ''}
        </div>`;
}

let currentCompanySettings = {}; // ★ Настройки компании
let currentCompany = normalizeCompany({}); // ★ Нормализованная компания (статус, лимиты, модули)
let COMPANY_CURRENCY = '₽';      // ★ Символ валюты компании
let COMPANY_TIME = {};           // ★ Настройки времени компании

// ★ Настройки выплат (помесячный режим / аванс / остаток).
// Хранятся в companyPayroll/{companyId}; сотрудники могут иметь
// персональные переопределения в salarySettings/{employeeId}.payroll.
async function loadCompanyPayroll() {
    try {
        const snap = await getDoc(doc(db, 'companyPayroll', currentCompanyId));
        currentPayroll = normalizePayrollSettings(snap.exists() ? snap.data() : {});
    } catch (e) {
        currentPayroll = { ...DEFAULT_PAYROLL_SETTINGS };
        console.warn('Не удалось загрузить companyPayroll:', e);
    }
    return currentPayroll;
}

/** Настройки выплат с персональным переопределением сотрудника. */
function getEmployeePayroll(employeeId) {
    const companyPayroll = normalizePayrollSettings(currentPayroll);
    const empPay = allSettings[employeeId]?.payroll;
    if (!empPay) return companyPayroll;
    const mergedRaw = {
        ...companyPayroll,
        ...empPay,
        advance: { ...companyPayroll.advance, ...(empPay.advance || {}) },
        remainder: { ...companyPayroll.remainder, ...(empPay.remainder || {}) }
    };
    return normalizePayrollSettings(mergedRaw);
}

function getCompanyPayroll() {
    return normalizePayrollSettings(currentPayroll);
}

function isMonthlyPayroll() {
    return getCompanyPayroll().mode === 'monthly';
}

let allAdvanceRequests = {}; // ★ Запросы на аванс (key = id документа)
let allAdvances = {};         // ★ Активные авансы (key = employeeId)
let currentUser = null;
let rawEmployees = [];           // ★ Все сотрудники из Firestore (без фильтра)
let allEmployees = [];           // ★ Отфильтрованные по текущей компании
let allCompanies = [];           // ★ Список компаний
let currentCompanyId = null; // ★ Устанавливается после логина из adminUsers/{uid}
let currentUserRole = null;  // ★ 'admin' | 'superadmin'
let legacyCompanyMode = false; // ★ Legacy-админ работает в тенанте default
let allWeeks = {};
let allAttendance = {};
let allSettings = {};
let allRequests = {};
let allSchedules = {};
let allPeriods = {}; // ★ salaryPeriods: employeeId_YYYY-MM → payout statuses
let currentSalaryWeek = 0;
// ★ Помесячный режим: offset месяца относительно текущего (0 = текущий)
let currentSalaryMonth = 0;
let currentPayroll = { ...DEFAULT_PAYROLL_SETTINGS }; // ★ Настройки выплат компании
// ★ Отписки слушателей Firestore (нужны для безопасной смены компании)
let unsubscribers = [];
// ★ Читаем сохранённое значение из localStorage (по умолчанию true, если ничего нет)
let useAdvanceInAdminCalc = localStorage.getItem('admin_useAdvanceInCalc') !== 'false';

let currentAttWeek = 0;
let currentScheduleWeek = 0;
let isRendering = false;
let renderTimeout = null;
let isSaving = false;
let scheduleTableReady = false;
let salaryPeriodsListenerStarted = false; // ★ лениво подписываемся на периоды при помесячном режиме
let scheduleListenerStarted = false;       // ★ лениво подписываемся на расписание при открытии вкладки

// ============================================
// АВТОРИЗАЦИЯ
// ============================================
onAuthStateChanged(auth, async (user) => {
    if (!user) {
        const c = new URLSearchParams(window.location.search).get('company');
        window.location.href = 'index.html' + (c ? '?company=' + encodeURIComponent(c) : '');
        return;
    }
    currentUser = user;

    try {
        // Читаем профиль
        const profileSnap = await getDoc(doc(db, 'adminUsers', user.uid));
        
        if (!profileSnap.exists()) {
            document.body.innerHTML = `<h2 style="text-align:center; margin-top:50px; color:red;">⛔ Доступ запрещён. Обратитесь к создателю системы.</h2>`;
            await signOut(auth);
            return;
        }

        const profile = profileSnap.data();
        // ★ companyId из старых профилей может быть не строкой — нормализуем.
        currentCompanyId = normalizeCompanyId(profile.companyId);
        currentUserRole = profile.role;

        let companyDocExists = false;
        let legacyFallbackApplied = false;

        // Загружаем настройки компании
        if (currentCompanyId) {
            try {
                const compSnap = await getDoc(doc(db, 'companies', currentCompanyId));
                companyDocExists = compSnap.exists();
                if (compSnap.exists()) {
                    currentCompany = normalizeCompany({ id: compSnap.id, ...compSnap.data() });
                    currentCompanySettings = compSnap.data().settings || {};
                    document.title = currentCompany.name + ' · Дашборд';
                } else {
                    currentCompany = normalizeCompany({ id: currentCompanyId });
                }
            } catch (e) {
                console.warn('Не удалось загрузить компанию:', e);
                currentCompany = normalizeCompany({ id: currentCompanyId });
            }
        }

        // ★ Legacy-совместимость (Kaudin_Igor и старые аккаунты).
        // Нет companyId, «global» или несуществующая компания —
        // работаем с тенантом "default", где лежат старые данные.
        if (currentUserRole !== 'creator' && !companyDocExists) {
            currentCompanyId = LEGACY_FALLBACK_COMPANY_ID;
            legacyFallbackApplied = true;
            currentCompany = normalizeCompany({ id: currentCompanyId });
            currentCompanySettings = {};
            try {
                const legacySnap = await getDoc(doc(db, 'companies', currentCompanyId));
                if (legacySnap.exists()) {
                    currentCompany = normalizeCompany({ id: legacySnap.id, ...legacySnap.data() });
                    currentCompanySettings = legacySnap.data().settings || {};
                    document.title = currentCompany.name + ' · Дашборд';
                }
            } catch (e) {
                console.warn('Legacy-компания default недоступна:', e);
            }
        }

        if (!currentCompanyId) {
            showCompanyAccessBlock(
                'В вашем профиле не указана компания. Обратитесь к Создателю системы — он назначит вас в компанию.',
                '', ''
            );
            return;
        }

        // ★ Legacy-компании (Kaudin_Igor): ссылки и доступ не меняем.
        // Тенант "default" — это legacy-тенант, для него сохраняем прежний вид.
        const legacyCompany = legacyFallbackApplied
            || (currentUserRole !== 'creator' && currentCompanyId === LEGACY_FALLBACK_COMPANY_ID)
            || isLegacyCompany(currentCompanyId, currentCompany?.name);
        legacyCompanyMode = legacyCompany;
        console.log('[company]', {
            profileCompanyId: profile.companyId,
            resolvedCompanyId: currentCompanyId,
            legacy: legacyCompany
        });

        // ★ Приостановленная компания: блокируем доступ (кроме создателя).
        if (isSuspended(currentCompany) && currentUserRole !== 'creator') {
            document.body.innerHTML = `
                <div style="max-width:520px;margin:90px auto;text-align:center;padding:40px;border:1px solid rgba(229,72,77,.4);border-radius:16px;background:rgba(229,72,77,.06);">
                    <div style="font-size:3rem;">⏸️</div>
                    <h2 style="color:var(--red);margin:14px 0;">Компания приостановлена</h2>
                    <p style="color:var(--mut);line-height:1.6;">Доступ к админ-панели временно закрыт. Обратитесь к владельцу системы для активации.</p>
                </div>`;
            await signOut(auth);
            return;
        }

        COMPANY_CURRENCY = currencySymbol(currentCompany);
        COMPANY_TIME = currentCompany.time || {};
        await loadCompanyPayroll();
        applyCompanyBranding();

        const emailEl = document.getElementById('userEmail');
        if (emailEl) emailEl.textContent = `👤 ${user.email}`;

        // Добавляем кнопку "В панель создателя", если это Creator
        if (currentUserRole === 'creator') {
            const header = document.querySelector('.header-actions') || document.body;
            const btn = document.createElement('a');
            btn.href = 'creator-dashboard.html';
            btn.textContent = '👑 Панель Создателя';
            btn.style.cssText = 'margin-left: 15px; background: var(--amber); color: #000; padding: 6px 12px; border-radius: 6px; text-decoration: none; font-weight: bold; font-size: 0.8rem;';
            if (document.getElementById('userEmail')) {
                document.getElementById('userEmail').after(btn);
            }
        }

        applyCompanyModules();

        // ★ Deep-link: ?company=<id> — открыть панель конкретной компании
        // (например, из карточки компании в панели создателя).
        const preCompanyId = new URLSearchParams(window.location.search).get('company') || '';

        // Не-создатель с чужой компанией в ссылке: для legacy-компаний
        // игнорируем (как раньше), для остальных — блокируем.
        if (preCompanyId && currentUserRole !== 'creator' && preCompanyId !== currentCompanyId && !legacyCompany) {
            showCompanyAccessBlock(
                'Ссылка ведёт в другую компанию. У вас нет доступа к её данным.',
                'admin-dashboard.html?company=' + encodeURIComponent(currentCompanyId),
                'Перейти в свою компанию'
            );
            return;
        }

        // ★ Создатель может открыть компанию по ссылке, но только реально
        // существующую. Иначе ?company=global или ID удалённого сотрудника
        // привёл бы к пустой/неверной панели.
        let validPreCompanyId = '';
        if (preCompanyId && currentUserRole === 'creator') {
            try {
                const cs = await getDoc(doc(db, 'companies', preCompanyId));
                if (cs.exists()) validPreCompanyId = preCompanyId;
                else console.warn('Компания из ссылки не найдена:', preCompanyId);
            } catch (e) {
                console.warn('Не удалось проверить компанию из ссылки:', e);
            }
        }

        if (validPreCompanyId) {
            await window.switchCompany(validPreCompanyId);
            await loadAllCompanies();
            const sel = document.getElementById('companySwitch');
            if (sel) sel.value = validPreCompanyId;
        } else {
            // ★ Список всех компаний доступен только создателю. Обычному
            // админу этот запрос запрещён правилами — не дёргаем его.
            if (currentUserRole === 'creator') {
                loadAllCompanies().then(() => {
                    const sel = document.getElementById('companySwitch');
                    if (sel) {
                        sel.style.display = 'block';
                        sel.onchange = () => window.switchCompany(sel.value);
                    }
                });
            }
            startListening();
        }

        // ★ Ссылка содержит ID компании (кроме legacy-компаний).
        if (!legacyCompany) ensureCompanyInUrl(currentCompanyId);
        updateBackLink();
    } catch (e) {
        console.error('❌ Ошибка:', e);
        alert('Ошибка доступа: ' + e.message);
        await signOut(auth);
    }
});

document.getElementById('logoutBtn')?.addEventListener('click', () => signOut(auth));

// ============================================
// ★ БРЕНДИНГ И МОДУЛИ КОМПАНИИ
// ============================================
function applyCompanyBranding() {
    const color = currentCompany?.branding?.accentColor || '#ffb52e';
    const root = document.documentElement;
    root.style.setProperty('--amber', color);
    root.style.setProperty('--amber2', lightenHex(color, 0.3));

    const h1 = document.querySelector('.dashboard-header h1');
    if (h1 && currentCompany?.name) {
        h1.textContent = `${currentCompany.branding?.logoEmoji || '🏢'} ${currentCompany.name}`;
    }

    // ★ Бейдж компании с ID (кроме legacy-компаний — им ничего не меняем).
    const badge = document.getElementById('companyBadge');
    if (!legacyCompanyMode && !isLegacyCompany(currentCompanyId, currentCompany?.name)) {
        if (badge) {
            badge.innerHTML = `🏢 ${escapeHtml(currentCompany?.name || '')} <span style="font-family:var(--mono);font-weight:400;color:var(--mut);">· ${escapeHtml(currentCompanyId || '')}</span>`;
            badge.style.display = 'inline-flex';
        }
    } else if (badge) {
        badge.style.display = 'none';
    }
}

function applyCompanyModules() {
    // Скрываем вкладки, отключённые для компании
    document.querySelectorAll('.tab-btn').forEach(btn => {
        const tab = btn.dataset.tab;
        if (tab === 'attendance' && !moduleEnabled(currentCompany, 'attendance')) btn.style.display = 'none';
        if (tab === 'schedule' && !moduleEnabled(currentCompany, 'schedule')) btn.style.display = 'none';
    });

    // Запросы на ЗП отключены — скрываем баннер
    if (!moduleEnabled(currentCompany, 'requests')) {
        const banner = document.getElementById('requestsBanner');
        if (banner) banner.style.display = 'none';
    }

    // Авансы отключены — не учитываем их в расчётах
    if (!moduleEnabled(currentCompany, 'advances')) {
        useAdvanceInAdminCalc = false;
    }

    // Если активная вкладка оказалась скрытой — переключаем на «Зарплата»
    const active = document.querySelector('.tab-btn.active');
    if (active && active.style.display === 'none') {
        const salaryBtn = document.querySelector('.tab-btn[data-tab="salary"]');
        if (salaryBtn) salaryBtn.click();
    }
}

// ============================================
// ВКЛАДКИ
// ============================================
document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
        const target = document.getElementById('tab' + btn.dataset.tab.charAt(0).toUpperCase() + btn.dataset.tab.slice(1));
        if (target) target.classList.add('active');
        if (btn.dataset.tab === 'attendance') renderAttendance();
        if (btn.dataset.tab === 'schedule') {
            scheduleTableReady = true;
            ensureScheduleListener();
            renderSchedule();
        }
    });
});

// ============================================
// СЛУШАТЕЛИ
// ============================================
function startListening() {
    // Останавливаем предыдущие подписки перед запуском новых
    unsubscribers.forEach(u => { try { u(); } catch (e) {} });
    unsubscribers = [];
    registerListenersInner();
}

function registerListenersInner() {
    const companyFilter = (name) => query(
        collection(db, name),
        where('companyId', '==', currentCompanyId)
    );

    // ★ Сотрудники — только своей компании (фильтр на уровне Firestore)
    const _uSalaryEmployees = onSnapshot(companyFilter('salaryEmployees'), (snapshot) => {
        rawEmployees = [];
        snapshot.forEach(docSnap => {
            const data = docSnap.data();
            rawEmployees.push({ id: docSnap.id, ...data, companyId: data.companyId || '__orphan__' });
        });
        rawEmployees.sort((a, b) => a.name?.localeCompare(b.name) || 0);
        scheduleRender();
    }, (e) => {
        console.error(e);
        showNotification('❌ Ошибка загрузки сотрудников: ' + e.message, true);
    });
    unsubscribers.push(_uSalaryEmployees);

    // ★ Недели — только своей компании
    const _uSalaryWeeks = onSnapshot(companyFilter('salaryWeeks'), (snapshot) => {
        allWeeks = {};
        snapshot.forEach(docSnap => {
            const data = docSnap.data();
            const key = data.employeeId + '_' + data.weekKey;
            allWeeks[key] = { id: docSnap.id, ...data };
        });
        window.__allWeeks = allWeeks;
        scheduleRender();
    }, (e) => showNotification('❌ Ошибка загрузки недель: ' + e.message, true));
    unsubscribers.push(_uSalaryWeeks);

    // ★ Посещаемость — только своей компании
    const _uAttendance = onSnapshot(companyFilter('attendance'), (snapshot) => {
        allAttendance = {};
        snapshot.forEach(docSnap => {
            const data = docSnap.data();
            const key = data.employeeId + '_' + data.date;
            if (!allAttendance[key]) allAttendance[key] = [];
            allAttendance[key].push({ id: docSnap.id, ...data });
        });
        window.__allAttendance = allAttendance;
        scheduleRender();
    }, (e) => showNotification('❌ Ошибка загрузки посещаемости: ' + e.message, true));
    unsubscribers.push(_uAttendance);

    // ★ Настройки сотрудников — только своей компании
    const _uSalarySettings = onSnapshot(companyFilter('salarySettings'), (snapshot) => {
        allSettings = {};
        snapshot.forEach(docSnap => {
            allSettings[docSnap.id] = { id: docSnap.id, ...docSnap.data() };
        });
        window.__allSettings = allSettings;
        scheduleRender();
    }, (e) => showNotification('❌ Ошибка загрузки настроек: ' + e.message, true));
    unsubscribers.push(_uSalarySettings);

    // ★ Запросы на ЗП — только своей компании (подписки включаем только при включённом модуле)
    if (moduleEnabled(currentCompany, 'requests')) {
        const _uSalaryRequests = onSnapshot(companyFilter('salaryRequests'), (snapshot) => {
        allRequests = {};
        snapshot.forEach(docSnap => {
            const data = docSnap.data();
            if (data.status === 'pending' || data.status === 'paid') {
                const key = data.employeeId + '_' + data.weekKey;
                allRequests[key] = { id: docSnap.id, ...data };
            }
        });
        window.__allRequests = allRequests;
        scheduleRender();
    }, (e) => showNotification('❌ Ошибка загрузки запросов: ' + e.message, true));
    unsubscribers.push(_uSalaryRequests);
    }

    // ★ Запросы на аванс — только своей компании
    const _uSalaryAdvanceRequests = onSnapshot(companyFilter('salaryAdvanceRequests'), (snapshot) => {
        allAdvanceRequests = {};
        snapshot.forEach(docSnap => {
            const data = docSnap.data();
            if (data.status === 'pending') {
                allAdvanceRequests[docSnap.id] = { id: docSnap.id, ...data };
            }
        });
        window.__allAdvanceRequests = allAdvanceRequests;
        scheduleRender();
    }, (e) => showNotification('❌ Ошибка загрузки запросов на аванс: ' + e.message, true));
    unsubscribers.push(_uSalaryAdvanceRequests);

    // ★ Активные авансы — только своей компании, агрегируем по сотруднику
    // Подписки на запреты/авансы включаем только при включённом модуле.
    if (moduleEnabled(currentCompany, 'advances')) {
        const _uSalaryAdvances = onSnapshot(companyFilter('salaryAdvances'), (snapshot) => {
        allAdvances = {};
        snapshot.forEach(docSnap => {
            const data = docSnap.data();
            if (data.status === 'active') {
                const empId = data.employeeId;
                if (!empId) return;
                if (!allAdvances[empId]) allAdvances[empId] = { total: 0, items: [] };
                const remaining = data.remainingAmount !== undefined
                    ? Number(data.remainingAmount) || 0
                    : Number(data.amount) || 0;
                allAdvances[empId].total += remaining;
                allAdvances[empId].items.push({ id: docSnap.id, ...data, remainingAmount: remaining });
            }
        });
        window.__allAdvances = allAdvances;
        scheduleRender();
    }, (e) => showNotification('❌ Ошибка загрузки авансов: ' + e.message, true));
    unsubscribers.push(_uSalaryAdvances);
    }

    // ★ Настройки выплат компании (помесячный режим, даты аванс/остаток)
    const _uCompanyPayroll = onSnapshot(doc(db, 'companyPayroll', currentCompanyId), (snap) => {
        currentPayroll = normalizePayrollSettings(snap.exists() ? snap.data() : {});
        scheduleRender();
    }, (e) => console.warn('companyPayroll listener error:', e));
    unsubscribers.push(_uCompanyPayroll);

    // ★ Платёжные периоды (аванс / остаток) — подписка ленивая, только в помесячном режиме.
    ensureSalaryPeriodsListener();

    // (подписка на расписание — ленивая, включается по клику на вкладку)
}

// Перезапуск слушателей под новую компанию (без наложения подписок)
function stopListeners() {
    unsubscribers.forEach(u => { try { u(); } catch (e) {} });
    unsubscribers = [];
    salaryPeriodsListenerStarted = false;
    scheduleListenerStarted = false;
}

// ★ Ленивая подписка на платёжные периоды: достаточно в периоде (currentPayroll).
function ensureSalaryPeriodsListener() {
    if (salaryPeriodsListenerStarted) return;
    if (!currentCompanyId) return;
    if (!isMonthlyPayroll()) return;
    salaryPeriodsListenerStarted = true;
    const _uSalaryPeriods = onSnapshot(companyFilter('salaryPeriods'), (snapshot) => {
        allPeriods = {};
        snapshot.forEach(docSnap => {
            const data = docSnap.data();
            const empId = data.employeeId;
            const pk = data.periodKey;
            if (!empId || !pk) return;
            allPeriods[`${empId}_${pk}`] = { id: docSnap.id, ...data };
        });
        window.__allPeriods = allPeriods;
        scheduleRender();
    }, (e) => console.warn('salaryPeriods listener error:', e));
    unsubscribers.push(_uSalaryPeriods);
}

// ★ Ленивая подписка на расписание: включается при открытии вкладки «Расписание».
function ensureScheduleListener() {
    if (scheduleListenerStarted) return;
    if (!currentCompanyId) return;
    if (!moduleEnabled(currentCompany, 'schedule')) return;
    scheduleListenerStarted = true;
    const _uEmployeeSchedule = onSnapshot(companyFilter('employeeSchedule'), (snapshot) => {
        allSchedules = {};
        snapshot.forEach(docSnap => {
            const data = docSnap.data();
            const key = data.employeeId + '_' + data.weekKey;
            allSchedules[key] = { id: docSnap.id, ...data };
        });
        window.__allSchedules = allSchedules;
        scheduleRender();
    }, (e) => showNotification('❌ Ошибка загрузки расписания: ' + e.message, true));
    unsubscribers.push(_uEmployeeSchedule);
}

// Загрузка всех компаний (нужна, например, создателю для переключения)
async function loadAllCompanies() {
    try {
        const snap = await getDocs(collection(db, 'companies'));
        allCompanies = [];
        snap.forEach(d => allCompanies.push({ id: d.id, ...d.data() }));
        const sel = document.getElementById('companySwitch');
        if (sel) {
            sel.innerHTML = '';
            allCompanies.forEach(c => {
                const opt = document.createElement('option');
                opt.value = c.id;
                opt.textContent = `${c.name || 'Без названия'} (${c.id})`;
                sel.appendChild(opt);
            });
            if (allCompanies.length > 0) {
                if (currentCompanyId && allCompanies.some(c => c.id === currentCompanyId)) {
                    // оставляем текущий как выбранный
                } else {
                    sel.value = allCompanies[0].id;
                }
            }
        }
    } catch (e) { console.error('Не удалось загрузить список компаний:', e); }
}

// Обновляет ссылку «Назад» на панель зарплаты, сохраняя контекст компании
// (для legacy-компаний оставляем прежнюю ссылку без параметра).
function updateBackLink() {
    const link = document.getElementById('backToSalaryLink');
    if (!link) return;
    const legacy = legacyCompanyMode || isLegacyCompany(currentCompanyId, currentCompany?.name);
    link.href = 'index.html' + ((!legacy && currentCompanyId) ? '?company=' + encodeURIComponent(currentCompanyId) : '');
}

// Переключение активной компании (доступно создателю)
window.switchCompany = async (companyId) => {
    if (!companyId) return;
    currentCompanyId = companyId;
    try {
        const compSnap = await getDoc(doc(db, 'companies', companyId));
        currentCompany = normalizeCompany(compSnap.exists()
            ? { id: compSnap.id, ...compSnap.data() }
            : { id: companyId });
        currentCompanySettings = compSnap.exists() ? (compSnap.data().settings || {}) : {};
        COMPANY_CURRENCY = currencySymbol(currentCompany);
        COMPANY_TIME = currentCompany.time || {};
        await loadCompanyPayroll();
        legacyCompanyMode = isLegacyCompany(currentCompanyId, currentCompany?.name);
        document.title = (currentCompany.name || 'Компания') + ' · Дашборд';
        applyCompanyBranding();
        stopListeners();
        startListening();
        // ★ Ссылка содержит ID компании (кроме legacy-компаний).
        if (!legacyCompanyMode) {
            ensureCompanyInUrl(currentCompanyId);
        }
        updateBackLink();
    } catch (e) {
        console.error('Ошибка переключения компании:', e);
        showNotification('❌ Ошибка переключения компании', true);
    }
};

// ★ Гасим авансы сотрудника на указанную сумму (FIFO по дате создания).
// Возвращает фактически удержанную сумму.
async function consumeAdvances(employeeId, amount) {
    let left = Math.max(0, Number(amount) || 0);
    const advances = (allAdvances[employeeId]?.items || [])
        .slice()
        .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

    for (const adv of advances) {
        if (left <= 0) break;
        const remaining = Number(adv.remainingAmount)
            || (adv.remainingAmount !== undefined ? 0 : Number(adv.amount) || 0);
        if (remaining <= 0) continue;

        const take = Math.min(remaining, left);
        const newRemaining = remaining - take;
        left -= take;

        await updateDoc(doc(db, 'salaryAdvances', adv.id), {
            remainingAmount: newRound2(newRemaining),
            status: newRemaining > 0 ? 'active' : 'repaid',
            repaidAt: newRemaining > 0 ? null : new Date().toISOString()
        });
    }
    return Math.max(0, Number(amount) || 0) - left;
}

function newRound2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
}

function scheduleRender() {
    clearTimeout(renderTimeout);
    renderTimeout = setTimeout(() => {
        if (!isRendering && !isSaving) renderAll();
    }, 500);
}

function renderAll() {
    if (isRendering || isSaving) return;
    // ★ Не рендерим, пока не знаем компанию админа
    if (!currentCompanyId) return;

    isRendering = true;
    try {
        // ★ Единственная точка фильтрации — здесь
        allEmployees = rawEmployees.filter(e => e.companyId === currentCompanyId);
        window.__allEmployees = allEmployees;

        if (allEmployees.length === 0) {
            const attContainer = document.getElementById('attendanceContent');
            if (attContainer) attContainer.innerHTML = `<div class="loading">⏳ Загрузка...</div>`;
            return;
        }
        renderSalary();
        renderRequestsBanner();
        // ★ Рендерим вкладку «Посещаемость», только если она активна (иначе лишние DOM-обновления).
        const attendanceTabEl = document.getElementById('tabAttendance');
        const attendanceActive = attendanceTabEl && attendanceTabEl.classList.contains('active');
        if (attendanceActive && Object.keys(allAttendance).length > 0) renderAttendance();
        if (scheduleTableReady) renderSchedule();
    } catch (e) {
        console.error(e);
    } finally {
        isRendering = false;
    }
}

// ============================================
// НАСТРОЙКИ
// ============================================

// ★ Защита от межкомпанийных операций: перед изменением документа проверяем,
// что сотрудник действительно принадлежит текущей компании админа.
async function assertEmployeeInCompany(employeeId) {
    if (!currentCompanyId) throw new Error('Компания не определена');
    // ★ Сначала пробуем из уже загруженного (и живого) списка сотрудников —
    // это исключает лишнее чтение Firestore при каждом сохранении.
    const cached = allEmployees.find(e => e.id === employeeId);
    if (cached) return cached;
    const snap = await getDoc(doc(db, 'salaryEmployees', employeeId));
    if (!snap.exists()) throw new Error('Сотрудник не найден');
    const data = snap.data();
    if (data.companyId !== currentCompanyId) {
        throw new Error('Доступ к сотруднику другой компании запрещён');
    }
    return data;
}

// Быстрая проверка по уже загруженному списку (без сетевого запроса)
function isOwnEmployee(employeeId) {
    return allEmployees.some(e => e.id === employeeId);
}

// ★ Защита для операций по ID документа: проверяем, что документ относится
// к текущей компании, даже если его ID каким-то образом подставили вручную.
async function assertDocInCompany(collectionName, docId) {
    if (!currentCompanyId) throw new Error('Компания не определена');
    const snap = await getDoc(doc(db, collectionName, docId));
    if (!snap.exists()) throw new Error('Документ не найден');
    const data = snap.data();
    if (data.companyId !== currentCompanyId) {
        throw new Error('Доступ к данным другой компании запрещён');
    }
    return data;
}

function getEmployeeSettings(employeeId) {
    const base = {
        payType: 'daily', hourlyRate: 0, minHours: 1, rDay: 3000, rExtra: 3500,
        rOt1: 400, rOt2: 800, otLimit: 5, hpd: 8,
        sundayBonusEnabled: false, sundayBonusAmount: 1000,
        deductionDisabled: false, deductRate: DEDUCTION_RATE
    };

    // ★ В companies/{id}.settings настройки лежат вложенно: settings.finance, settings.time и т.д.
    // Поддерживаем и плоский формат (старые компании), и новый вложенный.
    const rawCompany = currentCompanySettings || {};
    const company = currentCompany?.finance || rawCompany.finance || rawCompany;

    const s = allSettings[employeeId] || {};

    const pick = (key, fallback) => {
        if (s[key] !== undefined && s[key] !== null && s[key] !== '') return s[key];
        if (company[key] !== undefined && company[key] !== null && company[key] !== '') return company[key];
        return fallback;
    };

    return {
        payType: pick('payType', base.payType),
        hourlyRate: pick('hourlyRate', base.hourlyRate),
        minHours: pick('minHours', base.minHours),
        rDay: pick('rDay', base.rDay),
        rExtra: pick('rExtra', base.rExtra),
        rOt1: pick('rOt1', base.rOt1),
        rOt2: pick('rOt2', base.rOt2),
        otLimit: pick('otLimit', base.otLimit),
        hpd: pick('hpd', base.hpd),
        sundayBonusEnabled: s.sundayBonusEnabled !== undefined
            ? s.sundayBonusEnabled === true
            : (company.sundayBonusEnabled !== undefined ? company.sundayBonusEnabled === true : base.sundayBonusEnabled),
        sundayBonusAmount: pick('sundayBonusAmount', base.sundayBonusAmount),
        deductionDisabled: s.deductionDisabled === true,
        deductRate: pick('deductRate', base.deductRate)
    };
}

// ============================================
// ДАТЫ (UTC)
// getWeekKeyUTC — импортируется из modules/payroll.js (единая реализация).
// ============================================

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

function getWeekRange(offset) {
    const dates = getWeekDatesUTC(offset);
    return { start: dates[0], end: dates[6], weekKey: getWeekKeyUTC(dates[0]), dates };
}

function formatDateShort(d) {
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
}
function formatDateDisplay(d) {
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
}
function formatTime(date) {
    return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}
function getDayNameFromIndex(index) {
    return ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'][index] || '?';
}
function getDayName(dateStr) {
    const d = new Date(dateStr + 'T00:00:00Z');
    const index = d.getUTCDay() === 0 ? 6 : d.getUTCDay() - 1;
    return getDayNameFromIndex(index);
}
function getDayMonth(dateStr) {
    const d = new Date(dateStr + 'T00:00:00Z');
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
}
function isToday(dateStr) {
    return dateStr === new Date().toISOString().slice(0, 10);
}
function isPastDate(dateStr) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const d = new Date(dateStr + 'T00:00:00Z');
    return d < today;
}
function getUTCDateStr(date) {
    return new Date(date).toISOString().slice(0, 10);
}
function timeToMinutes(t) {
    if (!t) return 0;
    const p = t.split(':');
    return parseInt(p[0]) * 60 + parseInt(p[1]);
}

// ============================================
// ★ ГЛАВНАЯ ФУНКЦИЯ: смешивание данных по дням
// ============================================
function getWeekDataForEmployee(employeeId, weekKey, weekDates) {
    const dbWeek = allWeeks[employeeId + '_' + weekKey];

    const adminEditedDays = dbWeek?.adminEditedDays || null;
    const adminHours = dbWeek?.hours || null;
    const adminWorkStart = dbWeek?.workStart || null;
    const adminWorkEnd = dbWeek?.workEnd || null;

    const workDays = [false, false, false, false, false, false, false];
    const hours = [0, 0, 0, 0, 0, 0, 0];
    const workStart = ['', '', '', '', '', '', ''];
    const workEnd = ['', '', '', '', '', '', ''];
    const daySource = ['empty', 'empty', 'empty', 'empty', 'empty', 'empty', 'empty'];

    let anyData = false;

    weekDates.forEach((dateObj, i) => {
        const dateStr = dateObj.toISOString().slice(0, 10);
        const key = employeeId + '_' + dateStr;
        const logs = allAttendance[key] || [];

        if (adminEditedDays && adminEditedDays[i] === true) {
            const h = Number(adminHours?.[i]) || 0;
            workDays[i] = h > 0 ? true : false;
            hours[i] = h;
            workStart[i] = adminWorkStart?.[i] || '';
            workEnd[i] = adminWorkEnd?.[i] || '';
            daySource[i] = 'admin';
            anyData = true;
            return;
        }

        if (logs.length > 0) {
            const dayInfo = calculateDayHoursFromLogs(logs, { lunchMinutes: COMPANY_TIME.lunchMinutes || 0 });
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
    if (daySource.includes('admin')) source = 'mixed-or-admin';
    else if (daySource.includes('attendance')) source = 'attendance';

    return { workDays, hours, workStart, workEnd, daySource, source, anyData };
}

// ============================================
// РЕНДЕР ЗАРПЛАТЫ (с колонкой Статус и −20%)
// ============================================
// ============================================
// ★ МЕСЯЧНЫЙ РЕЖИМ: начисление за расчётный месяц
// ============================================
function getSalaryMonthMeta(monthOffset) {
    const monthInfo = getMonthRange(monthOffset);
    const weeks = getWeeksForMonth(monthOffset);
    const monthLabel = monthInfo.start.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });
    return { monthInfo, weeks, monthKey: monthInfo.monthKey, monthLabel };
}

function getEmployeeMonthPayrollData(emp, monthOffset) {
    const monthInfo = getMonthRange(monthOffset);
    const weeks = getWeeksForMonth(monthOffset);
    const settings = getEmployeeSettings(emp.id);
    const payroll = getEmployeePayroll(emp.id);
    const monthKey = monthInfo.monthKey;

    const weekStats = [];
    for (const w of weeks) {
        const weekData = getWeekDataForEmployee(emp.id, w.weekKey, w.dates);
        const s = calculateWeekPay(weekData, settings);
        s.mondayDay = w.dates[0].getUTCDate();
        weekStats.push(s);
    }

    const activeDebt = Number(allAdvances[emp.id]?.total) || 0;
    const pay = computePeriodPay({ weekStats, settings, payroll, activeDebt });

    const periodRec = allPeriods[periodDocId(emp.id, monthKey)] || null;
    const advPlannedDate = getPayoutDate(monthKey, payroll.advance.day, payroll.advance.monthOffset);
    const remPlannedDate = getPayoutDate(monthKey, payroll.remainder.day, payroll.remainder.monthOffset);

    // ★ Статус выплаченной части берём из сохранённого периода, а
    // неоплаченную часть пересчитываем по актуальным данным.
    const storedAdvanceAmount = Number(periodRec?.advance?.amount) || 0;
    const storedRemainderAmount = Number(periodRec?.remainder?.amount) || 0;
    const advancePaid = Number(periodRec?.advance?.paidAmount) || 0;
    const remainderPaid = Number(periodRec?.remainder?.paidAmount) || 0;
    if (remainderPaid > 0 || (Number(pay.accrued) || 0) <= 0) {
        pay.accrued = Number(periodRec.accrued) || pay.accrued;
        pay.netAccrued = Number(periodRec.netAccrued) || pay.netAccrued;
        pay.days = Number(periodRec.days) || pay.days;
        pay.hours = Number(periodRec.hours) || pay.hours;
        pay.ot = Number(periodRec.ot) || pay.ot;
    }

    const advanceAmount = advancePaid > 0
        ? storedAdvanceAmount
        : (pay.advanceAmount > 0 ? pay.advanceAmount : storedAdvanceAmount);

    // ★ Если аванс уже зафиксирован, остаток считаем от него,
    // а не от пересчитанного процента (данные могли измениться).
    const debtDeduction = pay.payroll?.includeDebts ? (Number(pay.debtDeduction) || 0) : 0;
    const computedRemainder = storedAdvanceAmount > 0
        ? Math.max(0, (Number(pay.netAccrued) || 0) - storedAdvanceAmount - debtDeduction)
        : pay.remainderAmount;
    const remainderAmount = remainderPaid > 0
        ? storedRemainderAmount
        : (computedRemainder > 0 ? computedRemainder : storedRemainderAmount);
    const advanceStatus = getPayoutStatus(advanceAmount, periodRec?.advance || null, advPlannedDate);
    const remainderStatus = getPayoutStatus(remainderAmount, periodRec?.remainder || null, remPlannedDate);

    return {
        monthKey, pay, periodRec, advPlannedDate, remPlannedDate,
        advanceAmount, remainderAmount, advanceStatus, remainderStatus,
        settings, payroll, netValue: remainderAmount
    };
}

function renderSalaryMonthly() {
    const wrap = document.getElementById('salaryTableWrap');
    const label = document.getElementById('salaryWeekLabel');
    if (!wrap) return;
    const { monthInfo, weeks, monthKey, monthLabel } = getSalaryMonthMeta(currentSalaryMonth);
    if (label) label.textContent = monthLabel;

    const rows = [];
    let totalAccrued = 0, totalNet = 0;

    for (const emp of allEmployees) {
        const d = getEmployeeMonthPayrollData(emp, currentSalaryMonth);
        totalAccrued += d.pay.accrued;
        totalNet += d.remainderAmount;
        rows.push({ emp, ...d });
    }

    let tableHTML = `<table style="table-layout:fixed;width:100%;">
        <colgroup>
            <col style="width:18%;">
            <col style="width:7%;">
            <col style="width:7%;">
            <col style="width:8%;">
            <col style="width:10%;">
            <col style="width:9%;">
            <col style="width:9%;">
            <col style="width:9%;">
            <col style="width:9%;">
            <col style="width:12%;">
        </colgroup>
        <thead><tr>
            <th>Сотрудник</th>
            <th style="text-align:center;">Дней</th>
            <th style="text-align:center;">Часов</th>
            <th style="text-align:center;">Перераб.</th>
            <th style="text-align:right;">Начислено</th>
            <th style="text-align:right;">Аванс</th>
            <th style="text-align:right;">Остаток</th>
            <th style="text-align:right;">К выплате</th>
            <th style="text-align:center;">Статус</th>
            <th style="text-align:center;">Действия</th>
        </tr></thead><tbody>`;

    for (const row of rows) {
        const { emp, pay, periodRec, advPlannedDate, remPlannedDate, advanceAmount, remainderAmount, advanceStatus, remainderStatus, netValue } = row;
        const monthKey = row.monthKey;

        if (!pay || (Number(pay.accrued) || 0) <= 0 && !(periodRec && (periodRec.advance || periodRec.remainder))) {
            tableHTML += `<tr>
                <td class="col-employee" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(emp.name) || 'Без имени'}</td>
                <td colspan="9" style="text-align:center;color:var(--mut);font-size:.8rem;">Нет данных</td>
            </tr>`;
            continue;
        }

        const isPaidRem = remainderStatus === 'paid';
        const statusText = isPaidRem
            ? '✅ Оплачено'
            : (remainderStatus === 'none' ? '—' : PAYOUT_STATUS_LABELS[remainderStatus] || '—');

        const money = (n) => `${Math.round(n || 0).toLocaleString()} ${COMPANY_CURRENCY}`;
        const statusColor = isPaidRem ? 'var(--teal)' : (remainderStatus === 'overdue' ? 'var(--red)' : 'var(--amber)');

        tableHTML += `<tr>
            <td class="col-employee" title="${esc(emp.name)}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(emp.name)}</td>
            <td style="text-align:center;">${Math.round(pay.days || 0)}</td>
            <td style="text-align:center;">${Number(pay.hours || 0).toFixed(1)}</td>
            <td style="text-align:center;">${(pay.ot || 0) > 0 ? (pay.ot).toFixed(1) + 'ч' : '—'}</td>
            <td style="text-align:right;font-weight:700;white-space:nowrap;">${money(pay.accrued)}</td>
            <td style="text-align:right;white-space:nowrap;">${money(advanceAmount)}<div style="font-size:.65rem;color:var(--mut);">${PAYOUT_STATUS_LABELS[advanceStatus] || ''}</div></td>
            <td style="text-align:right;white-space:nowrap;">${money(remainderAmount)}<div style="font-size:.65rem;color:var(--mut);">${PAYOUT_STATUS_LABELS[remainderStatus] || ''}</div></td>
            <td style="text-align:right;font-weight:700;color:var(--teal);white-space:nowrap;">${money(netValue)}</td>
            <td style="text-align:center;color:${statusColor};font-weight:600;">${statusText}</td>
            <td style="text-align:center;white-space:nowrap;">
                ${advanceStatus !== 'paid'
                    ? `<button class="btn-sm teal" style="margin:2px;" onclick="window.openPayoutModal('${emp.id}', 'advance')" title="Выплатить аванс">💸 Аванс</button>`
                    : ''}
                ${remainderStatus !== 'paid'
                    ? `<button class="btn-sm teal" style="margin:2px;" onclick="window.openPayoutModal('${emp.id}', 'remainder')" title="Выплатить остаток">💸 Остаток</button>`
                    : ''}
                <button class="btn-sm amber" style="margin:2px;" onclick="window.viewWeekDetails('${emp.id}','${weeks[0] ? weeks[0].weekKey : monthKey}')" title="Детали">👁️</button>
                <button class="btn-sm ghost" style="margin:2px;" onclick="window.showEmployeeSettings('${emp.id}')" title="Настройки">⚙️</button>
            </td>
        </tr>`;
    }

    tableHTML += `</tbody></table>`;

    wrap.innerHTML = tableHTML;
}

function renderSalary() {
    const wrap = document.getElementById('salaryTableWrap');
    const label = document.getElementById('salaryWeekLabel');
    if (!wrap) return;

    // ★ Месячный режим — таблица начисления за расчётный месяц
    if (isMonthlyPayroll()) {
        renderSalaryMonthly();
        return;
    }

    const { start, end, weekKey, dates } = getWeekRange(currentSalaryWeek);
    if (label) label.textContent = `${formatDateShort(start)} – ${formatDateShort(end)} (${weekKey})`;

    const rows = [];
    let totalPay = 0, totalCount = 0, totalNet = 0, totalDeduction = 0;

    for (const emp of allEmployees) {
        const requestKey = emp.id + '_' + weekKey;
        const requestData = allRequests[requestKey] || null; 
        const hasRequest = requestData !== null;

        const weekData = getWeekDataForEmployee(emp.id, weekKey, dates);

        if (!weekData.anyData && !hasRequest) {
            rows.push({ emp, weekData, hasRequest: false, requestData: null, noData: true });
            continue;
        }

        if (!weekData.anyData && hasRequest) {
            const settings0 = getEmployeeSettings(emp.id);
            const ded0 = hasDeduction(emp.id, settings0);
            const activeAdv0 = Number(allAdvances[emp.id]?.total) || 0;
            const gross0 = Number(requestData.total) || 0; // ★ сумма ДО вычетов

            const taxRate0 = settings0.deductRate !== undefined ? Number(settings0.deductRate) : DEDUCTION_RATE;
            const afterTax0 = ded0 ? gross0 * (1 - taxRate0) : gross0;

            // Если чекбокс выключен — не вычитаем аванс из отображаемой суммы
            const net0 = useAdvanceInAdminCalc
                ? (requestData.netPay !== undefined
                    ? Number(requestData.netPay)
                    : Math.max(0, afterTax0 - activeAdv0))
                : Math.max(0, afterTax0);

            rows.push({
                emp, weekData, hasRequest: true, requestData,
                noData: false,
                stats: {
                    days: requestData.days || 0,
                    totalHours: requestData.totalHours || 0,
                    ot: 0,
                    total: gross0
                },
                hasDed: ded0,
                netValue: net0,
                activeAdv: activeAdv0,
                sourceLabel: ''
            });
            totalCount++;
            totalPay += gross0;
            if (ded0) totalDeduction += gross0 - afterTax0;
            totalNet += net0;
            continue;
        }

        const settings = getEmployeeSettings(emp.id);
        const stats = calculateWeekPay(weekData, settings);
        const hasDed = hasDeduction(emp.id, settings);
        const activeAdv = Number(allAdvances[emp.id]?.total) || 0;

        const taxRate = settings.deductRate !== undefined ? Number(settings.deductRate) : DEDUCTION_RATE;
        const afterTax = hasDed ? stats.total * (1 - taxRate) : stats.total;
        const netValue = Math.max(0, afterTax - (useAdvanceInAdminCalc ? activeAdv : 0));

        totalPay += stats.total;
        totalNet += netValue;
        if (hasDed) totalDeduction += stats.total - afterTax;
        totalCount++;

        const hasAdmin = weekData.daySource.includes('admin');
        const hasAtt = weekData.daySource.includes('attendance');
        let sourceLabel = '';
        if (hasAdmin && hasAtt) sourceLabel = ' 🔒📌';
        else if (hasAdmin) sourceLabel = ' 🔒';
        else if (hasAtt) sourceLabel = ' 📌';

        rows.push({
            emp, weekData, hasRequest, requestData,
            noData: false,
            stats, sourceLabel,
            hasDed,
            netValue
        });
    }

    // ===== Desktop: таблица =====
    let tableHTML = `<table style="table-layout:fixed;width:100%;">
        <colgroup>
            <col style="width:24%;">
            <col style="width:7%;">
            <col style="width:8%;">
            <col style="width:9%;">
            <col style="width:15%;">
            <col style="width:13%;">
            <col style="width:12%;">
            <col style="width:12%;">
        </colgroup>
        <thead><tr>
            <th>Сотрудник</th>
            <th style="text-align:center;">Дней</th>
            <th style="text-align:center;">Часов</th>
            <th style="text-align:center;">Перераб.</th>
            <th style="text-align:right;">Зарплата</th>
            <th style="text-align:right;">К выплате</th>
            <th style="text-align:center;">Статус</th>
            <th style="text-align:center;">Действия</th>
        </tr></thead><tbody>`;

    for (const row of rows) {
        const { emp, hasRequest, requestData, noData, stats, sourceLabel, hasDed, netValue } = row;

        if (noData) {
            tableHTML += `<tr>
                <td class="col-employee" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(emp.name) || 'Без имени'}</td>
                <td colspan="7" style="text-align:center;color:var(--mut);font-size:.8rem;">Нет данных</td>
            </tr>`;
            continue;
        }

        const isPaid = hasRequest && requestData.status === 'paid';
        const rowStyle = hasRequest 
            ? (isPaid ? 'background:rgba(255,255,255,.02);' : 'background:rgba(62,207,168,.08); border-left:4px solid var(--teal);')
            : '';
        
        const payStyle = isPaid 
            ? 'text-decoration:line-through; opacity:0.5;' 
            : 'color:var(--amber);';

        const netCell = hasDed
            ? `<span style="font-weight:700;color:var(--teal);white-space:nowrap; ${isPaid ? 'text-decoration:line-through; opacity:.5;' : ''}">${Math.round(netValue).toLocaleString()} ${COMPANY_CURRENCY}</span>`
            : `<span style="color:var(--mut);">—</span>`;

        let statusBadge = '<span style="color:var(--mut); font-size:.8rem;">—</span>';
        if (hasRequest) {
            if (isPaid) {
                statusBadge = `<span style="background:rgba(62,207,168,.15); color:var(--teal); padding:4px 10px; border-radius:99px; font-size:.75rem; font-weight:bold;">✅ Оплачено</span>`;
            } else {
                statusBadge = `<span style="background:rgba(255,181,46,.15); color:var(--amber2); padding:4px 10px; border-radius:99px; font-size:.75rem; font-weight:bold;">⏳ Ожидает</span>`;
            }
        }

        let actionButtons = '';
        if (hasRequest && !isPaid) {
            actionButtons = `
                <button class="btn-sm teal" onclick="window.showRequestDetails('${requestData.id}')" 
                        title="Показать запрос" 
                        style="padding:6px 12px; font-weight:bold; animation: requestPulse 1.5s infinite;">
                    💰 ЗАПРОС!
                </button>
            `;
        } else {
            actionButtons = `
                <button class="btn-sm ghost" onclick="window.showEmployeeSettings('${emp.id}')" title="Настройки">⚙️</button>
                <button class="btn-sm amber" onclick="window.viewWeekDetails('${emp.id}','${weekKey}')" title="Детали">👁️</button>
            `;
        }
        
        tableHTML += `<tr style="${rowStyle}">
            <td class="col-employee" title="${esc(emp.name)}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${hasRequest ? '💰 ' : ''}${esc(emp.name)}${sourceLabel}</td>
            <td style="text-align:center;">${stats.days}</td>
            <td style="text-align:center;">${stats.totalHours.toFixed(1)}</td>
            <td style="text-align:center;">${stats.ot > 0 ? stats.ot.toFixed(1) + 'ч' : '—'}</td>
            <td style="text-align:right;font-weight:700;font-size:1.05rem;white-space:nowrap; ${payStyle}">${stats.total.toLocaleString()} ${COMPANY_CURRENCY}</td>
            <td style="text-align:right;">${netCell}</td>
            <td style="text-align:center;">${statusBadge}</td>
            <td style="text-align:center;white-space:nowrap;">
                ${actionButtons}
            </td>
        </tr>`;
    }

    tableHTML += `<tr style="border-top:2px solid var(--amber);">
        <td><b style="color:var(--amber);">📊 ИТОГО</b></td>
        <td colspan="3" style="text-align:center;font-size:.8rem;color:var(--mut);">${totalCount} сотрудников</td>
        <td style="text-align:right;font-weight:700;color:var(--amber);font-size:1.1rem;white-space:nowrap;">${totalPay.toLocaleString()} ${COMPANY_CURRENCY}</td>
        <td style="text-align:right;font-weight:700;color:var(--teal);font-size:1.1rem;white-space:nowrap;">${Math.round(totalNet).toLocaleString()} ${COMPANY_CURRENCY}</td>
        <td colspan="2" style="text-align:right;font-size:.7rem;color:var(--mut);">вычет: −${Math.round(totalDeduction).toLocaleString()} ${COMPANY_CURRENCY}</td>
    </tr></tbody></table>`;

    // ===== Mobile: карточки =====
    let cardsHTML = '';
    for (const row of rows) {
        const { emp, hasRequest, requestData, noData, stats, sourceLabel, hasDed, netValue } = row;

        if (noData) {
            cardsHTML += `
                <div class="salary-card">
                    <div class="card-header">
                        <div class="card-name">${esc(emp.name) || 'Без имени'}</div>
                    </div>
                    <div class="card-no-data">Нет данных</div>
                    <div class="card-actions">
                        <button class="btn-settings" onclick="window.showEmployeeSettings('${emp.id}')">⚙️ Настройки</button>
                        <button class="btn-details" onclick="window.viewWeekDetails('${emp.id}','${weekKey}')">👁️ Детали</button>
                    </div>
                </div>
            `;
            continue;
        }

        const isPaid = hasRequest && requestData.status === 'paid';
        const cardClass = hasRequest 
            ? (isPaid ? 'salary-card' : 'salary-card has-request') 
            : 'salary-card';
        
        const payStyle = isPaid 
            ? 'text-decoration:line-through; opacity:0.5;' 
            : '';

        let statusBadge = '';
        if (hasRequest) {
            if (isPaid) {
                statusBadge = `<span style="background:rgba(62,207,168,.15); color:var(--teal); padding:3px 10px; border-radius:99px; font-size:.7rem; font-weight:bold;">✅ Оплачено</span>`;
            } else {
                statusBadge = `<span style="background:rgba(255,181,46,.15); color:var(--amber2); padding:3px 10px; border-radius:99px; font-size:.7rem; font-weight:bold;">⏳ Ожидает</span>`;
            }
        }

        const actions = (hasRequest && !isPaid)
            ? `<button class="btn-request-pulse" onclick="window.showRequestDetails('${requestData.id}')">
                   💰 ЗАПРОС!
               </button>`
            : `<button class="btn-settings" onclick="window.showEmployeeSettings('${emp.id}')">⚙️ Настройки</button>
               <button class="btn-details" onclick="window.viewWeekDetails('${emp.id}','${weekKey}')">👁️ Детали</button>`;

        const netLine = hasDed
            ? `<div style="margin-top:6px;font-size:.8rem;color:var(--teal);font-weight:600; ${isPaid ? 'opacity:.5;text-decoration:line-through;' : ''}">
                   💰 К выплате: ${Math.round(netValue).toLocaleString()} ${COMPANY_CURRENCY}
               </div>`
            : '';

        cardsHTML += `
            <div class="${cardClass}">
                <div class="card-header">
                    <div class="card-name">${esc(emp.name)}${sourceLabel}</div>
                    <div class="card-pay" style="${payStyle}">${stats.total.toLocaleString()} ${COMPANY_CURRENCY}</div>
                </div>
                ${netLine}
                ${statusBadge ? `<div style="margin-bottom:4px;">${statusBadge}</div>` : ''}
                <div class="card-stats">
                    <div class="stat-item">
                        <div class="stat-label">Дней</div>
                        <div class="stat-value">${stats.days}</div>
                    </div>
                    <div class="stat-item">
                        <div class="stat-label">Часов</div>
                        <div class="stat-value">${stats.totalHours.toFixed(1)}</div>
                    </div>
                    <div class="stat-item">
                        <div class="stat-label">Перераб.</div>
                        <div class="stat-value ${stats.ot > 0 ? 'amber' : 'mut'}">
                            ${stats.ot > 0 ? stats.ot.toFixed(1) + 'ч' : '—'}
                        </div>
                    </div>
                </div>
                <div class="card-actions">
                    ${actions}
                </div>
            </div>
        `;
    }

    cardsHTML += `
        <div class="salary-card" style="background:linear-gradient(135deg, rgba(255,181,46,.12), rgba(255,181,46,.02)); border-color:var(--amber);">
            <div class="card-header">
                <div class="card-name" style="color:var(--amber);">📊 ИТОГО</div>
                <div class="card-pay" style="font-size:1.2rem;">${totalPay.toLocaleString()} ${COMPANY_CURRENCY}</div>
            </div>
            <div style="font-size:.75rem; color:var(--teal); text-align:center; font-weight:600;">
                к выплате: ${Math.round(totalNet).toLocaleString()} ${COMPANY_CURRENCY}
            </div>
            <div style="font-size:.7rem; color:var(--mut); text-align:center; margin-top:4px;">
                ${totalCount} сотрудников · вычет −${Math.round(totalDeduction).toLocaleString()} ${COMPANY_CURRENCY}
            </div>
        </div>
    `;

    wrap.innerHTML = `
        ${tableHTML}
    `;
}

// ============================================
// РЕНДЕР ПОСЕЩАЕМОСТИ
// ============================================
function renderAttendance() {
    const container = document.getElementById('attendanceContent');
    const label = document.getElementById('attWeekLabel');
    if (!container) return;

    const { start, end, weekKey, dates } = getWeekRange(currentAttWeek);
    if (label) label.textContent = `${formatDateShort(start)} – ${formatDateShort(end)} (${weekKey})`;

    const weekDates = dates.map(d => d.toISOString().slice(0, 10));
    const allDayData = [];

    for (const emp of allEmployees) {
        for (const dateStr of weekDates) {
            const key = emp.id + '_' + dateStr;
            const logs = allAttendance[key] || [];
            
            const dateObj = new Date(dateStr + 'T00:00:00Z');
            const dayWeekKey = getWeekKeyUTC(dateObj);
            const weekData = allWeeks[emp.id + '_' + dayWeekKey];
            const dayIndex = dateObj.getUTCDay() === 0 ? 6 : dateObj.getUTCDay() - 1;
            
            let plannedHours = 0;
            let isWorkDay = false;
            const adminEdited = weekData?.adminEditedDays?.[dayIndex] === true;
            
            if (adminEdited) {
                plannedHours = weekData?.hours?.[dayIndex] || 0;
                isWorkDay = weekData?.workDays?.[dayIndex] || false;
            }
            
            const dayInfo = logs.length > 0 ? calculateDayHoursFromLogs(logs, { lunchMinutes: COMPANY_TIME.lunchMinutes || 0 }) : null;
            
            allDayData.push({
                employeeId: emp.id,
                employeeName: emp.name || 'Без имени',
                date: dateStr,
                logs, hasLogs: logs.length > 0,
                dayInfo, plannedHours, isWorkDay,
                weekKey: dayWeekKey, dayIndex, adminEdited
            });
        }
    }

    allDayData.sort((a, b) => {
        if (a.date !== b.date) return a.date.localeCompare(b.date);
        return a.employeeName.localeCompare(b.employeeName);
    });

    if (allDayData.length === 0) {
        container.innerHTML = `<div class="no-data">Нет данных за эту неделю</div>`;
        return;
    }

    const grouped = {};
    for (const data of allDayData) {
        if (!grouped[data.date]) grouped[data.date] = [];
        grouped[data.date].push(data);
    }

    let html = `<div class="attendance-grid">`;
    const sortedDates = Object.keys(grouped).sort();

    for (const date of sortedDates) {
        const dayName = getDayName(date);
        const dayMonth = getDayMonth(date);
        const isTodayDate = isToday(date);
        const items = grouped[date];

        html += `<div class="attendance-day" style="${isTodayDate ? 'border-color: var(--amber);' : ''}">
            <div class="day-header">
                <span>${dayName}, ${dayMonth} ${isTodayDate ? '⭐ Сегодня' : ''}</span>
                <span class="date">${items.length} сотрудников</span>
            </div>`;

        for (const item of items) {
            let logsHtml = '';
            let segmentsHtml = '';
            
            if (item.hasLogs && item.dayInfo) {
                const sorted = [...item.logs].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
                const filtered = [];
                let lastType = null;
                for (const log of sorted) {
                    if (log.type !== lastType) {
                        filtered.push(log);
                        lastType = log.type;
                    }
                }
                if (filtered.length > 0 && filtered[0].type === 'out') filtered.shift();

                for (const log of filtered) {
                    const time = new Date(log.timestamp).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
                    const icon = log.type === 'in' ? '✅' : '🚪';
                    const label = log.type === 'in' ? 'Пришёл' : 'Ушёл';
                    logsHtml += `
                        <span class="time-badge ${log.type}" 
                              onclick="window.editAttendanceTime('${log.id}', '${log.timestamp}')"
                              title="Нажмите чтобы изменить время">
                            ${icon} ${time} (${label})
                            <span class="edit-hint">✏️</span>
                        </span>
                    `;
                }

                if (item.dayInfo.segments && item.dayInfo.segments.length > 0) {
                    segmentsHtml = item.dayInfo.segments.map((seg) => {
                        const startStr = formatTime(seg.start);
                        const endStr = seg.isOpen ? '... (сейчас)' : formatTime(seg.end);
                        const h = Math.floor(seg.minutes / 60);
                        const m = seg.minutes % 60;
                        return `<span class="segment">${startStr} → ${endStr} <span class="segment-time">${h}ч ${m}м</span></span>`;
                    }).join(' ');
                }
            }

            let totalDisplay = '';
            let totalClass = '';
            
            if (item.hasLogs && item.dayInfo) {
                totalDisplay = item.dayInfo.totalHours;
                totalClass = 'has-time';
            } else if (item.adminEdited && item.plannedHours > 0) {
                totalDisplay = `${Math.floor(item.plannedHours)}ч ${Math.round((item.plannedHours % 1) * 60)}м (админ)`;
                totalClass = 'planned';
            } else {
                totalDisplay = '—';
                totalClass = 'empty';
            }

            const totalMinutes = item.hasLogs && item.dayInfo ? item.dayInfo.totalMinutes : 0;

            html += `
                <div class="attendance-row ${item.hasLogs ? 'has-logs' : 'no-logs'}">
                    <span class="emp-name">${esc(item.employeeName)}</span>
                    <div class="time-group">
                        ${item.hasLogs ? logsHtml : '<span style="font-size:.65rem;color:var(--mut);">Нет отметок</span>'}
                    </div>
                    <div class="day-total">
                        <span class="total-badge ${totalClass}">
                            📊 ${totalDisplay}
                            ${item.hasLogs && totalMinutes > 0 ? `<span class="total-decimal">(${item.dayInfo.totalHoursDecimal.toFixed(2)} ч)</span>` : ''}
                        </span>
                    </div>
                    ${item.hasLogs && segmentsHtml ? `<div class="segments-info">${segmentsHtml}</div>` : ''}
                    <div class="actions">
                        <button class="btn-sm amber" onclick="window.editEmployeeDay('${item.employeeId}', '${item.date}', ${item.dayIndex})" title="Редактировать день">✏️</button>
                        ${item.hasLogs ? `<button class="btn-sm red" onclick="window.deleteDayAttendance('${item.employeeId}', '${item.date}')" title="Удалить все отметки за день">🗑️</button>` : ''}
                    </div>
                </div>
            `;
        }

        html += `</div>`;
    }

    html += `</div>`;
    container.innerHTML = html;
}

// ============================================
// ★ РЕНДЕР РАСПИСАНИЯ
// ============================================
function renderSchedule() {
    const wrap = document.getElementById('scheduleTableWrap');
    const label = document.getElementById('schedWeekLabel');
    if (!wrap) return;

    const dates = getWeekDatesUTC(currentScheduleWeek);
    const weekKey = getWeekKeyUTC(dates[0]);
    if (label) {
        label.textContent = `${formatDateDisplay(dates[0])} – ${formatDateDisplay(dates[6])} (${weekKey})`;
    }

    const today = new Date();
    const todayWeekKey = getWeekKeyUTC(today);
    const todayStr = today.toISOString().slice(0, 10);

    let todayWorkCount = 0;
    let todayTotal = allEmployees.length;
    for (const emp of allEmployees) {
        const scheduleKey = emp.id + '_' + todayWeekKey;
        const schedule = allSchedules[scheduleKey];
        const todayDayIndex = (() => {
            const d = new Date(todayStr + 'T00:00:00Z');
            return d.getUTCDay() === 0 ? 6 : d.getUTCDay() - 1;
        })();
        if (schedule && schedule.days && schedule.days[todayDayIndex] === 'work') {
            todayWorkCount++;
        }
    }
    const summaryEl = document.getElementById('schedSummaryText');
    if (summaryEl) {
        if (currentScheduleWeek === 0) {
            summaryEl.textContent = `Сегодня: ${todayWorkCount} из ${todayTotal}`;
        } else {
            summaryEl.textContent = `Неделя ${weekKey}`;
        }
    }

    let html = `<table class="schedule-table">
        <thead>
            <tr>
                <th>Сотрудник</th>
                ${['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map((d, i) => {
                    const isWeekend = i >= 5;
                    const isTodayCol = isToday(getUTCDateStr(dates[i]));
                    return `<th class="${isWeekend ? 'weekend' : ''} ${isTodayCol ? 'today' : ''}">${d}</th>`;
                }).join('')}
            </tr>
        </thead>
        <tbody>`;

    for (const emp of allEmployees) {
        html += `<tr>`;
        html += `<td title="${esc(emp.name) || 'Без имени'}" onclick="window.openAsEmployee('${emp.id}')">👤 ${esc(emp.name) || 'Без имени'}</td>`;

        for (let i = 0; i < 7; i++) {
            const dateObj = dates[i];
            const dateStr = getUTCDateStr(dateObj);
            const dayIndex = i;
            const isPast = isPastDate(dateStr);
            const isTodayDay = dateStr === todayStr;

            let status = 'empty';
            let editable = false;

            if (isPast) {
                const attKey = emp.id + '_' + dateStr;
                const attLogs = allAttendance[attKey] || [];
                const hasAtt = attLogs.length > 0;
                status = hasAtt ? 'past-work' : 'past-off';
                editable = false;
            } else {
                const scheduleKey = emp.id + '_' + weekKey;
                const schedule = allSchedules[scheduleKey];
                if (schedule && schedule.days && schedule.days[dayIndex]) {
                    status = schedule.days[dayIndex];
                }
                editable = true;
            }

            let symbol = '⚪';
            if (status === 'work' || status === 'past-work') symbol = '🟢';
            else if (status === 'off' || status === 'past-off') symbol = '🔴';

            const cls = `${status} ${editable ? 'editable' : 'locked'}`;
            const onclick = editable
                ? `onclick="window.openAdminDayPicker(event, this)"`
                : '';

            html += `<td>
                <div class="schedule-day ${cls}" 
                     data-employee="${emp.id}" 
                     data-date="${dateStr}"
                     data-day="${dayIndex}"
                     data-week="${weekKey}"
                     data-editable="${editable}"
                     ${onclick}>
                    ${symbol}
                </div>
            </td>`;
        }

        html += `</tr>`;
    }

    html += `</tbody></table>`;
    wrap.innerHTML = html;
}

// ============================================
// ★ СОХРАНЕНИЕ СТАТУСА ДНЯ (для админа)
// ============================================
async function saveDayStatusAdmin(employeeId, weekKey, dayIndex, status) {
    try {
        await assertEmployeeInCompany(employeeId);
        const docId = `${employeeId}_${weekKey}`;
        const docRef = doc(db, 'employeeSchedule', docId);

        const existing = await getDoc(docRef);
        let days = existing.exists() ? (existing.data().days || {}) : {};

        if (status === 'empty') {
            days[dayIndex] = null;
        } else {
            days[dayIndex] = status;
        }

        await setDoc(docRef, {
            employeeId,
            employeeName: allEmployees.find(e => e.id === employeeId)?.name || '',
            companyId: currentCompanyId,
            weekKey,
            days,
            updatedAt: new Date().toISOString()
        }, { merge: true });

        console.log(`✅ Расписание сохранено: ${employeeId} ${weekKey} день ${dayIndex} = ${status}`);
    } catch (e) {
        console.error('Ошибка сохранения расписания:', e);
        showNotification('❌ Не удалось сохранить. Попробуйте снова.', true);
    }
}

// ============================================
// ★ МИНИ-МЕНЮ ВЫБОРА ДНЯ
// ============================================
let currentPicker = null;

window.openAdminDayPicker = function(event, el) {
    event.stopPropagation();

    if (currentPicker) {
        currentPicker.remove();
        currentPicker = null;
    }

    const employeeId = el.dataset.employee;
    const dayIndex = parseInt(el.dataset.day);
    const weekKey = el.dataset.week;

    const picker = document.createElement('div');
    picker.className = 'day-picker';
    picker.innerHTML = `
        <button class="work" data-status="work">🟢 Рабочий</button>
        <button class="off" data-status="off">🔴 Выходной</button>
        <button data-status="empty">⚪ Сбросить</button>
    `;
    document.body.appendChild(picker);

    const rect = el.getBoundingClientRect();
    const pickerRect = picker.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - pickerRect.width / 2;
    let top = rect.bottom + 8;

    if (left < 8) left = 8;
    if (left + pickerRect.width > window.innerWidth - 8) {
        left = window.innerWidth - pickerRect.width - 8;
    }
    if (top + pickerRect.height > window.innerHeight - 8) {
        top = rect.top - pickerRect.height - 8;
    }

    picker.style.left = left + 'px';
    picker.style.top = top + 'px';

    currentPicker = picker;

    picker.querySelectorAll('button').forEach(btn => {
        btn.addEventListener('click', async () => {
            const newStatus = btn.dataset.status;
            await saveDayStatusAdmin(employeeId, weekKey, dayIndex, newStatus);
            picker.remove();
            currentPicker = null;
            renderSchedule();
        });
    });

    setTimeout(() => {
        document.addEventListener('click', function closePicker(e) {
            if (currentPicker && !currentPicker.contains(e.target)) {
                currentPicker.remove();
                currentPicker = null;
                document.removeEventListener('click', closePicker);
            }
        });
    }, 0);
};

// ============================================
// ★ ОТКРЫТЬ КАК СОТРУДНИК
// ============================================
window.openAsEmployee = function(employeeId) {
    if (!employeeId) return;
    // ★ Deep-link с companyId — чтобы просмотр шёл только внутри своей тенанты
    const companyId = (allEmployees.find(e => e.id === employeeId)?.companyId) || currentCompanyId;
    const url = `employee-view.html?id=${encodeURIComponent(employeeId)}${companyId ? '&company=' + encodeURIComponent(companyId) : ''}`;
    window.open(url, '_blank', 'noopener,noreferrer');
};

// ============================================
// НАВИГАЦИЯ
// ============================================
document.getElementById('salaryWeekPrev')?.addEventListener('click', () => {
    if (isMonthlyPayroll()) { currentSalaryMonth--; renderSalary(); }
    else { currentSalaryWeek--; renderSalary(); }
});
document.getElementById('salaryWeekNext')?.addEventListener('click', () => {
    if (isMonthlyPayroll()) { currentSalaryMonth++; renderSalary(); }
    else { currentSalaryWeek++; renderSalary(); }
});
document.getElementById('refreshSalaryBtn')?.addEventListener('click', renderSalary);
document.getElementById('payrollSettingsBtn')?.addEventListener('click', window.showPayrollSettings);

document.getElementById('attWeekPrev')?.addEventListener('click', () => { currentAttWeek--; renderAttendance(); });
document.getElementById('attWeekNext')?.addEventListener('click', () => { currentAttWeek++; renderAttendance(); });
document.getElementById('attWeekToday')?.addEventListener('click', () => { currentAttWeek = 0; renderAttendance(); });
document.getElementById('refreshAttBtn')?.addEventListener('click', renderAttendance);

document.getElementById('schedWeekPrev')?.addEventListener('click', () => { currentScheduleWeek--; renderSchedule(); });
document.getElementById('schedWeekNext')?.addEventListener('click', () => { currentScheduleWeek++; renderSchedule(); });
document.getElementById('schedWeekToday')?.addEventListener('click', () => { currentScheduleWeek = 0; renderSchedule(); });

// ============================================
// НАСТРОЙКИ СОТРУДНИКА (модалка)
// — с СКРЫТЫМ управлением вычетом (details, свёрнуто)
// ============================================
window.showEmployeeSettings = function(employeeId) {
    const emp = allEmployees.find(e => e.id === employeeId);
    if (!emp) return;
    const settings = getEmployeeSettings(employeeId);
    const isDeductionListed = true; // Теперь блок вычета показывается для всех
    const deductionActive = hasDeduction(employeeId, settings);

    const modal = document.getElementById('modalOverlay');
    const body = document.getElementById('modalBody');
    const title = document.getElementById('modalTitle');
    const sub = document.getElementById('modalSub');
    const actions = document.getElementById('modalActions');
    if (!modal || !body) return;

    title.textContent = `⚙️ Настройки ${emp.name}`;
    sub.textContent = 'Ставки и параметры расчёта';

    // Скрытый блок управления вычетом — только для сотрудников из списка,
    // и только чтобы «убрать вычет» (без афиширования процента)
    const deductionBlock = isDeductionListed
        ? `
        <details style="margin-top:12px; border-top:1px solid var(--line); padding-top:12px;">
            <summary style="cursor:pointer; font-size:.75rem; color:var(--mut); font-weight:600; text-transform:uppercase; letter-spacing:.05em; user-select:none;">
                Дополнительно
            </summary>
            <div style="margin-top:10px; padding:10px 12px; background:rgba(62,207,168,.06); border:1px dashed var(--line); border-radius:8px;">
                <div style="font-size:.72rem; color:var(--mut); margin-bottom:8px;">
                    Управление удержанием для этого сотрудника.
                </div>
                <label style="display:flex; align-items:center; gap:10px; cursor:pointer; font-size:.85rem;">
                    <input type="checkbox" id="set_deductionDisabled" ${settings.deductionDisabled ? 'checked' : ''}
                           style="width:auto; cursor:pointer; transform:scale(1.3);">
                    <span>Убрать вычет (выплачивать полную сумму)</span>
                </label>
                <div style="font-size:.65rem; color:var(--mut); margin-top:6px;">
                    Если отмечено — удержание к этому сотруднику не применяется,
                    пока галочка стоит. Влияет и на сотрудника, и на дашборд.
                </div>
            </div>
        </details>
        `
        : '';

    // ★ Персональные переопределения выплат (только помесячный режим).
    const empPayrollOverride = allSettings[employeeId]?.payroll || null;
    const effPayroll = getEmployeePayroll(employeeId);
    const effAdv = effPayroll.advance || {};
    const effRem = effPayroll.remainder || {};
    const payrollBlock = isMonthlyPayroll()
        ? `
        <div style="border-top:1px solid var(--line); margin-top:12px; padding-top:12px;">
            <div style="font-size:.75rem; color:var(--mut); font-weight:600; margin-bottom:8px; text-transform:uppercase; letter-spacing:.05em;">
                💵 Выплаты (персонально)
            </div>
            <label style="display:flex; align-items:center; gap:10px; cursor:pointer; font-size:.85rem; margin-bottom:8px;">
                <input type="checkbox" id="set_payrollOverride" ${empPayrollOverride ? 'checked' : ''}
                       style="width:auto; cursor:pointer; transform:scale(1.3);">
                <span>Переопределить настройки компании</span>
            </label>
            <div style="font-size:.65rem; color:var(--mut); margin-bottom:10px;">
                Если выключено — используются общие настройки компании.
            </div>
            <div class="field" style="display:flex; align-items:center; gap:10px; margin-bottom:8px;">
                <input type="checkbox" id="set_emp_advEnabled" ${effAdv.enabled !== false ? 'checked' : ''} style="width:auto; cursor:pointer; transform:scale(1.2);">
                <label for="set_emp_advEnabled" style="cursor:pointer; margin:0; font-size:.85rem;">Включить аванс</label>
            </div>
            <div class="field"><label>База аванса</label>
                <select id="set_emp_advBasis">
                    <option value="percent" ${effAdv.basis === 'percent' ? 'selected' : ''}>Процент от начисленного</option>
                    <option value="fixed" ${effAdv.basis === 'fixed' ? 'selected' : ''}>Фиксированная сумма</option>
                    <option value="halfMonth" ${effAdv.basis === 'halfMonth' ? 'selected' : ''}>По факту первой половины</option>
                    <option value="none" ${effAdv.basis === 'none' ? 'selected' : ''}>Без аванса</option>
                </select>
            </div>
            <div class="field"><label>Процент аванса (%)</label><input type="number" id="set_emp_advPercent" value="${effAdv.percent ?? 40}" step="0.5" min="0" max="100"></div>
            <div class="field"><label>Фиксированный аванс, ${COMPANY_CURRENCY}</label><input type="number" id="set_emp_advFixed" value="${effAdv.fixedAmount ?? 0}" step="10" min="0"></div>
            <div class="field"><label>Дата аванса (день месяца)</label><input type="number" id="set_emp_advDay" value="${effAdv.day ?? 25}" step="1" min="1" max="28"></div>
            <div class="field"><label>Смещение аванса</label>
                <select id="set_emp_advOffset">
                    <option value="0" ${Number(effAdv.monthOffset ?? 0) === 0 ? 'selected' : ''}>Текущий месяц</option>
                    <option value="1" ${Number(effAdv.monthOffset) === 1 ? 'selected' : ''}>Следующий месяц</option>
                    <option value="-1" ${Number(effAdv.monthOffset) === -1 ? 'selected' : ''}>Прошлый месяц</option>
                </select>
            </div>
            <div class="field"><label>Дата остатка (день месяца)</label><input type="number" id="set_emp_remDay" value="${effRem.day ?? 10}" step="1" min="1" max="28"></div>
            <div class="field"><label>Смещение остатка</label>
                <select id="set_emp_remOffset">
                    <option value="0" ${Number(effRem.monthOffset ?? 1) === 0 ? 'selected' : ''}>Текущий месяц</option>
                    <option value="1" ${Number(effRem.monthOffset ?? 1) === 1 ? 'selected' : ''}>Следующий месяц</option>
                    <option value="-1" ${Number(effRem.monthOffset) === -1 ? 'selected' : ''}>Прошлый месяц</option>
                </select>
            </div>
            <div class="field" style="display:flex; align-items:center; gap:10px;">
                <input type="checkbox" id="set_emp_includeDebts" ${effPayroll.includeDebts !== false ? 'checked' : ''} style="width:auto; cursor:pointer; transform:scale(1.2);">
                <label for="set_emp_includeDebts" style="cursor:pointer; margin:0; font-size:.85rem;">Учитывать долги при выплате</label>
            </div>
        </div>
        `
        : '';

    body.innerHTML = `
        <div class="field"><label>Базовая ставка (день 1–5), ${COMPANY_CURRENCY}</label><input type="number" id="set_rDay" value="${settings.rDay}" step="100" min="0"></div>
        <div class="field"><label>Повышенная ставка (день 6–7), ${COMPANY_CURRENCY}</label><input type="number" id="set_rExtra" value="${settings.rExtra}" step="100" min="0"></div>
        <div class="field"><label>Переработка (до лимита), ${COMPANY_CURRENCY}/ч</label><input type="number" id="set_rOt1" value="${settings.rOt1}" step="50" min="0"></div>
        <div class="field"><label>Переработка (сверх лимита), ${COMPANY_CURRENCY}/ч</label><input type="number" id="set_rOt2" value="${settings.rOt2}" step="50" min="0"></div>
        <div class="field"><label>Лимит дешёвой переработки, ч</label><input type="number" id="set_otLimit" value="${settings.otLimit}" step="0.5" min="0" max="24"></div>
        
        <div style="border-top:1px solid var(--line); margin-top:12px; padding-top:12px;">
            <div style="font-size:.75rem; color:var(--mut); font-weight:600; margin-bottom:8px; text-transform:uppercase; letter-spacing:.05em;">
                🌟 Надбавка за работу в воскресенье
            </div>
            <div class="field" style="display:flex; align-items:center; gap:10px; margin-bottom:10px;">
                <input type="checkbox" id="set_sundayBonusEnabled" ${settings.sundayBonusEnabled ? 'checked' : ''} 
                       style="width:auto; cursor:pointer; transform:scale(1.3);">
                <label for="set_sundayBonusEnabled" style="cursor:pointer; font-size:.9rem; color:var(--txt); margin:0;">
                    Включить надбавку за воскресенье
                </label>
            </div>
            <div class="field">
                <label>Сумма надбавки, ${COMPANY_CURRENCY}</label>
                <input type="number" id="set_sundayBonusAmount" value="${settings.sundayBonusAmount}" step="100" min="0">
            </div>
            <div style="font-size:.7rem; color:var(--mut); margin-top:4px;">
                💡 Если сотрудник работает в воскресенье — к его ЗП прибавится эта сумма
            </div>
        </div>
        
        <div class="field" style="margin-top:12px; border-top:1px solid var(--line); padding-top:12px;">
            <label>PIN-код сотрудника</label>
            <input type="text" id="set_pin" value="${emp.pin || ''}" maxlength="6" inputmode="numeric">
        </div>

        ${payrollBlock}

        ${deductionBlock}
    `;
    actions.innerHTML = `
        <button class="btn btn-amber" id="modalSaveBtn">💾 Сохранить</button>
        <button class="btn btn-ghost" id="modalCancelBtn">Отмена</button>
    `;
    modal.classList.add('active');

    document.getElementById('modalSaveBtn').addEventListener('click', async () => {
        const data = {
            rDay: parseFloat(document.getElementById('set_rDay')?.value) || 3000,
            rExtra: parseFloat(document.getElementById('set_rExtra')?.value) || 3500,
            rOt1: parseFloat(document.getElementById('set_rOt1')?.value) || 400,
            rOt2: parseFloat(document.getElementById('set_rOt2')?.value) || 800,
            otLimit: parseFloat(document.getElementById('set_otLimit')?.value) || 5,
            sundayBonusEnabled: document.getElementById('set_sundayBonusEnabled')?.checked || false,
            sundayBonusAmount: parseFloat(document.getElementById('set_sundayBonusAmount')?.value) || 1000,
            pin: document.getElementById('set_pin')?.value.trim() || '',
            deductionDisabled: isDeductionListed
                ? (document.getElementById('set_deductionDisabled')?.checked || false)
                : undefined
        };
        try {
            await assertEmployeeInCompany(employeeId);
            const payload = {
                companyId: currentCompanyId,
                rDay: data.rDay, rExtra: data.rExtra, rOt1: data.rOt1, rOt2: data.rOt2,
                otLimit: data.otLimit,
                sundayBonusEnabled: data.sundayBonusEnabled,
                sundayBonusAmount: data.sundayBonusAmount,
                updatedAt: new Date().toISOString()
            };
            if (isDeductionListed && data.deductionDisabled !== undefined) {
                payload.deductionDisabled = data.deductionDisabled;
            }
            if (isMonthlyPayroll()) {
                const overrideOn = document.getElementById('set_payrollOverride')?.checked === true;
                if (overrideOn) {
                    const intOr = (id, fallback) => {
                        const n = parseInt(document.getElementById(id)?.value);
                        return Number.isFinite(n) ? n : fallback;
                    };
                    payload.payroll = {
                        advance: {
                            enabled: document.getElementById('set_emp_advEnabled')?.checked !== false,
                            basis: document.getElementById('set_emp_advBasis')?.value || 'percent',
                            percent: parseFloat(document.getElementById('set_emp_advPercent')?.value) || 0,
                            fixedAmount: parseFloat(document.getElementById('set_emp_advFixed')?.value) || 0,
                            day: intOr('set_emp_advDay', 25),
                            monthOffset: intOr('set_emp_advOffset', 0)
                        },
                        remainder: {
                            day: intOr('set_emp_remDay', 10),
                            monthOffset: intOr('set_emp_remOffset', 1)
                        },
                        includeDebts: document.getElementById('set_emp_includeDebts')?.checked !== false
                    };
                } else {
                    payload.payroll = null;
                }
            }
            await setDoc(doc(db, 'salarySettings', employeeId), payload, { merge: true });
            if (data.pin) await updateDoc(doc(db, 'salaryEmployees', employeeId), { pin: data.pin });
            modal.classList.remove('active');
            showNotification('✅ Настройки сохранены');
        } catch (error) {
            showNotification('❌ Ошибка сохранения настроек', true);
        }
    });
    document.getElementById('modalCancelBtn').addEventListener('click', () => modal.classList.remove('active'));
};

// ============================================
// ★ МОДАЛКА ВЫПЛАТЫ (аванс / остаток)
// ============================================
window.openPayoutModal = async function(employeeId, kind) {
    const emp = allEmployees.find(e => e.id === employeeId);
    if (!emp) return;
    const d = getEmployeeMonthPayrollData(emp, currentSalaryMonth);
    const modal = document.getElementById('modalOverlay');
    const body = document.getElementById('modalBody');
    const actions = document.getElementById('modalActions');
    const title = document.getElementById('modalTitle');
    const sub = document.getElementById('modalSub');
    if (!modal || !body) return;

    const amount = kind === 'advance' ? d.advanceAmount : d.remainderAmount;
    const plannedDate = kind === 'advance' ? d.advPlannedDate : d.remPlannedDate;
    const payoutRec = kind === 'advance' ? (d.periodRec?.advance || null) : (d.periodRec?.remainder || null);
    const status = getPayoutStatus(amount, payoutRec, plannedDate);

    title.textContent = `💸 Выплата — ${emp.name}`;
    sub.textContent = `${d.monthKey} · расчётный месяц`;

    body.innerHTML = `
        <div style="margin-bottom:10px;font-size:.85rem;">
            Начислено: <b>${Math.round(d.pay.accrued).toLocaleString()} ${COMPANY_CURRENCY}</b> · К выплате: <b style="color:var(--teal)">${Math.round(d.netValue).toLocaleString()} ${COMPANY_CURRENCY}</b>
        </div>
        <div class="field"><label>Сумма ${kind === 'advance' ? 'аванса' : 'остатка'} (${COMPANY_CURRENCY})</label><input type="number" id="payout_amount" value="${Math.round(amount)}" step="0.01" min="0"></div>
        <div class="field"><label>Дата выплаты</label><input type="date" id="payout_date" value="${plannedDate ? plannedDate.toISOString().slice(0, 10) : ''}"></div>
        <div class="field"><label>Выплачено (в т.ч. частично) (${COMPANY_CURRENCY})</label><input type="number" id="payout_paid" value="${Math.round(payoutRec?.paidAmount || 0)}" step="0.01" min="0"></div>
        <div style="font-size:.75rem;color:var(--mut);margin-top:8px;">Статус: ${PAYOUT_STATUS_LABELS[status] || ''}</div>
    `;
    actions.innerHTML = `
        <button class="btn btn-amber" id="payoutSaveBtn">💾 Сохранить</button>
        <button class="btn btn-ghost" id="payoutCancelBtn">Отмена</button>
    `;
    modal.classList.add('active');
    document.getElementById('payoutSaveBtn').addEventListener('click', () => window.savePayout(employeeId, kind));
    document.getElementById('payoutCancelBtn').addEventListener('click', () => modal.classList.remove('active'));
};

window.savePayout = async function(employeeId, kind) {
    const emp = allEmployees.find(e => e.id === employeeId);
    if (!emp) return;
    const modal = document.getElementById('modalOverlay');
    const d = getEmployeeMonthPayrollData(emp, currentSalaryMonth);
    const monthInfo = getMonthRange(currentSalaryMonth);
    const monthKey = monthInfo.monthKey;
    const isAdvance = kind === 'advance';
    const computedAmount = isAdvance ? d.advanceAmount : d.remainderAmount;
    const inputAmount = parseFloat(document.getElementById('payout_amount')?.value);
    const amount = Number.isFinite(inputAmount) ? Math.max(0, inputAmount) : computedAmount;
    const plannedDate = isAdvance ? d.advPlannedDate : d.remPlannedDate;
    // ★ id нужен только для списка — в документ его не пишем.
    const { id: _periodId, ...periodRec } = d.periodRec || {};
    const paidAmount = parseFloat(document.getElementById('payout_paid')?.value) || 0;
    const dateVal = document.getElementById('payout_date')?.value || '';
    const finalPlanned = dateVal ? new Date(dateVal + 'T00:00:00Z') : plannedDate;

    // ★ Сохраняем обе части независимо: выплата аванса не должна
    // затирать статус/сумму остатка и наоборот.
    const advanceRecord = {
        ...d.payroll.advance,
        ...(periodRec.advance || {}),
        amount: isAdvance
            ? amount
            : (Number(periodRec.advance?.paidAmount) > 0
                ? Number(periodRec.advance?.amount)
                : d.advanceAmount)
    };
    const remainderRecord = {
        ...d.payroll.remainder,
        ...(periodRec.remainder || {}),
        amount: !isAdvance
            ? amount
            : (Number(periodRec.remainder?.paidAmount) > 0
                ? Number(periodRec.remainder?.amount)
                : d.remainderAmount)
    };
    const target = isAdvance ? advanceRecord : remainderRecord;
    target.amount = amount;
    target.plannedDate = finalPlanned ? finalPlanned.toISOString() : null;
    target.paidAmount = paidAmount;
    target.paidAt = paidAmount > 0 ? new Date().toISOString() : null;
    target.status = getPayoutStatus(amount, target, finalPlanned);

    // Пересчитываем статус второй части по её сохранённой сумме.
    const advancePlanned = advanceRecord.plannedDate ? new Date(advanceRecord.plannedDate) : d.advPlannedDate;
    const remainderPlanned = remainderRecord.plannedDate ? new Date(remainderRecord.plannedDate) : d.remPlannedDate;
    advanceRecord.status = getPayoutStatus(advanceRecord.amount, advanceRecord, advancePlanned);
    remainderRecord.status = getPayoutStatus(remainderRecord.amount, remainderRecord, remainderPlanned);

    const next = {
        ...periodRec,
        companyId: currentCompanyId,
        employeeId: employeeId,
        periodKey: monthKey,
        periodStart: monthInfo.start ? monthInfo.start.toISOString() : null,
        periodEnd: monthInfo.end ? monthInfo.end.toISOString() : null,
        accrued: d.pay.accrued,
        netAccrued: d.pay.netAccrued,
        days: d.pay.days,
        hours: d.pay.hours,
        ot: d.pay.ot,
        advance: advanceRecord,
        remainder: remainderRecord,
        debtRepaid: periodRec.debtRepaid === true,
        updatedAt: new Date().toISOString()
    };

    if (!isAdvance) {
        const remPaid = paidAmount >= (Number(amount) || 0) - 1e-9;
        next.debtRepaid = periodRec.debtRepaid === true || remPaid;
        if (remPaid && periodRec.debtRepaid !== true && d.pay.payroll && d.pay.payroll.includeDebts) {
            // Зафиксировали долг → погасили его из выплаты остатка
            await consumeAdvances(employeeId, d.pay.debtDeduction);
        }
    }

    await setDoc(doc(db, 'salaryPeriods', periodDocId(employeeId, monthKey)), next, { merge: true });
    if (modal) modal.classList.remove('active');
    showNotification(target.status === 'paid' ? '✅ Выплата отмечена' : '💾 Выплата сохранена');
    scheduleRender();
};

// ============================================
// ★ МОДАЛКА НАСТРОЕК РАСЧЁТА И ВЫПЛАТ (компания)
// ============================================
window.showPayrollSettings = function() {
    const modal = document.getElementById('modalOverlay');
    const body = document.getElementById('modalBody');
    const actions = document.getElementById('modalActions');
    const title = document.getElementById('modalTitle');
    const sub = document.getElementById('modalSub');
    if (!modal || !body) return;

    const p = getCompanyPayroll();
    const adv = p.advance || {};
    const rem = p.remainder || {};

    title.textContent = '⚙️ Настройки расчёта и выплат ЗП';
    sub.textContent = 'Режим расчёта, аванс и даты выплат';

    body.innerHTML = `
        <div class="field" style="margin-bottom:10px;">
            <label>Режим расчёта ЗП</label>
            <select id="pay_rMode">
                <option value="weekly">По неделям</option>
                <option value="monthly">По месяцам</option>
            </select>
        </div>
        <div class="field" style="margin-bottom:10px;">
            <label>Период расчёта</label>
            <div style="padding:10px 12px;border:1px solid var(--line);border-radius:8px;color:var(--mut);font-size:.85rem;">
                Календарный месяц (1 — последнее число)
            </div>
        </div>
        <div class="field" style="margin-bottom:10px;">
            <label>Включить аванс</label>
            <input type="checkbox" id="pay_advanceEnabled" ${adv.enabled ? 'checked' : ''}>
        </div>
        <div class="field" style="margin-bottom:10px;">
            <label>База аванса</label>
            <select id="pay_advanceBasis">
                <option value="percent" ${adv.basis === 'percent' ? 'selected' : ''}>Процент от начисленного</option>
                <option value="fixed" ${adv.basis === 'fixed' ? 'selected' : ''}>Фиксированная сумма</option>
                <option value="halfMonth" ${adv.basis === 'halfMonth' ? 'selected' : ''}>По факту первой половины</option>
                <option value="none" ${adv.basis === 'none' ? 'selected' : ''}>Без аванса</option>
            </select>
        </div>
        <div class="field" style="margin-bottom:10px;">
            <label>Процент аванса от начисленного (%)</label>
            <input type="number" id="pay_advancePercent" value="${adv.percent ?? 40}" step="0.5" min="0" max="100">
        </div>
        <div class="field" style="margin-bottom:10px;">
            <label>Фиксированный аванс (₽)</label>
            <input type="number" id="pay_advanceFixed" value="${adv.fixedAmount ?? 0}" step="10" min="0">
        </div>
        <div class="field" style="margin-bottom:10px;">
            <label>Дата аванса (день месяца)</label>
            <input type="number" id="pay_advanceDay" value="${adv.day ?? 25}" step="1" min="1" max="28">
        </div>
        <div class="field" style="margin-bottom:10px;">
            <label>Смещение аванса относительно расчётного месяца</label>
            <select id="pay_advanceMonthOffset">
                <option value="0">Текущий месяц</option>
                <option value="1">Следующий месяц</option>
                <option value="-1">Прошлый месяц</option>
            </select>
        </div>
        <div class="field" style="margin-bottom:10px;">
            <label>Дата остатка (день месяца)</label>
            <input type="number" id="pay_remDay" value="${rem.day ?? 10}" step="1" min="1" max="28">
        </div>
        <div class="field" style="margin-bottom:10px;">
            <label>Смещение остатка относительно расчётного месяца</label>
            <select id="pay_remMonthOffset">
                <option value="0">Текущий месяц</option>
                <option value="1">Следующий месяц</option>
                <option value="-1">Прошлый месяц</option>
            </select>
        </div>
        <div class="field" style="margin-bottom:10px;">
            <label>Учитывать долги при выплате</label>
            <input type="checkbox" id="pay_includeDebts" ${p.includeDebts ? 'checked' : ''}>
        </div>
    `;

    // ★ Показываем сохранённые значения (иначе сохранение сбрасывало режим в weekly).
    const modeEl = document.getElementById('pay_rMode');
    if (modeEl) modeEl.value = p.mode === 'monthly' ? 'monthly' : 'weekly';
    const advOffsetEl = document.getElementById('pay_advanceMonthOffset');
    if (advOffsetEl) advOffsetEl.value = String(adv.monthOffset ?? 0);
    const remOffsetEl = document.getElementById('pay_remMonthOffset');
    if (remOffsetEl) remOffsetEl.value = String(rem.monthOffset ?? 1);

    actions.innerHTML = `
        <button class="btn btn-amber" id="payrollSaveBtn">💾 Сохранить</button>
        <button class="btn btn-ghost" id="payrollCancelBtn">Отмена</button>
    `;
    modal.classList.add('active');
    document.getElementById('payrollSaveBtn').addEventListener('click', window.savePayrollSettings);
    document.getElementById('payrollCancelBtn').addEventListener('click', () => modal.classList.remove('active'));
};

window.savePayrollSettings = async function() {
    const companyId = currentCompanyId;
    const payrollDoc = {
        companyId: companyId,
        mode: document.getElementById('pay_rMode')?.value || 'weekly',
        periodStartDay: 1,
        advance: {
            enabled: document.getElementById('pay_advanceEnabled')?.checked !== false,
            basis: document.getElementById('pay_advanceBasis')?.value || 'percent',
            percent: parseFloat(document.getElementById('pay_advancePercent')?.value) || 0,
            fixedAmount: parseFloat(document.getElementById('pay_advanceFixed')?.value) || 0,
            day: parseInt(document.getElementById('pay_advanceDay')?.value) || 25,
            monthOffset: parseInt(document.getElementById('pay_advanceMonthOffset')?.value) || 0
        },
        remainder: {
            day: parseInt(document.getElementById('pay_remDay')?.value) || 10,
            monthOffset: (() => {
                const n = parseInt(document.getElementById('pay_remMonthOffset')?.value);
                return Number.isFinite(n) ? n : 1;
            })()
        },
        includeDebts: document.getElementById('pay_includeDebts')?.checked !== false,
        updatedAt: new Date().toISOString(),
        updatedBy: currentUser?.email || ''
    };
    await setDoc(doc(db, 'companyPayroll', companyId), payrollDoc, { merge: true });
    const modal = document.getElementById('modalOverlay');
    if (modal) modal.classList.remove('active');
    showNotification('✅ Настройки расчёта и выплат сохранены');
    scheduleRender();
};

// ============================================
// ДЕТАЛИ НЕДЕЛИ
// ============================================
window.viewWeekDetails = function(employeeId, weekKey) {
    const emp = allEmployees.find(e => e.id === employeeId);
    if (!emp) return;

    const dates = getWeekDatesUTC(currentSalaryWeek);
    const weekData = getWeekDataForEmployee(employeeId, weekKey, dates);
    const settings = getEmployeeSettings(employeeId);
    const stats = calculateWeekPay(weekData, settings);
    const hasDed = hasDeduction(employeeId, settings);
    const activeAdv = Number(allAdvances[employeeId]?.total) || 0;
    const taxRate = settings.deductRate !== undefined ? Number(settings.deductRate) : DEDUCTION_RATE;
    const afterTax = hasDed ? stats.total * (1 - taxRate) : stats.total;
    const netValue = Math.max(0, afterTax - (useAdvanceInAdminCalc ? activeAdv : 0));

    const modal = document.getElementById('modalOverlay');
    const body = document.getElementById('modalBody');
    const actions = document.getElementById('modalActions');
    const title = document.getElementById('modalTitle');
    const sub = document.getElementById('modalSub');
    if (!modal || !body) return;

    title.textContent = `📊 ${emp.name}`;
    sub.textContent = `Неделя ${weekKey}`;

    body.innerHTML = `
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:16px;">
            <div style="background:rgba(255,255,255,.05);padding:12px;border-radius:8px;text-align:center;">
                <div style="color:var(--mut);font-size:.7rem;">Дней</div>
                <div style="font-size:1.4rem;font-weight:bold;color:var(--amber2);">${stats.days}</div>
            </div>
            <div style="background:rgba(255,255,255,.05);padding:12px;border-radius:8px;text-align:center;">
                <div style="color:var(--mut);font-size:.7rem;">Часов</div>
                <div style="font-size:1.4rem;font-weight:bold;color:var(--amber2);">${stats.totalHours.toFixed(1)}</div>
            </div>
            <div style="background:rgba(255,255,255,.05);padding:12px;border-radius:8px;text-align:center;">
                <div style="color:var(--mut);font-size:.7rem;">Переработка</div>
                <div style="font-size:1.4rem;font-weight:bold;color:${stats.ot > 0 ? 'var(--amber)' : 'var(--mut)'};">${stats.ot > 0 ? stats.ot.toFixed(1) + 'ч' : '—'}</div>
            </div>
            <div style="background:rgba(255,181,46,.1);padding:12px;border-radius:8px;text-align:center;border:1px solid var(--amber);">
                <div style="color:var(--mut);font-size:.7rem;">Итого (до вычета)</div>
                <div style="font-size:1.6rem;font-weight:bold;color:var(--amber);">${stats.total.toLocaleString()} ${COMPANY_CURRENCY}</div>
            </div>
        </div>

        ${hasDed ? `
            <div style="background:rgba(62,207,168,.12); padding:12px 14px; border-radius:8px; margin-bottom:12px; border:1px dashed var(--teal); display:flex; justify-content:space-between; align-items:center;">
                <span style="color:var(--teal); font-size:.8rem; font-weight:600;">💰 −${Math.round(taxRate * 100)}% к выплате</span>
                <span style="color:var(--teal); font-weight:bold; font-size:1.2rem;">${Math.round(netValue).toLocaleString()} ${COMPANY_CURRENCY}</span>
            </div>
        ` : ''}
        
        ${stats.sundayBonus > 0 ? `
            <div style="background:rgba(255,181,46,.15); padding:10px 14px; border-radius:8px; margin-bottom:12px; border:1px dashed var(--amber); display:flex; justify-content:space-between; align-items:center;">
                <span style="color:var(--mut); font-size:.8rem;">🌟 Надбавка за воскресенье</span>
                <span style="color:var(--amber); font-weight:bold; font-size:1.1rem;">+${stats.sundayBonus.toLocaleString()} ${COMPANY_CURRENCY}</span>
            </div>
        ` : ''}
        
        <div style="border-top:1px solid var(--line); padding-top:12px;">
            <div style="color:var(--mut); font-size:.7rem; margin-bottom:8px;">По дням:</div>
            <div style="display:grid;grid-template-columns:repeat(7,1fr);gap:4px;">
                ${['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map((d, i) => {
                    const src = weekData.daySource[i];
                    const color = src === 'admin' ? 'var(--amber)' : src === 'attendance' ? 'var(--teal)' : 'var(--line)';
                    const bg = src === 'admin' ? 'rgba(255,181,46,.15)' : src === 'attendance' ? 'rgba(62,207,168,.15)' : 'rgba(255,255,255,.05)';
                    const icon = src === 'admin' ? '🔒' : src === 'attendance' ? '📌' : '';
                    const isSunday = i === 6 && weekData.workDays[i];
                    return `
                        <div style="text-align:center;padding:6px 2px;border-radius:6px;
                            background:${isSunday ? 'rgba(255,181,46,.2)' : bg};
                            border:1px solid ${isSunday ? 'var(--amber)' : color};">
                            <div style="font-size:.55rem;color:var(--mut);">${d} ${icon}${isSunday ? ' 🌟' : ''}</div>
                            <div style="font-weight:bold;font-size:.85rem;">${weekData.hours[i]}ч</div>
                        </div>
                    `;
                }).join('')}
            </div>
        </div>
    `;
    actions.innerHTML = `<button class="btn btn-ghost" id="modalCancelBtn">Закрыть</button>`;
    modal.classList.add('active');
    document.getElementById('modalCancelBtn').addEventListener('click', () => modal.classList.remove('active'));
};

// ============================================
// РЕДАКТИРОВАНИЕ ДНЯ
// ============================================
let editDayData = null;

window.editEmployeeDay = function(employeeId, dateStr, dayIndexParam) {
    const emp = allEmployees.find(e => e.id === employeeId);
    if (!emp) {
        showNotification('❌ Сотрудник не найден', true);
        return;
    }

    const dateObj = new Date(dateStr + 'T00:00:00Z');
    const weekKey = getWeekKeyUTC(dateObj);
    const weekData = allWeeks[employeeId + '_' + weekKey];
    
    let dayIndex = dayIndexParam;
    if (dayIndex === undefined || dayIndex === null) {
        dayIndex = dateObj.getUTCDay() === 0 ? 6 : dateObj.getUTCDay() - 1;
    }
    
    let currentHours = 0;
    let currentStart = '08:00';
    let currentEnd = '17:00';
    let currentIsWorkDay = false;
    
    if (weekData) {
        const hoursArr = weekData.hours || [0, 0, 0, 0, 0, 0, 0];
        const workDays = weekData.workDays || [false, false, false, false, false, false, false];
        const workStart = weekData.workStart || ['', '', '', '', '', '', ''];
        const workEnd = weekData.workEnd || ['', '', '', '', '', '', ''];
        
        currentHours = hoursArr[dayIndex] || 0;
        currentStart = workStart[dayIndex] || '08:00';
        currentEnd = workEnd[dayIndex] || '17:00';
        currentIsWorkDay = workDays[dayIndex] || false;
    }

    editDayData = {
        employeeId, employeeName: emp.name, dateStr, weekKey, dayIndex,
        weekDocId: employeeId + '_' + weekKey,
        currentHours, currentStart, currentEnd, currentIsWorkDay, dateObj
    };

    const modal = document.getElementById('editDayModal');
    const title = document.getElementById('editDayTitle');
    const sub = document.getElementById('editDaySub');
    const dateInput = document.getElementById('editDayDate');
    const hoursInput = document.getElementById('editDayHours');
    const startInput = document.getElementById('editDayStart');
    const endInput = document.getElementById('editDayEnd');

    const dayName = getDayNameFromIndex(dayIndex);
    title.textContent = `✏️ Редактировать день: ${emp.name}`;
    sub.textContent = `Дата: ${formatDateDisplay(dateObj)} (${dayName})`;
    dateInput.value = dateStr;
    
    if (currentIsWorkDay && currentHours > 0) {
        hoursInput.value = currentHours;
        startInput.value = currentStart;
        endInput.value = currentEnd;
    } else {
        hoursInput.value = '';
        startInput.value = '08:00';
        endInput.value = '17:00';
    }
    
    updateHoursDisplay();
    modal.style.display = 'flex';
    modal.classList.add('active');
    setTimeout(() => hoursInput.focus(), 100);
};

function updateHoursDisplay() {
    const startInput = document.getElementById('editDayStart');
    const endInput = document.getElementById('editDayEnd');
    const hoursDisplay = document.getElementById('editDayHoursDisplay');
    const hoursInput = document.getElementById('editDayHours');
    if (!startInput || !endInput || !hoursDisplay) return;
    
    const start = startInput.value;
    const end = endInput.value;
    if (start && end) {
        const startMin = timeToMinutes(start);
        let endMin = timeToMinutes(end);
        if (endMin <= startMin) endMin += 24 * 60;
        const diff = endMin - startMin;
        const hours = Math.round((diff / 60) * 100) / 100;
        if (hours > 0) {
            hoursDisplay.textContent = `⏱ ${hours.toFixed(2)} ч`;
            hoursDisplay.style.color = 'var(--teal)';
            hoursInput.value = hours;
        } else {
            hoursDisplay.textContent = '⏱ 0 ч (некорректное время)';
            hoursDisplay.style.color = 'var(--red)';
        }
    } else {
        hoursDisplay.textContent = '⏱ укажите время';
        hoursDisplay.style.color = 'var(--mut)';
    }
}

async function saveEmployeeDay() {
    if (!editDayData) {
        showNotification('❌ Нет данных для сохранения', true);
        return;
    }

    const hoursInput = document.getElementById('editDayHours');
    const startInput = document.getElementById('editDayStart');
    const endInput = document.getElementById('editDayEnd');
    
    const hours = parseFloat(hoursInput.value) || 0;
    const start = startInput.value || '08:00';
    const end = endInput.value || '17:00';
    
    if (hours < 0 || hours > 24) {
        showNotification('❌ Часы должны быть от 0 до 24', true);
        return;
    }
    
    if (start >= end && hours > 0) {
        showNotification('❌ Время начала должно быть раньше окончания', true);
        return;
    }

    isSaving = true;
    const saveBtn = document.getElementById('editDaySaveBtn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = '⏳ Сохранение...'; }

    try {
        const { employeeId, weekKey, dayIndex, weekDocId, dateStr } = editDayData;
        await assertEmployeeInCompany(employeeId);
        
        let weekData = allWeeks[weekDocId] || {
            workDays: [false, false, false, false, false, false, false],
            hours: [0, 0, 0, 0, 0, 0, 0],
            workStart: ['', '', '', '', '', '', ''],
            workEnd: ['', '', '', '', '', '', ''],
            adminEditedDays: [false, false, false, false, false, false, false],
            isPaid: false
        };
        
        const workDays = [...(weekData.workDays || [false, false, false, false, false, false, false])];
        const hoursArr = [...(weekData.hours || [0, 0, 0, 0, 0, 0, 0])];
        const workStart = [...(weekData.workStart || ['', '', '', '', '', '', ''])];
        const workEnd = [...(weekData.workEnd || ['', '', '', '', '', '', ''])];
        const adminEditedDays = [...(weekData.adminEditedDays || [false, false, false, false, false, false, false])];
        
        if (hours > 0) {
            workDays[dayIndex] = true;
            hoursArr[dayIndex] = Math.round(hours * 100) / 100;
            workStart[dayIndex] = start;
            workEnd[dayIndex] = end;
        } else {
            workDays[dayIndex] = false;
            hoursArr[dayIndex] = 0;
            workStart[dayIndex] = '';
            workEnd[dayIndex] = '';
        }
        
        adminEditedDays[dayIndex] = true;
        
        const docRef = doc(db, 'salaryWeeks', weekDocId);
        await setDoc(docRef, {
            employeeId,
            companyId: currentCompanyId,
            weekKey,
            workDays,
            hours: hoursArr,
            workStart,
            workEnd,
            adminEditedDays,
            updatedBy: 'admin',
            updatedAt: new Date().toISOString(),
            isPaid: weekData.isPaid || false
        }, { merge: true });
        
        const oldQ = query(
            collection(db, 'attendance'),
            where('employeeId', '==', employeeId),
            where('companyId', '==', currentCompanyId),
            where('date', '==', dateStr)
        );
        const oldSnap = await getDocs(oldQ);
        for (const d of oldSnap.docs) {
            await deleteDoc(d.ref);
        }
        
        if (hours > 0) {
            const inTimestamp = new Date(dateStr + 'T' + start + ':00').toISOString();
            const outTimestamp = new Date(dateStr + 'T' + end + ':00').toISOString();
            
            await addDoc(collection(db, 'attendance'), {
                employeeId: employeeId,
                companyId: currentCompanyId,
                timestamp: inTimestamp,
                type: 'in',
                date: dateStr,
                weekKey: weekKey,
                source: 'admin'
            });
            
            await addDoc(collection(db, 'attendance'), {
                employeeId: employeeId,
                companyId: currentCompanyId,
                timestamp: outTimestamp,
                type: 'out',
                date: dateStr,
                weekKey: weekKey,
                source: 'admin'
            });
        }
        
        document.getElementById('editDayModal').classList.remove('active');
        document.getElementById('editDayModal').style.display = 'none';
        
        showNotification(`✅ День обновлён: ${hours > 0 ? hours + 'ч' : 'нерабочий'}`);
    } catch (error) {
        showNotification('❌ Ошибка сохранения: ' + error.message, true);
    } finally {
        isSaving = false;
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = '💾 Сохранить'; }
    }
}

document.getElementById('editDayCancelBtn')?.addEventListener('click', () => {
    document.getElementById('editDayModal').classList.remove('active');
    document.getElementById('editDayModal').style.display = 'none';
});

document.getElementById('editDayModal')?.addEventListener('click', (e) => {
    if (e.target === document.getElementById('editDayModal')) {
        document.getElementById('editDayModal').classList.remove('active');
        document.getElementById('editDayModal').style.display = 'none';
    }
});

document.getElementById('editDaySaveBtn')?.addEventListener('click', saveEmployeeDay);

document.getElementById('editDayStart')?.addEventListener('change', updateHoursDisplay);
document.getElementById('editDayEnd')?.addEventListener('change', updateHoursDisplay);
document.getElementById('editDayStart')?.addEventListener('input', updateHoursDisplay);
document.getElementById('editDayEnd')?.addEventListener('input', updateHoursDisplay);

document.getElementById('editDayHours')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); document.getElementById('editDayStart')?.focus(); }
});
document.getElementById('editDayStart')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); document.getElementById('editDayEnd')?.focus(); }
});
document.getElementById('editDayEnd')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveEmployeeDay(); }
});

// ============================================
// УДАЛЕНИЕ ОТМЕТОК ЗА ДЕНЬ
// ============================================
window.deleteDayAttendance = async function(employeeId, date) {
    if (!confirm(`🗑️ Удалить все отметки для сотрудника за ${date}?`)) return;
    isSaving = true;
    try {
        await assertEmployeeInCompany(employeeId);
        const q = query(
            collection(db, 'attendance'),
            where('employeeId', '==', employeeId),
            where('companyId', '==', currentCompanyId),
            where('date', '==', date)
        );
        const snapshot = await getDocs(q);
        let deleted = 0;
        for (const d of snapshot.docs) {
            await deleteDoc(d.ref);
            deleted++;
        }
        showNotification(`🗑️ Удалено ${deleted} отметок за ${date}`);
    } catch (error) {
        showNotification('❌ Ошибка: ' + error.message, true);
    } finally {
        isSaving = false;
    }
};

// ============================================
// РЕДАКТИРОВАНИЕ ОТМЕТКИ
// ============================================
window.editAttendanceTime = function(attendanceId, currentTimestamp) {
    const date = new Date(currentTimestamp);
    const currentTime = date.toTimeString().slice(0, 5);
    const modal = document.getElementById('modalOverlay');
    const body = document.getElementById('modalBody');
    const actions = document.getElementById('modalActions');
    const title = document.getElementById('modalTitle');
    const sub = document.getElementById('modalSub');
    if (!modal || !body) return;
    title.textContent = '✏️ Редактировать время';
    sub.textContent = 'Измените время отметки';
    body.innerHTML = `
        <div class="field"><label>Новое время (ЧЧ:ММ)</label><input type="time" id="editTimeInput" value="${currentTime}" step="60"></div>
        <div class="field"><label>Новая дата</label><input type="date" id="editDateInput" value="${date.toISOString().slice(0,10)}"></div>
    `;
    actions.innerHTML = `
        <button class="btn btn-amber" id="modalSaveBtn">💾 Сохранить</button>
        <button class="btn btn-ghost" id="modalCancelBtn">Отмена</button>
        <button class="btn btn-red" id="modalDeleteBtn">🗑️ Удалить</button>
    `;
    modal.classList.add('active');

    document.getElementById('modalSaveBtn').addEventListener('click', async () => {
        const newTime = document.getElementById('editTimeInput')?.value;
        const newDate = document.getElementById('editDateInput')?.value;
        if (!newTime || !newDate) { showNotification('❌ Заполните все поля', true); return; }
        const timeParts = newTime.split(':');
        if (timeParts.length !== 2 || parseInt(timeParts[0]) > 23 || parseInt(timeParts[1]) > 59) {
            showNotification('❌ Некорректное время', true);
            return;
        }
        const newTimestamp = new Date(newDate + 'T' + newTime + ':00').toISOString();
        const newWeekKey = getWeekKeyUTC(new Date(newTimestamp));
        try {
            await assertDocInCompany('attendance', attendanceId);
            await updateDoc(doc(db, 'attendance', attendanceId), {
                timestamp: newTimestamp,
                date: newDate,
                weekKey: newWeekKey
            });
            modal.classList.remove('active');
            showNotification('✅ Время обновлено');
        } catch (error) {
            showNotification('❌ Ошибка: ' + error.message, true);
        }
    });
    document.getElementById('modalDeleteBtn').addEventListener('click', async () => {
        if (!confirm('Удалить эту отметку?')) return;
        try {
            await assertDocInCompany('attendance', attendanceId);
            await deleteDoc(doc(db, 'attendance', attendanceId));
            modal.classList.remove('active');
            showNotification('🗑️ Отметка удалена');
        } catch (error) {
            showNotification('❌ Ошибка: ' + error.message, true);
        }
    });
    document.getElementById('modalCancelBtn').addEventListener('click', () => modal.classList.remove('active'));
};

// ============================================
// УВЕДОМЛЕНИЯ
// ============================================
function showNotification(message, isError = false) {
    let el = document.getElementById('notif');
    if (!el) {
        el = document.createElement('div');
        el.id = 'notif';
        el.style.cssText = `
            position: fixed; bottom: 30px; right: 30px;
            background: var(--teal); color: #0c1520;
            padding: 15px 25px; border-radius: 12px;
            font-weight: bold; opacity: 0;
            transition: opacity 0.4s; z-index: 9999;
            box-shadow: 0 4px 20px rgba(0,0,0,0.3);
            font-family: var(--mono); max-width: 90%;
        `;
        document.body.appendChild(el);
    }
    el.textContent = message;
    el.className = 'notification show';
    if (isError) { el.style.background = 'var(--red)'; el.style.color = '#fff'; }
    else { el.style.background = 'var(--teal)'; el.style.color = '#0c1520'; }
    clearTimeout(el._timer);
    el._timer = setTimeout(() => { el.classList.remove('show'); el.style.opacity = '0'; }, 3000);
}

// ============================================
// ★ БАННЕР ВСЕХ АКТИВНЫХ ЗАПРОСОВ
// ============================================
function renderRequestsBanner() {
    const banner = document.getElementById('requestsBanner');
    const text = document.getElementById('requestsBannerText');
    const sub = document.getElementById('requestsBannerSub');
    const btn = document.getElementById('requestsBannerBtn');
    // ★ Все элементы должны существовать; защита от null — чтобы рендер
    // не ломал весь поток обновлений (например, после подтверждения аванса).
    if (!banner || !text || !sub || !btn) return;

    // ★ Показываем только запросы текущей компании
    const currentEmpIds = new Set(allEmployees.map(e => e.id));
    const reqsZp = Object.values(allRequests).filter(r =>
        r.status === 'pending' && currentEmpIds.has(r.employeeId)
    );
    const reqsAdv = Object.values(allAdvanceRequests).filter(r =>
        r.status === 'pending' && currentEmpIds.has(r.employeeId)
    );
    const requests = reqsZp; // для совместимости с кодом ниже

    if (requests.length === 0 && reqsAdv.length === 0) {
        banner.classList.remove('active');
        return;
    }

    banner.classList.add('active');

    // К выплате: netPay (после вычета), если есть, иначе finalPay
    const totalZp = requests.reduce((sum, r) => {
        const amount = (typeof r.netPay === 'number') ? r.netPay : (r.finalPay || 0);
        return sum + Number(amount || 0);
    }, 0);
    const totalAdv = reqsAdv.reduce((sum, r) => sum + Number(r.amount || 0), 0);

    const parts = [];
    if (requests.length) parts.push(`${requests.length} ${pluralizeRequests(requests.length)} на ЗП`);
    if (reqsAdv.length) parts.push(`${reqsAdv.length} ${pluralizeRequests(reqsAdv.length)} на аванс`);

    const names = [...requests, ...reqsAdv]
        .map(r => `${r.employeeName} (${r.weekRange || new Date(r.createdAt).toLocaleDateString('ru-RU')})`)
        .join(' · ');

    // ★ Пересоздаём <small id="requestsBannerSub"> внутри innerHTML, иначе
    // следующий рендер не найдёт элемент и баннер перестанет обновляться.
    text.innerHTML = `💰 ${parts.join(' · ')}
        <small id="requestsBannerSub">Общая сумма: ${Math.round(totalZp + totalAdv).toLocaleString('ru-RU')} ${COMPANY_CURRENCY}${names ? ' · ' + escapeHtml(names) : ''}</small>`;

    btn.onclick = () => {
        showAllRequestsList(reqsZp, reqsAdv);
    };
}

function pluralizeRequests(n) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return 'активный запрос';
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return 'активных запроса';
    return 'активных запросов';
}

function showRequestsList(requests) {
    const modal = document.getElementById('modalOverlay');
    const body = document.getElementById('modalBody');
    const actions = document.getElementById('modalActions');
    const title = document.getElementById('modalTitle');
    const sub = document.getElementById('modalSub');
    if (!modal || !body) return;

    title.textContent = '💰 Активные запросы';
    sub.textContent = `Всего: ${requests.length}`;

    body.innerHTML = requests.map(r => {
        const amount = (typeof r.netPay === 'number') ? r.netPay : (r.finalPay || 0);
        const dedBadge = r.deductionApplied
            ? `<div style="font-size:.65rem; color:var(--teal); margin-top:2px;">после вычета</div>`
            : '';
        return `
        <div style="background:rgba(62,207,168,.08); border:1px solid var(--teal); 
                    border-radius:10px; padding:12px; margin-bottom:10px;
                    display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap;">
            <div style="flex:1; min-width:0;">
                <div style="font-weight:bold;">${esc(r.employeeName)}</div>
                <div style="font-size:.75rem; color:var(--mut);">${esc(r.weekRange)} · ${r.days} дн. / ${r.totalHours?.toFixed(1) || '?'} ч</div>
                ${dedBadge}
            </div>
            <div style="text-align:right;">
                <div style="font-weight:bold; color:var(--teal); font-size:1.1rem; font-family:var(--mono);">
                    ${Math.round(amount).toLocaleString()} ${COMPANY_CURRENCY}
                </div>
                <button class="btn-sm teal" style="margin-top:6px; padding:8px 16px; min-height:36px;"
                        onclick="document.getElementById('modalOverlay').classList.remove('active'); 
                                 window.showRequestDetails('${r.id}')">
                    Открыть →
                </button>
            </div>
        </div>
    `;
    }).join('');

    actions.innerHTML = `<button class="btn btn-ghost" id="closeListBtn">Закрыть</button>`;
    modal.classList.add('active');
    document.getElementById('closeListBtn').addEventListener('click', () => modal.classList.remove('active'));
}

// ============================================
// ★ КНОПКА ОТПРАВКИ В BITRIX24
// ============================================
async function sendBitrixReport() {
    const btn = document.getElementById('sendBitrixBtn');
    if (!btn) return;

    const { start, end, weekKey, dates } = getWeekRange(currentSalaryWeek);
    const dateRange = `${formatDateShort(start)} – ${formatDateShort(end)}`;

    if (!confirm(`📤 Отправить отчёт за неделю ${dateRange} в Битрикс24?`)) return;

    btn.disabled = true;
    const originalText = btn.textContent;
    btn.textContent = '⏳ Отправка...';
    btn.style.opacity = '0.6';

    try {
        // ★ Сначала берём вебхук из настроек СВОЕЙ компании
        // (companies/{id}.settings.integrations), которые задаёт Создатель.
        // Глобальные settings/bitrix24 — запасной вариант (например, для создателя).
        let webhook = '';
        let chatId = 'chat1104';
        const intg = currentCompanySettings?.integrations || {};
        if (intg.bitrixWebhook) {
            webhook = String(intg.bitrixWebhook).trim();
            chatId = intg.bitrixChatId || chatId;
        } else {
            try {
                const docRef = doc(db, 'settings', 'bitrix24');
                const docSnap = await getDoc(docRef);
                if (docSnap.exists()) {
                    const webhookData = docSnap.data();
                    webhook = webhookData.webhook || '';
                    chatId = webhookData.chatId || chatId;
                }
            } catch (e) {
                console.warn('Нет доступа к глобальным настройкам Bitrix24:', e);
            }
        }

        if (!webhook) {
            showNotification('❌ Вебхук Bitrix24 не указан в настройках компании!', true);
            return;
        }

        const reportData = [];
        let totalSalary = 0;
        let totalEmployees = 0;

        for (const emp of allEmployees) {
            const weekData = getWeekDataForEmployee(emp.id, weekKey, dates);
            if (!weekData.anyData) continue;

            const settings = getEmployeeSettings(emp.id);
            const stats = calculateWeekPay(weekData, settings);
            const hasDed = hasDeduction(emp.id, settings);
            const activeAdv = Number(allAdvances[emp.id]?.total) || 0;
            const taxRate = settings.deductRate !== undefined ? Number(settings.deductRate) : DEDUCTION_RATE;
            const afterTax = hasDed ? stats.total * (1 - taxRate) : stats.total;
            const netValue = Math.max(0, afterTax - (useAdvanceInAdminCalc ? activeAdv : 0));

            reportData.push({
                name: emp.name || 'Без имени',
                days: stats.days,
                totalHours: stats.totalHours,
                salary: stats.total,
                net: netValue,
                hasDed
            });

            totalSalary += netValue;
            totalEmployees++;
        }

        if (reportData.length === 0) {
            showNotification('❌ Нет данных для отправки', true);
            return;
        }

        let message = `📊 **ОТЧЁТ ЗА НЕДЕЛЮ ${dateRange}**\n`;
        message += `━━━━━━━━━━━━━━━━━━━━━\n\n`;

        reportData.forEach((emp) => {
            const dedMark = emp.hasDed ? ' (после вычета)' : '';
            message += `👤 **${emp.name}**, ${emp.days} дн. / ${emp.totalHours.toFixed(2)} ч, **${Math.round(emp.net).toLocaleString()} ${COMPANY_CURRENCY}**${dedMark}\n`;
        });

        message += `\n━━━━━━━━━━━━━━━━━━━━━\n`;
        message += `📊 **ИТОГО:** ${totalEmployees} сотр. · ${Math.round(totalSalary).toLocaleString()} ${COMPANY_CURRENCY} (к выплате)`;

        const base = webhook.endsWith('/') ? webhook : webhook + '/';
        const url = base + 'im.message.add.json';
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                DIALOG_ID: chatId,
                MESSAGE: message
            })
        });

        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        const result = await response.json();

        if (result.error) {
            throw new Error(result.error_description || result.error);
        }

        console.log('✅ Отправлено в Битрикс24:', result);
        showNotification(`✅ Отчёт за ${dateRange} отправлен в Битрикс24!`);

    } catch (error) {
        console.error('❌ Ошибка:', error);
        showNotification('❌ Ошибка отправки: ' + error.message, true);
    } finally {
        btn.disabled = false;
        btn.textContent = originalText;
        btn.style.opacity = '1';
    }
}

document.getElementById('sendBitrixBtn')?.addEventListener('click', sendBitrixReport);

// ============================================
// ★ СПИСОК АКТИВНЫХ ЗАПРОСОВ (ЗП + АВАНСЫ)
// ============================================

function showAllRequestsList(reqsZp, reqsAdv) {
    const modal = document.getElementById('modalOverlay');
    document.getElementById('modalTitle').textContent = 'Активные запросы';
    let html = '';
    reqsZp.forEach(r => {
        html += `<div style="padding:10px; border-bottom:1px solid var(--line); display:flex; justify-content:space-between; align-items:center;">
            <div><b>${esc(r.employeeName)}</b> <span style="color:var(--mut); font-size:.8rem;">(ЗП)</span></div>
            <button class="btn-sm teal" onclick="document.getElementById('modalOverlay').classList.remove('active'); window.showRequestDetails('${r.id}')">Открыть</button>
        </div>`;
    });
    reqsAdv.forEach(r => {
        html += `<div style="padding:10px; border-bottom:1px solid var(--line); display:flex; justify-content:space-between; align-items:center;">
            <div><b>${esc(r.employeeName)}</b> <span style="color:var(--mut); font-size:.8rem;">(Аванс)</span></div>
            <button class="btn-sm teal" onclick="document.getElementById('modalOverlay').classList.remove('active'); window.showAdvanceDetails('${r.id}')">Открыть</button>
        </div>`;
    });
    document.getElementById('modalBody').innerHTML = html;
    document.getElementById('modalActions').innerHTML = `<button class="btn btn-ghost" onclick="document.getElementById('modalOverlay').classList.remove('active')">Закрыть</button>`;
    modal.classList.add('active');
}

window.showAdvanceDetails = function(requestId) {
    const request = Object.values(allAdvanceRequests).find(r => r.id === requestId);
    if (!request) return;
    
    const modal = document.getElementById('modalOverlay');
    document.getElementById('modalTitle').textContent = `🏦 Запрос на Аванс`;
    document.getElementById('modalSub').textContent = `${request.employeeName} · ${new Date(request.createdAt).toLocaleDateString()}`;
    
    document.getElementById('modalBody').innerHTML = `
        <div style="background:rgba(255,255,255,.05); padding:20px; border-radius:10px; text-align:center; margin-bottom:16px;">
            <div style="color:var(--mut); font-size:.8rem; margin-bottom:8px;">Сумма запроса</div>
            <div style="font-size:2.5rem; font-weight:bold; color:var(--amber);">${request.amount.toLocaleString()} ${COMPANY_CURRENCY}</div>
        </div>
        ${request.comment ? `
            <div style="background:rgba(255,255,255,.02); padding:12px; border-radius:8px; font-size:.85rem; color:var(--mut);">
                💬 <i>${esc(request.comment)}</i>
            </div>
        ` : ''}
    `;
    
    document.getElementById('modalActions').innerHTML = `
        <button class="btn btn-amber" id="approveAdvBtn" style="background:var(--teal); color:#0c1520; font-weight:bold;">✅ Выдать аванс</button>
        <button class="btn btn-ghost" id="closeAdvBtn">Закрыть</button>
    `;
    modal.classList.add('active');
    
    document.getElementById('approveAdvBtn').onclick = async () => {
        // if (!confirm(`✅ Подтвердить выдачу аванса ${request.amount.toLocaleString()} ${COMPANY_CURRENCY}?`)) return;
        try {
            await assertEmployeeInCompany(request.employeeId);
            await addDoc(collection(db, 'salaryAdvances'), {
                employeeId: request.employeeId,
                employeeName: request.employeeName,
                companyId: currentCompanyId,
                amount: request.amount,             // Изначальная сумма
                remainingAmount: request.amount,    // ★ Остаток долга
                type: 'advance',
                status: 'active',
                createdAt: new Date().toISOString(),
                comment: request.comment || 'Аванс из системы'
            });
            
            await updateDoc(doc(db, 'salaryAdvanceRequests', requestId), {
                status: 'paid', paidAt: new Date().toISOString()
            });
            await logAction('advance_approved', { 
                employeeName: request.employeeName, 
                amount: request.amount 
            });

            modal.classList.remove('active');
            showNotification(`✅ Аванс выдан!`);
            renderSalary();
            renderRequestsBanner();
        } catch (e) { showNotification('❌ Ошибка: ' + e.message, true); }
    };
    document.getElementById('closeAdvBtn').onclick = () => modal.classList.remove('active');
};

window.showRequestDetails = function(requestId) {
    const request = Object.values(allRequests).find(r => r.id === requestId);
    if (!request) {
        showNotification('❌ Запрос не найден', true);
        return;
    }
    
    const emp = allEmployees.find(e => e.id === request.employeeId);
    if (!emp) {
        showNotification('❌ Сотрудник не найден (возможно, другая компания)', true);
        return;
    }
    const dates = getWeekDatesUTC(currentSalaryWeek);
    const weekData = getWeekDataForEmployee(request.employeeId, request.weekKey, dates);
    const settings = getEmployeeSettings(request.employeeId);
    const stats = calculateWeekPay(weekData, settings);
    
    const modal = document.getElementById('modalOverlay');
    const body = document.getElementById('modalBody');
    const actions = document.getElementById('modalActions');
    const title = document.getElementById('modalTitle');
    const sub = document.getElementById('modalSub');
    if (!modal || !body) return;
    
    title.textContent = `💰 Запрос на ЗП`;
    sub.textContent = `${request.employeeName} · ${request.weekRange}`;
    
    const hasDed = hasDeduction(request.employeeId, settings);
    const activeAdv = Number(allAdvances[request.employeeId]?.total) || 0;
    const taxRate = settings.deductRate !== undefined ? Number(settings.deductRate) : DEDUCTION_RATE;
    const afterTax = hasDed ? stats.total * (1 - taxRate) : stats.total;
    const netPay = Math.max(0, afterTax - (useAdvanceInAdminCalc ? activeAdv : 0));
    
    body.innerHTML = `
        <div style="background:rgba(62,207,168,.1); padding:14px; border-radius:10px; margin-bottom:16px; border:1px solid var(--teal);">
            <div style="color:var(--teal); font-size:.75rem; font-weight:bold; margin-bottom:8px;">
                💰 СОТРУДНИК ЗАПРАШИВАЕТ ЗАРПЛАТУ
            </div>
            <div style="font-size:.7rem; color:var(--mut);">
                Запрос создан: ${new Date(request.createdAt).toLocaleString('ru-RU')}
            </div>
        </div>
        
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-bottom:16px;">
            <div style="background:rgba(255,255,255,.05); padding:12px; border-radius:8px; text-align:center;">
                <div style="color:var(--mut); font-size:.7rem;">Дней</div>
                <div style="font-size:1.4rem; font-weight:bold; color:var(--amber2);">${stats.days}</div>
            </div>
            <div style="background:rgba(255,255,255,.05); padding:12px; border-radius:8px; text-align:center;">
                <div style="color:var(--mut); font-size:.7rem;">Часов</div>
                <div style="font-size:1.4rem; font-weight:bold; color:var(--amber2);">${stats.totalHours.toFixed(1)}</div>
            </div>
            <div style="background:rgba(255,255,255,.05); padding:12px; border-radius:8px; text-align:center;">
                <div style="color:var(--mut); font-size:.7rem;">Переработка</div>
                <div style="font-size:1.4rem; font-weight:bold; color:${stats.ot > 0 ? 'var(--amber)' : 'var(--mut)'};">${stats.ot > 0 ? stats.ot.toFixed(1) + 'ч' : '—'}</div>
            </div>
            <div style="background:rgba(255,181,46,.1); padding:12px; border-radius:8px; text-align:center; border:1px solid var(--amber);">
                <div style="color:var(--mut); font-size:.7rem;">ЗП (до вычета)</div>
                <div style="font-size:1.6rem; font-weight:bold; color:var(--amber);">${stats.total.toLocaleString()} ${COMPANY_CURRENCY}</div>
            </div>
        </div>
        
        ${stats.sundayBonus > 0 ? `
            <div style="background:rgba(255,181,46,.15); padding:10px; border-radius:8px; margin-bottom:12px; border:1px dashed var(--amber); text-align:center;">
                <span style="color:var(--mut); font-size:.75rem;">🌟 Надбавка за воскресенье:</span>
                <span style="color:var(--amber); font-weight:bold; margin-left:8px;">+${stats.sundayBonus.toLocaleString()} ${COMPANY_CURRENCY}</span>
            </div>
        ` : ''}
        
        <div style="border-top:1px solid var(--line); padding-top:12px; margin-top:16px; margin-bottom:12px;">
            <div style="color:var(--mut); font-size:.7rem; margin-bottom:8px;">Ручная корректировка (необязательно):</div>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                <label style="font-size:.75rem; color:var(--mut);">
                    Начислено, ${COMPANY_CURRENCY}
                    <input type="number" id="adminSalaryOverride" value="${Math.round(stats.total)}" min="0" step="1"
                           style="width:100%; margin-top:4px; padding:8px; border-radius:6px; border:1px solid var(--line); background:var(--bg2); color:var(--txt);">
                </label>
                <label style="font-size:.75rem; color:var(--mut);">
                    Удержать аванс, ${COMPANY_CURRENCY}
                    <input type="number" id="adminDeductInput" value="${Math.round(activeAdv)}" min="0" max="${Math.round(activeAdv)}" step="1"
                           style="width:100%; margin-top:4px; padding:8px; border-radius:6px; border:1px solid var(--line); background:var(--bg2); color:var(--txt);">
                </label>
            </div>
        </div>

        <div style="background:rgba(62,207,168,.15); padding:14px; border-radius:10px; border:2px solid var(--teal); text-align:center;">
            <div style="color:var(--mut); font-size:.75rem; margin-bottom:4px;">К ВЫПЛАТЕ</div>
            <div style="font-size:2rem; font-weight:bold; color:var(--teal);">${Math.round(netPay).toLocaleString()} ${COMPANY_CURRENCY}</div>
            ${activeAdv > 0 ? `<div style="font-size:.7rem; color:var(--red); margin-top:4px;">с учётом аванса −${activeAdv.toLocaleString()} ${COMPANY_CURRENCY}</div>` : ''}
            ${hasDed ? `<div style="font-size:.7rem; color:var(--teal); margin-top:2px;">вычет ${Math.round(taxRate * 100)}% применён</div>` : ''}
        </div>
        
        <div style="border-top:1px solid var(--line); padding-top:12px; margin-top:16px;">
            <div style="color:var(--mut); font-size:.7rem; margin-bottom:8px;">По дням:</div>
            <div style="display:grid; grid-template-columns:repeat(7,1fr); gap:4px;">
                ${['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map((d, i) => {
                    const src = weekData.daySource[i];
                    const color = src === 'admin' ? 'var(--amber)' : src === 'attendance' ? 'var(--teal)' : 'var(--line)';
                    const bg = src === 'admin' ? 'rgba(255,181,46,.15)' : src === 'attendance' ? 'rgba(62,207,168,.15)' : 'rgba(255,255,255,.05)';
                    const icon = src === 'admin' ? '🔒' : src === 'attendance' ? '📌' : '';
                    return `
                        <div style="text-align:center; padding:6px 2px; border-radius:6px; background:${bg}; border:1px solid ${color};">
                            <div style="font-size:.55rem; color:var(--mut);">${d} ${icon}</div>
                            <div style="font-weight:bold; font-size:.85rem;">${weekData.hours[i]}ч</div>
                        </div>
                    `;
                }).join('')}
            </div>
        </div>
    `;
    
    actions.innerHTML = `
        <button class="btn btn-amber" id="markPaidBtn" style="background:var(--teal); color:#0c1520; font-weight:bold;">
            ✅ Оплачено
        </button>
        <button class="btn btn-ghost" id="closeRequestBtn">Закрыть</button>
    `;
    
    modal.classList.add('active');
    
    document.getElementById('markPaidBtn').addEventListener('click', async () => {
        // ★ Читаем ручную корректировку суммы (или берём рассчитанную)
        const overrideEl = document.getElementById('adminSalaryOverride');
        const overrideVal = overrideEl ? parseFloat(overrideEl.value) : NaN;
        const calculatedTotal = stats.total;
        const finalTotal = (!isNaN(overrideVal) && overrideVal >= 0) ? overrideVal : calculatedTotal;
        const wasOverridden = Math.round(finalTotal) !== Math.round(calculatedTotal);

        // Пересчитываем сумму после вычета с учётом ручной правки
        const finalAfterTax = hasDed ? finalTotal * (1 - taxRate) : finalTotal;

        // Сумму удержания аванса админ может изменить, но не больше остатка
        let actualDeduct = activeAdv;
        const inputEl = document.getElementById('adminDeductInput');
        if (inputEl) actualDeduct = parseFloat(inputEl.value) || 0;
        actualDeduct = Math.min(Math.max(actualDeduct, 0), activeAdv);

        const finalPayToConfirm = Math.max(0, finalAfterTax - actualDeduct);
        const remainingAdv = Math.max(0, activeAdv - actualDeduct);

        let confirmText = `✅ Подтвердить выплату ${Math.round(finalPayToConfirm).toLocaleString()} ${COMPANY_CURRENCY}?\n\n`;
        if (wasOverridden) {
            confirmText += `⚠️ Сумма изменена вручную:\n` +
                           `   Автоматически было: ${Math.round(calculatedTotal).toLocaleString()} ${COMPANY_CURRENCY}\n` +
                           `   Стало: ${Math.round(finalTotal).toLocaleString()} ${COMPANY_CURRENCY}\n\n`;
        }
        confirmText += `Удержано аванса: ${actualDeduct.toLocaleString()} ${COMPANY_CURRENCY}\n` +
                       `Остаток аванса: ${remainingAdv.toLocaleString()} ${COMPANY_CURRENCY}\n\n` +
                       (remainingAdv > 0
                           ? `⚠️ Остаток ${remainingAdv.toLocaleString()} ${COMPANY_CURRENCY} перенесётся на будущие недели.`
                           : `✅ Аванс будет полностью погашен.`);

        if (!confirm(confirmText)) return;

        try {
            await assertEmployeeInCompany(request.employeeId);
            await updateDoc(doc(db, 'salaryRequests', requestId), {
                status: 'paid',
                paidAt: new Date().toISOString(),
                paidBy: currentUser?.email || 'admin',
                paidAmount: Math.round(finalPayToConfirm),
                adminOverrideTotal: wasOverridden ? Math.round(finalTotal) : null,
                deductAmount: Math.round(actualDeduct)
            });

            // ★ Реально уменьшаем остаток аванса (а не только показываем в UI)
            if (actualDeduct > 0) {
                await consumeAdvances(request.employeeId, actualDeduct);
            }

            await logAction('salary_paid', {
                employeeId: request.employeeId,
                employeeName: request.employeeName,
                weekKey: request.weekKey,
                amount: Math.round(finalPayToConfirm),
                deductedAdvance: Math.round(actualDeduct)
            });

            modal.classList.remove('active');
            showNotification(`✅ Выплата ${request.employeeName} подтверждена!`);

            if (typeof renderSalary === 'function') renderSalary();
            if (typeof renderRequestsBanner === 'function') renderRequestsBanner();
        } catch (error) {
            showNotification('❌ Ошибка: ' + error.message, true);
        }
    });
    
    document.getElementById('closeRequestBtn').addEventListener('click', () => modal.classList.remove('active'));
};

console.log('✅ Админ-панель загружена');
