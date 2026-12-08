import { firebaseConfig } from './config.js';
import { initializeApp, deleteApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { 
    getFirestore, collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, query, where
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { 
    getAuth, onAuthStateChanged, signOut, createUserWithEmailAndPassword, signInWithEmailAndPassword 
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import {
    normalizeCompany, DEFAULT_COMPANY_SETTINGS, limitText,
    COMPANY_STATUS_LABELS, COMPANY_PLAN_LABELS, lightenHex
} from './modules/company.js?v=20261203b';
import { DEFAULT_PAYROLL_SETTINGS, normalizePayrollSettings } from './modules/payroll.js?v=20261209a';

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const auth = getAuth(app);

let allCompanies = [];
let allAdmins = [];
let currentUser = null; // ★ Текущий пользователь (creator) — для аудита/меток

// ★ Экранирование пользовательских строк (название компании, email) перед
// вставкой в innerHTML — иначе имя/почта могли внедрить HTML или скрипт.
function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Проверка на Создателя
onAuthStateChanged(auth, async (user) => {
    currentUser = user;
    const authScreen = document.getElementById('creatorAuthScreen');
    const content = document.getElementById('creatorContent');
    if (!user) {
        // ★ Отдельный экран входа панели Создателя
        if (authScreen) authScreen.classList.add('active');
        if (content) content.style.display = 'none';
        return;
    }
    try {
        // ★ Читаем СВОЙ профиль по uid (а не поиск по email). Это и корректнее
        // (email может быть неуникален), и совместимо с правилами безопасности.
        const pSnap = await getDoc(doc(db, 'adminUsers', user.uid));
        if (!pSnap.exists() || pSnap.data().role !== 'creator') {
            alert('⛔ Доступ только для Создателя');
            window.location.href = 'admin-dashboard.html';
            return;
        }
        if (authScreen) authScreen.classList.remove('active');
        if (content) content.style.display = 'block';
        await loadData();
    } catch (e) {
        alert('Ошибка доступа: ' + e.message);
        window.location.href = 'index.html';
    }
});

// ★ ЛОГИН / ВЫХОД в панели Создателя (собственный экран входа)
const creatorLoginBtn = document.getElementById('creatorLoginBtn');
if (creatorLoginBtn) {
    creatorLoginBtn.addEventListener('click', async () => {
        const emailEl = document.getElementById('creatorLoginEmail');
        const passEl = document.getElementById('creatorLoginPassword');
        const errEl = document.getElementById('creatorLoginError');
        if (!emailEl || !passEl) return;
        if (errEl) errEl.textContent = '';
        try {
            await signInWithEmailAndPassword(auth, emailEl.value, passEl.value);
        } catch (e) {
            if (errEl) errEl.textContent = '❌ ' + (e.message || 'Ошибка входа');
        }
    });
}
document.getElementById('creatorLoginPassword')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') document.getElementById('creatorLoginBtn')?.click();
});
const creatorLogoutBtn = document.getElementById('creatorLogoutBtn');
if (creatorLogoutBtn) {
    creatorLogoutBtn.addEventListener('click', async () => {
        await signOut(auth);
    });
}

let companyStats = {}; // ★ Глобальная переменная для статистики

async function loadData() {
    // 1. Загружаем компании
    const compSnap = await getDocs(collection(db, 'companies'));
    allCompanies = [];
    compSnap.forEach(d => allCompanies.push({ id: d.id, ...d.data() }));

    // 2. Загружаем админов
    const admSnap = await getDocs(collection(db, 'adminUsers'));
    allAdmins = [];
    admSnap.forEach(d => allAdmins.push({ id: d.id, ...d.data() }));

    // 3. Загружаем сотрудников, чтобы понять, кто к какой компании относится
    const empSnap = await getDocs(collection(db, 'salaryEmployees'));
    const empToCompany = {}; // Карта: ID сотрудника -> ID компании
    empSnap.forEach(d => {
        const cid = d.data().companyId;
        if (cid) empToCompany[d.id] = cid;
    });

    // 4. Инициализируем счетчики статистики
    companyStats = {};
    allCompanies.forEach(c => {
        companyStats[c.id] = { employees: 0, paid: 0, advances: 0 };
    });

    // 5. Считаем количество сотрудников по компаниям
    empSnap.forEach(d => {
        const cid = d.data().companyId;
        if (companyStats[cid]) companyStats[cid].employees++;
    });

    // 6. Считаем выплаченные ЗП (история)
    const reqSnap = await getDocs(collection(db, 'salaryRequests'));
    reqSnap.forEach(d => {
        const data = d.data();
        if (data.status === 'paid') {
            const cid = empToCompany[data.employeeId];
            if (companyStats[cid]) {
                // Приоритет: paidAmount (фактическая сумма) -> netPay -> finalPay
                const amount = Number(data.paidAmount) || Number(data.netPay) || Number(data.finalPay) || 0;
                companyStats[cid].paid += amount;
            }
        }
    });

    // 7. Считаем активные авансы (текущие долги)
    const advSnap = await getDocs(collection(db, 'salaryAdvances'));
    advSnap.forEach(d => {
        const data = d.data();
        if (data.status === 'active') {
            const cid = empToCompany[data.employeeId];
            if (companyStats[cid]) {
                const rem = data.remainingAmount !== undefined ? data.remainingAmount : data.amount;
                companyStats[cid].advances += Number(rem) || 0;
            }
        }
    });

    renderCompanies();
}

function renderCompanies() {
    const grid = document.getElementById('companiesGrid');
    if (allCompanies.length === 0) {
        grid.innerHTML = '<div style="grid-column: 1 / -1; text-align: center; color: var(--mut);">Нет компаний. Создайте первую!</div>';
        return;
    }

    grid.innerHTML = allCompanies.map(rawCompany => {
        const c = normalizeCompany(rawCompany);
        const adminsCount = allAdmins.filter(a => a.companyId === c.id).length;
        const stats = companyStats[c.id] || { employees: 0, paid: 0, advances: 0 };
        const cur = c.structure.currency || '₽';
        const statusClass = c.status === 'suspended' ? 'pill-suspended'
            : c.status === 'trial' ? 'pill-trial' : 'pill-active';
        const statusText = COMPANY_STATUS_LABELS[c.status] || c.status;
        const planText = COMPANY_PLAN_LABELS[c.plan] || c.plan;

        const empLimit = c.limits.maxEmployees;
        const admLimit = c.limits.maxAdmins;
        const empCls = empLimit > 0 && stats.employees >= empLimit ? 'full'
            : empLimit > 0 && stats.employees / empLimit >= 0.8 ? 'warn' : '';
        const admCls = admLimit > 0 && adminsCount >= admLimit ? 'full'
            : admLimit > 0 && adminsCount / admLimit >= 0.8 ? 'warn' : '';

        return `
            <div class="company-card" style="${c.status === 'suspended' ? 'opacity:.72;' : ''}">
                <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
                    <div>
                        <h3><span class="accent-dot" style="background:${escapeHtml(c.branding.accentColor)};"></span>${escapeHtml(c.name)}</h3>
                        <div class="comp-id">ID: ${escapeHtml(c.id)}</div>
                    </div>
                    <span class="pill ${statusClass}">${escapeHtml(statusText)}</span>
                </div>

                <div class="badge-row">
                    <span class="pill pill-plan">Тариф: ${escapeHtml(planText)}</span>
                    <span class="pill pill-plan">${c.finance.payType === 'hourly' ? 'Почасовка' : 'По дням'}</span>
                    <span class="pill pill-plan">${escapeHtml(cur)}</span>
                </div>

                <!-- Статистика -->
                <div class="stats-grid">
                    <div class="stat-box">
                        <span class="stat-label">👥 Сотрудников</span>
                        <span class="stat-value">${stats.employees}</span>
                    </div>
                    <div class="stat-box">
                        <span class="stat-label">👤 Админов</span>
                        <span class="stat-value">${adminsCount}</span>
                    </div>
                    <div class="stat-box">
                        <span class="stat-label">💰 Выплачено</span>
                        <span class="stat-value" style="color:var(--teal);">${Math.round(stats.paid).toLocaleString()} ${escapeHtml(cur)}</span>
                    </div>
                    <div class="stat-box">
                        <span class="stat-label">🏦 Авансы</span>
                        <span class="stat-value" style="color:var(--red);">${Math.round(stats.advances).toLocaleString()} ${escapeHtml(cur)}</span>
                    </div>
                </div>

                <div>
                    <div class="limit-line ${empCls}"><span>Лимит сотрудников</span><span>${stats.employees} / ${limitText(empLimit)}</span></div>
                    <div class="limit-line ${admCls}"><span>Лимит админов</span><span>${adminsCount} / ${limitText(admLimit)}</span></div>
                </div>

                <div class="card-actions">
                    <button class="btn-settings" data-action="settings" data-company-id="${escapeHtml(c.id)}">⚙️ Настройки</button>
                    <button class="btn-add-admin" data-action="admin" data-company-id="${escapeHtml(c.id)}">👤 + Админ</button>
                    <button class="btn-employees" data-action="employees" data-company-id="${escapeHtml(c.id)}">👥 Сотрудники</button>
                    <button class="btn-employees" data-action="open-admin" data-company-id="${escapeHtml(c.id)}">🔗 В админку</button>
                </div>
            </div>
        `;
    }).join('');
}

// ★ Делегирование кликов по кнопкам карточки компании.
// Надёжнее inline-onclick: не ломается от кавычек/апострофов в названии
// компании и работает даже если кнопка перерисована.
document.getElementById('companiesGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const companyId = btn.dataset.companyId;
    if (!companyId) return;
    const company = allCompanies.find(c => c.id === companyId);
    const companyName = company ? (company.name || '') : '';

    switch (action) {
        case 'settings':
            window.openSettings(companyId);
            break;
        case 'admin':
            window.openAdminModal(companyId);
            break;
        case 'employees':
            window.openCompanyEmployees(companyId, companyName);
            break;
        case 'open-admin':
            window.openCompanyAdmin(companyId);
            break;
    }
});

// Создание компании
document.getElementById('createCompanyBtn').onclick = async () => {
    const name = document.getElementById('newCompanyName').value.trim();
    if (!name) { showToast('❌ Введите название'); return; }

    const docRef = doc(collection(db, 'companies'));
    await setDoc(docRef, {
        name,
        status: 'active',
        plan: 'free',
        contactEmail: '',
        trialEndsAt: '',
        limits: { maxEmployees: 0, maxAdmins: 0 },
        branding: { accentColor: '#ffb52e', logoEmoji: '🏢' },
        createdAt: new Date().toISOString(),
        settings: JSON.parse(JSON.stringify(DEFAULT_COMPANY_SETTINGS))
    });
    document.getElementById('newCompanyName').value = '';
    loadData();
};

// Переключение табов
window.switchSetTab = (tab) => {
    document.querySelectorAll('.set-tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
    
    event.target.classList.add('active');
    document.getElementById(`tab-${tab}`).classList.add('active');
};

// Открытие модалки настроек
window.openSettings = async (companyId) => {
    const raw = allCompanies.find(x => x.id === companyId);
    if (!raw) return;
    const c = normalizeCompany(raw);

    document.getElementById('modalCompanyName').textContent = 'Настройки: ' + c.name;
    document.getElementById('editCompanyId').value = c.id;

    // Профиль / жизненный цикл / лимиты
    document.getElementById('set_companyName').value = c.name;
    document.getElementById('set_contactEmail').value = c.contactEmail || '';
    document.getElementById('set_status').value = c.status;
    document.getElementById('set_plan').value = c.plan;
    document.getElementById('set_trialEndsAt').value = c.trialEndsAt || '';
    document.getElementById('set_maxEmployees').value = c.limits.maxEmployees;
    document.getElementById('set_maxAdmins').value = c.limits.maxAdmins;
    document.getElementById('set_accentColor').value = c.branding.accentColor;
    document.getElementById('set_logoEmoji').value = c.branding.logoEmoji;

    const s = c.raw;
    const f = c.finance;
    const t = c.time;
    const p = c.processes;
    const m = c.modules;
    const st = c.structure;
    const intg = c.integrations;

    // Финансы
    document.getElementById('set_payType').value = f.payType || 'daily';
    document.getElementById('set_hourlyRate').value = f.hourlyRate || 500;
    document.getElementById('set_minHours').value = f.minHours || 1;
    document.getElementById('set_hpd').value = f.hpd || 8;
    document.getElementById('set_rDay').value = f.rDay || 3000;
    document.getElementById('set_rExtra').value = f.rExtra || 3500;
    document.getElementById('set_rOt1').value = f.rOt1 || 400;
    document.getElementById('set_rOt2').value = f.rOt2 || 800;
    document.getElementById('set_otLimit').value = f.otLimit || 5;
    document.getElementById('set_deductRate').value = (f.deductRate || 0) * 100;
    document.getElementById('set_sundayBonusEnabled').value = f.sundayBonusEnabled ? 'true' : 'false';
    document.getElementById('set_sundayBonusAmount').value = f.sundayBonusAmount || 1000;
    document.getElementById('set_minSalary').value = f.minSalary || 0;
    document.getElementById('set_absentPenalty').value = f.absentPenalty || 0;
    document.getElementById('set_advanceLimit').value = f.advanceLimit || 50;
    document.getElementById('set_rounding').value = f.rounding || 0;
    document.getElementById('set_overtimeEnabled').checked = f.overtimeEnabled !== false;
    document.getElementById('set_premiumEnabled').checked = f.premiumEnabled !== false;

    // Время
    document.getElementById('set_lunchMinutes').value = t.lunchMinutes || 0;
    document.getElementById('set_lateGrace').value = t.lateGrace || 5;
    document.getElementById('set_latePenalty').value = t.latePenalty || 0;
    document.getElementById('set_nightStart').value = t.nightStart || '22:00';
    document.getElementById('set_nightEnd').value = t.nightEnd || '06:00';
    document.getElementById('set_nightBonus').value = t.nightBonus || 0;
    document.getElementById('set_nightEnabled').checked = t.nightEnabled === true;
    document.getElementById('set_workDayStart').value = t.workDayStart || '09:00';
    document.getElementById('set_workDayEnd').value = t.workDayEnd || '18:00';

    // Процессы
    document.getElementById('set_requireApproval').checked = p.requireApproval === true;
    document.getElementById('set_autoRequest').checked = p.autoRequest === true;
    document.getElementById('set_autoPayThreshold').value = p.autoPayThreshold || 0;

    // Модули
    document.getElementById('set_mod_advances').checked = m.advances !== false;
    document.getElementById('set_mod_requests').checked = m.requests !== false;
    document.getElementById('set_mod_attendance').checked = m.attendance !== false;
    document.getElementById('set_mod_schedule').checked = m.schedule !== false;
    document.getElementById('set_mod_stats').checked = m.stats !== false;

    // Структура
    document.getElementById('set_currency').value = st.currency || '₽';
    document.getElementById('set_defaultView').value = st.defaultView || 'day';
    document.getElementById('set_departmentsEnabled').checked = st.departmentsEnabled === true;

    // Интеграции
    document.getElementById('set_bitrixWebhook').value = intg.bitrixWebhook || '';
    document.getElementById('set_bitrixChatId').value = intg.bitrixChatId || '';
    document.getElementById('set_tgToken').value = intg.tgToken || '';
    document.getElementById('set_tgChatId').value = intg.tgChatId || '';
    document.getElementById('set_reportTarget').value = intg.reportTarget || 'bitrix';

    // ★ Настройки выплат (режим расчёта, аванс, остаток)
    try {
        const payrollSnap = await getDoc(doc(db, 'companyPayroll', companyId));
        const pl = normalizePayrollSettings(payrollSnap.exists() ? payrollSnap.data() : {});
        const adv = pl.advance || {};
        const rem = pl.remainder || {};
        document.getElementById('set_pay_rMode').value = pl.mode;
        document.getElementById('set_pay_periodMode').value = 'month';
        document.getElementById('set_pay_periodStartDay').value = pl.periodStartDay || 1;
        document.getElementById('set_pay_advanceEnabled').checked = adv.enabled !== false;
        document.getElementById('set_pay_advanceBasis').value = adv.basis;
        document.getElementById('set_pay_advancePercent').value = adv.percent ?? 40;
        document.getElementById('set_pay_advanceFixed').value = adv.fixedAmount ?? 0;
        document.getElementById('set_pay_advanceDay').value = adv.day ?? 25;
        document.getElementById('set_pay_advanceMonthOffset').value = String(adv.monthOffset ?? 0);
        document.getElementById('set_pay_remDay').value = rem.day ?? 10;
        document.getElementById('set_pay_remMonthOffset').value = String(rem.monthOffset ?? 1);
        document.getElementById('set_pay_includeDebts').checked = pl.includeDebts !== false;
    } catch (e) {
        console.warn('Не удалось загрузить companyPayroll:', e);
    }

    // Предпросмотр брендинга
    updateBrandPreview();
    document.getElementById('set_accentColor').oninput = updateBrandPreview;
    document.getElementById('set_logoEmoji').oninput = updateBrandPreview;
    document.getElementById('set_companyName').oninput = updateBrandPreview;

    // Кнопка приостановки зависит от текущего статуса
    const suspBtn = document.getElementById('toggleSuspendBtn');
    if (suspBtn) {
        const suspended = c.status === 'suspended';
        suspBtn.textContent = suspended ? '▶️ Активировать компанию' : '⏸️ Приостановить';
        suspBtn.className = suspended ? 'btn-ghost2' : 'btn-warn';
    }

    document.getElementById('settingsModal').classList.add('active');
};

function updateBrandPreview() {
    const color = document.getElementById('set_accentColor')?.value || '#ffb52e';
    const emoji = document.getElementById('set_logoEmoji')?.value || '🏢';
    const name = document.getElementById('set_companyName')?.value || 'Название компании';
    const emojiEl = document.getElementById('brandPreviewEmoji');
    const nameEl = document.getElementById('brandPreviewName');
    const btnEl = document.getElementById('brandPreviewBtn');
    if (emojiEl) emojiEl.textContent = emoji;
    if (nameEl) nameEl.textContent = name;
    if (btnEl) btnEl.style.background = color;
}

// Сохранение настроек
document.getElementById('saveSettingsBtn').onclick = async () => {
    const companyId = document.getElementById('editCompanyId').value;
    const val = (id) => parseFloat(document.getElementById(id).value) || 0;
    const chk = (id) => document.getElementById(id).checked;

    // Собираем сложный объект настроек
    const newSettings = {
        finance: {
            payType: document.getElementById('set_payType').value,
            hourlyRate: val('set_hourlyRate'),
            minHours: val('set_minHours'),
            hpd: val('set_hpd'),
            rDay: val('set_rDay'),
            rExtra: val('set_rExtra'),
            rOt1: val('set_rOt1'),
            rOt2: val('set_rOt2'),
            otLimit: val('set_otLimit'),
            deductRate: val('set_deductRate') / 100, 
            sundayBonusEnabled: document.getElementById('set_sundayBonusEnabled').value === 'true',
            sundayBonusAmount: val('set_sundayBonusAmount'),
            minSalary: val('set_minSalary'),
            absentPenalty: val('set_absentPenalty'),
            advanceLimit: val('set_advanceLimit'),
            rounding: parseInt(document.getElementById('set_rounding').value),
            overtimeEnabled: chk('set_overtimeEnabled'),
            premiumEnabled: chk('set_premiumEnabled')
        },
        time: {
            lunchMinutes: val('set_lunchMinutes'),
            lateGrace: val('set_lateGrace'),
            latePenalty: val('set_latePenalty'),
            nightStart: document.getElementById('set_nightStart').value,
            nightEnd: document.getElementById('set_nightEnd').value,
            nightBonus: val('set_nightBonus'),
            nightEnabled: chk('set_nightEnabled'),
            workDayStart: document.getElementById('set_workDayStart').value,
            workDayEnd: document.getElementById('set_workDayEnd').value
        },
        processes: {
            requireApproval: chk('set_requireApproval'),
            autoRequest: chk('set_autoRequest'),
            autoPayThreshold: val('set_autoPayThreshold')
        },
        modules: {
            advances: chk('set_mod_advances'),
            requests: chk('set_mod_requests'),
            attendance: chk('set_mod_attendance'),
            schedule: chk('set_mod_schedule'),
            stats: chk('set_mod_stats')
        },
        structure: {
            currency: document.getElementById('set_currency').value,
            defaultView: document.getElementById('set_defaultView').value,
            departmentsEnabled: chk('set_departmentsEnabled')
        },
        integrations: {
            bitrixWebhook: document.getElementById('set_bitrixWebhook').value.trim(),
            bitrixChatId: document.getElementById('set_bitrixChatId').value.trim(),
            tgToken: document.getElementById('set_tgToken').value.trim(),
            tgChatId: document.getElementById('set_tgChatId').value.trim(),
            reportTarget: document.getElementById('set_reportTarget').value
        }
    };

    const companyName = document.getElementById('set_companyName').value.trim();
    if (!companyName) { showToast('❌ Название компании не может быть пустым'); return; }

    const profile = {
        name: companyName,
        contactEmail: document.getElementById('set_contactEmail').value.trim(),
        status: document.getElementById('set_status').value,
        plan: document.getElementById('set_plan').value,
        trialEndsAt: document.getElementById('set_trialEndsAt').value || '',
        limits: {
            maxEmployees: Math.max(0, parseInt(document.getElementById('set_maxEmployees').value) || 0),
            maxAdmins: Math.max(0, parseInt(document.getElementById('set_maxAdmins').value) || 0)
        },
        branding: {
            accentColor: document.getElementById('set_accentColor').value || '#ffb52e',
            logoEmoji: document.getElementById('set_logoEmoji').value.trim() || '🏢'
        }
    };

    try {
        await updateDoc(doc(db, 'companies', companyId), {
            ...profile,
            settings: newSettings,
            updatedAt: new Date().toISOString()
        });

        // ★ Настройки выплат (режим расчёта, аванс, остаток)
        const payrollDoc = {
            companyId: companyId,
            mode: document.getElementById('set_pay_rMode')?.value || 'weekly',
            periodStartDay: document.getElementById('set_pay_periodMode')?.value === 'custom'
                ? (parseInt(document.getElementById('set_pay_periodStartDay')?.value) || 1)
                : 1,
            advance: {
                enabled: document.getElementById('set_pay_advanceEnabled')?.checked !== false,
                basis: document.getElementById('set_pay_advanceBasis')?.value || 'percent',
                percent: parseFloat(document.getElementById('set_pay_advancePercent')?.value) || 0,
                fixedAmount: parseFloat(document.getElementById('set_pay_advanceFixed')?.value) || 0,
                day: parseInt(document.getElementById('set_pay_advanceDay')?.value) || 25,
                monthOffset: parseInt(document.getElementById('set_pay_advanceMonthOffset')?.value) || 0
            },
            remainder: {
                day: parseInt(document.getElementById('set_pay_remDay')?.value) || 10,
                monthOffset: parseInt(document.getElementById('set_pay_remMonthOffset')?.value) || 1
            },
            includeDebts: document.getElementById('set_pay_includeDebts')?.checked !== false,
            updatedAt: new Date().toISOString(),
            updatedBy: currentUser?.email || ''
        };
        await setDoc(doc(db, 'companyPayroll', companyId), payrollDoc, { merge: true });

        showToast('✅ Все настройки сохранены!');
        document.getElementById('settingsModal').classList.remove('active');
        loadData();
    } catch (e) { showToast('❌ Ошибка сохранения настроек: ' + e.message); }
};

// Приостановка / активация компании
window.toggleCompanyStatus = async () => {
    const companyId = document.getElementById('editCompanyId').value;
    const raw = allCompanies.find(x => x.id === companyId);
    if (!raw) return;
    const c = normalizeCompany(raw);
    const next = c.status === 'suspended' ? 'active' : 'suspended';
    const verb = next === 'suspended' ? 'приостановить' : 'активировать';
    if (!confirm(`Вы уверены, что хотите ${verb} компанию «${c.name}»?`)) return;

    try {
        await updateDoc(doc(db, 'companies', companyId), {
            status: next,
            updatedAt: new Date().toISOString()
        });
        // Обновляем локальную копию, чтобы кнопка и карточка сразу отразили статус
        raw.status = next;
        document.getElementById('set_status').value = next;
        const suspBtn = document.getElementById('toggleSuspendBtn');
        if (suspBtn) {
            const suspended = next === 'suspended';
            suspBtn.textContent = suspended ? '▶️ Активировать компанию' : '⏸️ Приостановить';
            suspBtn.className = suspended ? 'btn-ghost2' : 'btn-warn';
        }
        showToast(next === 'suspended' ? '⏸️ Компания приостановлена' : '▶️ Компания активирована');
        await loadData();
    } catch (e) { showToast('❌ Ошибка: ' + e.message); }
};

// Экспорт всех данных компании в JSON
window.exportCompanyData = async () => {
    const companyId = document.getElementById('editCompanyId').value;
    const raw = allCompanies.find(x => x.id === companyId);
    if (!raw) return;
    const c = normalizeCompany(raw);

    const collections = [
        'salaryEmployees', 'salaryWeeks', 'salarySettings', 'attendance',
        'salaryRequests', 'salaryAdvanceRequests', 'salaryAdvances', 'employeeSchedule',
        'salaryPeriods', 'companyPayroll'
    ];

    const btn = window.event?.target;
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Экспорт...'; }

    try {
        const payload = {
            exportedAt: new Date().toISOString(),
            company: raw,
            admins: allAdmins.filter(a => a.companyId === companyId),
            data: {}
        };

        for (const name of collections) {
            const snap = await getDocs(query(
                collection(db, name),
                where('companyId', '==', companyId)
            ));
            payload.data[name] = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        }

        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        const safeName = (c.name || 'company').replace(/[^\w\-а-яА-ЯёЁ]+/g, '_').slice(0, 40);
        a.href = url;
        a.download = `company_${safeName}_${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 3000);
    } catch (e) {
        showToast('❌ Ошибка экспорта: ' + e.message);
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = '📦 Экспорт данных (JSON)'; }
    }
};

// ============================================
// МОДАЛКА: ПОДТВЕРЖДЕНИЕ УДАЛЕНИЕ КОМПАНИИ
// ============================================
let deleteConfirmState = { companyId: null, companyName: '' };

window.openDeleteConfirm = (companyId) => {
    const cid = companyId || document.getElementById('editCompanyId')?.value;
    const raw = allCompanies.find(x => x.id === cid);
    const c = normalizeCompany(raw || { id: cid });
    deleteConfirmState = { companyId: cid, companyName: c.name || '' };
    document.getElementById('deleteConfirmTitle').textContent = '⚠️ Удалить компанию?';
    document.getElementById('deleteConfirmText').innerHTML =
        `Будут удалены все данные компании <b>${escapeHtml(c.name || cid)}</b>: сотрудники, недели, отметки, запросы, авансы, расписания и профили админов.<br>` +
        `Это действие <b style="color:var(--red)">НЕОБРАТИМО</b>. Рекомендуем сначала сделать экспорт.`;
    const inp = document.getElementById('deleteConfirmInput');
    if (inp) inp.value = '';
    const modal = document.getElementById('deleteConfirmModal');
    if (modal) modal.classList.add('active');
};

window.closeDeleteConfirm = () => {
    const modal = document.getElementById('deleteConfirmModal');
    if (modal) modal.classList.remove('active');
};

// ============================================
// УДАЛЕНИЕ КОМПАНИИ СО ВСЕМИ ДАННЫМИ (только создатель)
// ============================================
window.confirmDeleteCompany = async () => {
    const companyId = deleteConfirmState.companyId;
    const typed = (document.getElementById('deleteConfirmInput')?.value || '').trim();
    const raw = allCompanies.find(x => x.id === companyId);
    const c = normalizeCompany(raw || { id: companyId });

    if (typed !== (c.name || '')) {
        showToast('❌ Название не совпало. Удаление отменено.');
        return;
    }

    const btn = document.querySelector('#deleteConfirmModal .btn-danger');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Удаление...'; }

    const collections = [
        'salaryEmployees', 'salaryWeeks', 'salarySettings', 'attendance',
        'salaryRequests', 'salaryAdvanceRequests', 'salaryAdvances', 'employeeSchedule',
        'salaryPeriods', 'companyPayroll'
    ];

    try {
        for (const name of collections) {
            const snap = await getDocs(query(
                collection(db, name),
                where('companyId', '==', companyId)
            ));
            for (const d of snap.docs) {
                await deleteDoc(doc(db, name, d.id));
            }
        }

        // Профили админов этой компании
        for (const a of allAdmins.filter(x => x.companyId === companyId)) {
            await deleteDoc(doc(db, 'adminUsers', a.id));
        }

        await deleteDoc(doc(db, 'companies', companyId));
        showToast('✅ Компания и её данные удалены.');
        document.getElementById('settingsModal')?.classList.remove('active');
        document.getElementById('deleteConfirmModal')?.classList.remove('active');
        await loadData();
    } catch (e) {
        showToast('❌ Ошибка удаления: ' + e.message);
        if (btn) { btn.disabled = false; btn.textContent = '🗑️ Удалить'; }
    }
};

document.getElementById('deleteConfirmCancelBtn')?.addEventListener('click', () => window.closeDeleteConfirm());
document.getElementById('deleteConfirmBtn')?.addEventListener('click', async () => { await window.confirmDeleteCompany(); });

// ============================================
// МОДАЛКА: СОТРУДНИКИ КОМПАНИИ + НАСТРОЙКИ СОТРУДНИКА
// ============================================
let empModalState = { mode: 'list', companyId: null, employeeId: null };

window.closeEmpModal = () => {
    const modal = document.getElementById('empModal');
    if (modal) modal.classList.remove('active');
};

// Открыть админ-панель конкретной компании (создатель → глобальный админ всех)
window.openCompanyAdmin = (companyId) => {
    if (!companyId) return;
    window.location.href = `admin-dashboard.html?company=${encodeURIComponent(companyId)}`;
};

// Открыть список сотрудников конкретной компании (только свою тенанту!)
window.openCompanyEmployees = async (companyId, companyName) => {
    if (!companyId) return;
    document.getElementById('empModal').classList.add('active');
    document.getElementById('empModalCompanyId').value = companyId;
    document.getElementById('empModalTitle').textContent = '👥 Сотрудники компании';
    document.getElementById('empModalSub').textContent = companyName ? `Компания: ${companyName}` : `ID: ${companyId}`;
    const content = document.getElementById('empModalContent');
    const saveBtn = document.getElementById('empModalSaveBtn');
    const closeBtn = document.getElementById('empModalCloseBtn');
    if (saveBtn) saveBtn.style.display = 'none';
    if (closeBtn) closeBtn.style.display = 'block';

    content.innerHTML = '<div style="text-align:center; color:var(--mut); padding:20px;">Загрузка сотрудников...</div>';

    try {
        // ★ Запрос ТОЛЬКО по companyId — сотрудники чужой компании здесь не появятся
        const snap = await getDocs(query(collection(db, 'salaryEmployees'), where('companyId', '==', companyId)));
        const listEl = document.getElementById('empModalContent');
        if (snap.empty) {
            listEl.innerHTML = '<div style="text-align:center; color:var(--mut); padding:20px;">В этой компании пока нет сотрудников.</div>';
            return;
        }
        listEl.innerHTML = snap.docs.map(d => {
            const emp = { id: d.id, ...d.data() };
            return `
            <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:10px 0; border-bottom:1px solid var(--line);">
                <div>
                    <div style="font-weight:700; color:var(--txt);">${escapeHtml(emp.name || 'Без имени')}</div>
                    <div style="font-size:.75rem; color:var(--mut);">${escapeHtml(emp.phone || 'Нет телефона')} · PIN: ${escapeHtml(emp.pin || '—')} · ${escapeHtml(emp.adminEmail || '')}</div>
                </div>
                <button onclick="window.openCreatorEmployeeSettings('${emp.id}', '${companyId}')" class="btn btn-ghost" style="padding:8px 14px; border-radius:8px; border:1px solid var(--line); background:var(--bg2); color:var(--txt); cursor:pointer; font-size:.8rem; font-weight:700;">⚙️ Настройки</button>
            </div>
            `;
        }).join('');
    } catch (e) {
        document.getElementById('empModalContent').innerHTML = `<div style="text-align:center; color:var(--red); padding:20px;">❌ Ошибка загрузки: ${escapeHtml(e.message)}</div>`;
    }
};

// Открыть настройки конкретного сотрудника (через панель создателя)
window.openCreatorEmployeeSettings = async (employeeId, companyId) => {
    empModalState = { mode: 'settings', companyId, employeeId };
    document.getElementById('empModal').classList.add('active');
    document.getElementById('empModalTitle').textContent = '⚙️ Настройки сотрудника';
    document.getElementById('empModalSub').textContent = 'Ставки и параметры расчёта';
    const content = document.getElementById('empModalContent');
    const saveBtn = document.getElementById('empModalSaveBtn');
    const closeBtn = document.getElementById('empModalCloseBtn');
    if (saveBtn) saveBtn.style.display = 'block';
    if (closeBtn) closeBtn.style.display = 'block';

    content.innerHTML = '<div style="text-align:center; color:var(--mut); padding:20px;">Загрузка...</div>';

    try {
        const empDoc = await getDoc(doc(db, 'salaryEmployees', employeeId));
        const empData = empDoc.exists() ? empDoc.data() : {};
        const settingsDoc = await getDoc(doc(db, 'salarySettings', employeeId));
        const s = settingsDoc.exists() ? settingsDoc.data() : {};

        const base = { payType: 'daily', hourlyRate: 0, minHours: 1, rDay: 3000, rExtra: 3500, rOt1: 400, rOt2: 800, otLimit: 5, hpd: 8, sundayBonusEnabled: false, sundayBonusAmount: 1000 };
        const pick = (key, fallback) => (s[key] !== undefined && s[key] !== null && s[key] !== '') ? s[key] : fallback;

        const compRaw = allCompanies.find(c => c.id === companyId) || { id: companyId };
        const comp = normalizeCompany(compRaw);
        const currency = comp.structure?.currency || comp.finance?.currency || '₽';

        const sundayChecked = s.sundayBonusEnabled === true || pick('sundayBonusEnabled', base.sundayBonusEnabled) === true;

        document.getElementById('empModalContent').innerHTML = `
            <div style="font-size:0.8rem; color:var(--mut); margin-bottom:12px;">
                Сотрудник: <b style="color:var(--txt);">${escapeHtml(empData.name || employeeId)}</b>
                ${empData.phone ? `<span>· 📱 ${escapeHtml(empData.phone)}</span>` : ''}
            </div>
            <div class="settings-grid">
                <div class="field"><label>Тип оплаты</label><select id="set_payType"><option value="daily">По дням (оклад)</option><option value="hourly">Почасовая</option></select></div>
                <div class="field"><label>Ставка в час (${currency})</label><input type="number" id="set_hourlyRate" value="${pick('hourlyRate', base.hourlyRate)}" step="50" min="0"></div>
                <div class="field"><label>Мин. часов к оплате</label><input type="number" id="set_minHours" value="${pick('minHours', base.minHours)}" step="0.5" min="0"></div>
                <div class="field"><label>Базовая ставка (день 1-5), ${currency}</label><input type="number" id="set_rDay" value="${pick('rDay', base.rDay)}" step="100" min="0"></div>
                <div class="field"><label>Повышенная ставка (день 6-7), ${currency}</label><input type="number" id="set_rExtra" value="${pick('rExtra', base.rExtra)}" step="100" min="0"></div>
                <div class="field"><label>Переработка (до лимита), ${currency}/ч</label><input type="number" id="set_rOt1" value="${pick('rOt1', base.rOt1)}" step="50" min="0"></div>
                <div class="field"><label>Переработка (сверх лимита), ${currency}/ч</label><input type="number" id="set_rOt2" value="${pick('rOt2', base.rOt2)}" step="50" min="0"></div>
                <div class="field"><label>Лимит дешевой переработки, ч</label><input type="number" id="set_otLimit" value="${pick('otLimit', base.otLimit)}" step="0.5" min="0" max="24"></div>
                <div class="field"><label>Норма часов в день (HPD)</label><input type="number" id="set_hpd" value="${pick('hpd', base.hpd)}" step="0.5" min="0" max="24"></div>
            </div>
            <div style="border-top:1px solid var(--line); margin-top:12px; padding-top:12px;">
                <div style="font-size:.75rem; color:var(--mut); font-weight:600; margin-bottom:8px; text-transform:uppercase; letter-spacing:.05em;">🌟 Надбавка за работу в воскресенье</div>
                <div class="field" style="display:flex; align-items:center; gap:10px; margin-bottom:10px;">
                    <input type="checkbox" id="set_sundayBonusEnabled" ${sundayChecked ? 'checked' : ''} style="width:auto; cursor:pointer; transform:scale(1.3);">
                    <label for="set_sundayBonusEnabled" style="cursor:pointer; font-size:.9rem; color:var(--txt); margin:0;">Включить надбавку за воскресенье</label>
                </div>
                <div class="field">
                    <label>Сумма надбавки, ${currency}</label>
                    <input type="number" id="set_sundayBonusAmount" value="${pick('sundayBonusAmount', base.sundayBonusAmount)}" step="100" min="0">
                </div>
            </div>
            <div class="field" style="margin-top:12px;">
                <label>PIN-код сотрудника</label>
                <input type="text" id="set_pin" value="${empData.pin || ''}" maxlength="6" inputmode="numeric">
            </div>
        `;

        // Заполняем тип оплаты и ставки из сохранённых настроек
        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        setVal('set_payType', pick('payType', base.payType));
        setVal('set_hourlyRate', pick('hourlyRate', base.hourlyRate));
        setVal('set_minHours', pick('minHours', base.minHours));
    } catch (e) {
        document.getElementById('empModalContent').innerHTML = `<div style="text-align:center; color:var(--red); padding:20px;">❌ Ошибка загрузки: ${escapeHtml(e.message)}</div>`;
    }
};

window.saveCreatorEmployeeSettings = async () => {
    const employeeId = empModalState.employeeId;
    const companyId = empModalState.companyId;
    if (!employeeId) return;
    const data = {
        payType: document.getElementById('set_payType')?.value || 'daily',
        hourlyRate: parseFloat(document.getElementById('set_hourlyRate')?.value) || 0,
        minHours: parseFloat(document.getElementById('set_minHours')?.value) || 1,
        rDay: parseFloat(document.getElementById('set_rDay')?.value) || 3000,
        rExtra: parseFloat(document.getElementById('set_rExtra')?.value) || 3500,
        rOt1: parseFloat(document.getElementById('set_rOt1')?.value) || 400,
        rOt2: parseFloat(document.getElementById('set_rOt2')?.value) || 800,
        otLimit: parseFloat(document.getElementById('set_otLimit')?.value) || 5,
        hpd: parseFloat(document.getElementById('set_hpd')?.value) || 8,
        sundayBonusEnabled: document.getElementById('set_sundayBonusEnabled')?.checked || false,
        sundayBonusAmount: parseFloat(document.getElementById('set_sundayBonusAmount')?.value) || 1000,
        updatedAt: new Date().toISOString()
    };
    try {
        await setDoc(doc(db, 'salarySettings', employeeId), { companyId, ...data }, { merge: true });
        const pin = document.getElementById('set_pin')?.value.trim() || '';
        if (pin) await updateDoc(doc(db, 'salaryEmployees', employeeId), { pin });
        window.closeEmpModal();
        showToast('✅ Настройки сотрудника сохранены');
    } catch (e) {
        showToast('❌ Ошибка сохранения настроек: ' + e.message, true);
    }
};

function showToast(message, isError = false) {
    // Лёгкий красивый тост без внешних зависимостей
    let el = document.getElementById('creatorToast');
    if (!el) {
        el = document.createElement('div');
        el.id = 'creatorToast';
        el.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:var(--card);color:var(--txt);border:1px solid var(--line);border-radius:10px;padding:12px 20px;z-index:2000;box-shadow:0 8px 24px rgba(0,0,0,.4);font-weight:600;';
        document.body.appendChild(el);
    }
    el.textContent = message;
    el.style.background = isError ? 'rgba(229,72,77,.18)' : 'var(--card)';
    el.style.color = isError ? 'var(--red)' : 'var(--txt)';
    el.style.borderColor = isError ? 'rgba(229,72,77,.5)' : 'var(--line)';
    el.style.opacity = '1';
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, 2600);
}

// Открытие модалки добавления админа
window.openAdminModal = (companyId, companyName) => {
    // ★ Имя компании получаем по ID (а не из inline-onclick), чтобы название
    // с кавычками не ломало разметку и не могло внедрить скрипт.
    if (!companyName) {
        companyName = allCompanies.find(x => x.id === companyId)?.name || '';
    }
    document.getElementById('adminCompanyId').value = companyId;
    document.getElementById('adminModalCompName').textContent = 'Компания: ' + companyName;
    document.getElementById('newAdminEmail').value = '';
    document.getElementById('newAdminPassword').value = '';

    // Отрисовываем список текущих админов этой компании
    const compAdmins = allAdmins.filter(a => a.companyId === companyId);
    const listEl = document.getElementById('companyAdminsList');
    const rawComp = allCompanies.find(x => x.id === companyId);
    const norm = normalizeCompany(rawComp || {});
    const maxAdmins = norm.limits.maxAdmins;
    const full = maxAdmins > 0 && compAdmins.length >= maxAdmins;

    if (compAdmins.length === 0) {
        listEl.innerHTML = '<div style="color:var(--mut); font-size:0.8rem;">Пока нет админов</div>';
    } else {
        listEl.innerHTML = compAdmins.map(a => `
            <div class="admin-item">
                <span>👤 ${escapeHtml(a.email)}</span>
                <span style="display:flex; align-items:center; gap:8px;">
                    <span class="pill pill-plan">${escapeHtml(a.role || 'admin')}</span>
                    <button class="admin-remove" onclick="window.removeAdmin('${escapeHtml(a.id)}')">Удалить</button>
                </span>
            </div>
        `).join('');
    }
    if (maxAdmins > 0) {
        const usage = document.createElement('div');
        usage.style.cssText = 'font-size:0.7rem; color:var(--mut); margin-top:8px;';
        usage.textContent = `Использовано админов: ${compAdmins.length} из ${maxAdmins}`;
        listEl.appendChild(usage);
    }

    // Блокируем создание/привязку при достижении лимита
    document.getElementById('createAdminBtn').disabled = full;
    document.getElementById('createAdminBtn').style.opacity = full ? '0.5' : '1';
    document.getElementById('linkAdminBtn').disabled = full;
    document.getElementById('linkAdminBtn').style.opacity = full ? '0.5' : '1';

    window.switchAdminTab('new'); // Сбрасываем вкладку
    document.getElementById('adminModal').classList.add('active');
};

// Создание админа
document.getElementById('createAdminBtn').onclick = async () => {
    const email = document.getElementById('newAdminEmail').value.trim();
    const password = document.getElementById('newAdminPassword').value;
    const companyId = document.getElementById('adminCompanyId').value;

    if (!email || password.length < 6) {
        showToast('❌ Заполните email и пароль (от 6 символов)');
        return;
    }

    const maxAdmins = normalizeCompany(allCompanies.find(x => x.id === companyId) || {}).limits.maxAdmins;
    const adminsNow = allAdmins.filter(a => a.companyId === companyId).length;
    if (maxAdmins > 0 && adminsNow >= maxAdmins) {
        showToast(`⛔ Достигнут лимит администраторов (${maxAdmins}). Удалите лишнего или увеличьте лимит в настройках компании.`);
        return;
    }

    const btn = document.getElementById('createAdminBtn');
    btn.disabled = true; btn.textContent = '⏳ Создание...';

    // ★ Вторичное приложение создаём заранее и удаляем в finally — иначе при
    // любой ошибке (например, email занят) оно оставалось висеть в памяти,
    // и его нельзя было создать повторно с тем же именем.
    let secondaryApp = null;

    try {
        // Создаем вторичное приложение, чтобы не разлогинить Создателя
        secondaryApp = initializeApp(firebaseConfig, "Secondary" + Date.now());
        const secondaryAuth = getAuth(secondaryApp);

        // Создаем пользователя в Auth
        const userCredential = await createUserWithEmailAndPassword(secondaryAuth, email, password);
        const newUid = userCredential.user.uid;

        // Записываем профиль в базу
        await setDoc(doc(db, 'adminUsers', newUid), {
            email: email,
            companyId: companyId,
            role: 'admin',
            createdAt: new Date().toISOString()
        });

        showToast(`✅ Админ ${email} создан!`);
        document.getElementById('adminModal').classList.remove('active');
        loadData();
    } catch (error) {
        if (error.code === 'auth/email-already-in-use') {
            showToast('⚠️ Этот email уже зарегистрирован в системе! Переключаю на вкладку «Существующий».', true);
            window.switchAdminTab('link');
            document.getElementById('existingAdminEmail').value = email;
        } else {
            showToast('❌ Ошибка: ' + error.message, true);
        }
    } finally {
        // ★ Всегда удаляем временное приложение, даже если создание упало.
        if (secondaryApp) {
            try { await deleteApp(secondaryApp); } catch (e) { /* уже удалено */ }
        }
        btn.disabled = false; btn.textContent = '👤 Создать админа';
    }
};

window.switchAdminTab = (tab) => {
    const btnNew = document.getElementById('tabNewAdmin');
    const btnLink = document.getElementById('tabLinkAdmin');
    const blockNew = document.getElementById('adminCreateBlock');
    const blockLink = document.getElementById('adminLinkBlock');

    if (tab === 'new') {
        btnNew.style.background = 'var(--teal)'; btnNew.style.color = '#000'; btnNew.style.borderColor = 'var(--teal)';
        btnLink.style.background = 'transparent'; btnLink.style.color = 'var(--txt)'; btnLink.style.borderColor = 'var(--line)';
        blockNew.style.display = 'block';
        blockLink.style.display = 'none';
    } else {
        btnNew.style.background = 'transparent'; btnNew.style.color = 'var(--txt)'; btnNew.style.borderColor = 'var(--line)';
        btnLink.style.background = 'var(--teal)'; btnLink.style.color = '#000'; btnLink.style.borderColor = 'var(--teal)';
        blockNew.style.display = 'none';
        blockLink.style.display = 'block';
    }
};

// Логика привязки существующего
document.getElementById('linkAdminBtn').onclick = async () => {
    const uid = document.getElementById('existingAdminUid').value.trim();
    const email = document.getElementById('existingAdminEmail').value.trim();
    const companyId = document.getElementById('adminCompanyId').value;

    if (!uid || !email) { showToast('❌ Заполните UID и Email'); return; }

    const maxAdmins = normalizeCompany(allCompanies.find(x => x.id === companyId) || {}).limits.maxAdmins;
    const adminsNow = allAdmins.filter(a => a.companyId === companyId).length;
    const already = allAdmins.find(a => a.id === uid);
    if (!already && maxAdmins > 0 && adminsNow >= maxAdmins) {
        showToast(`⛔ Достигнут лимит администраторов (${maxAdmins}). Удалите лишнего или увеличьте лимит в настройках компании.`);
        return;
    }

    const btn = document.getElementById('linkAdminBtn');
    btn.disabled = true; btn.textContent = '⏳ Привязка...';

    try {
        await setDoc(doc(db, 'adminUsers', uid), {
            email: email,
            companyId: companyId,
            role: 'admin',
            createdAt: new Date().toISOString()
        }, { merge: true });

        showToast(`✅ Пользователь ${email} успешно привязан к компании!`);
        document.getElementById('adminModal').classList.remove('active');
        loadData();
    } catch (e) {
        showToast('❌ Ошибка: ' + e.message, true);
    } finally {
        btn.disabled = false; btn.textContent = '🔗 Привязать к компании';
    }
};

// Удаление админа из компании (профиль в Firestore; аккаунт Auth остаётся)
window.removeAdmin = async (uid) => {
    const admin = allAdmins.find(a => a.id === uid);
    if (!admin) return;
    if (admin.role === 'creator') {
        showToast('⛔ Нельзя удалить профиль создателя системы.', true);
        return;
    }
    if (!confirm(`Удалить админа ${admin.email} из компании?\n\nДоступ в админку будет закрыт. Аккаунт Firebase Auth останется — его можно привязать снова по UID.`)) return;

    try {
        await deleteDoc(doc(db, 'adminUsers', uid));
        showToast('🗑️ Админ удалён из компании');
        const companyId = document.getElementById('adminCompanyId').value;
        window.openAdminModal(companyId);
        await loadData();
    } catch (e) {
        showToast('❌ Ошибка удаления админа: ' + e.message, true);
    }
};
