export const DEDUCTION_RATE = 0.20; // Базовая ставка (20%)

export function hasDeduction(employeeId, settings = {}) {
    // Если админ выключил вычет для сотрудника — налога нет
    if (settings.deductionDisabled === true) return false;
    
    // Если в настройках компании или сотрудника явно указан процент больше 0 — налог есть
    if (settings.deductRate !== undefined && Number(settings.deductRate) > 0) return true;
    
    // Во всех остальных случаях налога нет
    return false;
}

export function applyDeduction(amount, settings = {}) {
    const rate = settings.deductRate !== undefined ? settings.deductRate : DEDUCTION_RATE;
    return amount * (1 - rate);
}