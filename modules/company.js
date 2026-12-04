// modules/company.js
// Единая точка нормализации настроек компании (тенанта).
//
// Зачем: настройки исторически хранились в двух форматах:
//   • старый «плоский»:  companies/{id}.settings.payType, hourlyRate ...
//   • новый «вложенный»: companies/{id}.settings.finance.payType, settings.time.* ...
// Этот модуль приводит оба варианта к одной структуре, чтобы админка и
// панель создателя читали настройки одинаково и без расхождений.

// ★ Тенант для старых (legacy) админов, у которых в профиле нет companyId
// или он указывает на несуществующую компанию. Там лежат их данные
// до перехода на мультитенантность (например, Kaudin_Igor).
export const LEGACY_FALLBACK_COMPANY_ID = 'default';

/**
 * Приводит companyId из профиля к строке.
 * Поддерживает строку, Firestore DocumentReference (объект с id), вложенный
 * объект { companyId }, число и ссылку вида ...?company=<id>.
 * Нужен, чтобы «кривой» тип в старом профиле не ломал запросы к Firestore.
 */
export function normalizeCompanyId(value) {
    if (value == null) return '';
    if (typeof value === 'string') {
        const s = value.trim();
        if (!s) return '';
        if (/^https?:\/\//i.test(s)) {
            try {
                return (new URL(s).searchParams.get('company') || '').trim();
            } catch (e) {
                return '';
            }
        }
        return s;
    }
    if (typeof value === 'object') {
        for (const key of ['id', 'companyId', 'value']) {
            if (typeof value[key] === 'string' && value[key].trim()) {
                return value[key].trim();
            }
        }
        if (typeof value.path === 'string') {
            const parts = value.path.split('/').filter(Boolean);
            return parts.length ? parts[parts.length - 1].trim() : '';
        }
    }
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return '';
}

export const DEFAULT_COMPANY_SETTINGS = {
    finance: {
        payType: 'daily', hourlyRate: 500, minHours: 1, hpd: 8,
        rDay: 3000, rExtra: 3500, rOt1: 400, rOt2: 800, otLimit: 5,
        deductRate: 0, sundayBonusEnabled: false, sundayBonusAmount: 1000,
        minSalary: 0, absentPenalty: 0, advanceLimit: 50, rounding: 0,
        overtimeEnabled: true, premiumEnabled: true
    },
    time: {
        lunchMinutes: 0, lateGrace: 5, latePenalty: 0,
        nightStart: '22:00', nightEnd: '06:00', nightBonus: 0, nightEnabled: false,
        workDayStart: '09:00', workDayEnd: '18:00'
    },
    processes: {
        requireApproval: false, autoRequest: false, autoPayThreshold: 0
    },
    modules: {
        advances: true, requests: true, attendance: true, schedule: true, stats: true
    },
    structure: {
        currency: '₽', defaultView: 'day', departmentsEnabled: false
    },
    integrations: {
        bitrixWebhook: '', bitrixChatId: '', tgToken: '', tgChatId: '', reportTarget: 'bitrix'
    }
};

// Ключи финансов, которые могли лежать «плоско» в settings.
const FINANCE_KEYS = Object.keys(DEFAULT_COMPANY_SETTINGS.finance);

const STATUSES = ['active', 'trial', 'suspended'];
const PLANS = ['free', 'start', 'business', 'enterprise'];

function pickFlat(obj, keys) {
    const out = {};
    for (const k of keys) {
        if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') out[k] = obj[k];
    }
    return out;
}

function toNumber(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

/**
 * Нормализует документ компании в предсказуемый объект.
 * @param {Object} data - { id, name, status, plan, limits, branding, settings, ... }
 */
export function normalizeCompany(data = {}) {
    const s = data.settings || {};

    // Старый формат: финансы лежали прямо в settings.
    // Новый: settings.finance. Поддерживаем оба.
    const finance = {
        ...DEFAULT_COMPANY_SETTINGS.finance,
        ...pickFlat(s, FINANCE_KEYS),
        ...(s.finance || {})
    };

    const time = {
        ...DEFAULT_COMPANY_SETTINGS.time,
        ...pickFlat(s, Object.keys(DEFAULT_COMPANY_SETTINGS.time)),
        ...(s.time || {})
    };

    const processes = {
        ...DEFAULT_COMPANY_SETTINGS.processes,
        ...pickFlat(s, Object.keys(DEFAULT_COMPANY_SETTINGS.processes)),
        ...(s.processes || {})
    };

    const modules = {
        ...DEFAULT_COMPANY_SETTINGS.modules,
        ...pickFlat(s, Object.keys(DEFAULT_COMPANY_SETTINGS.modules)),
        ...(s.modules || {})
    };

    const structure = {
        ...DEFAULT_COMPANY_SETTINGS.structure,
        ...pickFlat(s, Object.keys(DEFAULT_COMPANY_SETTINGS.structure)),
        ...(s.structure || {})
    };

    const integrations = {
        ...DEFAULT_COMPANY_SETTINGS.integrations,
        ...pickFlat(s, Object.keys(DEFAULT_COMPANY_SETTINGS.integrations)),
        ...(s.integrations || {})
    };

    // Брендинг может быть как на верхнем уровне (data.branding), так и внутри
    // settings.branding — читаем оба, чтобы ничего не потерять.
    const brandingSrc = data.branding || s.branding || {};
    const status = STATUSES.includes(data.status) ? data.status : 'active';
    const plan = PLANS.includes(data.plan) ? data.plan : 'free';

    return {
        id: data.id || null,
        name: data.name || '',
        status,
        plan,
        contactEmail: data.contactEmail || '',
        trialEndsAt: data.trialEndsAt || '',
        createdAt: data.createdAt || '',
        branding: {
            accentColor: brandingSrc.accentColor || '#ffb52e',
            logoEmoji: brandingSrc.logoEmoji || '🏢'
        },
        limits: {
            maxEmployees: Math.max(0, toNumber(data.limits?.maxEmployees, 0)),
            maxAdmins: Math.max(0, toNumber(data.limits?.maxAdmins, 0))
        },
        finance, time, processes, modules, structure, integrations,
        raw: s
    };
}

export function isSuspended(company) {
    return company?.status === 'suspended';
}

export function isTrial(company) {
    return company?.status === 'trial';
}

export function currencySymbol(company) {
    return company?.structure?.currency || '₽';
}

/** 0 = без лимита (∞). */
export function limitReached(company, key, current) {
    const max = company?.limits?.[key] || 0;
    return max > 0 && current >= max;
}

export function limitText(value) {
    const n = Number(value) || 0;
    return n > 0 ? String(n) : '∞';
}

/** Модуль включён? Неизвестный модуль считаем выключенным. */
export function moduleEnabled(company, name) {
    return company?.modules?.[name] !== false;
}

/** Светлее/темнее цвет для акцентного градиента (используется в --amber2). */
export function lightenHex(hex, amount = 0.25) {
    const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(String(hex || '').trim());
    if (!m) return hex;
    const to = (v) => Math.min(255, Math.round(parseInt(v, 16) + 255 * amount));
    return '#' + [m[1], m[2], m[3]].map(v => to(v).toString(16).padStart(2, '0')).join('');
}

export const COMPANY_STATUS_LABELS = {
    active: 'Активна',
    trial: 'Пробный период',
    suspended: 'Приостановлена'
};

export const COMPANY_PLAN_LABELS = {
    free: 'Free',
    start: 'Start',
    business: 'Business',
    enterprise: 'Enterprise'
};
