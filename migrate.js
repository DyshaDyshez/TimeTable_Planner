// migrate.js
// Утилита для Создателя: проставляет companyId в «старые» документы,
// у которых его нет. Без этого админ компании не увидит legacy-данные,
// т.к. выборки теперь фильтруются по companyId.
//
// Запускать ТОЛЬКО из панели Создателя (проверка role === 'creator').

import { firebaseConfig } from './config.js';
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import {
    getFirestore, collection, doc, getDocs, getDoc, writeBatch
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import {
    getAuth, onAuthStateChanged, signOut
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const auth = getAuth(app);

// Коллекции с данными компаний и способ извлечения employeeId из документа.
const TARGETS = [
    { name: 'salaryWeeks',           getEmployeeId: (id, d) => d.employeeId || id.split('_')[0] },
    { name: 'salarySettings',        getEmployeeId: (id, d) => d.employeeId || id },
    { name: 'attendance',            getEmployeeId: (id, d) => d.employeeId },
    { name: 'salaryRequests',        getEmployeeId: (id, d) => d.employeeId },
    { name: 'salaryAdvanceRequests', getEmployeeId: (id, d) => d.employeeId },
    { name: 'salaryAdvances',        getEmployeeId: (id, d) => d.employeeId },
    { name: 'employeeSchedule',      getEmployeeId: (id, d) => d.employeeId || id.split('_')[0] }
];

const logEl = () => document.getElementById('migrateLog');
const statusEl = () => document.getElementById('migrateStatus');

function log(msg, cls = '') {
    const el = logEl();
    if (!el) return;
    const line = document.createElement('div');
    line.textContent = msg;
    if (cls) line.className = cls;
    el.appendChild(line);
    el.scrollTop = el.scrollHeight;
}

function setStatus(text, ok = true) {
    const el = statusEl();
    if (!el) return;
    el.textContent = text;
    el.style.color = ok ? 'var(--teal)' : 'var(--red)';
}

// ---------- Проверка Создателя ----------
onAuthStateChanged(auth, async (user) => {
    if (!user) { window.location.href = 'index.html'; return; }
    try {
        const snap = await getDoc(doc(db, 'adminUsers', user.uid));
        if (!snap.exists() || snap.data().role !== 'creator') {
            alert('⛔ Доступ только для Создателя');
            window.location.href = 'admin-dashboard.html';
            return;
        }
        document.getElementById('migrateApp').style.display = 'block';
        document.getElementById('whoami').textContent = '👤 ' + user.email;
        document.getElementById('logoutBtn').onclick = () => signOut(auth);
    } catch (e) {
        alert('Ошибка доступа: ' + e.message);
        window.location.href = 'index.html';
    }
});

// ---------- Сканирование ----------
async function scan() {
    logEl().innerHTML = '';
    setStatus('Сканирование…');

    // Карта employeeId -> companyId по сотрудникам
    const empSnap = await getDocs(collection(db, 'salaryEmployees'));
    const empToCompany = {};
    let empWithoutCompany = 0;
    empSnap.forEach(d => {
        const cid = d.data().companyId;
        if (cid) empToCompany[d.id] = cid;
        else empWithoutCompany++;
    });
    log(`👥 Сотрудников: ${empSnap.size}, без companyId: ${empWithoutCompany}`);

    const plan = [];       // { coll, docId, companyId }
    const unresolved = []; // { coll, docId, reason }
    let alreadyOk = 0;

    for (const target of TARGETS) {
        const snap = await getDocs(collection(db, target.name));
        let need = 0;
        snap.forEach(d => {
            const data = d.data();
            if (data.companyId) { alreadyOk++; return; }
            const empId = target.getEmployeeId(d.id, data);
            const cid = empId ? empToCompany[empId] : null;
            if (cid) {
                plan.push({ coll: target.name, docId: d.id, companyId: cid });
                need++;
            } else {
                unresolved.push({ coll: target.name, docId: d.id, reason: empId ? 'сотрудник без companyId' : 'не найден employeeId' });
            }
        });
        log(`📦 ${target.name}: всего ${snap.size}, к миграции ${need}`);
    }

    log(`\n✅ Уже с companyId: ${alreadyOk}`);
    log(`🛠️ Нужно обновить: ${plan.length}`, 'ok');
    if (unresolved.length) {
        log(`⚠️ Не удалось определить компанию: ${unresolved.length}`, 'warn');
        unresolved.slice(0, 50).forEach(u => log(`   • ${u.coll}/${u.docId} — ${u.reason}`, 'warn'));
        if (unresolved.length > 50) log('   … и ещё ' + (unresolved.length - 50));
    }

    window.__migratePlan = plan;
    setStatus(plan.length ? `Готово к миграции: ${plan.length} документов. Нажмите «Выполнить миграцию».` : 'Нечего мигрировать.');
}

// ---------- Миграция ----------
async function migrate() {
    const plan = window.__migratePlan;
    if (!plan || plan.length === 0) {
        setStatus('Нет плана. Сначала выполните сканирование.', false);
        return;
    }
    if (!confirm(`Проставить companyId в ${plan.length} документов? Действие необратимо (но безопасно).`)) return;

    const btn = document.getElementById('migrateBtn');
    btn.disabled = true;
    let done = 0, errors = 0;

    const CHUNK = 400; // лимит батча Firestore — 500
    for (let i = 0; i < plan.length; i += CHUNK) {
        const chunk = plan.slice(i, i + CHUNK);
        const batch = writeBatch(db);
        chunk.forEach(item => {
            batch.update(doc(db, item.coll, item.docId), { companyId: item.companyId });
        });
        try {
            await batch.commit();
            done += chunk.length;
            log(`✅ Обновлено ${done}/${plan.length}…`);
        } catch (e) {
            errors += chunk.length;
            log(`❌ Ошибка на пачке ${i}-${i + chunk.length}: ${e.message}`, 'err');
        }
    }

    btn.disabled = false;
    setStatus(`Миграция завершена. Обновлено: ${done}, ошибок: ${errors}.`, errors === 0);
    log(`\n🏁 Готово. Обновлено ${done}, ошибок ${errors}.`, errors === 0 ? 'ok' : 'err');
    log('Теперь админы увидят свои данные. Обновите админ-панель.');
}

document.getElementById('scanBtn').onclick = () => scan().catch(e => setStatus('Ошибка: ' + e.message, false));
document.getElementById('migrateBtn').onclick = () => migrate().catch(e => setStatus('Ошибка: ' + e.message, false));
