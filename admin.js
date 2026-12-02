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
import { normalizeCompany, isSuspended } from './modules/company.js';

// Инициализация
const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const auth = getAuth(app);
initAudit(app); // инициализируем аудит

let currentUser = null;

let currentCompanyId = null;
let currentCompany = null;         // ★ Нормализованная компания (лимиты, статус)
let currentEmployeesCount = 0;     // ★ Текущее число сотрудников компании

// ★ Экранирование пользовательских строк перед вставкой в innerHTML (XSS).
function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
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
            if (profileSnap.exists()) {
                currentCompanyId = profileSnap.data().companyId;
                // ★ Создатель может открыть панель конкретной компании через ?company=ID
                // (например, из карточки компании в панели Создателя). Обычный админ
                // не может переключиться на чужую компанию через URL.
                const requestedCompany = new URLSearchParams(window.location.search).get('company');
                const role = profileSnap.data().role;
                if (requestedCompany && (role === 'creator' || requestedCompany === currentCompanyId)) {
                    currentCompanyId = requestedCompany;
                }
            } else {
                alert('⛔ У вас нет профиля. Обратитесь к Создателю.');
                await signOut(auth);
                return;
            }

            // ★ Загружаем компанию: статус (приостановка) и лимиты
            if (currentCompanyId) {
                try {
                    const compSnap = await getDoc(doc(db, 'companies', currentCompanyId));
                    currentCompany = normalizeCompany(compSnap.exists()
                        ? { id: compSnap.id, ...compSnap.data() }
                        : { id: currentCompanyId });
                } catch (e) {
                    console.warn('Не удалось загрузить компанию:', e);
                    currentCompany = normalizeCompany({ id: currentCompanyId });
                }
            }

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
    if (!currentCompanyId) return; // Ждем загрузки компании

    // ★ Запрашиваем ТОЛЬКО свою компанию
    const employeesRef = query(
        collection(db, 'salaryEmployees'),
        where('companyId', '==', currentCompanyId)
    );
    
    onSnapshot(employeesRef, (snapshot) => {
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
async function generateUniquePin() {
    try {
        const snapshot = await getDocs(query(
            collection(db, 'salaryEmployees'),
            where('companyId', '==', currentCompanyId)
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

        // ★ Без компании сотрудника создавать нельзя — иначе получится
        // «сирота» без companyId, который не виден ни одной компании.
        if (!currentCompanyId) {
            showNotification('❌ У вас не назначена компания. Создание сотрудника недоступно — обратитесь к Создателю.', true);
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
            const newPin = await generateUniquePin();
            const docRef = await addDoc(collection(db, 'salaryEmployees'), {
                name: name,
                phone: phone,
                pin: newPin,
                companyId: currentCompanyId,
                createdAt: new Date().toISOString(),
                adminId: auth.currentUser.uid,
                adminEmail: auth.currentUser.email
            });
            nameInput.value = '';
            phoneInput.value = '';
            showNotification(`✅ Сотрудник добавлен! PIN: ${newPin}`);
            await logAction('addEmployee', { 
                employeeId: docRef.id, 
                name, 
                phone, 
                pin: newPin,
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