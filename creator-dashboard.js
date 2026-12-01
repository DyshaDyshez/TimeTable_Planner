import { firebaseConfig } from './config.js';
import { initializeApp, deleteApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { 
    getFirestore, collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, query, where
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { 
    getAuth, onAuthStateChanged, signOut, createUserWithEmailAndPassword 
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import {
    normalizeCompany, DEFAULT_COMPANY_SETTINGS, limitText,
    COMPANY_STATUS_LABELS, COMPANY_PLAN_LABELS, lightenHex
} from './modules/company.js';

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const auth = getAuth(app);

let allCompanies = [];
let allAdmins = [];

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
    if (!user) { window.location.href = 'index.html'; return; }
    
    // ★ Читаем СВОЙ профиль по uid (а не поиск по email). Это и корректнее
    // (email может быть неуникален), и совместимо с правилами безопасности.
    try {
        const pSnap = await getDoc(doc(db, 'adminUsers', user.uid));
        if (!pSnap.exists() || pSnap.data().role !== 'creator') {
            alert('⛔ Доступ только для Создателя');
            window.location.href = 'admin-dashboard.html';
            return;
        }
        loadData();
    } catch (e) {
        alert('Ошибка доступа: ' + e.message);
        window.location.href = 'index.html';
    }
});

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
                    <button class="btn-settings" onclick="window.openSettings('${escapeHtml(c.id)}')">⚙️ Настройки</button>
                    <button class="btn-add-admin" onclick="window.openAdminModal('${escapeHtml(c.id)}')">👤 + Админ</button>
                </div>
            </div>
        `;
    }).join('');
}

// Создание компании
document.getElementById('createCompanyBtn').onclick = async () => {
    const name = document.getElementById('newCompanyName').value.trim();
    if (!name) return alert('Введите название');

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
window.openSettings = (companyId) => {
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
    if (!companyName) return alert('Название компании не может быть пустым');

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
        alert('✅ Все настройки сохранены!');
        document.getElementById('settingsModal').classList.remove('active');
        loadData();
    } catch (e) { alert('Ошибка: ' + e.message); }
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
    } catch (e) { alert('Ошибка: ' + e.message); }
};

// Экспорт всех данных компании в JSON
window.exportCompanyData = async () => {
    const companyId = document.getElementById('editCompanyId').value;
    const raw = allCompanies.find(x => x.id === companyId);
    if (!raw) return;
    const c = normalizeCompany(raw);

    const collections = [
        'salaryEmployees', 'salaryWeeks', 'salarySettings', 'attendance',
        'salaryRequests', 'salaryAdvanceRequests', 'salaryAdvances', 'employeeSchedule'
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
        alert('Ошибка экспорта: ' + e.message);
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = '📦 Экспорт данных (JSON)'; }
    }
};

// Удаление компании со всеми данными (только создатель)
window.deleteCompany = async () => {
    const companyId = document.getElementById('editCompanyId').value;
    const raw = allCompanies.find(x => x.id === companyId);
    if (!raw) return;
    const c = normalizeCompany(raw);

    const typed = prompt(
        `⚠️ УДАЛЕНИЕ КОМПАНИИ «${c.name}»\n\n` +
        `Будут удалены: сотрудники, недели, отметки, запросы, авансы, расписания и профили админов.\n` +
        `Это действие НЕОБРАТИМО. Рекомендуем сначала сделать экспорт.\n\n` +
        `Введите название компании для подтверждения:`
    );
    if (typed === null) return;
    if (typed.trim() !== c.name) {
        alert('Название не совпало. Удаление отменено.');
        return;
    }

    const btn = document.querySelector('.danger-zone .btn-danger');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Удаление...'; }

    const collections = [
        'salaryEmployees', 'salaryWeeks', 'salarySettings', 'attendance',
        'salaryRequests', 'salaryAdvanceRequests', 'salaryAdvances', 'employeeSchedule'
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
        alert('✅ Компания и её данные удалены.');
        document.getElementById('settingsModal').classList.remove('active');
        await loadData();
    } catch (e) {
        alert('Ошибка удаления: ' + e.message);
        if (btn) { btn.disabled = false; btn.textContent = '🗑️ Удалить компанию'; }
    }
};

function showToast(message) {
    // Лёгкий тост без внешних зависимостей
    let el = document.getElementById('creatorToast');
    if (!el) {
        el = document.createElement('div');
        el.id = 'creatorToast';
        el.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:var(--card);color:var(--txt);border:1px solid var(--line);border-radius:10px;padding:12px 20px;z-index:2000;box-shadow:0 8px 24px rgba(0,0,0,.4);font-weight:600;';
        document.body.appendChild(el);
    }
    el.textContent = message;
    el.style.opacity = '1';
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, 2200);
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
        return alert('Заполните email и пароль (от 6 символов)');
    }

    const maxAdmins = normalizeCompany(allCompanies.find(x => x.id === companyId) || {}).limits.maxAdmins;
    const adminsNow = allAdmins.filter(a => a.companyId === companyId).length;
    if (maxAdmins > 0 && adminsNow >= maxAdmins) {
        return alert(`⛔ Достигнут лимит администраторов (${maxAdmins}). Удалите лишнего или увеличьте лимит в настройках компании.`);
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

        alert(`✅ Админ ${email} создан!`);
        document.getElementById('adminModal').classList.remove('active');
        loadData();
    } catch (error) {
        if (error.code === 'auth/email-already-in-use') {
            alert('⚠️ Этот email уже зарегистрирован в системе!\n\nПереключаю на вкладку "Существующий". Вам нужно ввести UID этого пользователя из Firebase Console.');
            window.switchAdminTab('link');
            document.getElementById('existingAdminEmail').value = email;
        } else {
            alert('Ошибка: ' + error.message);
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

    if (!uid || !email) return alert('Заполните UID и Email');

    const maxAdmins = normalizeCompany(allCompanies.find(x => x.id === companyId) || {}).limits.maxAdmins;
    const adminsNow = allAdmins.filter(a => a.companyId === companyId).length;
    const already = allAdmins.find(a => a.id === uid);
    if (!already && maxAdmins > 0 && adminsNow >= maxAdmins) {
        return alert(`⛔ Достигнут лимит администраторов (${maxAdmins}). Удалите лишнего или увеличьте лимит в настройках компании.`);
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

        alert(`✅ Пользователь ${email} успешно привязан к компании!`);
        document.getElementById('adminModal').classList.remove('active');
        loadData();
    } catch (e) {
        alert('Ошибка: ' + e.message);
    } finally {
        btn.disabled = false; btn.textContent = '🔗 Привязать к компании';
    }
};

// Удаление админа из компании (профиль в Firestore; аккаунт Auth остаётся)
window.removeAdmin = async (uid) => {
    const admin = allAdmins.find(a => a.id === uid);
    if (!admin) return;
    if (admin.role === 'creator') {
        return alert('⛔ Нельзя удалить профиль создателя системы.');
    }
    if (!confirm(`Удалить админа ${admin.email} из компании?\n\nДоступ в админку будет закрыт. Аккаунт Firebase Auth останется — его можно привязать снова по UID.`)) return;

    try {
        await deleteDoc(doc(db, 'adminUsers', uid));
        showToast('🗑️ Админ удалён из компании');
        const companyId = document.getElementById('adminCompanyId').value;
        window.openAdminModal(companyId);
        await loadData();
    } catch (e) {
        alert('Ошибка удаления админа: ' + e.message);
    }
};
