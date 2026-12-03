function toggleRecurringOptions() {
    const isChecked = document.getElementById('f-recurring').checked;
    document.getElementById('recurring-options').classList.toggle('hidden', !isChecked);
}

// Plan dates (startDate/endDate) must always be plain YYYY-MM-DD strings.
// Google Sheets turns such strings into Date cells, and they come back as ISO
// timestamps (e.g. 2026-09-15T22:00:00.000Z), which <input type="date"> cannot
// show and `new Date(value + 'T00:00:00')` cannot parse.
function normalizePlanDateValue(value) {
    if (value === null || value === undefined || value === '') return '';
    const s = String(value).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const parsed = new Date(s);
    if (isNaN(parsed.getTime())) return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : '';
    return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')}`;
}

function normalizeRecurringPlanDates(plan) {
    if (!plan || typeof plan !== 'object') return plan;
    return { ...plan, startDate: normalizePlanDateValue(plan.startDate), endDate: normalizePlanDateValue(plan.endDate) };
}

// Text z dát (poznámka, kategória, podkategória, ID) sa do innerHTML vkladá iba cez escHtml.
function escHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
}

// Hodnota ako bezpečný JS reťazec v inline handleri: onclick="f(${jsArg(x)})".
function jsArg(value) {
    return escHtml(JSON.stringify(String(value ?? '')));
}

function getCleanDateStr(dStr) {
    if (!dStr) return getTodayStr();
    let s = String(dStr).trim();

    if (s.includes('T') || s.includes('Z')) {
        const parsed = new Date(s);
        if (!isNaN(parsed.getTime())) {
            const year = parsed.getFullYear();
            const month = String(parsed.getMonth() + 1).padStart(2, '0');
            const day = String(parsed.getDate()).padStart(2, '0');
            return `${year}-${month}-${day}`;
        }
    }

    if (s.includes('T')) s = s.split('T')[0];
    if (s.includes(' ')) s = s.split(' ')[0];

    if (s.includes('.')) {
        const p = s.split('.');
        if (p.length === 3) {
            return `${p[2]}-${p[1].padStart(2, '0')}-${p[0].padStart(2, '0')}`;
        }
    }
    return s;
}

function getTodayStr() {
    const d = new Date();
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function getYesterdayStr() {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function buildDateWithCurrentTime(dateInputVal) {
    const cleanD = getCleanDateStr(dateInputVal);
    const now = new Date();
    const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
    return `${cleanD} ${timeStr}`;
}

function formatDayLabel(dateStr) {
    const cleanDate = getCleanDateStr(dateStr);
    if (!cleanDate) return 'Neznámy dátum';

    const todayStr = getTodayStr();
    const yesterdayStr = getYesterdayStr();

    if (cleanDate === todayStr) return 'Dnes';
    if (cleanDate === yesterdayStr) return 'Včera';

    const parts = cleanDate.split('-');
    if (parts.length === 3) {
        return `${parseInt(parts[2])}. ${parseInt(parts[1])}. ${parts[0]}`;
    }

    return cleanDate;
}

function formatCurrency(value, currency = 'EUR') {
    const amount = Number(value) || 0;
    return new Intl.NumberFormat('sk-SK', {
        style: 'currency',
        currency,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    }).format(amount);
}


function getTransactionDataYears() {
    const years = new Set();
    const currentYear = new Date().getFullYear();
    (Array.isArray(db) ? db : []).forEach(item => {
        if (!item || item.deleted) return;
        const clean = getCleanDateStr(item.date);
        const m = /^(\d{4})-\d{2}-\d{2}$/.exec(clean || '');
        if (!m) return;
        const year = Number(m[1]);
        if (year >= 2000 && year <= currentYear) years.add(year);
    });
    return Array.from(years).sort((a,b) => a-b);
}

function getAvailablePlanningYears() {
    const currentYear = new Date().getFullYear();
    const years = new Set(getTransactionDataYears());
    years.add(currentYear);
    years.add(currentYear + 1);
    return Array.from(years).sort((a,b) => a-b);
}

function refreshYearSelectors() {
    const years = getAvailablePlanningYears();
    ['filter-year', 'annual-plan-year'].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        const current = Number(el.value);
        el.innerHTML = years.map(y => `<option value="${y}" ${y === current ? 'selected' : ''}>${y}</option>`).join('');
        if (!years.includes(current)) {
            const preferred = new Date().getFullYear();
            el.value = String(years.includes(preferred) ? preferred : years[years.length - 1]);
        }
    });
}

// v2.57: Dobropis = príjem v kategórii výdavkov (napr. vrátený tovar v kategórii Domácnosť).
// Znižuje výdavky tejto kategórie a nepočíta sa medzi príjmy. Príjem v kategórii príjmov (Prijem, Príjmy, Príjem…)
// ostáva obyčajným príjmom. Kategória, v ktorej nie je žiadny výdavok (vlastná kategória iba pre príjmy), sa berie
// ako kategória príjmov, takže výplata sa nikdy omylom neodpočíta od výdavkov.
function isIncomeCategoryLabel(category) {
    const key = String(category || '').trim().toLocaleLowerCase('sk-SK').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    return /^prij[em]/.test(key);
}

// Vráti funkciu tx => je dobropis. Zostaví sa raz za prechod cez dáta (jeden prechod cez rows).
function buildRefundClassifier(rows) {
    const list = Array.isArray(rows) ? rows : (typeof db !== 'undefined' && Array.isArray(db) ? db : []);
    const expenseCategories = new Set();
    list.forEach(t => { if (t && !t.deleted && t.type === 'expense') expenseCategories.add(String(t.category || '')); });
    return tx => Boolean(tx) && tx.type === 'income'
        && !isIncomeCategoryLabel(tx.category)
        && expenseCategories.has(String(tx.category || ''));
}

// Príspevok transakcie k výdavkom: výdavok +suma, dobropis −suma, ostatné 0.
function expenseContribution(tx, isRefund) {
    const amount = Number(tx && tx.amount) || 0;
    if (!tx) return 0;
    if (tx.type === 'expense') return amount;
    return isRefund && isRefund(tx) ? -amount : 0;
}

