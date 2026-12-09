// admin.js

import { firebaseConfig } from './config.js';
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { 
    getFirestore, 
    collection, doc, getDocs, addDoc, updateDoc, deleteDoc, 
    query, where, onSnapshot, getDoc 
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { 
    getAuth, 
    signInWithEmailAndPassword, 
    onAuthStateChanged, 
    signOut 
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";

// Импорт модуля аудита
import { initAudit, logAction } from './modules/audit.js';
import {
    normalizeCompany, isSuspended,
    normalizeCompanyId, LEGACY_FALLBACK_COMPANY_ID
} from './modules/company.js?v=20261203b';

// Инициализация
const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const auth = getAuth(app);
initAudit(app); // инициализируем аудит

let currentUser = null;

let currentCompanyId = null;
let currentCompany = null;         // ★ Нормализованная компания (лимиты, статус)
let currentEmployeesCount = 0;     // ★ Текущее число сотрудников компании
let isCreatorUser = false;         // ★ Создатель может выбрать компанию для сотрудника
let employeesUnsub = null;         // ★ Активная подписка на сотрудников (чтобы не дублировать)
let addCompaniesCache = [];        // ★ Список компаний для выбора в форме добавления
let currentProfileCompanyId = '';  // ★ Компания из профиля админа (эталон)
let legacyCompanyMode = false;     // ★ Legacy-админ работает в тенанте default
let employeesLegacyRetried = false;// ★ Защита от бесконечного retry при permission-denied

// ★ Экранирование пользовательских строк перед вставкой в innerHTML (XSS).
function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// ★ Ссылка на панель всегда должна содержать ?company=<id>.
// Если параметра нет — аккуратно добавляем его в адресную строку.
function ensureCompanyInUrl(companyId) {
    if (!companyId) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('company') !== companyId) {
        url.searchParams.set('company', companyId);
        window.history.replaceState({}, '', url.toString());
    }
}

// ★ Проверяет, что компания реально существует в коллекции companies.
// Нужно, чтобы ссылка вида ?company=global или ?company=<id сотрудника>
// не приводила к созданию «сотрудников в никуда».
async function companyExists(companyId) {
    if (!companyId) return false;
    try {
        const snap = await getDoc(doc(db, 'companies', companyId));
        return snap.exists();
    } catch (e) {
        console.warn('Не удалось проверить компанию:', e);
        return false;
    }
}

// ★ «global» — техническая заглушка, а не настоящая компания. Такие
// сотрудники должны быть переназначены в реальную компанию.
function isPlaceholderCompanyId(companyId) {
    return String(companyId || '').toLowerCase() === 'global';
}

// ★ Экран блокировки: попытка открыть чужую компанию или профиль без компании.
function showCompanyAccessBlock(message, linkHref, linkText) {
    document.body.innerHTML = `
        <div style="max-width:560px;margin:90px auto;text-align:center;padding:40px;border:1px solid rgba(229,72,77,.4);border-radius:16px;background:rgba(229,72,77,.06);font-family:var(--body);">
            <div style="font-size:3rem;">🔐</div>
            <h2 style="color:var(--red);margin:14px 0;">Доступ к компании закрыт</h2>
            <p style="color:var(--mut);line-height:1.6;">${escapeHtml(message)}</p>
            ${linkHref ? `<a href="${linkHref}" style="display:inline-block;margin-top:16px;padding:12px 20px;border-radius:10px;background:var(--amber);color:#241d10;font-weight:700;text-decoration:none;">${escapeHtml(linkText)}</a>` : ''}
        </div>`;
}

// ★ Компании с прежним (legacy) поведением: для них НЕ добавляем ?company=
// в ссылки и не меняем доступ. Сейчас это Kaudin_Igor.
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

// ★ Показывает компанию в шапке и ведёт «Расширенную панель» с ID компании.
// Для legacy-компаний (Kaudin_Igor) ничего не меняем.
function updateCompanyHeader(isLegacy) {
    if (isLegacy) return;
    const badge = document.getElementById('companyBadge');
    if (badge) {
        if (!currentCompanyId) {
            badge.style.display = 'none';
        } else {
            const name = currentCompany?.name || currentCompanyId || '';
            badge.innerHTML = `🏢 ${escapeHtml(name)} <span style="font-family:var(--mono);color:var(--mut);font-weight:400;">· ${escapeHtml(currentCompanyId)}</span>`;
            badge.style.display = 'inline-flex';
        }
    }
    const dashLink = document.getElementById('openDashboardLink');
    if (dashLink && currentCompanyId) {
        dashLink.href = 'admin-dashboard.html?company=' + encodeURIComponent(currentCompanyId);
    }
}

// ★ Показывает над формой добавления, в какую компанию попадёт сотрудник.
// Плашка нужна только Создателю (он выбирает компанию вручную).
// Обычный админ всегда работает в своей компании — плашку ему не показываем.
function updateAddFormCompanyBar() {
    const bar = document.getElementById('addFormCompanyBar');
    if (!bar) return;

    if (!isCreatorUser) {
        bar.style.display = 'none';
        return;
    }

    const nameEl = document.getElementById('addFormCompanyName');
    const idEl = document.getElementById('addFormCompanyId');
    const sel = document.getElementById('addCompanySelect');

    bar.style.display = 'flex';
    if (!currentCompanyId) {
        if (nameEl) nameEl.textContent = 'компания не выбрана';
        if (idEl) idEl.textContent = '';
    } else {
        if (nameEl) nameEl.textContent = currentCompany?.name || currentCompanyId;
        if (idEl) idEl.textContent = currentCompany?.name ? '(' + currentCompanyId + ')' : '';
    }

    // Создатель может явно выбрать компанию. Обычный админ — только своя.
    if (sel) {
        sel.style.display = isCreatorUser ? 'inline-block' : 'none';
        if (isCreatorUser && currentCompanyId) sel.value = currentCompanyId;
    }
}

// ★ Загружает список компаний для селектора (только создатель).
async function loadAddCompanyOptions() {
    const sel = document.getElementById('addCompanySelect');
    if (!sel || !isCreatorUser) return;
    try {
        const snap = await getDocs(collection(db, 'companies'));
        addCompaniesCache = snap.docs
            .map(d => ({ id: d.id, ...d.data() }))
            .sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id), 'ru'));
        sel.innerHTML = '<option value="">— выберите компанию —</option>' + addCompaniesCache
            .map(c => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name || c.id)}</option>`)
            .join('');
        if (currentCompanyId) sel.value = currentCompanyId;
        sel.onchange = () => selectCompanyForAdd(sel.value);
    } catch (e) {
        console.warn('Не удалось загрузить список компаний:', e);
    }
}

// ★ Переключение компании контекста прямо из формы добавления (создатель).
async function selectCompanyForAdd(companyId) {
    if (!companyId || companyId === currentCompanyId) return;
    currentCompanyId = companyId;
    try {
        const compSnap = await getDoc(doc(db, 'companies', companyId));
        currentCompany = normalizeCompany(compSnap.exists()
            ? { id: compSnap.id, ...compSnap.data() }
            : { id: companyId });
    } catch (e) {
        console.warn('Не удалось загрузить компанию:', e);
        currentCompany = normalizeCompany({ id: companyId });
    }

    const legacyCompany = isLegacyCompany(currentCompanyId, currentCompany?.name);
    legacyCompanyMode = legacyCompany;
    employeesLegacyRetried = false;
    if (!legacyCompany) ensureCompanyInUrl(currentCompanyId);

    updateCompanyHeader(legacyCompany);
    updateAddFormCompanyBar();

    // Перезагружаем список сотрудников уже выбранной компании
    const container = document.getElementById('employeeList');
    if (container) container.innerHTML = '<div class="loading">Загрузка...</div>';
    loadEmployees();
}

// ★ Определяет companyId непосредственно перед созданием сотрудника:
// приоритет — явный выбор в форме, затем текущая компания, затем профиль.
async function resolveTargetCompanyId() {
    const sel = document.getElementById('addCompanySelect');
    let target = (isCreatorUser && sel && sel.value) ? sel.value : currentCompanyId;

    if (!target && auth.currentUser) {
        try {
            const p = await getDoc(doc(db, 'adminUsers', auth.currentUser.uid));
            if (p.exists()) target = normalizeCompanyId(p.data().companyId) || '';
        } catch (e) {
            console.warn('Не удалось прочитать профиль для companyId:', e);
        }
    }

    if (!target) return '';

    // Подтягиваем актуальные данные компании (название, лимиты, статус).
    try {
        const compSnap = await getDoc(doc(db, 'companies', target));
        if (compSnap.exists()) {
            currentCompanyId = target;
            currentCompany = normalizeCompany({ id: compSnap.id, ...compSnap.data() });
        } else if (target !== currentProfileCompanyId || isPlaceholderCompanyId(target)) {
            // Явно выбранная/переданная в ссылке компания не существует —
            // не создаём сотрудника «в никуда».
            console.warn('Компания не найдена:', target);
            return '';
        }
    } catch (e) {
        console.warn('Не удалось проверить компанию перед созданием:', e);
    }

    return target;
}

// ============================================
// АВТОРИЗАЦИЯ
// ============================================

onAuthStateChanged(auth, async (user) => {
    if (user) {
        currentUser = user;
        
        try {
            // ★ Узнаем, к какой компании относится админ
            const profileSnap = await getDoc(doc(db, 'adminUsers', user.uid));
            if (!profileSnap.exists()) {
                alert('⛔ У вас нет профиля. Обратитесь к Создателю.');
                await signOut(auth);
                return;
            }

            const profile = profileSnap.data();
            const role = profile.role;
            // ★ companyId может быть строкой, ссылкой или объектом из старых
            // профилей — приводим к строке, иначе запрос в Firestore упадёт.
            const profileCompanyId = normalizeCompanyId(profile.companyId);
            const requestedCompany = new URLSearchParams(window.location.search).get('company') || '';
            isCreatorUser = role === 'creator';
            currentProfileCompanyId = profileCompanyId;

            // ★ Создатель может открыть любую компанию по ссылке, но только
            // если такая компания реально существует. Иначе параметр вроде
            // ?company=global или ?company=<ID сотрудника> игнорируем и
            // откатываемся к компании из профиля — иначе сотрудники попадут
            // в несуществующую «глобальную» компанию.
            // ★ Намеренно выставляем requestedCompany «тенево» — компания
            // загружается одним getDoc ниже, что экономит одно чтение.
            if (requestedCompany && role === 'creator') {
                currentCompanyId = requestedCompany;
            } else if (requestedCompany && requestedCompany === profileCompanyId) {
                currentCompanyId = requestedCompany;
            } else {
                currentCompanyId = profileCompanyId;
            }

            // ★ Загружаем компанию: статус (приостановка) и лимиты
            let companyDocExists = false;
            let legacyFallbackApplied = false;
            if (currentCompanyId) {
                try {
                    const compSnap = await getDoc(doc(db, 'companies', currentCompanyId));
                    companyDocExists = compSnap.exists();
                    currentCompany = normalizeCompany(compSnap.exists()
                        ? { id: compSnap.id, ...compSnap.data() }
                        : { id: currentCompanyId });
                } catch (e) {
                    console.warn('Не удалось загрузить компанию:', e);
                    currentCompany = normalizeCompany({ id: currentCompanyId });
                }
            }

            // ★ Legacy-совместимость (Kaudin_Igor и старые аккаунты).
            // Если у обычного админа нет companyId, он указывает на
            // несуществующую компанию или на заглушку «global» — работаем
            // с тенантом "default", где лежат данные до мультитенантности.
            if (!isCreatorUser && !companyDocExists) {
                currentCompanyId = LEGACY_FALLBACK_COMPANY_ID;
                currentCompany = normalizeCompany({ id: currentCompanyId });
                legacyFallbackApplied = true;
                try {
                    const legacySnap = await getDoc(doc(db, 'companies', currentCompanyId));
                    if (legacySnap.exists()) {
                        companyDocExists = true;
                        currentCompany = normalizeCompany({ id: legacySnap.id, ...legacySnap.data() });
                    }
                } catch (e) {
                    console.warn('Legacy-компания default недоступна:', e);
                }
            }

            // ★ Если создатель запросил несуществующую компанию — откатываемся на компанию из профиля.
            if (isCreatorUser && requestedCompany && !companyDocExists) {
                currentCompanyId = profileCompanyId;
                currentCompany = normalizeCompany({ id: currentCompanyId });
                if (currentCompanyId) {
                    try {
                        const compSnapFallback = await getDoc(doc(db, 'companies', currentCompanyId));
                        if (compSnapFallback.exists()) {
                            currentCompany = normalizeCompany({ id: compSnapFallback.id, ...compSnapFallback.data() });
                        }
                    } catch (e) { console.warn('Не удалось загрузить компанию (fallback):', e); }
                }
            }

            // ★ Если в профиле/ссылке оказалась заглушка «global»
            // (или несуществующая компания), не даём создавать «глобальных»
            // сотрудников: создатель выбирает реальную компанию, остальным
            // показываем понятное сообщение.
            if (currentCompanyId && !companyDocExists && isPlaceholderCompanyId(currentCompanyId)) {
                if (isCreatorUser) {
                    currentCompanyId = '';
                    currentCompany = null;
                } else {
                    showCompanyAccessBlock(
                        'Ваш профиль привязан к технической компании «global», а не к реальной. Обратитесь к Создателю — он назначит вас в компанию.',
                        '', ''
                    );
                    return;
                }
            }

            // ★ Kaudin_Igor оставляем с прежним поведением: не меняем ссылки
            // и не блокируем доступ по параметру company. Тенант "default" —
            // это legacy-тенант, для него тоже сохраняем прежний вид.
            const legacyCompany = legacyFallbackApplied
                || (!isCreatorUser && currentCompanyId === LEGACY_FALLBACK_COMPANY_ID)
                || isLegacyCompany(currentCompanyId, currentCompany?.name);
            legacyCompanyMode = legacyCompany;
            employeesLegacyRetried = false;
            console.log('[company]', {
                profileCompanyId: profile.companyId,
                resolvedCompanyId: currentCompanyId,
                legacy: legacyCompany
            });

            // ★ Попытка открыть чужую компанию (только для обычных админов,
            // и только для не-legacy компаний).
            if (!legacyCompany && requestedCompany && role !== 'creator' && requestedCompany !== profileCompanyId) {
                showCompanyAccessBlock(
                    'Ссылка ведёт в другую компанию. У вас нет доступа к её данным.',
                    profileCompanyId ? 'index.html?company=' + encodeURIComponent(profileCompanyId) : '',
                    'Перейти в свою компанию'
                );
                return;
            }

            // ★ Без компании админ не может работать — иначе данные «расплывутся».
            // Создателю разрешаем открыть панель и выбрать компанию в форме.
            if (!currentCompanyId && !isCreatorUser) {
                showCompanyAccessBlock(
                    'В вашем профиле не указана компания. Обратитесь к Создателю системы — он назначит вас в компанию.',
                    '', ''
                );
                return;
            }

            // ★ Ссылка на панель содержит ID компании (кроме legacy-компаний).
            if (currentCompanyId && !legacyCompany) ensureCompanyInUrl(currentCompanyId);

            const isCreator = profileSnap.data().role === 'creator';
            if (isSuspended(currentCompany) && !isCreator) {
                document.body.innerHTML = `
                    <div style="max-width:520px;margin:90px auto;text-align:center;padding:40px;border:1px solid rgba(229,72,77,.4);border-radius:16px;background:rgba(229,72,77,.06);">
                        <div style="font-size:3rem;">⏸️</div>
                        <h2 style="color:var(--red);margin:14px 0;">Компания приостановлена</h2>
                        <p style="color:var(--mut);line-height:1.6;">Управление сотрудниками временно недоступно. Обратитесь к владельцу системы.</p>
                    </div>`;
                await signOut(auth);
                return;
            }

            const authScreen = document.getElementById('authScreen');
            const adminContent = document.getElementById('adminContent');
            const userEmail = document.getElementById('userEmail');
            
            if (authScreen) { authScreen.classList.remove('active'); authScreen.style.display = 'none'; }
            if (adminContent) { adminContent.style.display = 'block'; }
            if (userEmail) { userEmail.textContent = '👤 ' + user.email; }

            updateCompanyHeader(legacyCompany);
            updateAddFormCompanyBar();
            await loadAddCompanyOptions();
            updateAddFormCompanyBar();
            loadEmployees();
        } catch (e) {
            console.error(e);
            alert('Ошибка: ' + e.message);
        }
    } else {
        const authScreen = document.getElementById('authScreen');
        const adminContent = document.getElementById('adminContent');
        
        if (authScreen) { authScreen.classList.add('active'); authScreen.style.display = 'block'; }
        if (adminContent) { adminContent.style.display = 'none'; }
    }
});

// Логин
const loginBtn = document.getElementById('loginBtn');
if (loginBtn) {
    loginBtn.addEventListener('click', async () => {
        const email = document.getElementById('loginEmail');
        const password = document.getElementById('loginPassword');
        const errorEl = document.getElementById('loginError');
        
        if (!email || !password) return;
        
        try {
            await signInWithEmailAndPassword(auth, email.value, password.value);
            if (errorEl) errorEl.textContent = '';
            showNotification('✅ Вход выполнен');
            await logAction('adminLogin', { email: email.value });
        } catch (error) {
            if (errorEl) errorEl.textContent = '❌ ' + error.message;
        }
    });
}

// Выход
const logoutBtn = document.getElementById('logoutBtn');
if (logoutBtn) {
    logoutBtn.addEventListener('click', () => {
        signOut(auth);
        logAction('adminLogout', {});
    });
}

// ============================================
// ЗАГРУЗКА СОТРУДНИКОВ
// ============================================
function loadEmployees() {
    if (!currentCompanyId) {
        const container = document.getElementById('employeeList');
        if (container) {
            container.innerHTML = '<div class="loading">Выберите компанию, чтобы увидеть сотрудников.</div>';
        }
        return;
    }

    // ★ Пересоздаём подписку, чтобы при смене компании не оставались
    // слушатели от предыдущей (иначе в списке смешаются сотрудники).
    if (employeesUnsub) {
        try { employeesUnsub(); } catch (e) {}
        employeesUnsub = null;
    }

    // ★ Запрашиваем ТОЛЬКО свою компанию
    const employeesRef = query(
        collection(db, 'salaryEmployees'),
        where('companyId', '==', currentCompanyId)
    );
    
    employeesUnsub = onSnapshot(employeesRef, (snapshot) => {
        currentEmployeesCount = snapshot.size;
        const container = document.getElementById('employeeList');
        if (!container) return;
        
        container.innerHTML = '';
        if (snapshot.empty) {
            container.innerHTML = '<div class="loading">Нет сотрудников. Добавьте первого!</div>';
            return;
        }
        
        snapshot.forEach((doc) => {
            const emp = { id: doc.id, ...doc.data() };
            const baseUrl = window.location.origin + window.location.pathname.replace(/\/[^\/]*$/, '/');
            // ★★★ ССЫЛКА ТЕПЕРЬ НА employee-view.html ★★★
            const employeeLink = baseUrl + 'employee-view.html?id=' + emp.id + (emp.companyId ? '&company=' + emp.companyId : '');

            const card = document.createElement('div');
            card.className = 'employee-card';
            card.innerHTML = `
                <div>
                    <div class="emp-name">${escapeHtml(emp.name) || 'Без имени'}</div>
                    <div class="emp-phone">📱 ${escapeHtml(emp.phone) || 'Нет телефона'}</div>
                </div>
                <div class="emp-pin">
                    <span style="font-size:.7rem; color:var(--mut);">PIN:</span>
                    <span class="pin-display" id="pinDisplay_${emp.id}">${escapeHtml(emp.pin) || '—'}</span>
                    <input type="text" class="pin-edit-input" id="pinEdit_${emp.id}" value="${escapeHtml(emp.pin)}" style="display:none;" maxlength="6" inputmode="numeric">
                    <button class="pin-btn" id="pinEditBtn_${emp.id}" data-id="${emp.id}" title="Редактировать PIN">✏️</button>
                    <button class="pin-btn generate" id="pinGenerateBtn_${emp.id}" data-id="${emp.id}" title="Сгенерировать PIN">🎲</button>
                    <button class="pin-btn save" id="pinSaveBtn_${emp.id}" data-id="${emp.id}" style="display:none;" title="Сохранить">💾</button>
                </div>
                <div class="emp-actions">
                    <button class="btn-copy-link" data-link="${employeeLink}">📋 Ссылка</button>
                    <button class="btn-checkin" data-id="${emp.id}" data-link="${baseUrl}checkin.html?employee=${emp.id}&company=${emp.companyId || ''}">🕐 Check-in</button>
                    <button class="btn-delete" onclick="window.deleteEmployee('${emp.id}')">🗑️</button>
                </div>
                <div class="link-hint">${employeeLink}</div>
                <div class="link-hint" id="checkinHint_${emp.id}">${baseUrl}checkin.html?employee=${emp.id}&company=${emp.companyId || ''}</div>
            `;
            container.appendChild(card);

            // Обработчики PIN
            const editBtn = card.querySelector(`#pinEditBtn_${emp.id}`);
            const generateBtn = card.querySelector(`#pinGenerateBtn_${emp.id}`);
            const saveBtn = card.querySelector(`#pinSaveBtn_${emp.id}`);
            const display = card.querySelector(`#pinDisplay_${emp.id}`);
            const input = card.querySelector(`#pinEdit_${emp.id}`);

            if (editBtn) {
                editBtn.addEventListener('click', () => {
                    if (display) display.style.display = 'none';
                    if (input) {
                        input.style.display = 'inline-block';
                        input.value = emp.pin || '';
                        input.focus();
                    }
                    editBtn.style.display = 'none';
                    if (saveBtn) saveBtn.style.display = 'inline-block';
                });
            }

            if (generateBtn) {
                generateBtn.addEventListener('click', async () => {
                    const newPin = await generateUniquePin();
                    await updateEmployeePin(emp.id, newPin);
                    if (display) display.textContent = newPin;
                    emp.pin = newPin;
                    showNotification('✅ PIN обновлён');
                    await logAction('generatePin', { employeeId: emp.id, newPin });
                });
            }

            if (saveBtn) {
                saveBtn.addEventListener('click', async () => {
                    if (!input) return;
                    const newPin = input.value.trim();
                    if (!newPin || newPin.length < 3) {
                        showNotification('❌ PIN должен содержать минимум 3 символа', true);
                        return;
                    }
                    await updateEmployeePin(emp.id, newPin);
                    if (display) {
                        display.textContent = newPin;
                        display.style.display = 'inline-block';
                    }
                    emp.pin = newPin;
                    input.style.display = 'none';
                    if (editBtn) editBtn.style.display = 'inline-block';
                    saveBtn.style.display = 'none';
                    showNotification('✅ PIN сохранён');
                    await logAction('editPin', { employeeId: emp.id, newPin });
                });
            }

            const copyBtn = card.querySelector('.btn-copy-link');
            if (copyBtn) {
                copyBtn.addEventListener('click', function() {
                    copyToClipboard(this.dataset.link, this);
                });
            }

            const checkinBtn = card.querySelector('.btn-checkin');
            if (checkinBtn) {
                checkinBtn.addEventListener('click', () => {
                    window.open(checkinBtn.dataset.link, '_blank');
                });
            }
        });
    }, (error) => {
        console.error('Ошибка загрузки сотрудников:', error);

        // ★ Если Firestore не пускает к компании из профиля, у legacy-админа
        // один раз пробуем тенант "default" (там лежат старые данные).
        const canRetryLegacy = error && error.code === 'permission-denied'
            && !isCreatorUser
            && !employeesLegacyRetried
            && currentCompanyId !== LEGACY_FALLBACK_COMPANY_ID
            && (legacyCompanyMode || !currentProfileCompanyId
                || currentProfileCompanyId === LEGACY_FALLBACK_COMPANY_ID);

        if (canRetryLegacy) {
            employeesLegacyRetried = true;
            legacyCompanyMode = true;
            currentCompanyId = LEGACY_FALLBACK_COMPANY_ID;
            currentCompany = normalizeCompany({ id: currentCompanyId });
            const container = document.getElementById('employeeList');
            if (container) container.innerHTML = '<div class="loading">Загрузка...</div>';
            loadEmployees();
            return;
        }

        const container = document.getElementById('employeeList');
        if (container) {
            container.innerHTML = '<div class="loading" style="color:var(--red);">Не удалось загрузить сотрудников: нет доступа к компании. Обратитесь к Создателю.</div>';
        }
        showNotification('❌ Нет доступа к сотрудникам компании. Проверьте companyId в профиле или опубликуйте правила Firestore.', true);
    });
}

// ============================================
// PIN ФУНКЦИИ
// ============================================
function generatePin() {
    return String(Math.floor(100 + Math.random() * 900));
}

// ★ Генерация PIN, уникального ВНУТРИ компании (тенантии).
// Проверяем уже занятые PINы в рамках текущей компании.
async function generateUniquePin(companyId = currentCompanyId) {
    try {
        const snapshot = await getDocs(query(
            collection(db, 'salaryEmployees'),
            where('companyId', '==', companyId)
        ));
        const taken = new Set();
        snapshot.forEach(d => { if (d.data().pin) taken.add(d.data().pin); });
        for (let i = 0; i < 50; i++) {
            const pin = String(Math.floor(100 + Math.random() * 900));
            if (!taken.has(pin)) return pin;
        }
        for (let i = 0; i < 500; i++) {
            const pin = String(Math.floor(1000 + Math.random() * 9000));
            if (!taken.has(pin)) return pin;
        }
    } catch (e) { console.warn('Не удалось проверить уникальность PIN:', e); }
    return String(Math.floor(100 + Math.random() * 900));
}

async function updateEmployeePin(employeeId, pin) {
    try {
        await updateDoc(doc(db, 'salaryEmployees', employeeId), { pin: pin });
        return true;
    } catch (error) {
        console.error('Ошибка обновления PIN:', error);
        showNotification('❌ Ошибка: ' + error.message, true);
        return false;
    }
}

// ============================================
// ГЕНЕРАЦИЯ PIN ДЛЯ ВСЕХ
// ============================================
const generateAllPinsBtn = document.getElementById('generateAllPinsBtn');
if (generateAllPinsBtn) {
    generateAllPinsBtn.addEventListener('click', async () => {
        const btn = document.getElementById('generateAllPinsBtn');
        if (!btn) return;
        
        btn.disabled = true;
        btn.textContent = '⏳ ...';

        try {
            const snapshot = await getDocs(query(collection(db, 'salaryEmployees'), where('companyId', '==', currentCompanyId)));
            const missingPin = [];
            snapshot.forEach(doc => {
                const data = doc.data();
                if (!data.pin) {
                    missingPin.push({ id: doc.id, name: data.name });
                }
            });

            if (missingPin.length === 0) {
                showNotification('✅ У всех сотрудников уже есть PIN');
                btn.disabled = false;
                btn.textContent = '🔢 PIN для всех';
                return;
            }

            if (!confirm(`Найдено ${missingPin.length} сотрудников без PIN. Сгенерировать для них PIN?\n\n${missingPin.map(e => e.name).join(', ')}`)) {
                btn.disabled = false;
                btn.textContent = '🔢 PIN для всех';
                return;
            }

            let updated = 0;
            for (const emp of missingPin) {
                const newPin = await generateUniquePin();
                await updateEmployeePin(emp.id, newPin);
                updated++;
                await logAction('generatePinForAll', { employeeId: emp.id, name: emp.name, newPin });
            }

            showNotification(`✅ Сгенерировано PIN для ${updated} сотрудников`);
        } catch (error) {
            showNotification('❌ Ошибка: ' + error.message, true);
        } finally {
            btn.disabled = false;
            btn.textContent = '🔢 PIN для всех';
        }
    });
}

// ============================================
// ДОБАВЛЕНИЕ СОТРУДНИКА
// ============================================
const addBtn = document.getElementById('addBtn');
if (addBtn) {
    addBtn.addEventListener('click', async () => {
        const nameInput = document.getElementById('empName');
        const phoneInput = document.getElementById('empPhone');
        
        if (!nameInput || !phoneInput) return;
        
        const name = nameInput.value.trim();
        const phone = phoneInput.value.trim();

        if (!name || !phone) {
            showNotification('❌ Заполните все поля!', true);
            return;
        }
        if (!auth.currentUser) {
            showNotification('❌ Вы не авторизованы!', true);
            return;
        }

        // ★ Определяем компанию заново прямо перед созданием (а не полагаемся
        // на значение, загруженное при входе). Это исключает «глобальных»
        // сотрудников без companyId.
        const targetCompanyId = await resolveTargetCompanyId();

        // ★ Без компании сотрудника создавать нельзя — иначе получится
        // «сирота» без companyId, который не виден ни одной компании.
        if (!targetCompanyId) {
            showNotification('❌ Не удалось определить компанию. Выберите компанию или обратитесь к Создателю.', true);
            return;
        }

        // ★ Лимит сотрудников по тарифу компании (0 = без лимита)
        const maxEmployees = currentCompany?.limits?.maxEmployees || 0;
        if (maxEmployees > 0 && currentEmployeesCount >= maxEmployees) {
            showNotification(`⛔ Достигнут лимит сотрудников (${maxEmployees}). Обратитесь к владельцу системы.`, true);
            return;
        }

        addBtn.disabled = true;
        addBtn.textContent = '⏳ ...';

        try {
            const newPin = await generateUniquePin(targetCompanyId);
            const docRef = await addDoc(collection(db, 'salaryEmployees'), {
                name: name,
                phone: phone,
                pin: newPin,
                companyId: targetCompanyId,
                createdAt: new Date().toISOString(),
                adminId: auth.currentUser.uid,
                adminEmail: auth.currentUser.email
            });

            // ★ Страховка: гарантируем companyId в документе даже если запись
            // когда-либо создастся без него (defense-in-depth).
            try {
                await updateDoc(docRef, { companyId: targetCompanyId });
            } catch (e) {
                console.warn('Не удалось подтвердить companyId:', e);
            }

            const companyLabel = currentCompany?.name || targetCompanyId;
            nameInput.value = '';
            phoneInput.value = '';
            showNotification(`✅ Сотрудник добавлен в «${companyLabel}»! PIN: ${newPin}`);
            await logAction('addEmployee', { 
                employeeId: docRef.id, 
                name, 
                phone, 
                pin: newPin,
                companyId: targetCompanyId,
                adminId: auth.currentUser.uid,
                adminEmail: auth.currentUser.email
            });
        } catch (error) {
            showNotification('❌ Ошибка: ' + error.message, true);
        } finally {
            addBtn.disabled = false;
            addBtn.textContent = '➕ Добавить';
        }
    });
}

// ============================================
// УДАЛЕНИЕ СОТРУДНИКА
// ============================================
window.deleteEmployee = async (id) => {
    if (!confirm('🗑️ Удалить сотрудника и все его данные?')) return;
    try {
        const empRef = doc(db, 'salaryEmployees', id);
        const empSnap = await getDoc(empRef);
        const empData = empSnap.exists() ? empSnap.data() : null;
        const empName = empData ? empData.name : id;

        // ★ Все запросы обязательно ограничиваем companyId — иначе Firestore
        // отклонит выборку по правилам безопасности (query not bounded by rules).
        // Заодно удаляем ВСЕ связанные коллекции, чтобы не оставлять «сирот».
        const scoped = (name) => query(
            collection(db, name),
            where('employeeId', '==', id),
            where('companyId', '==', currentCompanyId)
        );

        const weeksSnap = await getDocs(scoped('salaryWeeks'));
        for (const d of weeksSnap.docs) await deleteDoc(d.ref);

        const advSnap = await getDocs(scoped('salaryAdvances'));
        for (const d of advSnap.docs) await deleteDoc(d.ref);

        const attSnap = await getDocs(scoped('attendance'));
        for (const d of attSnap.docs) await deleteDoc(d.ref);

        const reqSnap = await getDocs(scoped('salaryRequests'));
        for (const d of reqSnap.docs) await deleteDoc(d.ref);

        const advReqSnap = await getDocs(scoped('salaryAdvanceRequests'));
        for (const d of advReqSnap.docs) await deleteDoc(d.ref);

        const schedSnap = await getDocs(scoped('employeeSchedule'));
        for (const d of schedSnap.docs) await deleteDoc(d.ref);

        const periodSnap = await getDocs(scoped('salaryPeriods'));
        for (const d of periodSnap.docs) await deleteDoc(d.ref);

        const settingsRef = doc(db, 'salarySettings', id);
        await deleteDoc(settingsRef).catch(() => {});

        const debtRef = doc(db, 'companyDebt', id);
        await deleteDoc(debtRef).catch(() => {});

        await deleteDoc(empRef);

        showNotification('🗑️ Удалено');
        await logAction('deleteEmployee', { 
            employeeId: id, 
            name: empName,
            deletedWeeks: weeksSnap.size,
            deletedAdvances: advSnap.size,
            deletedAttendance: attSnap.size
        });
    } catch (error) {
        showNotification('❌ Ошибка: ' + error.message, true);
    }
};

// ============================================
// ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ
// ============================================
function showNotification(message, isError = false) {
    const el = document.getElementById('notification');
    if (!el) return;
    el.textContent = message;
    el.className = 'notification show';
    if (isError) el.classList.add('error');
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.remove('show'), 3000);
}

async function copyToClipboard(text, btnElement) {
    try {
        await navigator.clipboard.writeText(text);
        const original = btnElement.textContent;
        btnElement.textContent = '✅ Скопировано!';
        setTimeout(() => btnElement.textContent = original, 2000);
        showNotification('✅ Ссылка скопирована');
    } catch (e) {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        const original = btnElement.textContent;
        btnElement.textContent = '✅ Скопировано!';
        setTimeout(() => btnElement.textContent = original, 2000);
        showNotification('✅ Ссылка скопирована');
    }
}

console.log('✅ Админ-панель загружена');