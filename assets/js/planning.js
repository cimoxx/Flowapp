/* FLOW v2.37 - Multi-year data-aware annual planning and forecasting. */

let flowRecurringPlans = JSON.parse(localStorage.getItem('flow_recurring_plans_v235') || '[]').map(normalizeRecurringPlanDates);
let flowPlannedEvents = JSON.parse(localStorage.getItem('flow_planned_events_v235') || '[]');
let flowBudgetOverrides = JSON.parse(localStorage.getItem('flow_budget_overrides_v235') || '[]');
// Forecast archive is cloud-first. Do not keep the full archive in localStorage;
// multi-year walk-forward history can exceed browser storage quotas.
let flowForecastArchive = [];
try { localStorage.removeItem('flow_forecast_archive_v235'); } catch (_) {}
let flowModelState = JSON.parse(localStorage.getItem('flow_model_state_v235') || '{}');
let planningLoaded = false;
// v2.54: nemenné snímky porovnania odhad vs. skutočnosť za ukončené mesiace.
// Načítajú sa z localStorage ešte pred prvým vykreslením, takže prežijú refresh aj bez siete.
const FLOW_MONTH_SNAPSHOT_KEY = 'flow_month_snapshots_v254';
// Verzia 2 (v2.54.1): z duplicitných riadkov archívu sa berie jeden, nie súčet. Snímky verzie 1 sa nezobrazujú
// a pri štarte sa prepočítajú (verzia 1 mohla mať násobne nadhodnotené sumy).
const FLOW_MONTH_SNAPSHOT_VERSION = 2;
let flowMonthSnapshots = readLocalMonthSnapshots();
let planningCloudOk = false;           // cloud sa v tejto relácii úspešne načítal
let monthSnapshotUploadBusy = false;

const FLOW_MODEL_VERSION = '2.42.0-category-champions-v1';
if (flowModelState?.forecastModelVersion !== FLOW_MODEL_VERSION) {
    flowModelState = {...(flowModelState || {}), forecastModelVersion:FLOW_MODEL_VERSION, champions:{}};
}

// Fast month/category index. It is rebuilt only when transaction data changes.
let flowForecastIndex = null;
let flowForecastIndexSignature = '';
let flowForecastIndexDirty = true;
let flowChampionCache = new Map();
let flowChampionStateCache = new Map();

const FLOW_FORECAST_REFRESH_META_KEY = 'flow_forecast_refresh_v24919';

function getForecastRefreshLabel() {
    try {
        const raw = localStorage.getItem(FLOW_FORECAST_REFRESH_META_KEY);
        if (!raw) return 'Odhad sa prepočítava podľa aktuálnych dát';
        const date = new Date(raw);
        if (Number.isNaN(date.getTime())) return 'Odhad sa prepočítava podľa aktuálnych dát';
        const now = new Date();
        const sameDay = date.toDateString() === now.toDateString();
        const time = new Intl.DateTimeFormat('sk-SK', {hour:'2-digit', minute:'2-digit'}).format(date);
        if (sameDay) return `Naposledy prepočítané dnes o ${time}`;
        const day = new Intl.DateTimeFormat('sk-SK', {day:'2-digit', month:'2-digit', year:'numeric'}).format(date);
        return `Naposledy prepočítané ${day} o ${time}`;
    } catch (_) {
        return 'Odhad sa prepočítava podľa aktuálnych dát';
    }
}

function noteForecastCalculated() {
    try { localStorage.setItem(FLOW_FORECAST_REFRESH_META_KEY, new Date().toISOString()); } catch (_) {}
}

async function refreshForecastNow() {
    const button = document.querySelector('[data-forecast-refresh-btn]');
    const originalText = button?.textContent || '↻ Aktualizovať odhad';
    try {
        if (button) {
            button.disabled = true;
            button.textContent = 'Prepočítavam…';
            button.classList.add('opacity-70','cursor-wait');
        }
        showToast?.({type:'info', title:'Prepočítavam odhad', text:'Flow znovu prejde aktuálne údaje pre výdavky aj príjmy.'});
        await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));

        // Manual refresh only invalidates forecast caches. It does not change
        // the forecast algorithm, Budget values, recurring plans or transactions.
        markForecastIndexDirty();
        renderAnnualPlanScreen();
        if (typeof updateBudgetScreen === 'function') updateBudgetScreen();
        if (window.lucide) lucide.createIcons();

        showToast?.({type:'success', title:'Odhad je aktualizovaný', text:'Výdavky aj príjmy boli prepočítané z aktuálnych dát.'});
    } catch (error) {
        console.error('Manual forecast refresh failed:', error);
        showToast?.({type:'error', title:'Odhad sa nepodarilo prepočítať', text:error?.message || 'Skús to znova.'});
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = originalText;
            button.classList.remove('opacity-70','cursor-wait');
        }
    }
}

function markForecastIndexDirty() {
    flowForecastIndexDirty = true;
    flowChampionCache.clear();
    flowChampionStateCache.clear();
}

function getForecastIndexSignature() {
    const rows = Array.isArray(db) ? db : [];
    let latest = '';
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const stamp = String(r?.updatedAt || r?.createdAt || r?.date || '');
        if (stamp > latest) latest = stamp;
    }
    return `${rows.length}|${latest}`;
}

function rebuildForecastIndex(force = false) {
    // saveData()/sync marks the index dirty. Do not scan the whole DB on every forecast call.
    if (!force && !flowForecastIndexDirty && flowForecastIndex) return flowForecastIndex;
    const signature = getForecastIndexSignature();

    const index = { months: Object.create(null), years: Object.create(null), incomeMonths: Object.create(null) };
    const rows = Array.isArray(db) ? db : [];
    const isRefund = buildRefundClassifier(rows);   // v2.57: dobropis znižuje výdavky kategórie, nie je príjem
    rows.forEach(item => {
        if (!item || item.deleted) return;
        const clean = getCleanDateStr(item.date);
        const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(clean || '');
        if (!match) return;
        const year = Number(match[1]);
        const month = Number(match[2]) - 1;
        if (year < 2000 || month < 0 || month > 11) return;
        const key = `${year}-${String(month + 1).padStart(2,'0')}`;
        const category = String(item.category || '');
        const amount = Number(item.amount) || 0;
        if (!index.months[key]) index.months[key] = Object.create(null);
        if (!index.months[key][category]) index.months[key][category] = { variableExpense: 0, recurringExpense: 0, income: 0, recurringIncome: 0, variableIncome: 0, totalExpense: 0, count: 0 };
        const bucket = index.months[key][category];
        const refund = isRefund(item);
        if (item.type === 'income' && !refund) {
            bucket.income += amount;
            if (item.isRecurring) bucket.recurringIncome += amount;
            else bucket.variableIncome += amount;

            if (!index.incomeMonths[key]) index.incomeMonths[key] = { total:0, recurring:0, variable:0, bySub:Object.create(null) };
            const incomeMonth = index.incomeMonths[key];
            const sub = String(item.sub || 'Ine').trim() || 'Ine';
            if (!incomeMonth.bySub[sub]) incomeMonth.bySub[sub] = { total:0, recurring:0, variable:0, count:0 };
            incomeMonth.total += amount;
            if (item.isRecurring) incomeMonth.recurring += amount;
            else incomeMonth.variable += amount;
            incomeMonth.bySub[sub].total += amount;
            if (item.isRecurring) incomeMonth.bySub[sub].recurring += amount;
            else incomeMonth.bySub[sub].variable += amount;
            incomeMonth.bySub[sub].count += 1;
        } else if (item.type === 'expense' || refund) {
            const signed = refund ? -amount : amount;
            bucket.totalExpense += signed;
            if (item.isRecurring) bucket.recurringExpense += signed;
            else bucket.variableExpense += signed;
            if (!refund) bucket.count += 1;
        }
        if (!index.years[year]) index.years[year] = { monthsWithCategory: Object.create(null), totals: Object.create(null), observedMonths: new Set() };
        index.years[year].observedMonths.add(month);
        if (!index.years[year].monthsWithCategory[category]) index.years[year].monthsWithCategory[category] = new Set();
        if (item.type === 'expense' && !item.isRecurring && amount > 0) index.years[year].monthsWithCategory[category].add(month);
        if ((item.type === 'expense' || refund) && !item.isRecurring) {
            index.years[year].totals[category] = (index.years[year].totals[category] || 0) + (refund ? -amount : amount);
        }
    });
    flowForecastIndex = index;
    flowForecastIndexSignature = signature;
    flowForecastIndexDirty = false;
    return index;
}

function getIndexedCategoryValue(year, month, category, field = 'variableExpense') {
    const index = rebuildForecastIndex();
    const bucket = index.months[getMonthKey(year, month)]?.[String(category)];
    return bucket ? Number(bucket[field]) || 0 : 0;
}

function getIndexedIncome(year, month, category = null) {
    const index = rebuildForecastIndex();
    const monthData = index.months[getMonthKey(year, month)] || {};
    if (category !== null) return Number(monthData[String(category)]?.income) || 0;
    return Object.values(monthData).reduce((s,b) => s + (Number(b.income)||0), 0);
}

function getIndexedIncomeRecurring(year, month) {
    return Number(rebuildForecastIndex().incomeMonths[getMonthKey(year,month)]?.recurring) || 0;
}

function getIndexedIncomeVariable(year, month) {
    return Number(rebuildForecastIndex().incomeMonths[getMonthKey(year,month)]?.variable) || 0;
}

function getIndexedIncomeBySub(year, month, sub) {
    const wanted = normalizeIncomeSub(sub);
    const bySub = rebuildForecastIndex().incomeMonths[getMonthKey(year,month)]?.bySub || {};
    let total = 0;
    Object.entries(bySub).forEach(([key,b]) => {
        if (normalizeIncomeSub(key) === wanted) total += Number(b?.total) || 0;
    });
    return total;
}

function normalizeIncomeSub(value) {
    return String(value || 'Ine').trim().toLocaleLowerCase('sk-SK').normalize('NFD').replace(/[\u0300-\u036f]/g,'') || 'ine';
}

function getIndexedIncomeExcludingSubs(year, month, excludedSubs = new Set()) {
    const monthData = rebuildForecastIndex().incomeMonths[getMonthKey(year,month)];
    if (!monthData) return 0;
    let total = 0;
    Object.entries(monthData.bySub || {}).forEach(([sub,b]) => {
        if (!excludedSubs.has(normalizeIncomeSub(sub))) total += Number(b?.total) || 0;
    });
    return total;
}

const MONTH_NAMES_SK = ['Január','Február','Marec','Apríl','Máj','Jún','Júl','August','September','Október','November','December'];

function planningPersist() {
    localStorage.setItem('flow_recurring_plans_v235', JSON.stringify(flowRecurringPlans));
    localStorage.setItem('flow_planned_events_v235', JSON.stringify(flowPlannedEvents));
    localStorage.setItem('flow_budget_overrides_v235', JSON.stringify(flowBudgetOverrides));
    localStorage.setItem('flow_model_state_v235', JSON.stringify(flowModelState));
}

function planningGetUrl() {
    const token = encodeURIComponent(typeof getSyncToken === 'function' ? getSyncToken() : '');
    return `${GOOGLE_URL}?get=planning&token=${token}&archiveModel=${encodeURIComponent(FLOW_MODEL_VERSION)}`;
}



function mergePlanningEntitiesById(localItems, cloudItems) {
    const merged=new Map();
    const put=item=>{
        if(!item || !item.id) return;
        const key=String(item.id);
        const current=merged.get(key);
        if(!current || isPlanningEntityNewer(item,current)) merged.set(key,{...item});
    };
    (Array.isArray(cloudItems)?cloudItems:[]).forEach(put);
    (Array.isArray(localItems)?localItems:[]).forEach(put);
    return [...merged.values()];
}

function syncLocalEventChangesToCloud(localBefore, cloudItems, mergedItems) {
    const cloudById=new Map((Array.isArray(cloudItems)?cloudItems:[]).filter(x=>x&&x.id).map(x=>[String(x.id),x]));
    const localIds=new Set((Array.isArray(localBefore)?localBefore:[]).filter(x=>x&&x.id).map(x=>String(x.id)));

    (Array.isArray(mergedItems)?mergedItems:[]).forEach(item=>{
        const id=String(item.id||'');
        if(!localIds.has(id)) return;
        const cloud=cloudById.get(id);
        if(cloud && !isPlanningEntityNewer(item,cloud)) return;

        const payload=item.deleted
            ? {action:'deletePlanning',type:'event',entity:item}
            : {action:'savePlanning',type:'event',entity:item};

        planningPost(payload).catch(err=>console.warn('Planned event cloud repair failed:',err));
    });
}

function budgetOverrideKey(item) {
    return `${String(item?.monthKey || '')}|${String(item?.category || '')}`;
}

function planningEntityFreshness(item) {
    const version=Number(item?.version)||0;
    const updated=Date.parse(item?.updatedAt || item?.createdAt || '') || 0;
    return {version,updated};
}

function isPlanningEntityNewer(a,b) {
    if(!b) return true;
    const aa=planningEntityFreshness(a);
    const bb=planningEntityFreshness(b);
    if(aa.version!==bb.version) return aa.version>bb.version;
    return aa.updated>bb.updated;
}

function mergeBudgetOverrides(localItems, cloudItems) {
    // Manual budgets are user decisions. A refresh must never discard a newer
    // local decision merely because the previous cloud write was slow/failed.
    // Deduplicate by month + category because that is the actual business key.
    const merged=new Map();
    const put=item=>{
        if(!item || item.deleted) return;
        const key=budgetOverrideKey(item);
        if(key==='|') return;
        const current=merged.get(key);
        if(!current || isPlanningEntityNewer(item,current)) merged.set(key,{...item});
    };
    (Array.isArray(cloudItems)?cloudItems:[]).forEach(put);
    (Array.isArray(localItems)?localItems:[]).forEach(put);
    return [...merged.values()];
}

function syncLocalBudgetOverridesToCloud(localBefore, cloudItems, mergedItems) {
    // Best-effort background repair for a manual budget that survived locally
    // but is absent/stale in FlowBudgetOverrides in Google Sheets.
    const cloudByKey=new Map(
        (Array.isArray(cloudItems)?cloudItems:[])
            .filter(x=>x && !x.deleted)
            .map(x=>[budgetOverrideKey(x),x])
    );
    const localKeys=new Set((Array.isArray(localBefore)?localBefore:[]).filter(x=>x&&!x.deleted).map(budgetOverrideKey));

    (Array.isArray(mergedItems)?mergedItems:[]).forEach(item=>{
        const key=budgetOverrideKey(item);
        if(!localKeys.has(key)) return;
        const cloud=cloudByKey.get(key);
        if(cloud && !isPlanningEntityNewer(item,cloud)) return;

        // Fire-and-forget: refresh stays fast and the manual budget remains
        // visible even if the network is temporarily unavailable.
        planningPost({action:'savePlanning',type:'override',entity:item})
            .catch(err=>console.warn('Budget override cloud repair failed:',err));
    });
}

async function loadPlanningData() {
    try {
        const res = await fetch(planningGetUrl());
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const payload = await res.json();
        if (payload && payload.status === 'error') throw new Error(payload.message || 'Planning error');

        if (Array.isArray(payload.recurring)) flowRecurringPlans = payload.recurring.map(normalizeRecurringPlanDates);

        // Keep newer local edits/deletions if a cloud write was delayed.
        const localEventsBeforeLoad = Array.isArray(flowPlannedEvents) ? flowPlannedEvents.slice() : [];
        if (Array.isArray(payload.events)) {
            flowPlannedEvents = mergePlanningEntitiesById(localEventsBeforeLoad, payload.events);
            syncLocalEventChangesToCloud(localEventsBeforeLoad, payload.events, flowPlannedEvents);
        }

        // Preserve newer manual budget decisions across refresh/sync.
        // Previously, a successful GET could overwrite an optimistic local
        // override with an older/missing cloud copy, making the model value
        // reappear after refresh.
        const localOverridesBeforeLoad = Array.isArray(flowBudgetOverrides) ? flowBudgetOverrides.slice() : [];
        if (Array.isArray(payload.overrides)) {
            flowBudgetOverrides = mergeBudgetOverrides(localOverridesBeforeLoad, payload.overrides);
            syncLocalBudgetOverridesToCloud(localOverridesBeforeLoad, payload.overrides, flowBudgetOverrides);
        }

        // Hárok vracia mesiac niekedy ako dátum/ISO časovú značku. Archív sa páruje podľa textu YYYY-MM.
        if (Array.isArray(payload.archive)) flowForecastArchive = payload.archive.map(normalizeArchiveRow);
        if (payload.modelState && typeof payload.modelState === 'object') flowModelState = payload.modelState;
        if (Array.isArray(payload.snapshots)) mergeCloudMonthSnapshots(payload.snapshots);
        planningCloudOk = true;

        planningLoaded = true;
        planningPersist();
        migrateLegacyRecurringPlans();
        renderPlanningScreens();
        if (typeof processRecurringPayments === 'function') processRecurringPayments();
        return true;
    } catch (error) {
        console.warn('Planning data load failed; local data retained.', error);
        planningLoaded = true;
        migrateLegacyRecurringPlans();
        renderPlanningScreens();
        if (typeof processRecurringPayments === 'function') processRecurringPayments();
        return false;
    }
}

async function planningPost(body) {
    const payload = { ...body, token: typeof getSyncToken === 'function' ? getSyncToken() : '', userId: FLOW_USER_ID };
    const res = await fetch(GOOGLE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data && data.status === 'error') throw new Error(data.message || 'Planning server error');
    return data;
}

async function savePlanningEntity(type, entity) {
    const now = new Date().toISOString();
    const normalized = { ...entity, updatedAt: now, createdAt: entity.createdAt || now, version: Math.max(1, Number(entity.version) || 1) };
    const list = type === 'recurring' ? flowRecurringPlans : type === 'event' ? flowPlannedEvents : flowBudgetOverrides;
    const idx = list.findIndex(x => String(x.id) === String(normalized.id));
    if (idx > -1) list[idx] = normalized; else list.push(normalized);

    // Optimistic UI: local state is authoritative immediately. Network latency
    // must not make the recurring-payment form feel frozen.
    planningPersist();
    renderPlanningScreens();

    let cloudSaved = true;
    try {
        await planningPost({ action: 'savePlanning', type, entity: normalized });
    } catch (error) {
        cloudSaved = false;
        console.warn('Planning save queued locally:', error);
        showToast?.({ type: 'warning', title: 'Uložené lokálne', text: 'Cloud sa zosynchronizuje pri ďalšom pokuse.' });
    }
    return { cloudSaved, entity: normalized };
}

async function deletePlanningEntity(type, id) {
    const list = type === 'recurring' ? flowRecurringPlans : type === 'event' ? flowPlannedEvents : flowBudgetOverrides;
    const idx = list.findIndex(x => String(x.id) === String(id));
    if (idx < 0) return;
    const entity = { ...list[idx], deleted: true, updatedAt: new Date().toISOString(), version: (Number(list[idx].version) || 1) + 1 };
    list.splice(idx, 1);
    planningPersist();
    try { await planningPost({ action: 'deletePlanning', type, entity }); } catch (error) { console.warn(error); }
    renderPlanningScreens();
}

function migrateLegacyRecurringPlans() {
    const recurring = db.filter(x => x.isRecurring && !x.deleted);
    if (!recurring.length) return;

    const existingKeys = new Set(flowRecurringPlans.map(p => `${p.categoryId}|${p.sub || ''}|${p.frequency || 'monthly'}|${p.type || 'expense'}`));
    const groups = new Map();

    recurring.forEach(item => {
        const key = `${item.categoryId || getCategoryUidByName(item.category)}|${item.sub || ''}|${item.frequency || 'monthly'}|${item.type || 'expense'}`;
        const current = groups.get(key);
        if (!current || String(item.date) > String(current.date)) groups.set(key, item);
    });

    let created = false;
    groups.forEach((latest, key) => {
        if (existingKeys.has(key)) return;
        const members = recurring.filter(x => `${x.categoryId || getCategoryUidByName(x.category)}|${x.sub || ''}|${x.frequency || 'monthly'}|${x.type || 'expense'}` === key);
        const start = members.map(x => getCleanDateStr(x.date)).filter(Boolean).sort()[0] || getTodayStr();
        const plan = {
            id: createUid('rp'),
            name: latest.note || `${latest.category}${latest.sub ? ' / ' + latest.sub : ''}`,
            category: latest.category,
            categoryId: latest.categoryId || getCategoryUidByName(latest.category),
            sub: latest.sub || '',
            amount: Number(latest.amount) || 0,
            type: latest.type || 'expense',
            frequency: latest.frequency || 'monthly',
            dayOfMonth: Number((getCleanDateStr(latest.date) || getTodayStr()).slice(8, 10)) || 1,
            startDate: start,
            endDate: '',
            active: true,
            amountMode: 'fixed',
            notes: 'Migrované zo staršej verzie Flow.',
            createdAt: latest.createdAt || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            version: 1
        };
        flowRecurringPlans.push(plan);
        members.forEach(tx => { tx.recurringPlanId = plan.id; tx.updatedAt = new Date().toISOString(); tx.version = (Number(tx.version)||1)+1; queueMutation(tx); });
        created = true;
        savePlanningEntity('recurring', plan);
    });

    if (created) { planningPersist(); saveData(false); }
}

function getPlanMonthlyAmount(plan, year, month) {
    if (!plan || !plan.active) return 0;
    const key = getMonthKey(year, month);
    const start = normalizePlanDateValue(plan.startDate).slice(0, 7);
    const end = normalizePlanDateValue(plan.endDate).slice(0, 7);
    if (start && key < start) return 0;
    if (end && key > end) return 0;

    if (plan.frequency === 'yearly') {
        const startMonth = Number(normalizePlanDateValue(plan.startDate).slice(5, 7)) - 1;
        return month === startMonth ? Number(plan.amount) || 0 : 0;
    }
    if (plan.frequency === 'quarterly') {
        const startDate = new Date((normalizePlanDateValue(plan.startDate) || `${year}-${String(month + 1).padStart(2, '0')}-01`) + 'T00:00:00');
        const diff = (year - startDate.getFullYear()) * 12 + month - startDate.getMonth();
        return diff >= 0 && diff % 3 === 0 ? Number(plan.amount) || 0 : 0;
    }
    if (plan.frequency === 'weekly') {
        return (Number(plan.amount) || 0) * 4.345;
    }
    return Number(plan.amount) || 0;
}

function getRecurringForMonth(year, month) {
    return flowRecurringPlans.filter(p => p.active && getPlanMonthlyAmount(p, year, month) > 0);
}

function getPlannedEventsForMonth(year, month) {
    const key = getMonthKey(year, month);
    return flowPlannedEvents.filter(e => !e.deleted && String(e.date || '').slice(0, 7) === key);
}

const INCOME_OVERRIDE_CATEGORY = '__INCOME__';

// Ručne upravený plánovaný príjem mesiaca. Používa rovnakú entitu "override" ako ručný budget
// kategórie (už sa synchronizuje do cloudu), len s vyhradenou kategóriou __INCOME__.
function getIncomeOverride(year, month) {
    return getBudgetOverride(INCOME_OVERRIDE_CATEGORY, year, month);
}

function getBudgetOverride(category, year, month) {
    const key = getMonthKey(year, month);
    return flowBudgetOverrides.find(o => !o.deleted && o.monthKey === key && String(o.category || '') === String(category));
}

function monthStart(year, month) {
    return new Date(year, month, 1).getTime();
}

function getDataCutoffForTarget(targetYear, targetMonth) {
    const now = new Date();
    const currentMonthStart = monthStart(now.getFullYear(), now.getMonth());
    const targetMonthStart = monthStart(targetYear, targetMonth);
    return Math.min(currentMonthStart, targetMonthStart);
}

function isHistoricalMonthAvailable(year, month, targetYear, targetMonth) {
    return monthStart(year, month) < getDataCutoffForTarget(targetYear, targetMonth);
}

function getHistoricalCategorySpend(category, targetYear, targetMonth) {
    const index = rebuildForecastIndex();
    const rows = [];
    const cutoff = getDataCutoffForTarget(targetYear, targetMonth);
    Object.keys(index.months).forEach(key => {
        const [y, m1] = key.split('-').map(Number);
        const m = m1 - 1;
        if (!Number.isFinite(y) || !Number.isFinite(m)) return;
        if (monthStart(y, m) >= cutoff) return;
        const value = Math.max(0, getIndexedCategoryValue(y, m, category, 'variableExpense'));   // v2.57: dobropis nezíska zápornú históriu
        rows.push({ year:y, month:m, value });
    });
    dampenOneOffSpikes(rows);
    rows.sort((a,b) => monthStart(b.year,b.month) - monthStart(a.year,a.month));
    return rows;
}

// Jednorazová špička (dovolenka, oprava auta) sa zníži na horný okraj bežných mesiacov, aby nenafúkla odhad
// na ďalší rok. Ak sa kategória v rovnakom kalendárnom mesiaci zvýši aj v inom roku, je to sezónnosť a ostáva.
function dampenOneOffSpikes(rows) {
    const positives = rows.map(r => r.value).filter(v => v > 0);
    if (positives.length < 12) return rows;
    const med = median(positives);
    const mad = median(positives.map(v => Math.abs(v - med)));
    const scale = Math.max(mad * 1.4826, med * 0.25);
    const cap = med + 4 * scale;
    const elevated = med + 2 * scale;
    rows.forEach(r => {
        if (r.value <= cap) return;
        const recurs = rows.some(o => o !== r && o.month === r.month && o.year !== r.year && o.value > elevated);
        if (!recurs) r.spikeOriginal = r.value, r.value = cap;
    });
    return rows;
}

function getHistoricalDataYears() {
    const currentYear = new Date().getFullYear();
    return getTransactionDataYears().filter(y => y <= currentYear).sort((a,b)=>a-b);
}

function getHistoricalYearSeasonality(category, targetYear, targetMonth) {
    const index = rebuildForecastIndex();
    const years = getHistoricalDataYears();
    const rows = [];

    years.forEach(year => {
        if (!isHistoricalMonthAvailable(year, targetMonth, targetYear, targetMonth)) return;
        // A historical year should only contribute if it has enough observations
        // to establish a stable annual baseline. Partial current years are allowed
        // only when the target is in the future and the data is already available.
        const months = index.years[year]?.monthsWithCategory?.[String(category)];
        if (!months || months.size < 4) return;

        let annualTotal = 0;
        let annualMonths = 0;
        for (let m = 0; m < 12; m++) {
            if (!isHistoricalMonthAvailable(year, m, targetYear, targetMonth)) continue;
            annualTotal += Math.max(0, getIndexedCategoryValue(year, m, category, 'variableExpense'));
            annualMonths++;
        }
        if (annualMonths < 4 || annualTotal <= 0) return;

        const annualAverage = annualTotal / annualMonths;
        const targetValue = isHistoricalMonthAvailable(year, targetMonth, targetYear, targetMonth)
            ? getIndexedCategoryValue(year, targetMonth, category, 'variableExpense')
            : 0;
        const ratio = targetValue / annualAverage;
        if (!Number.isFinite(ratio) || ratio < 0 || ratio > 8) return;

        const yearAge = Math.max(0, new Date().getFullYear() - year);
        // Every available year contributes; recent years are more informative.
        const weight = Math.max(0.25, Math.pow(0.82, yearAge));
        rows.push({ year, value:targetValue, ratio, weight, annualAverage, months:annualMonths });
    });
    return rows;
}


function getHistoricalYearSeasonalityFromRows(historical, targetYear, targetMonth) {
    const rows = Array.isArray(historical) ? historical : [];
    const byYear = new Map();
    rows.forEach(r => {
        if (!Number.isFinite(Number(r?.year)) || !Number.isFinite(Number(r?.month))) return;
        const list = byYear.get(Number(r.year)) || [];
        list.push({ year:Number(r.year), month:Number(r.month), value:Number(r.value)||0 });
        byYear.set(Number(r.year), list);
    });
    const out = [];
    [...byYear.entries()].forEach(([year, yearRows]) => {
        const observed = new Map(yearRows.map(r => [r.month, Number(r.value)||0]));
        if (observed.size < 4) return;
        // v2.53: rok, v ktorom cieľový mesiac ešte nebol pozorovaný (napr. rozbehnutý rok), sa preskočí.
        // Predtým sa taký mesiac počítal ako nulový výdavok a stiahol sezónny index smerom k nule.
        // Rovnako sa správa aj verzia nad indexom (getHistoricalYearSeasonality).
        if (!observed.has(targetMonth)) return;
        let total = 0;
        observed.forEach(v => total += v);
        if (total <= 0) return;
        const annualAverage = total / observed.size;
        const targetValue = observed.get(targetMonth);
        const ratio = annualAverage > 0 ? targetValue / annualAverage : 0;
        if (!Number.isFinite(ratio) || ratio < 0 || ratio > 8) return;
        const yearAge = Math.max(0, Number(targetYear) - Number(year));
        const weight = Math.max(0.25, Math.pow(0.82, yearAge));
        out.push({ year, value:targetValue, ratio, weight, annualAverage, months:observed.size });
    });
    return out.sort((a,b)=>a.year-b.year);
}

function median(values) {
    const nums = (Array.isArray(values) ? values : [])
        .map(Number).filter(Number.isFinite).sort((a,b)=>a-b);
    if (!nums.length) return 0;
    const mid=Math.floor(nums.length/2);
    return nums.length%2 ? nums[mid] : (nums[mid-1]+nums[mid])/2;
}

function weightedMean(rows, valueKey='value') {
    let total=0, weight=0;
    rows.forEach(r=>{
        const v=Number(r?.[valueKey]), w=Number(r?.weight ?? 1);
        if(Number.isFinite(v)&&Number.isFinite(w)&&w>0){total+=v*w;weight+=w;}
    });
    return weight?total/weight:0;
}

function clamp(value,min,max){return Math.min(max,Math.max(min,value));}

function monthSerial(year, month) {
    return Number(year) * 12 + Number(month);
}

function robustBlend(values, meanWeight = 0.55) {
    const nums = (Array.isArray(values) ? values : []).map(Number).filter(v => Number.isFinite(v) && v >= 0);
    if (!nums.length) return 0;
    const mean = nums.reduce((s,v)=>s+v,0) / nums.length;
    const med = median(nums);
    return mean * meanWeight + med * (1 - meanWeight);
}

function getCategoryPatternStats(category, targetYear, targetMonth, historical = null) {
    const rows = historical || getHistoricalCategorySpend(category, targetYear, targetMonth);
    const chronological = [...rows].sort((a,b)=>monthSerial(a.year,a.month)-monthSerial(b.year,b.month));
    const nonZero = chronological.filter(r => Number(r.value) > 0);
    const totalMonths = chronological.length;
    const activeMonths = nonZero.length;
    const activeRatio = totalMonths ? activeMonths / totalMonths : 0;
    const dataYears = new Set(chronological.map(r=>r.year)).size;

    const monthActive = Array(12).fill(0);
    const monthObserved = Array(12).fill(0);
    const monthAmounts = Array(12).fill(0);
    chronological.forEach(r => {
        monthObserved[r.month] += 1;
        if ((Number(r.value)||0) > 0) {
            monthActive[r.month] += 1;
            monthAmounts[r.month] += Number(r.value)||0;
        }
    });

    const activeByYear = new Map();
    nonZero.forEach(r => activeByYear.set(r.year, (activeByYear.get(r.year)||0) + 1));
    const observedYears = [...new Set(chronological.map(r=>r.year))];
    const activeMonthsPerYear = observedYears.map(y=>activeByYear.get(y)||0);
    const medianActiveMonthsPerYear = median(activeMonthsPerYear);

    const totalActive = monthActive.reduce((s,v)=>s+v,0);
    const totalAmount = monthAmounts.reduce((s,v)=>s+v,0);
    const top3OccurrenceShare = totalActive ? [...monthActive].sort((a,b)=>b-a).slice(0,3).reduce((s,v)=>s+v,0) / totalActive : 0;
    const top3AmountShare = totalAmount ? [...monthAmounts].sort((a,b)=>b-a).slice(0,3).reduce((s,v)=>s+v,0) / totalAmount : 0;
    const concentration = Math.max(top3OccurrenceShare, top3AmountShare);

    const occurrenceRates = monthObserved.map((n,m)=>n ? monthActive[m] / n : 0);
    const maxOccurrenceRate = Math.max(0, ...occurrenceRates);
    const repeatedMonthEvents = monthActive.reduce((s,n)=>s+(n>=2?n:0),0);
    const repeatedMonthShare = totalActive ? repeatedMonthEvents / totalActive : 0;
    const exactOccurrence = occurrenceRates[targetMonth] || 0;
    const prevOccurrence = occurrenceRates[(targetMonth+11)%12] || 0;
    const nextOccurrence = occurrenceRates[(targetMonth+1)%12] || 0;
    // A small adjacent-month allowance helps categories that drift by a few weeks
    // between years (holidays, annual insurance, school expenses...).
    const calendarAffinity = clamp(exactOccurrence*0.70 + prevOccurrence*0.15 + nextOccurrence*0.15, 0, 1);

    const sameMonthPositive = chronological.filter(r=>r.month===targetMonth && Number(r.value)>0);
    const windowPositive = chronological.filter(r=>{
        if ((Number(r.value)||0) <= 0) return false;
        const d = Math.min((r.month-targetMonth+12)%12, (targetMonth-r.month+12)%12);
        return d <= 1;
    });

    const positiveSerials = nonZero.map(r=>monthSerial(r.year,r.month));
    const gaps = [];
    for (let i=1;i<positiveSerials.length;i++) {
        const gap = positiveSerials[i]-positiveSerials[i-1];
        if (gap > 0) gaps.push(gap);
    }
    const medianGap = median(gaps);
    const lastPositive = nonZero.length ? nonZero[nonZero.length-1] : null;
    const monthsSinceLast = lastPositive ? monthSerial(targetYear,targetMonth)-monthSerial(lastPositive.year,lastPositive.month) : null;
    let dueScore = activeRatio;
    if (medianGap > 0 && monthsSinceLast !== null && monthsSinceLast >= 0) {
        const ratio = monthsSinceLast / medianGap;
        // Peaks around the typical interval and falls when far too early/late.
        dueScore = clamp(1 - Math.abs(ratio-1)*0.75, 0, 1);
    }

    let patternType = 'variable';
    if (activeRatio >= 0.65) patternType = 'dense';
    else if (dataYears >= 3 && medianActiveMonthsPerYear <= 5 && concentration >= 0.55 && (repeatedMonthShare >= 0.50 || maxOccurrenceRate >= 0.45)) patternType = 'sparse-seasonal';
    else if (activeRatio <= 0.42 || medianActiveMonthsPerYear <= 4) patternType = 'intermittent';

    return {
        patternType, totalMonths, activeMonths, activeRatio, dataYears,
        medianActiveMonthsPerYear, concentration, exactOccurrence, calendarAffinity,
        maxOccurrenceRate, repeatedMonthShare, sameMonthPositive, windowPositive, nonZero, medianGap, monthsSinceLast, dueScore,
        occurrenceRates
    };
}

function getAmountTrendFactor(nonZero) {
    const byYear = new Map();
    nonZero.forEach(r=>{
        const cur=byYear.get(r.year)||[];
        cur.push(Number(r.value)||0);
        byYear.set(r.year,cur);
    });
    const yearly=[...byYear.entries()].map(([year,values])=>({year,level:robustBlend(values,0.50)})).filter(x=>x.level>0).sort((a,b)=>a.year-b.year);
    let trendFactor=1;
    if(yearly.length>=2){
        const recent=yearly[yearly.length-1].level;
        const olderMedian=median(yearly.slice(0,-1).map(x=>x.level));
        if(olderMedian>0) trendFactor=clamp(recent/olderMedian,0.78,1.28);
    }
    return {trendFactor, yearly};
}

function getIntermittentForecast(category, year, month, historical, pattern) {
    const nonZero = pattern.nonZero;
    const {trendFactor} = getAmountTrendFactor(nonZero);

    const globalRecent = nonZero.map((r,idx)=>({...r,weight:Math.pow(0.94, Math.max(0, nonZero.length-1-idx))}));
    const globalMean = weightedMean(globalRecent,'value');
    const globalMedian = median(nonZero.map(r=>Number(r.value)||0));
    const globalEventAmount = globalMean*0.55 + globalMedian*0.45;

    const directPool = pattern.sameMonthPositive.length >= 2 ? pattern.sameMonthPositive : pattern.windowPositive;
    const directRows = directPool.map(r=>({ ...r, weight: Math.max(0.30, Math.pow(0.86, Math.max(0, year-r.year))) }));
    const directMean = directRows.length ? weightedMean(directRows,'value') : 0;
    const directMedian = directRows.length ? median(directRows.map(r=>Number(r.value)||0)) : 0;
    const directAmount = directRows.length ? directMean*0.60 + directMedian*0.40 : globalEventAmount;

    const eventAmount = clamp((directAmount*0.65 + globalEventAmount*0.35) * (0.88 + 0.12*trendFactor), 0, Math.max(directAmount,globalEventAmount,1)*1.6);
    const overallOccurrence = pattern.activeRatio;

    let occurrenceProbability;
    let method;
    if (pattern.patternType === 'sparse-seasonal') {
        const sampleWeight = clamp(pattern.dataYears / 5, 0.30, 1);
        const seasonalP = pattern.calendarAffinity;
        occurrenceProbability = clamp(seasonalP*sampleWeight + overallOccurrence*(1-sampleWeight), 0, 1);
        method = 'sparse-seasonal-hurdle';
    } else {
        // Intermittent demand: combine month-of-year information with an event
        // interval/hazard signal. This is related to Croston-style forecasting,
        // but keeps a zero forecast when an event is not currently likely.
        occurrenceProbability = clamp(pattern.calendarAffinity*0.35 + pattern.dueScore*0.40 + overallOccurrence*0.25, 0, 1);
        method = 'intermittent-hazard';
    }

    // Central forecast answers "what is most likely to happen this month?" rather
    // than smearing every occasional expense across all months. Budget still keeps
    // a probability-weighted reserve for uncertain events.
    let expected = 0;
    // For absolute-error metrics (MAE/WAPE), the statistically sensible point
    // forecast for a zero-vs-event process is the most likely state. Therefore we
    // predict the event only above 50% probability; otherwise the central forecast
    // stays at zero. The budget can still reserve the probability-weighted amount.
    if (occurrenceProbability >= 0.50) expected = eventAmount;

    const reserveExpected = pattern.patternType === 'intermittent'
        ? eventAmount * (pattern.medianGap > 0 ? Math.min(1, 0.95 / pattern.medianGap) : overallOccurrence)
        : eventAmount * occurrenceProbability;
    const eventValues = nonZero.map(r=>Number(r.value)||0);
    const med = median(eventValues) || eventAmount;
    const mad = median(eventValues.map(v=>Math.abs(v-med)));
    const volatility = med>0 ? mad/med : 0;
    const buffer = clamp(0.04 + volatility*0.16, 0.04, 0.14);
    const budgetBase = Math.max(expected, reserveExpected);
    const value = budgetBase * (1 + buffer);

    let confidence='low';
    if(pattern.dataYears>=5 && directPool.length>=4) confidence='high';
    else if(pattern.dataYears>=3 || nonZero.length>=6) confidence='medium';

    return {
        value:round2(value), expected:round2(expected), bufferPct:round2(buffer*100), confidence,
        method, patternType:pattern.patternType, dataMonths:nonZero.length, dataYears:pattern.dataYears,
        seasonalYears:new Set(pattern.sameMonthPositive.map(r=>r.year)).size,
        seasonalIndex:round2(pattern.calendarAffinity), seasonalOccurrence:round2(pattern.calendarAffinity*100),
        seasonalStrength:round2(pattern.concentration), seasonalDirect:round2(directAmount), trendFactor:round2(trendFactor),
        occurrenceProbability:round2(occurrenceProbability*100), activeRatio:round2(pattern.activeRatio*100),
        concentration:round2(pattern.concentration*100), medianGap:round2(pattern.medianGap||0),
        monthsSinceLast:pattern.monthsSinceLast===null?null:round2(pattern.monthsSinceLast), eventAmount:round2(eventAmount)
    };
}

function getDenseVariableForecast(category, year, month, historical, pattern, seasonalRowsOverride = null) {
    const nonZero = historical.filter(x=>x.value>0);
    const recentRows = historical.map((r,idx)=>({...r,weight:Math.pow(0.965,idx)}));
    const recentLevel = weightedMean(recentRows,'value');

    const seasonalRows = Array.isArray(seasonalRowsOverride) ? seasonalRowsOverride : getHistoricalYearSeasonality(category,year,month);
    let seasonalIndex = 1;
    let seasonalDirect = 0;
    let seasonalOccurrence = 0;
    let seasonalStrength = 0;
    if(seasonalRows.length>=2){
        const weightedRatio = weightedMean(seasonalRows,'ratio');
        const medianRatio = median(seasonalRows.map(r=>r.ratio));
        seasonalIndex = clamp((weightedRatio*0.60)+(medianRatio*0.40),0.25,3.5);
        const directMean = weightedMean(seasonalRows,'value');
        const directMedian = median(seasonalRows.map(r=>Number(r.value)||0));
        seasonalDirect = directMean*0.60+directMedian*0.40;
        seasonalOccurrence = seasonalRows.filter(r=>(Number(r.value)||0)>0).length / seasonalRows.length;
        const indexDistance = Math.min(1, Math.abs(Math.log(Math.max(0.05, seasonalIndex))) / Math.log(3));
        const sampleStrength = Math.min(1, seasonalRows.length / 5);
        seasonalStrength = clamp((seasonalOccurrence*0.55 + indexDistance*0.45) * sampleStrength, 0, 1);
    }

    const {trendFactor, yearly}=getAmountTrendFactor(nonZero);
    let expected=recentLevel*seasonalIndex;
    if(yearly.length>=2) expected*=0.82+0.18*trendFactor;
    if(seasonalRows.length>=3){
        const directWeight=clamp(0.08+seasonalStrength*0.45,0.08,0.55);
        const adjustedDirect=seasonalDirect*(yearly.length>=2?(0.88+0.12*trendFactor):1);
        expected=expected*(1-directWeight)+adjustedDirect*directWeight;
    }

    const values=nonZero.map(x=>x.value);
    const med=median(values)||expected;
    const mad=median(values.map(v=>Math.abs(v-med)));
    const volatility=med>0?mad/med:0;
    const buffer=clamp(0.02+volatility*0.20,0.02,0.10);
    const value=expected*(1+buffer);
    const dataYears=new Set(nonZero.map(x=>x.year)).size;
    const seasonalYears=seasonalRows.length;
    let confidence='low';
    if(dataYears>=5&&nonZero.length>=18&&seasonalYears>=4) confidence='high';
    else if(dataYears>=2||nonZero.length>=4) confidence='medium';

    return {value:round2(value),expected:round2(expected),bufferPct:round2(buffer*100),confidence,
        method:pattern.patternType==='dense'?'dense-seasonal-trend':'variable-multiyear', patternType:pattern.patternType,
        dataMonths:nonZero.length,dataYears,seasonalYears,seasonalIndex:round2(seasonalIndex),
        seasonalOccurrence:round2(seasonalOccurrence*100),seasonalStrength:round2(seasonalStrength),
        seasonalDirect:round2(seasonalDirect),trendFactor:round2(trendFactor),
        occurrenceProbability:round2(pattern.activeRatio*100), activeRatio:round2(pattern.activeRatio*100),
        concentration:round2(pattern.concentration*100), medianGap:round2(pattern.medianGap||0),
        monthsSinceLast:pattern.monthsSinceLast===null?null:round2(pattern.monthsSinceLast)
    };
}

function getCategoryAdaptiveLegacyForecast(category, year, month, historicalOverride = null) {
    const historical = Array.isArray(historicalOverride) ? historicalOverride : getHistoricalCategorySpend(category, year, month);
    const nonZero = historical.filter(x=>x.value>0);
    if(!nonZero.length) return {value:0,expected:0,confidence:'low',method:'no-data',patternType:'no-data',dataMonths:0,dataYears:0,seasonalYears:0,seasonalIndex:1,trendFactor:1,occurrenceProbability:0};

    const pattern = getCategoryPatternStats(category, year, month, historical);
    if(pattern.patternType==='sparse-seasonal' || pattern.patternType==='intermittent') {
        return getIntermittentForecast(category, year, month, historical, pattern);
    }
    const seasonalRows = getHistoricalYearSeasonalityFromRows(historical, year, month);
    return getDenseVariableForecast(category, year, month, historical, pattern, seasonalRows);
}


function rowsChronological(rows) {
    return (Array.isArray(rows) ? rows : [])
        .map(r=>({year:Number(r.year),month:Number(r.month),value:Math.max(0,Number(r.value)||0)}))
        .filter(r=>Number.isFinite(r.year)&&Number.isFinite(r.month))
        .sort((a,b)=>monthSerial(a.year,a.month)-monthSerial(b.year,b.month));
}

function getCandidateBuffer(values, expected, min = 0.02, max = 0.12) {
    const nums=(Array.isArray(values)?values:[]).map(Number).filter(v=>Number.isFinite(v)&&v>=0);
    if(!nums.length || expected<=0) return min;
    const med=median(nums);
    const scale=Math.max(med, expected, 1);
    const mad=median(nums.map(v=>Math.abs(v-med)));
    return clamp(min + (mad/scale)*0.18, min, max);
}

function makeCandidateResult(expected, budget, method, rows, extra = {}) {
    const nonZero=(Array.isArray(rows)?rows:[]).filter(r=>(Number(r.value)||0)>0);
    const dataYears=new Set(nonZero.map(r=>r.year)).size;
    return {
        expected:round2(Math.max(0,Number(expected)||0)),
        value:round2(Math.max(0,Number(budget)||0)),
        method,
        confidence:dataYears>=4&&nonZero.length>=12?'high':dataYears>=2&&nonZero.length>=4?'medium':'low',
        patternType:extra.patternType||method,
        dataMonths:nonZero.length,
        dataYears,
        seasonalYears:extra.seasonalYears||0,
        seasonalIndex:extra.seasonalIndex??1,
        trendFactor:extra.trendFactor??1,
        occurrenceProbability:extra.occurrenceProbability??0,
        ...extra
    };
}

function predictRecentRobust(rows, year, month) {
    const all=rowsChronological(rows);
    const recent=all.slice(-18).reverse();
    if(!recent.length) return makeCandidateResult(0,0,'recent-robust',rows);
    const weighted=recent.map((r,i)=>({...r,weight:Math.pow(0.88,i)}));
    const mean=weightedMean(weighted,'value');
    const med=median(recent.map(r=>r.value));
    const expected=mean*0.72+med*0.28;
    const buffer=getCandidateBuffer(recent.map(r=>r.value),expected,0.02,0.10);
    return makeCandidateResult(expected,expected*(1+buffer),'recent-robust',rows,{bufferPct:round2(buffer*100)});
}

function predictSameMonth(rows, year, month) {
    const same=rowsChronological(rows).filter(r=>r.month===month).sort((a,b)=>b.year-a.year);
    if(!same.length) return makeCandidateResult(0,0,'same-month',rows,{seasonalYears:0});
    const weighted=same.map(r=>({...r,weight:Math.max(0.25,Math.pow(0.80,Math.max(0,year-r.year)))}));
    const mean=weightedMean(weighted,'value');
    const med=median(same.map(r=>r.value));
    let expected=mean*0.68+med*0.32;
    const positive=same.filter(r=>r.value>0);
    if(positive.length>=2){
        const newest=positive[0].value;
        const older=median(positive.slice(1).map(r=>r.value));
        if(older>0) expected*=0.88+0.12*clamp(newest/older,0.75,1.30);
    }
    const buffer=getCandidateBuffer(same.map(r=>r.value),expected,0.03,0.12);
    return makeCandidateResult(expected,expected*(1+buffer),'same-month',rows,{seasonalYears:same.length,bufferPct:round2(buffer*100)});
}

function predictSeasonalWindow(rows, year, month) {
    const all=rowsChronological(rows);
    const selected=[];
    all.forEach(r=>{
        const d=Math.min((r.month-month+12)%12,(month-r.month+12)%12);
        if(d>1)return;
        const monthWeight=d===0?1:0.22;
        const yearWeight=Math.max(0.25,Math.pow(0.82,Math.max(0,year-r.year)));
        selected.push({...r,weight:monthWeight*yearWeight});
    });
    if(!selected.length) return makeCandidateResult(0,0,'seasonal-window',rows);
    const mean=weightedMean(selected,'value');
    const direct=selected.filter(r=>r.month===month);
    const directMed=direct.length?median(direct.map(r=>r.value)):mean;
    const expected=mean*0.55+directMed*0.45;
    const buffer=getCandidateBuffer(selected.map(r=>r.value),expected,0.03,0.12);
    return makeCandidateResult(expected,expected*(1+buffer),'seasonal-window',rows,{seasonalYears:new Set(selected.map(r=>r.year)).size,bufferPct:round2(buffer*100)});
}

function predictLastYear(rows, year, month) {
    const same=rowsChronological(rows).filter(r=>r.month===month&&r.year<year).sort((a,b)=>b.year-a.year);
    if(!same.length) return makeCandidateResult(0,0,'last-year',rows);
    const latest=same[0];
    let expected=latest.value;
    if(same.length>=3){
        const older=median(same.slice(1,4).map(r=>r.value));
        if(older>0 && latest.value>0) expected*=0.92+0.08*clamp(latest.value/older,0.75,1.30);
    }
    const buffer=getCandidateBuffer(same.slice(0,4).map(r=>r.value),expected,0.02,0.10);
    return makeCandidateResult(expected,expected*(1+buffer),'last-year',rows,{seasonalYears:same.length,bufferPct:round2(buffer*100)});
}

function predictSeasonalIndex(rows, year, month) {
    const all=rowsChronological(rows);
    if(!all.length) return makeCandidateResult(0,0,'seasonal-index',rows);
    const recent=all.slice(-18).reverse().map((r,i)=>({...r,weight:Math.pow(0.90,i)}));
    const level=weightedMean(recent,'value');
    const seasonalRows=getHistoricalYearSeasonalityFromRows(all,year,month);
    if(!seasonalRows.length) return predictRecentRobust(rows,year,month);
    const ratio=clamp(weightedMean(seasonalRows,'ratio')*0.65+median(seasonalRows.map(r=>r.ratio))*0.35,0,3.2);
    const direct=weightedMean(seasonalRows,'value');
    const expected=(level*ratio)*0.70+direct*0.30;
    const buffer=getCandidateBuffer(seasonalRows.map(r=>r.value),expected,0.03,0.11);
    return makeCandidateResult(expected,expected*(1+buffer),'seasonal-index',rows,{seasonalYears:seasonalRows.length,seasonalIndex:round2(ratio),bufferPct:round2(buffer*100)});
}

function predictEventCalendar(rows, year, month) {
    const all=rowsChronological(rows);
    if(!all.some(r=>r.value>0)) return makeCandidateResult(0,0,'event-calendar',rows);
    const pattern=getCategoryPatternStats('',year,month,all);
    const directPool=pattern.sameMonthPositive.length>=2?pattern.sameMonthPositive:pattern.windowPositive;
    const positives=directPool.length?directPool:pattern.nonZero;
    const eventAmount=robustBlend(positives.map(r=>r.value),0.45);
    const p=clamp(pattern.calendarAffinity*0.70+pattern.activeRatio*0.15+pattern.dueScore*0.15,0,1);
    const expected=p>=0.52?eventAmount:0;
    const reserve=eventAmount*p;
    const buffer=getCandidateBuffer(positives.map(r=>r.value),Math.max(expected,reserve),0.03,0.10);
    return makeCandidateResult(expected,Math.max(expected,reserve)*(1+buffer),'event-calendar',rows,{
        seasonalYears:new Set(pattern.sameMonthPositive.map(r=>r.year)).size,
        occurrenceProbability:round2(p*100), patternType:pattern.patternType,
        eventAmount:round2(eventAmount), bufferPct:round2(buffer*100)
    });
}


function predictMultiYearTrend(rows, year, month) {
    const historical=rowsChronological(rows).slice().reverse(); // newest first, like v2.38.2
    const nonZero=historical.filter(r=>(Number(r.value)||0)>0);
    if(!nonZero.length) return makeCandidateResult(0,0,'multi-year-trend',rows);

    // Proven v2.38.2 level model: all observed months contribute with recency decay.
    const recentRows=historical.map((r,idx)=>({...r,weight:Math.pow(0.965,idx)}));
    const recentLevel=weightedMean(recentRows,'value');

    // Seasonal index by historical year. Require at least 4 positive months in the
    // year so a partial/very sparse year does not create a fake seasonal pattern.
    const byYear=new Map();
    historical.forEach(r=>{
        const list=byYear.get(Number(r.year))||[];
        list.push({year:Number(r.year),month:Number(r.month),value:Number(r.value)||0});
        byYear.set(Number(r.year),list);
    });
    const seasonalRows=[];
    [...byYear.entries()].forEach(([histYear,yearRows])=>{
        const observed=new Map(yearRows.map(r=>[r.month,Number(r.value)||0]));
        const positiveMonths=[...observed.values()].filter(v=>v>0).length;
        if(observed.size<4 || positiveMonths<4) return;
        let total=0; observed.forEach(v=>total+=v);
        if(total<=0) return;
        // v2.53: rok bez pozorovaného cieľového mesiaca sa preskočí (predtým sa počítal ako nulový výdavok).
        if(!observed.has(month)) return;
        const annualAverage=total/observed.size;
        const targetValue=observed.get(month);
        const ratio=annualAverage>0?targetValue/annualAverage:0;
        if(!Number.isFinite(ratio)||ratio<0||ratio>8) return;
        const yearAge=Math.max(0,Number(year)-histYear);
        seasonalRows.push({year:histYear,value:targetValue,ratio,weight:Math.max(0.25,Math.pow(0.82,yearAge))});
    });
    let seasonalIndex=1;
    if(seasonalRows.length>=2){
        seasonalIndex=clamp(weightedMean(seasonalRows,'ratio')*0.65+median(seasonalRows.map(r=>r.ratio))*0.35,0.35,3.5);
    }

    // Conservative trend from historical yearly category levels.
    const levels=new Map();
    nonZero.forEach(r=>{
        const cur=levels.get(Number(r.year))||{sum:0,count:0};
        cur.sum+=Number(r.value)||0; cur.count++;
        levels.set(Number(r.year),cur);
    });
    const yearly=[...levels.entries()]
        .map(([histYear,v])=>({year:histYear,avg:v.count>=4?v.sum/v.count:null}))
        .filter(x=>x.avg!==null)
        .sort((a,b)=>a.year-b.year);
    let trendFactor=1;
    if(yearly.length>=2){
        const recentYear=yearly[yearly.length-1].avg;
        const olderMedian=median(yearly.slice(0,-1).map(x=>x.avg));
        if(olderMedian>0) trendFactor=clamp(recentYear/olderMedian,0.85,1.20);
    }

    let expected=recentLevel*seasonalIndex;
    if(yearly.length>=2) expected*=0.80+0.20*trendFactor;
    const buffer=getCandidateBuffer(nonZero.map(r=>r.value),expected,0.02,0.12);
    return makeCandidateResult(expected,expected*(1+buffer),'multi-year-trend',rows,{
        seasonalYears:seasonalRows.length,
        seasonalIndex:round2(seasonalIndex),
        trendFactor:round2(trendFactor),
        bufferPct:round2(buffer*100)
    });
}

function predictLegacyAdaptive(rows, category, year, month) {
    const result=getCategoryAdaptiveLegacyForecast(category,year,month,rows);
    return {...result,method:'legacy-adaptive'};
}

const FLOW_FORECAST_CANDIDATES = ['legacy-adaptive','recent-robust','multi-year-trend','same-month','seasonal-window','last-year','seasonal-index','event-calendar','zero-baseline'];

// Priors derived from the accumulated walk-forward scenario archive.
// They are category-level anchors, not permanent hard locks. A challenger may
// replace the prior only when the category's own validation data shows a clear,
// sustained improvement. This avoids the month-level overfitting seen in v2.41.
const FLOW_CATEGORY_CHAMPION_PRIORS = {
    'strava':'recent-robust',
    'zabava / dovolenky / dovolenky':'legacy-adaptive',
    'doprava':'legacy-adaptive',
    'osobna starostlivost':'recent-robust',
    'darceky':'multi-year-trend',
    'domacnost':'multi-year-trend',
    'ine':'recent-robust',
    'deti':'multi-year-trend',
    'domace zvierata':'multi-year-trend',
    'poistenie':'last-year',
    'dane':'seasonal-index',
    'uspory':'legacy-adaptive'
};

function normalizeForecastCategory(value) {
    return String(value||'').trim().toLocaleLowerCase('sk-SK').normalize('NFD').replace(/[\u0300-\u036f]/g,'');
}

function getCategoryChampionPrior(category) {
    return FLOW_CATEGORY_CHAMPION_PRIORS[normalizeForecastCategory(category)] || null;
}


function predictForecastCandidate(candidate, rows, category, year, month) {
    if(candidate==='legacy-adaptive') return predictLegacyAdaptive(rows,category,year,month);
    if(candidate==='recent-robust') return predictRecentRobust(rows,year,month);
    if(candidate==='multi-year-trend') return predictMultiYearTrend(rows,year,month);
    if(candidate==='same-month') return predictSameMonth(rows,year,month);
    if(candidate==='seasonal-window') return predictSeasonalWindow(rows,year,month);
    if(candidate==='last-year') return predictLastYear(rows,year,month);
    if(candidate==='seasonal-index') return predictSeasonalIndex(rows,year,month);
    if(candidate==='event-calendar') return predictEventCalendar(rows,year,month);
    if(candidate==='zero-baseline') return makeCandidateResult(0,0,'zero-baseline',rows);
    return predictLegacyAdaptive(rows,category,year,month);
}

function candidateStatMetrics(st, typicalPositive) {
    const denom=st.actual>0?st.actual:typicalPositive*Math.max(st.weight,1);
    const wape=st.abs/Math.max(denom,1)*100;
    const budgetWape=st.budgetAbs/Math.max(denom,1)*100;
    const meanBias=st.weight?st.signed/st.weight:0;
    const biasPct=Math.abs(meanBias)/Math.max(typicalPositive,1)*100;
    const score=wape*0.72+budgetWape*0.23+biasPct*0.05;
    return {...st,wape:round2(wape),budgetWape:round2(budgetWape),bias:round2(meanBias),score:round2(score)};
}

function evaluateForecastCandidates(category, targetYear, targetMonth, historical) {
    const chronological=rowsChronological(historical);
    const minTrainingMonths=12;
    const eligible=[];
    for(let i=minTrainingMonths;i<chronological.length;i++) eligible.push(i);
    const validation=eligible.slice(-30);
    if(validation.length<8){
        return {candidate:'legacy-adaptive',reason:'insufficient-validation',validationCount:validation.length,ranking:[]};
    }

    const makeStats=()=>new Map(FLOW_FORECAST_CANDIDATES.map(c=>[c,{candidate:c,abs:0,budgetAbs:0,signed:0,actual:0,weight:0,count:0,positiveCount:0}]));
    const stats=makeStats();
    const monthStats=makeStats();

    validation.forEach((idx,pos)=>{
        const target=chronological[idx];
        const train=chronological.slice(0,idx);
        const recencyWeight=Math.pow(0.94,validation.length-1-pos);
        FLOW_FORECAST_CANDIDATES.forEach(candidate=>{
            const pred=predictForecastCandidate(candidate,train,category,target.year,target.month);
            const forecast=Math.max(0,Number(pred?.expected)||0);
            const budget=Math.max(0,Number(pred?.value)||0);
            const actual=Math.max(0,Number(target.value)||0);
            const st=stats.get(candidate);
            st.abs+=Math.abs(forecast-actual)*recencyWeight;
            st.budgetAbs+=Math.abs(budget-actual)*recencyWeight;
            st.signed+=(forecast-actual)*recencyWeight;
            st.actual+=actual*recencyWeight;
            st.weight+=recencyWeight; st.count++; if(actual>0)st.positiveCount++;
        });
    });

    // Calendar-month evidence is deliberately shrunk toward the category score.
    // The scenario archive showed that month-specific selection helps, but only
    // after at least two prior observations; with little data it must not overfit.
    const monthEligible=eligible.filter(idx=>chronological[idx].month===targetMonth).slice(-8);
    monthEligible.forEach((idx,pos)=>{
        const target=chronological[idx];
        const train=chronological.slice(0,idx);
        const recencyWeight=Math.pow(0.90,monthEligible.length-1-pos);
        FLOW_FORECAST_CANDIDATES.forEach(candidate=>{
            const pred=predictForecastCandidate(candidate,train,category,target.year,target.month);
            const forecast=Math.max(0,Number(pred?.expected)||0);
            const budget=Math.max(0,Number(pred?.value)||0);
            const actual=Math.max(0,Number(target.value)||0);
            const st=monthStats.get(candidate);
            st.abs+=Math.abs(forecast-actual)*recencyWeight;
            st.budgetAbs+=Math.abs(budget-actual)*recencyWeight;
            st.signed+=(forecast-actual)*recencyWeight;
            st.actual+=actual*recencyWeight;
            st.weight+=recencyWeight; st.count++; if(actual>0)st.positiveCount++;
        });
    });

    const typicalPositive=median(chronological.filter(r=>r.value>0).map(r=>r.value))||1;
    const ranking=[...stats.values()].map(st=>{
        const base=candidateStatMetrics(st,typicalPositive);
        const ms=candidateStatMetrics(monthStats.get(st.candidate),typicalPositive);
        const monthCount=monthStats.get(st.candidate).count;
        const monthWeight=monthCount>=2 ? monthCount/(monthCount+8) : 0;
        const selectionScore=base.score*(1-monthWeight)+ms.score*monthWeight;
        return {...base,monthWape:ms.wape,monthCount,monthWeight:round2(monthWeight),selectionScore:round2(selectionScore)};
    }).sort((a,b)=>a.selectionScore-b.selectionScore);

    const baseline=ranking.find(r=>r.candidate==='legacy-adaptive')||ranking[0];
    let winner=ranking[0]||baseline;
    if(winner && baseline && winner.candidate!=='legacy-adaptive'){
        const required=baseline.selectionScore*0.97;
        if(!(winner.selectionScore<required)) winner=baseline;
    }
    if(winner?.candidate==='zero-baseline'){
        const positive=ranking.find(r=>r.candidate!=='zero-baseline'&&r.positiveCount>=2);
        if(positive && winner.selectionScore>positive.selectionScore*0.90) winner=positive;
    }
    return {
        candidate:winner?.candidate||'legacy-adaptive',
        validationCount:validation.length,
        validationWape:winner?.wape??null,
        validationBudgetWape:winner?.budgetWape??null,
        validationBias:winner?.bias??null,
        monthValidationCount:winner?.monthCount||0,
        monthValidationWape:winner?.monthWape??null,
        baselineWape:baseline?.wape??null,
        baselineScore:baseline?.selectionScore??baseline?.score??null,
        winnerScore:winner?.selectionScore??winner?.score??null,
        improvementPct:baseline&&winner&&baseline.selectionScore>0?round2((baseline.selectionScore-winner.selectionScore)/baseline.selectionScore*100):0,
        ranking:ranking.slice(0,4).map(r=>({candidate:r.candidate,wape:r.wape,monthWape:r.monthWape,monthCount:r.monthCount,budgetWape:r.budgetWape,score:r.selectionScore}))
    };
}


function createEmptyCandidateStats() {
    return Object.fromEntries(FLOW_FORECAST_CANDIDATES.map(c=>[c,{candidate:c,abs:0,budgetAbs:0,signed:0,actual:0,weight:0,count:0,positiveCount:0}]));
}

function createOnlineChampionState() {
    return {
        history: [],
        validationCount: 0,
        stats: createEmptyCandidateStats(),
        monthStats: Array.from({length:12},()=>createEmptyCandidateStats())
    };
}

function rankOnlineChampionState(state) {
    const positives=state.history.filter(r=>r.value>0).map(r=>r.value);
    const typicalPositive=median(positives)||1;
    return Object.values(state.stats)
        .map(st=>{
            const base=candidateStatMetrics(st,typicalPositive);
            return {...base,selectionScore:base.score};
        })
        .sort((a,b)=>a.selectionScore-b.selectionScore);
}

function selectOnlineChampion(state, category) {
    const priorCandidate=getCategoryChampionPrior(category);
    const fallbackCandidate=priorCandidate && FLOW_FORECAST_CANDIDATES.includes(priorCandidate)
        ? priorCandidate
        : 'legacy-adaptive';

    // Use the scenario-derived category prior until we have enough true
    // walk-forward evidence to challenge it. This is deliberately category-wide:
    // v2.41 showed that month-specific winners were too easy to overfit.
    if(state.validationCount<12 || state.history.length<18){
        return {
            candidate:fallbackCandidate,
            priorCandidate:fallbackCandidate,
            reason:'category-prior',
            validationCount:state.validationCount,
            ranking:[]
        };
    }

    const ranking=rankOnlineChampionState(state);
    const prior=ranking.find(r=>r.candidate===fallbackCandidate)
        || ranking.find(r=>r.candidate==='legacy-adaptive')
        || ranking[0];
    let winner=ranking[0]||prior;

    // A challenger must beat the established category prior by a meaningful margin.
    // With 36+ validation months 5% is enough; with less evidence demand 8%.
    const minImprovement=state.validationCount>=36 ? 0.05 : 0.08;
    if(winner && prior && winner.candidate!==prior.candidate){
        if(!(winner.selectionScore < prior.selectionScore*(1-minImprovement))) winner=prior;
    }

    // Do not allow a zero model to win merely because a sparse category contains
    // many zeros, unless it is decisively better than the best positive model.
    if(winner?.candidate==='zero-baseline'){
        const positive=ranking.find(r=>r.candidate!=='zero-baseline'&&r.positiveCount>=3);
        if(positive && !(winner.selectionScore < positive.selectionScore*0.82)) winner=positive;
    }

    return {
        candidate:winner?.candidate||fallbackCandidate,
        priorCandidate:fallbackCandidate,
        reason:winner?.candidate===fallbackCandidate?'category-prior-confirmed':'category-challenger',
        validationCount:state.validationCount,
        validationWape:winner?.wape??null,
        validationBudgetWape:winner?.budgetWape??null,
        validationBias:winner?.bias??null,
        monthValidationCount:0,
        monthValidationWape:null,
        baselineWape:prior?.wape??null,
        baselineScore:prior?.selectionScore??prior?.score??null,
        winnerScore:winner?.selectionScore??winner?.score??null,
        improvementPct:prior&&winner&&prior.selectionScore>0
            ? round2((prior.selectionScore-winner.selectionScore)/prior.selectionScore*100)
            : 0,
        ranking:ranking.slice(0,5).map(r=>({
            candidate:r.candidate,
            wape:r.wape,
            budgetWape:r.budgetWape,
            bias:r.bias,
            count:r.count,
            score:r.selectionScore
        }))
    };
}

function updateOnlineChampionState(state, category, year, month, actual) {
    const history=state.history;
    if(history.length>=12){
        const decay=0.94;
        Object.values(state.stats).forEach(st=>{
            st.abs*=decay; st.budgetAbs*=decay; st.signed*=decay; st.actual*=decay; st.weight*=decay;
        });
        const monthBucket=state.monthStats[month];
        Object.values(monthBucket).forEach(st=>{
            st.abs*=0.90; st.budgetAbs*=0.90; st.signed*=0.90; st.actual*=0.90; st.weight*=0.90;
        });
        FLOW_FORECAST_CANDIDATES.forEach(candidate=>{
            const pred=predictForecastCandidate(candidate,history,category,year,month);
            const forecast=Math.max(0,Number(pred?.expected)||0);
            const budget=Math.max(0,Number(pred?.value)||0);
            [state.stats[candidate],monthBucket[candidate]].forEach(st=>{
                st.abs+=Math.abs(forecast-actual);
                st.budgetAbs+=Math.abs(budget-actual);
                st.signed+=forecast-actual;
                st.actual+=Math.abs(actual);
                st.weight+=1; st.count++; if(actual>0)st.positiveCount++;
            });
        });
        state.validationCount++;
    }
    history.push({year,month,value:Math.max(0,Number(actual)||0)});
}

function getChampionSelection(category, year, month, historical) {
    const cutoffMs=getDataCutoffForTarget(year,month);
    const cutoffDate=new Date(cutoffMs);
    const cutoffKey=`${cutoffDate.getFullYear()}-${String(cutoffDate.getMonth()+1).padStart(2,'0')}`;
    const cacheKey=`${category}|${cutoffKey}`;
    if(flowChampionCache.has(cacheKey)) return flowChampionCache.get(cacheKey);

    const signature=getForecastIndexSignature();
    const championKey=String(category);
    const stored=flowModelState?.champions?.[championKey];
    if(stored && stored.cutoff===cutoffKey && stored.signature===signature && FLOW_FORECAST_CANDIDATES.includes(stored.candidate)){
        const restored={...stored};
        flowChampionCache.set(cacheKey,restored);
        return restored;
    }

    const stateKey=`${String(category)}|${cutoffKey}|${signature}`;
    let state=flowChampionStateCache.get(stateKey);
    if(!state){
        state=createOnlineChampionState();
        rowsChronological(historical).forEach(r=>updateOnlineChampionState(state,category,r.year,r.month,Number(r.value)||0));
        flowChampionStateCache.set(stateKey,state);
    }

    const selection=selectOnlineChampion(state,category);
    flowChampionCache.set(cacheKey,selection);
    flowModelState.champions=flowModelState.champions||{};
    flowModelState.champions[championKey]={...selection,cutoff:cutoffKey,signature,updatedAt:new Date().toISOString()};
    try { localStorage.setItem('flow_model_state_v235', JSON.stringify(flowModelState)); } catch (_) {}
    return selection;
}

function getVariableForecast(category, year, month) {
    const historical=getHistoricalCategorySpend(category,year,month);
    const nonZero=historical.filter(x=>x.value>0);
    if(!nonZero.length) return {value:0,expected:0,confidence:'low',method:'no-data',patternType:'no-data',dataMonths:0,dataYears:0,seasonalYears:0,seasonalIndex:1,trendFactor:1,occurrenceProbability:0,championCandidate:'no-data'};

    const selection=getChampionSelection(category,year,month,historical);
    const result=predictForecastCandidate(selection.candidate,historical,category,year,month);
    const confidence=selection.validationCount>=18&&selection.validationWape!==null&&selection.validationWape<45?'high':selection.validationCount>=10?'medium':result.confidence;
    return {
        ...result,
        confidence,
        method:`champion-${selection.candidate}`,
        championCandidate:selection.candidate,
        validationCount:selection.validationCount,
        validationWape:selection.validationWape,
        validationBudgetWape:selection.validationBudgetWape,
        validationBias:selection.validationBias,
        monthValidationCount:selection.monthValidationCount,
        monthValidationWape:selection.monthValidationWape,
        baselineWape:selection.baselineWape,
        challengerImprovement:selection.improvementPct,
        challengerRanking:selection.ranking
    };
}

function expensesForCategoryExcludingRecurring(year,month,category){
    return getExpenseItemsForMonth(year,month).filter(x=>x.category===category&&!x.isRecurring);
}

function getHistoricalIncomeRows(targetYear, targetMonth) {
    const index = rebuildForecastIndex();
    const cutoff = getDataCutoffForTarget(targetYear,targetMonth);
    const keys = Object.keys(index.months || {}).sort();
    const rows = [];
    if (!keys.length) return rows;
    const [startYear,startM1] = keys[0].split('-').map(Number);
    if (!Number.isFinite(startYear) || !Number.isFinite(startM1)) return rows;
    let cursor = new Date(startYear,startM1-1,1);
    while (cursor.getTime() < cutoff) {
        const year=cursor.getFullYear(), month=cursor.getMonth();
        const key=getMonthKey(year,month);
        const src = index.incomeMonths[key] || {};
        const bySub = Object.create(null);
        Object.entries(src.bySub || {}).forEach(([sub,b]) => {
            bySub[sub] = {
                total:Number(b?.total)||0,
                recurring:Number(b?.recurring)||0,
                variable:Number(b?.variable)||0
            };
        });
        rows.push({year,month,total:Number(src.total)||0,recurring:Number(src.recurring)||0,variable:Number(src.variable)||0,bySub});
        cursor = new Date(year,month+1,1);
    }
    return rows;
}

function forecastIncomeStream(series, targetMonth) {
    const rows = Array.isArray(series) ? series : [];
    if (!rows.length) return {value:0,method:'no-data',activeRatio:0,confidence:'low'};
    const firstPositive = rows.findIndex(r => Number(r.value) > 0);
    if (firstPositive < 0) return {value:0,method:'no-data',activeRatio:0,confidence:'low'};
    const active = rows.slice(firstPositive);
    const positive = active.filter(r=>Number(r.value)>0);
    if (!positive.length) return {value:0,method:'no-data',activeRatio:0,confidence:'low'};

    const activeRatio = positive.length / Math.max(active.length,1);
    const posValues = positive.map(r=>Number(r.value)||0);
    const targetSamples = active.filter(r=>r.month===targetMonth);
    const targetPositive = targetSamples.filter(r=>Number(r.value)>0);
    const sameMonthRatio = targetSamples.length ? targetPositive.length / targetSamples.length : 0;
    const sameMonthAmount = targetPositive.length ? robustBlend(targetPositive.map(r=>Number(r.value)||0),0.45) : 0;

    if (activeRatio >= 0.65 && positive.length >= 4) {
        const recentPositive = positive.slice(-6);
        const last3 = recentPositive.slice(-3).map(r=>Number(r.value)||0);
        const last6 = recentPositive.map(r=>Number(r.value)||0);
        // Stable income is usually a step-like series (salary changes), not a value
        // that should be aggressively extrapolated. The recent median already
        // absorbs a raise, so trend is deliberately only a very small nudge.
        let level = (median(last3)||median(last6)||0) * 0.75 + (median(last6)||0) * 0.25;

        if (recentPositive.length >= 6) {
            const prev3 = recentPositive.slice(-6,-3).map(r=>Number(r.value)||0);
            const cur3 = recentPositive.slice(-3).map(r=>Number(r.value)||0);
            const prev = median(prev3)||0, cur = median(cur3)||0;
            if (prev>0 && cur>0) {
                const relativeChange = clamp((cur-prev)/prev,-0.20,0.20);
                level *= clamp(1 + relativeChange*0.12,0.975,1.025);
            }
        }
        // Same-month seasonality is intentionally weak for stable income. Large
        // annual bonuses should ideally be a separate income stream, not inflate
        // the normal monthly salary forecast.
        if (targetPositive.length >= 2 && sameMonthAmount > 0) level = level*0.92 + sameMonthAmount*0.08;
        return {value:round2(Math.max(0,level)),method:'stable-income',activeRatio:round2(activeRatio*100),sameMonthRatio:round2(sameMonthRatio*100),confidence:positive.length>=9?'high':'medium'};
    }

    const amount = sameMonthAmount > 0 ? sameMonthAmount : robustBlend(posValues.slice(-10),0.45);
    const calendarWeight = targetSamples.length >= 2 ? 0.72 : 0.35;
    const probability = clamp(sameMonthRatio*calendarWeight + activeRatio*(1-calendarWeight),0,1);

    const threshold = activeRatio < 0.25 ? 0.56 : 0.50;
    const value = probability >= threshold ? amount : 0;
    return {
        value:round2(Math.max(0,value)),
        method:activeRatio<0.25?'sparse-income':'variable-income',
        activeRatio:round2(activeRatio*100),
        sameMonthRatio:round2(sameMonthRatio*100),
        occurrenceProbability:round2(probability*100),
        confidence:targetSamples.length>=3?'medium':'low'
    };
}

function getHistoricalIncomeForecast(targetYear, targetMonth, options = {}) {
    const rows = getHistoricalIncomeRows(targetYear,targetMonth);
    if (!rows.length) return {value:0,confidence:'low',method:'income-no-data',components:[],dataMonths:0};
    const excluded = options.excludeSubs instanceof Set ? options.excludeSubs : new Set();
    const subs = new Set();
    rows.forEach(r => Object.keys(r.bySub || {}).forEach(sub => subs.add(sub)));

    const components = [];
    let value = 0;
    subs.forEach(sub => {
        if (excluded.has(normalizeIncomeSub(sub))) return;
        const series = rows.map(r=>({year:r.year,month:r.month,value:Number(r.bySub?.[sub]?.total)||0}));
        const forecast = forecastIncomeStream(series,targetMonth);
        value += Number(forecast.value)||0;
        components.push({sub,value:round2(forecast.value),method:forecast.method,activeRatio:forecast.activeRatio,sameMonthRatio:forecast.sameMonthRatio,occurrenceProbability:forecast.occurrenceProbability,confidence:forecast.confidence});
    });
    const high = components.filter(c=>c.confidence==='high').length;
    const confidence = components.length && high/components.length>=0.5 ? 'high' : rows.length>=9 ? 'medium' : 'low';
    return {value:round2(value),confidence,method:'income-stream-meta',components,dataMonths:rows.length};
}


function clampPlanningPercent(value) {
    return Math.max(0, Math.min(999, Number(value) || 0));
}

function getPlanningHitAccuracy(reference, actual) {
    const ref = Math.max(0, Number(reference) || 0);
    const act = Math.max(0, Number(actual) || 0);
    if (act <= 0) return ref <= 0 ? 100 : 0;
    return Math.max(0, Math.min(100, 100 - (Math.abs(ref - act) / act * 100)));
}

function getPlanningUsagePercent(actual, reference) {
    const act = Math.max(0, Number(actual) || 0);
    const ref = Math.max(0, Number(reference) || 0);
    if (ref <= 0) return act <= 0 ? 0 : 999;
    return clampPlanningPercent(act / ref * 100);
}

function getPlanningComparisonTone(percent, mode = 'accuracy') {
    const value = Number(percent) || 0;
    if (mode === 'usage') {
        if (value > 100) return 'danger';
        if (value >= 90) return 'warning';
        return 'good';
    }
    if (value >= 90) return 'good';
    if (value >= 75) return 'warning';
    return 'danger';
}

function getMonthArchiveComparison(targetMonth, actualExpenses) {
    // v2.54: uložená snímka ukončeného mesiaca má prednosť a už sa nepočíta znova.
    const storedSnapshot = getStoredMonthSnapshot(targetMonth);
    if (storedSnapshot) return getMonthComparisonFromSnapshot(storedSnapshot);

    const rows = (Array.isArray(flowForecastArchive) ? flowForecastArchive : [])
        .filter(r => normalizeMonthKey(r.targetMonth) === normalizeMonthKey(targetMonth))
        .filter(r => String(r.category || '') !== '__INCOME__')
        .filter(r => Number.isFinite(Number(r.forecastAmount)) || Number.isFinite(Number(r.budgetAmount)));

    const actual = Math.max(0, Number(actualExpenses) || 0);
    if (!rows.length) return null;

    // Prefer real snapshots created while the month was being planned/run; otherwise the walk-forward
    // backtest of the current model. Budget = earliest stored plan, forecast = latest stored forecast.
    // v2.54.1: z duplicitných kópií sa berie jeden riadok na kategóriu (predtým sa sčítali).
    const picked = pickArchiveFirstLast(rows);
    if (!picked) return null;

    const sumField = (group, field) => round2(group.reduce((sum, row) => {
        const value = Number(row?.[field]);
        return sum + (Number.isFinite(value) ? value : 0);
    }, 0));

    const archivedBudget = sumField(picked.first, 'budgetAmount');
    const archivedForecast = sumField(picked.last, 'forecastAmount');

    return {
        budget: archivedBudget,
        forecast: archivedForecast,
        budgetAccuracy: getPlanningHitAccuracy(archivedBudget, actual),
        forecastAccuracy: getPlanningHitAccuracy(archivedForecast, actual),
        budgetDelta: round2(archivedBudget - actual),
        forecastDelta: round2(archivedForecast - actual),
        source: picked.source
    };
}

function renderPlanningMeter({label, percent, amountText, tone='good', accuracy=false}) {
    const safePercent = Math.max(0, Number(percent) || 0);
    const width = Math.min(100, safePercent);
    return `<div class="planning-compare-row">
        <div class="planning-compare-row-head">
            <div><span>${label}</span><strong>${Math.round(safePercent)}%</strong></div>
            <small>${amountText || ''}</small>
        </div>
        <div class="planning-compare-track" role="progressbar" aria-valuemin="0" aria-valuemax="${accuracy ? 100 : Math.max(100, Math.ceil(safePercent))}" aria-valuenow="${Math.round(safePercent)}">
            <div class="planning-compare-fill tone-${tone}" style="width:${width}%"></div>
            ${!accuracy && safePercent > 100 ? '<i class="planning-over-marker">+</i>' : ''}
        </div>
    </div>`;
}

function renderClosedMonthComparison(month) {
    const cmp = month.archiveComparison;
    if (!cmp) {
        return `<div class="planning-comparison-card is-muted">
            <div class="planning-comparison-head"><div><span class="planning-comparison-eyebrow">Presnosť plánu</span><strong>Zatiaľ bez uloženého porovnania</strong></div></div>
            <p>Skutočné výdavky sú z transakcií. Ak sa pôvodný plán nezachoval, Flow sa ho pokúsi spätne dopočítať iba z údajov, ktoré boli vtedy dostupné.</p>
        </div>`;
    }

    const budgetTone = getPlanningComparisonTone(cmp.budgetAccuracy, 'accuracy');
    const forecastTone = getPlanningComparisonTone(cmp.forecastAccuracy, 'accuracy');
    const sourceLabel = cmp.source === 'snapshot' ? 'uložené počas mesiaca' : 'spätne dopočítané';
    // Uložená snímka zobrazuje aj skutočnosť zo seba (nemení sa, keď sa neskôr upravia transakcie).
    const actualShown = cmp.stored ? cmp.actual : month.actualExpenses;

    return `<div class="planning-comparison-card">
        <div class="planning-comparison-head">
            <div><span class="planning-comparison-eyebrow">Ako presne sme trafili mesiac</span><strong>Plán vs. skutočnosť</strong></div>
            <span class="planning-source-pill">${sourceLabel}</span>
        </div>

        <div class="planning-closed-summary">
            <div class="planning-closed-summary-item">
                <span>Rozpočet</span>
                <strong>${formatCurrency(cmp.budget)}</strong>
                <small>${cmp.budgetDelta >= 0 ? 'rezerva ' : 'prekročenie '}${formatCurrency(Math.abs(cmp.budgetDelta))}</small>
            </div>
            <div class="planning-closed-summary-item">
                <span>Odhad</span>
                <strong>${formatCurrency(cmp.forecast)}</strong>
                <small>odchýlka ${formatCurrency(Math.abs(cmp.forecastDelta))}</small>
            </div>
            <div class="planning-closed-summary-item actual">
                <span>Skutočné výdavky</span>
                <strong>${formatCurrency(actualShown)}</strong>
                <small>${cmp.stored ? 'uložené pri uzavretí mesiaca' : 'zo zapísaných transakcií'}</small>
            </div>
        </div>

        ${renderPlanningMeter({
            label:'Budget – zhoda',
            percent:cmp.budgetAccuracy,
            tone:budgetTone,
            accuracy:true,
            amountText:`${formatCurrency(cmp.budget)} vs. ${formatCurrency(actualShown)}`
        })}
        ${renderPlanningMeter({
            label:'Forecast – zhoda',
            percent:cmp.forecastAccuracy,
            tone:forecastTone,
            accuracy:true,
            amountText:`${formatCurrency(cmp.forecast)} vs. ${formatCurrency(actualShown)}`
        })}
        <div class="planning-comparison-foot">100 % = presná zhoda. Budget a forecast sú historické hodnoty pre daný mesiac; skutočnosť sa berie zo zapísaných výdavkov.</div>
    </div>`;
}

function renderCurrentMonthProgress(month) {
    const budgetUsage = getPlanningUsagePercent(month.actualExpenses, month.budget);
    const forecastUsage = getPlanningUsagePercent(month.actualExpenses, month.forecast);
    const incomeProgress = getPlanningUsagePercent(month.actualIncome, month.plannedIncome);
    const now = new Date();
    const monthDays = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const timeUsage = Math.round(now.getDate() / monthDays * 100);
    const incomeRemaining = Math.max(0, round2((Number(month.plannedIncome) || 0) - (Number(month.actualIncome) || 0)));

    return `<div class="planning-live-progress-stack">
        <div class="planning-comparison-card is-live">
            <div class="planning-comparison-head">
                <div>
                    <span class="planning-comparison-eyebrow">Výdavky mesiaca</span>
                    <strong>${formatCurrency(month.actualExpenses)} minuté doteraz</strong>
                </div>
                <span class="planning-source-pill current">${timeUsage}% mesiaca</span>
            </div>
            ${renderPlanningMeter({
                label:'Z rozpočtu vyčerpané',
                percent:budgetUsage,
                tone:getPlanningComparisonTone(budgetUsage,'usage'),
                amountText:`${formatCurrency(month.actualExpenses)} z ${formatCurrency(month.budget)}`
            })}
            ${renderPlanningMeter({
                label:'Z odhadu výdavkov',
                percent:forecastUsage,
                tone:getPlanningComparisonTone(forecastUsage,'usage'),
                amountText:`${formatCurrency(month.actualExpenses)} z ${formatCurrency(month.forecast)}`
            })}
            <div class="planning-comparison-foot">Koľko si už minul v porovnaní s rozpočtom a odhadom výdavkov na celý mesiac.</div>
        </div>

        <div class="planning-comparison-card is-live planning-income-progress">
            <div class="planning-comparison-head">
                <div>
                    <span class="planning-comparison-eyebrow">Príjmy mesiaca</span>
                    <strong>${formatCurrency(month.actualIncome)} prijaté doteraz</strong>
                </div>
                <span class="planning-source-pill income">${Math.round(incomeProgress)}%</span>
            </div>

            ${renderPlanningMeter({
                label:'Z očakávaných príjmov prijaté',
                percent:incomeProgress,
                tone:incomeProgress >= 100 ? 'good' : 'current',
                amountText:`${formatCurrency(month.actualIncome)} z ${formatCurrency(month.plannedIncome)}`
            })}

            <div class="planning-income-summary">
                <div>
                    <span>Očakávaný príjem</span>
                    <strong>${formatCurrency(month.plannedIncome)}</strong>
                </div>
                <div>
                    <span>Ešte očakávam</span>
                    <strong>${formatCurrency(incomeRemaining)}</strong>
                </div>
            </div>

            <div class="planning-comparison-foot">Prijaté sú reálne príjmy z transakcií. Čakajúce plánované udalosti sú v očakávaní; po potvrdení zhody s reálnou transakciou ich Flow už druhýkrát neočakáva.</div>
        </div>
    </div>`;
}

// v2.53: odhad zvyšku mesiaca a rozpätie.
// Konštanty sú pomenované, aby sa dali meniť a testovať na jednom mieste.
const FLOW_PACE_MAX_WEIGHT = 0.5;      // najviac polovicu odhadu môže určiť doterajšie tempo
const FLOW_PACE_WEIGHT_PER_PROGRESS = 0.6; // váha tempa rastie s priebehom mesiaca
const FLOW_PACE_MAX_RATIO = 2;         // tempo nikdy nepredpovedá viac ako 2× model
const FLOW_RANGE_Z = 1.2816;           // ~80 % pásmo pri normálnom rozdelení
const FLOW_RANGE_SIGMA_PER_WAPE = 1.25; // sigma ≈ 1.25 × priemerná absolútna chyba
const FLOW_RANGE_SELECTION_INFLATION = 1.3; // chyba víťazného modelu je optimistická (vybral sa z 9)
const FLOW_RANGE_FALLBACK_WAPE = 40;   // kategórie bez validácie (v %)
const FLOW_RANGE_CORRELATION = 0.25;   // kategórie sa nemýlia úplne nezávisle

function getMonthProgress(year, month, now = new Date()) {
    if (now.getFullYear() !== year || now.getMonth() !== month) return 1;
    const days = new Date(year, month + 1, 0).getDate();
    return Math.min(1, Math.max(0.05, now.getDate() / days));
}

// Celkový variabilný výdavok kategórie na konci aktuálneho mesiaca.
// Zmes dvoch pohľadov: model (koľko sa v kategórii obvykle minie za mesiac) a doterajšie tempo.
// Model je kotva, tempo ho posúva hore aj dole, no na začiatku mesiaca skoro nič (váha ~ priebeh mesiaca).
// Bez modelovej hodnoty (nová kategória) sa nič neextrapoluje.
function projectVariableMonthEnd(expected, variableActual, progress) {
    const exp = Math.max(0, Number(expected) || 0);
    const act = Math.max(0, Number(variableActual) || 0);
    if (exp <= 0) return act;
    const weight = Math.min(FLOW_PACE_MAX_WEIGHT, FLOW_PACE_WEIGHT_PER_PROGRESS * progress);
    const modelTotal = Math.max(act, exp);
    const paceTotal = Math.max(act, Math.min(act / progress, exp * FLOW_PACE_MAX_RATIO));
    return (1 - weight) * modelTotal + weight * paceTotal;
}

// Odhad neistoty variabilnej časti kategórie (sigma v eurách) pre zvyšok mesiaca.
function getCategoryForecastSigma(variable, progress) {
    const expected = Math.max(0, Number(variable?.expected ?? variable?.value) || 0);
    if (expected <= 0) return 0;
    const wape = Number.isFinite(Number(variable?.validationWape)) ? Number(variable.validationWape) : FLOW_RANGE_FALLBACK_WAPE;
    const sigmaFull = FLOW_RANGE_SIGMA_PER_WAPE * FLOW_RANGE_SELECTION_INFLATION * (wape / 100) * expected;
    return sigmaFull * Math.sqrt(Math.max(0, 1 - progress));
}

function combineForecastSigmas(sigmas) {
    const list = sigmas.filter(x => x > 0);
    const sum = list.reduce((a, b) => a + b, 0);
    const sumSq = list.reduce((a, b) => a + b * b, 0);
    return Math.sqrt((1 - FLOW_RANGE_CORRELATION) * sumSq + FLOW_RANGE_CORRELATION * sum * sum);
}

function getAnnualPlan(year) {
    const result = [];
    const expenseCategories = categories.filter(c => !isIncomeCategoryLabel(c.id));

    for (let month = 0; month < 12; month++) {
        const key = getMonthKey(year, month);
        const isCurrent = year === new Date().getFullYear() && month === new Date().getMonth();
        const closed = new Date(year, month + 1, 0) < new Date(new Date().setHours(0,0,0,0));
        const actualExpenses = Object.values(rebuildForecastIndex().months[getMonthKey(year,month)] || {}).reduce((sum,b)=>sum + (Number(b.totalExpense)||0), 0);
        const actualIncome = getIndexedIncome(year, month);
        const recurring = getRecurringForMonth(year, month);
        const events = getPlannedEventsForMonth(year, month);

        const categoryRows = expenseCategories.map(cat => {
            const actual = getIndexedCategoryValue(year, month, cat.id, 'totalExpense');
            const variableActual = getIndexedCategoryValue(year, month, cat.id, 'variableExpense');
            const recurringActual = getIndexedCategoryValue(year, month, cat.id, 'recurringExpense');
            const recurringAmount = recurring.filter(p => p.category === cat.id && p.type === 'expense').reduce((s,p) => s + getPlanMonthlyAmount(p,year,month), 0);
            // Closed months are already known. Using actuals here avoids expensive and
            // conceptually unnecessary re-forecasting of history every time Annual Plan opens.
            const variable = closed
                ? {value:variableActual,expected:variableActual,confidence:'actual',method:'actual-closed',dataMonths:0}
                : getVariableForecast(cat.id, year, month);
            const override = getBudgetOverride(cat.id, year, month);
            const base = Math.max(recurringAmount, 0) + Math.max(variable.value, 0);
            const budget = override ? Number(override.amount) || 0 : (closed ? round2(actual) : round2(base));
            const now = new Date();
            const isCurrent = year === now.getFullYear() && month === now.getMonth();
            let forecast = actual;
            let remainingRecurringRow = 0;
            let sigma = 0;
            if (!closed) {
                const expectedVariable = variable.expected ?? variable.value;
                const progress = getMonthProgress(year, month);
                // Aktuálny mesiac: model + doterajšie tempo. Budúce mesiace: model.
                const remainingVariable = isCurrent
                    ? Math.max(0, projectVariableMonthEnd(expectedVariable, variableActual, progress) - variableActual)
                    : Math.max(0, expectedVariable - variableActual);
                remainingRecurringRow = Math.max(0, recurringAmount - recurringActual);
                forecast = round2(actual + remainingVariable + remainingRecurringRow);
                if (!isCurrent) forecast = round2(base);
                sigma = getCategoryForecastSigma(variable, isCurrent ? progress : 0);
            }
            return { category: cat.id, icon: cat.icon || 'circle', actual, recurring: closed?recurringActual:recurringAmount, variable: variable.value, expected: variable.expected ?? variable.value, budget, forecast, confidence: variable.confidence, method: variable.method, dataMonths: variable.dataMonths, overridden: Boolean(override), remainingRecurring: round2(remainingRecurringRow), forecastSigma: round2(sigma) };
        });

        // Completed events are already represented by real transactions.
        // Only pending events belong to the remaining plan, preventing the
        // same win/refund/expense from being counted twice.
        const pendingEvents = events.filter(e => !isPlannedEventCompleted(e));
        const eventExpense = pendingEvents.filter(e => e.type === 'expense').reduce((s,e) => s + Math.abs(Number(e.amount) || 0), 0);
        const eventIncome = pendingEvents.filter(e => e.type === 'income').reduce((s,e) => s + Math.abs(Number(e.amount) || 0), 0);
        const recurringExpense = recurring.filter(p => p.type === 'expense').reduce((s,p) => s + getPlanMonthlyAmount(p,year,month), 0);
        const incomePlans = recurring.filter(p => p.type === 'income');
        const recurringIncome = incomePlans.reduce((s,p) => s + getPlanMonthlyAmount(p,year,month), 0);
        const coveredIncomeSubs = new Set(incomePlans.map(p=>normalizeIncomeSub(p.sub || 'Vyplata')));
        const variableBudget = categoryRows.reduce((s,r) => s + Math.max(0, r.budget - r.recurring), 0);
        const budget = closed ? round2(actualExpenses) : round2(recurringExpense + variableBudget + eventExpense);
        const forecast = closed ? actualExpenses : round2(categoryRows.reduce((s,r) => s + r.forecast, 0) + eventExpense);

        // Explicit recurring income plans replace the historical model for the same
        // income stream. This prevents a salary from being counted once in history
        // and a second time as a recurring plan.
        const incomeForecast = getHistoricalIncomeForecast(year, month, {excludeSubs:coveredIncomeSubs});
        let plannedIncome = actualIncome;
        if (!closed) {
            const isCurrentMonth = month === new Date().getMonth() && year === new Date().getFullYear();
            if (isCurrentMonth) {
                let coveredActual = 0;
                incomePlans.forEach(p => { coveredActual += getIndexedIncomeBySub(year,month,p.sub || 'Vyplata'); });
                const nonCoveredActual = getIndexedIncomeExcludingSubs(year,month,coveredIncomeSubs);
                const remainingRecurringIncome = Math.max(0, recurringIncome - coveredActual);
                const remainingModeledIncome = Math.max(0, incomeForecast.value - nonCoveredActual);
                plannedIncome = round2(actualIncome + remainingRecurringIncome + remainingModeledIncome + eventIncome);
            } else {
                plannedIncome = round2(recurringIncome + incomeForecast.value + eventIncome);
            }
        }
        // Ručná úprava príjmu nahrádza modelový odhad. V aktuálnom mesiaci nikdy nejde pod už prijatú sumu.
        const modelIncome = plannedIncome;
        const incomeOverride = closed ? null : getIncomeOverride(year, month);
        if (incomeOverride) {
            const manual = Math.max(0, Number(incomeOverride.amount) || 0);
            plannedIncome = round2(isCurrent ? Math.max(manual, actualIncome) : manual);
        }
        const plannedBalance = round2(plannedIncome - forecast);

        // „Koľko ešte môžem minúť“ = rozpočet kategórií − už minuté − pravidelné platby, ktoré ešte len prídu
        // − plánované udalosti. Reaguje na to, že míňaš menej aj viac než zvyčajne.
        let freeToSpend = null, freeBreakdown = null, forecastRange = null;
        if (!closed) {
            const coreBudget = categoryRows.reduce((s,r) => s + r.budget, 0);
            const coreSpent = categoryRows.reduce((s,r) => s + r.actual, 0);
            const remainingRecurring = categoryRows.reduce((s,r) => s + (r.remainingRecurring || 0), 0);
            if (isCurrent) {
                freeToSpend = round2(coreBudget - coreSpent - remainingRecurring - eventExpense);
                // „Z príjmu mesiaca ostáva“: očakávaný príjem mesiaca (už prijatý + ešte očakávaný) mínus výdavky, ktoré sú už
                // zapísané alebo isté. Ide o inú otázku než rezerva v rozpočte: príjem nie je strop výdavkov.
                freeBreakdown = {
                    budget: round2(coreBudget), spent: round2(coreSpent), remainingRecurring: round2(remainingRecurring), pendingEvents: round2(eventExpense),
                    income: round2(plannedIncome),
                    incomeLeft: round2(plannedIncome - coreSpent - remainingRecurring - eventExpense)
                };
            }
            const sigma = combineForecastSigmas(categoryRows.map(r => r.forecastSigma || 0));
            if (sigma > 0) {
                const floor = round2(categoryRows.reduce((s,r) => s + r.actual + (r.remainingRecurring || 0), 0) + eventExpense);
                forecastRange = { low: round2(Math.max(floor, forecast - FLOW_RANGE_Z * sigma)), high: round2(forecast + FLOW_RANGE_Z * sigma), sigma: round2(sigma) };
            }
        }

        const archiveComparison = closed ? getMonthArchiveComparison(key, actualExpenses) : null;
        result.push({ key, year, month, monthName: MONTH_NAMES_SK[month], isCurrent, closed, actualExpenses, actualIncome, recurringExpense, recurringIncome, variableBudget, eventExpense, eventIncome, budget, forecast, plannedIncome, modelIncome, incomeOverridden: Boolean(incomeOverride), incomeOverrideNote: incomeOverride?.notes || '', plannedBalance, freeToSpend, freeBreakdown, forecastRange, incomeForecast, categoryRows, events, recurring, archiveComparison });
    }
    return result;
}

// ---------------------------------------------------------------------------
// v2.54: Trvalé snímky porovnania odhad vs. skutočnosť za ukončené mesiace
// ---------------------------------------------------------------------------
// Snímka mesiaca = odhad, plán (rozpočet), skutočnosť a rozdiel, celkovo aj po kategóriách.
// Raz uložená sa nepočíta znova ani neprepisuje; zobrazuje sa vždy z uložených dát.
// Ukladá sa do localStorage aj do Google Sheets (hárok FlowMonthSnapshots).
// Výnimka: spätne dopočítaná snímka (source = 'backtest') sa smie nahradiť snímkou
// uloženou počas mesiaca (source = 'snapshot'), ak sa takáto neskôr nájde.

// Mesiac z hodnoty, ktorú Google Sheets vráti ako dátum alebo ISO časovú značku.
// Takáto hodnota je polnoc 1. dňa mesiaca v časovej zóne tabuľky, v UTC teda predchádzajúci deň 22:00 alebo 23:00.
// Pripočítanie 12 hodín a čítanie mesiaca v UTC vráti správny mesiac pre ľubovoľnú časovú zónu
// (aj keď je zariadenie v inej zóne než tabuľka).
function normalizeMonthKey(value) {
    if (value === null || value === undefined || value === '') return '';
    const pad = n => String(n).padStart(2, '0');
    const fromInstant = date => {
        if (isNaN(date.getTime())) return null;
        const shifted = new Date(date.getTime() + 12 * 3600 * 1000);
        return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}`;
    };
    if (value instanceof Date) return fromInstant(value) || '';
    const text = String(value).trim();
    if (/^\d{4}-\d{2}$/.test(text)) return text;
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text.slice(0, 7);
    return fromInstant(new Date(text)) || text;
}

function normalizeArchiveRow(row) {
    return row && typeof row === 'object' ? { ...row, targetMonth: normalizeMonthKey(row.targetMonth) } : row;
}

function readLocalMonthSnapshots() {
    try {
        const parsed = JSON.parse(localStorage.getItem(FLOW_MONTH_SNAPSHOT_KEY) || 'null');
        const items = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : []);
        return items.filter(x => x && /^\d{4}-\d{2}$/.test(String(x.monthKey || '')) && x.total);
    } catch (_) {
        return [];
    }
}

function persistMonthSnapshotsLocally() {
    try {
        localStorage.setItem(FLOW_MONTH_SNAPSHOT_KEY, JSON.stringify({ version: 1, items: flowMonthSnapshots }));
        return true;
    } catch (error) {
        console.warn('Month snapshots could not be saved locally:', error);
        return false;
    }
}

function findMonthSnapshotRaw(monthKey) {
    const key = normalizeMonthKey(monthKey);
    return flowMonthSnapshots.find(x => x.monthKey === key) || null;
}

function isCurrentSnapshotVersion(snapshot) {
    return Boolean(snapshot) && (Number(snapshot.version) || 1) >= FLOW_MONTH_SNAPSHOT_VERSION;
}

// Zobrazuje sa iba snímka aktuálnej verzie. Staršia (chybná) sa ignoruje, kým sa neprepočíta.
function getStoredMonthSnapshot(monthKey) {
    const snapshot = findMonthSnapshotRaw(monthKey);
    return isCurrentSnapshotVersion(snapshot) ? snapshot : null;
}

function putMonthSnapshot(snapshot) {
    const index = flowMonthSnapshots.findIndex(x => x.monthKey === snapshot.monthKey);
    if (index > -1) flowMonthSnapshots[index] = snapshot; else flowMonthSnapshots.push(snapshot);
    flowMonthSnapshots.sort((a, b) => a.monthKey.localeCompare(b.monthKey));
}

// Zlúči snímky z cloudu s lokálnymi. Cloud je zdroj pravdy: kto ju uložil prvý, ten vyhráva.
// Lokálna snímka, ktorú cloud ešte nemá, ostane a odošle sa neskôr.
function mergeCloudMonthSnapshots(cloudItems) {
    const cloudKeys = new Set();
    (Array.isArray(cloudItems) ? cloudItems : []).forEach(raw => {
        const key = normalizeMonthKey(raw?.monthKey);
        if (!/^\d{4}-\d{2}$/.test(key) || !raw.total) return;
        cloudKeys.add(key);
        const local = findMonthSnapshotRaw(key);
        const cloud = { ...raw, monthKey: key, synced: true };
        // Lokálna ešte neodoslaná snímka novšej verzie je lepšia než staršia cloudová.
        if (local && !local.synced && (Number(local.version) || 1) > (Number(cloud.version) || 1)) return;
        // Lokálna ešte neodoslaná živá snímka je lepšia než cloudová spätne dopočítaná.
        if (local && !local.synced && local.source === 'snapshot' && cloud.source === 'backtest') return;
        putMonthSnapshot(cloud);
    });
    // Označená ako odoslaná, no cloud ju už nemá (napr. zmazaný riadok): odošle sa znova.
    flowMonthSnapshots.forEach(x => { if (x.synced && !cloudKeys.has(x.monthKey)) x.synced = false; });
    persistMonthSnapshotsLocally();
}

// Archív môže obsahovať viac kópií toho istého odhadu (opakovaný prepočet histórie). Pre každú kategóriu
// sa berie jeden riadok, najnovší (podľa času vzniku, potom podľa id). Súčet kópií by sumy násobil.
function latestArchiveRowPerCategory(rows) {
    const best = new Map();
    rows.forEach(r => {
        const key = String(r.category);
        const current = best.get(key);
        const stamp = `${String(r.generatedAt || '')}|${String(r.id || '')}`;
        if (!current || stamp > current.stamp) best.set(key, { row: r, stamp });
    });
    return [...best.values()].map(x => x.row);
}

function pickArchiveFirstLast(rows) {
    const live = rows.filter(r => String(r.backtest || '') !== 'walk-forward');
    const source = live.length
        ? live
        : rows.filter(r => String(r.backtest || '') === 'walk-forward' && String(r.modelVersion || '') === String(FLOW_MODEL_VERSION));
    if (!source.length) return null;
    const byDay = new Map();
    source.forEach(r => {
        const day = String(r.generatedAt || r.evaluatedAt || '').slice(0, 10) || 'unknown';
        const group = byDay.get(day) || [];
        group.push(r);
        byDay.set(day, group);
    });
    const days = [...byDay.keys()].sort();
    // Plán = najskorší uložený plán mesiaca, odhad = posledný uložený odhad (rovnako ako getMonthArchiveComparison).
    return {
        first: latestArchiveRowPerCategory(byDay.get(days[0]) || []),
        last: latestArchiveRowPerCategory(byDay.get(days[days.length - 1]) || []),
        source: live.length ? 'snapshot' : 'backtest'
    };
}

// Zostaví snímku z archívu odhadov a skutočných transakcií. Nič nevymýšľa: bez archívu vráti null.
function buildMonthSnapshot(monthKey) {
    const key = normalizeMonthKey(monthKey);
    const match = /^(\d{4})-(\d{2})$/.exec(key);
    if (!match) return null;
    const year = Number(match[1]), month = Number(match[2]) - 1;

    const rows = (Array.isArray(flowForecastArchive) ? flowForecastArchive : []).filter(r => normalizeMonthKey(r.targetMonth) === key);
    const expenseRows = rows.filter(r => !isIncomeArchiveRow(r) && (Number.isFinite(Number(r.forecastAmount)) || Number.isFinite(Number(r.budgetAmount))));
    const picked = pickArchiveFirstLast(expenseRows);
    if (!picked) return null;

    const sum = (list, category, field) => round2(list.filter(r => String(r.category) === category).reduce((s, r) => s + (Number.isFinite(Number(r[field])) ? Number(r[field]) : 0), 0));
    const index = rebuildForecastIndex();
    const monthBuckets = index.months[key] || {};
    const names = new Set([...picked.first, ...picked.last].map(r => String(r.category)));
    Object.keys(monthBuckets).forEach(name => { if ((Number(monthBuckets[name]?.totalExpense) || 0) > 0) names.add(name); });

    const categoryRows = [...names].sort().map(category => {
        const budget = sum(picked.first, category, 'budgetAmount');
        const forecast = sum(picked.last, category, 'forecastAmount');
        const actual = round2(Number(monthBuckets[category]?.totalExpense) || 0);
        return { category, budget, forecast, actual, budgetDelta: round2(budget - actual), forecastDelta: round2(forecast - actual) };
    }).filter(r => r.budget || r.forecast || r.actual);

    const total = categoryRows.reduce((t, r) => ({ budget: t.budget + r.budget, forecast: t.forecast + r.forecast, actual: t.actual + r.actual }), { budget: 0, forecast: 0, actual: 0 });
    total.budget = round2(total.budget); total.forecast = round2(total.forecast); total.actual = round2(total.actual);
    total.budgetDelta = round2(total.budget - total.actual);
    total.forecastDelta = round2(total.forecast - total.actual);

    let income = null;
    const incomePicked = pickArchiveFirstLast(rows.filter(isIncomeArchiveRow));
    if (incomePicked) {
        const plan = round2(incomePicked.first.reduce((s, r) => s + (Number(r.budgetAmount) || 0), 0));
        const forecast = round2(incomePicked.last.reduce((s, r) => s + (Number(r.forecastAmount) || 0), 0));
        const actual = round2(getIndexedIncome(year, month));
        income = { plan, forecast, actual, planDelta: round2(plan - actual), forecastDelta: round2(forecast - actual) };
    }

    return { version: FLOW_MONTH_SNAPSHOT_VERSION, monthKey: key, source: picked.source, modelVersion: FLOW_MODEL_VERSION, createdAt: new Date().toISOString(), total, categories: categoryRows, income, synced: false };
}

function getMonthComparisonFromSnapshot(snapshot) {
    const budget = Number(snapshot.total.budget) || 0;
    const forecast = Number(snapshot.total.forecast) || 0;
    const actual = Number(snapshot.total.actual) || 0;
    return {
        budget, forecast, actual,
        budgetAccuracy: getPlanningHitAccuracy(budget, actual),
        forecastAccuracy: getPlanningHitAccuracy(forecast, actual),
        budgetDelta: round2(budget - actual),
        forecastDelta: round2(forecast - actual),
        source: snapshot.source === 'backtest' ? 'backtest' : 'snapshot',
        stored: true
    };
}

function isClosedMonth(year, month, today = new Date(new Date().setHours(0, 0, 0, 0))) {
    return new Date(year, month + 1, 0) < today;
}

// Pri štarte: uložené snímky sú už načítané (localStorage + cloud). Tu sa dopočítajú chýbajúce ukončené
// mesiace a hneď sa uložia. Bez úspešného načítania cloudu sa nič nedopočítava, aby sa nezmrazila
// horšia (spätná) snímka, keď sa živé odhady ešte len sťahujú.
async function ensureClosedMonthSnapshots() {
    if (!planningCloudOk) return { created: 0, upgraded: 0, skipped: 'cloud-not-loaded' };
    const today = new Date(new Date().setHours(0, 0, 0, 0));
    const years = typeof getHistoricalDataYears === 'function' ? getHistoricalDataYears() : [];
    let created = 0, upgraded = 0;

    years.forEach(year => {
        for (let month = 0; month < 12; month++) {
            if (!isClosedMonth(year, month, today)) continue;
            const key = getMonthKey(year, month);
            const raw = findMonthSnapshotRaw(key);
            const current = isCurrentSnapshotVersion(raw);
            if (current && raw.source !== 'backtest') continue;       // nemenná snímka z mesiaca
            const built = buildMonthSnapshot(key);
            if (!built) continue;
            if (!raw) { putMonthSnapshot(built); created++; }
            else if (!current) { putMonthSnapshot(built); upgraded++; }                       // snímka staršej (chybnej) verzie
            else if (built.source === 'snapshot') { putMonthSnapshot(built); upgraded++; }    // spätná → živá
        }
    });

    if (created || upgraded) {
        persistMonthSnapshotsLocally();
        if (typeof renderPlanningScreens === 'function') renderPlanningScreens();
    }
    await uploadPendingMonthSnapshots();
    return { created, upgraded };
}

// Odošle do cloudu snímky, ktoré tam ešte nie sú. Pri zlyhaní ostanú lokálne a skúsi sa to znova
// pri ďalšom štarte alebo po obnovení pripojenia.
async function uploadPendingMonthSnapshots() {
    if (monthSnapshotUploadBusy) return { uploaded: 0, failed: 0 };
    const pending = flowMonthSnapshots.filter(x => !x.synced);
    if (!pending.length) return { uploaded: 0, failed: 0 };
    monthSnapshotUploadBusy = true;
    let uploaded = 0, failed = 0;
    try {
        for (let i = 0; i < pending.length; i += 12) {
            const chunk = pending.slice(i, i + 12);
            try {
                const items = chunk.map(({ synced, ...rest }) => rest);
                const result = await planningPost({ action: 'savePlanSnapshots', items });
                (Array.isArray(result?.results) ? result.results : []).forEach(r => {
                    if (!r || r.status === 'error' || !r.snapshot) return;
                    const key = normalizeMonthKey(r.monthKey);
                    const local = findMonthSnapshotRaw(key);
                    // Cloud má staršiu (chybnú) verziu než lokálna: lokálna ostáva a odošle sa po nasadení nového scriptu.
                    if (local && (Number(r.snapshot.version) || 1) < (Number(local.version) || 1)) return;
                    // Inak cloud vyhráva: ak už snímku mal, použije sa jeho verzia (nemennosť).
                    putMonthSnapshot({ ...r.snapshot, monthKey: key, synced: true });
                    uploaded++;
                });
            } catch (error) {
                failed += chunk.length;
                console.warn('Month snapshot cloud save failed (zostáva lokálne):', error);
                break;
            }
        }
        persistMonthSnapshotsLocally();
    } finally {
        monthSnapshotUploadBusy = false;
    }
    if (uploaded && typeof renderPlanningScreens === 'function') renderPlanningScreens();
    return { uploaded, failed };
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', () => { if (planningCloudOk) uploadPendingMonthSnapshots().catch(() => {}); });
}

function isIncomeArchiveRow(row) {
    return String(row?.category || '') === '__INCOME__';
}

function getUniqueEvaluatedBacktestRows() {
    const unique = new Map();
    flowForecastArchive.forEach(row => {
        if (String(row.modelVersion || '') !== String(FLOW_MODEL_VERSION)) return;
        if (String(row.backtest || '') !== 'walk-forward') return;
        if (row.actualAmount === '' || row.actualAmount === null || row.actualAmount === undefined || !Number.isFinite(Number(row.actualAmount))) return;
        const key = `${row.targetMonth}|${row.category}|${row.modelVersion}`;
        const previous = unique.get(key);
        if (!previous || String(row.generatedAt || '') < String(previous.generatedAt || '')) unique.set(key, row);
    });
    return [...unique.values()];
}

function getEvaluatedBacktestRows() {
    // Expense accuracy remains comparable with previous model versions.
    return getUniqueEvaluatedBacktestRows().filter(row=>!isIncomeArchiveRow(row));
}

function getEvaluatedIncomeBacktestRows() {
    return getUniqueEvaluatedBacktestRows().filter(isIncomeArchiveRow);
}

function summarizeForecastRows(rows) {
    if (!rows.length) return { count:0, mae:0, wape:0, bias:0, accuracy:null, budgetMae:0, budgetWape:0, actualTotal:0 };
    let absoluteError = 0, signedError = 0, actualTotal = 0;
    let budgetAbsoluteError = 0, budgetActualTotal = 0, budgetCount = 0;
    rows.forEach(r => {
        const actual = Number(r.actualAmount) || 0;
        const forecast = Number(r.forecastAmount) || 0;
        const error = forecast - actual;
        absoluteError += Math.abs(error);
        signedError += error;
        actualTotal += Math.abs(actual);
        if (r.budgetAmount !== '' && r.budgetAmount !== null && r.budgetAmount !== undefined && Number.isFinite(Number(r.budgetAmount))) {
            budgetAbsoluteError += Math.abs(Number(r.budgetAmount) - actual);
            budgetActualTotal += Math.abs(actual);
            budgetCount++;
        }
    });
    const wape = actualTotal > 0 ? absoluteError / actualTotal * 100 : 0;
    return {
        count: rows.length,
        mae: round2(absoluteError / rows.length),
        wape: round2(wape),
        bias: round2(signedError / rows.length),
        accuracy: round2(Math.max(0, 100 - wape)),
        budgetMae: round2(budgetCount ? budgetAbsoluteError / budgetCount : 0),
        budgetWape: round2(budgetActualTotal ? budgetAbsoluteError / budgetActualTotal * 100 : 0),
        actualTotal: round2(actualTotal)
    };
}

function calculateForecastMetrics() {
    return summarizeForecastRows(getEvaluatedBacktestRows());
}

function groupForecastDiagnostics(rows, keyFn, labelFn) {
    const groups = new Map();
    rows.forEach(row => {
        const key = keyFn(row);
        if (key === null || key === undefined || key === '') return;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    });
    return [...groups.entries()].map(([key, groupRows]) => ({
        key,
        label: labelFn ? labelFn(key, groupRows) : String(key),
        ...summarizeForecastRows(groupRows)
    }));
}

function getForecastDiagnostics() {
    const rows = getEvaluatedBacktestRows();
    const incomeRows = getEvaluatedIncomeBacktestRows();
    const overall = summarizeForecastRows(rows);
    const incomeOverall = summarizeForecastRows(incomeRows);
    const byCategory = groupForecastDiagnostics(rows, r => String(r.category || ''), key => key)
        .filter(x => x.count >= 2)
        .sort((a,b) => b.wape - a.wape);
    const byMonth = groupForecastDiagnostics(rows, r => Number(String(r.targetMonth || '').slice(5,7)), key => MONTH_NAMES_SK[Math.max(0, Number(key)-1)] || String(key))
        .sort((a,b) => b.wape - a.wape);
    const byYear = groupForecastDiagnostics(rows, r => String(r.targetMonth || '').slice(0,4), key => String(key))
        .map(x => ({...x, reliable:x.count >= 24}))
        .sort((a,b) => Number(a.key) - Number(b.key));
    const byMethod = groupForecastDiagnostics(rows, r => String(r.method || 'unknown'), key => {
        const labels = {
            'champion-legacy-adaptive':'Champion · pôvodný adaptívny',
            'champion-recent-robust':'Champion · recent robust',
            'champion-multi-year-trend':'Champion · multi-year trend',
            'champion-same-month':'Champion · rovnaký mesiac',
            'champion-seasonal-window':'Champion · sezónne okno ±1 mesiac',
            'champion-last-year':'Champion · minulý rok',
            'champion-seasonal-index':'Champion · sezónny index',
            'champion-event-calendar':'Champion · kalendár udalostí',
            'champion-zero-baseline':'Champion · nulový baseline',
            'dense-seasonal-trend':'Stabilné / husté',
            'variable-multiyear':'Variabilné',
            'sparse-seasonal-hurdle':'Riedke sezónne',
            'intermittent-hazard':'Nepravidelné / intervalové',
            'no-data':'Bez dát'
        };
        return labels[key] || key;
    }).filter(x => x.count >= 3).sort((a,b)=>a.wape-b.wape);
    const byStructure = groupForecastDiagnostics(rows, r => {
        const forecast = Math.abs(Number(r.forecastAmount) || 0);
        const recurring = Math.abs(Number(r.recurringBaseline) || 0);
        const ratio = forecast > 0 ? recurring / forecast : 0;
        if (ratio >= 0.70) return 'recurring';
        if (ratio <= 0.15) return 'variable';
        return 'mixed';
    }, key => ({recurring:'Prevažne pravidelné', variable:'Prevažne variabilné', mixed:'Zmiešané'}[key] || key));
    return { overall, incomeOverall, byCategory, byMonth, byYear, byMethod, byStructure, rows, incomeRows };
}

function forecastQualityLabel(wape) {
    const n = Number(wape);
    if (!Number.isFinite(n)) return 'Bez dát';
    if (n <= 10) return 'Výborná';
    if (n <= 20) return 'Dobrá';
    if (n <= 35) return 'Stredná';
    return 'Slabá';
}

function forecastQualityLevel(wape) {
    const label = forecastQualityLabel(wape);
    return { 'Výborná':'great', 'Dobrá':'good', 'Stredná':'mid', 'Slabá':'low' }[label] || 'none';
}

// Zrozumiteľné zhrnutie presnosti. Odborné metriky (WAPE, MAE, bias) ostávajú v detaile.
// MAE sa počíta na jednu dvojicu kategória x mesiac, preto to tak aj pomenúvame.
function renderForecastAccuracyCard(metrics) {
    const has = Boolean(metrics && metrics.count > 0);
    const level = has ? forecastQualityLevel(metrics.wape) : 'none';
    const label = has ? forecastQualityLabel(metrics.wape) : 'Bez dát';
    const count = has ? new Intl.NumberFormat('sk-SK').format(metrics.count) : '';
    const text = has
        ? `Odhad výdavkov sa v priemere líši o <b>${Math.round(metrics.wape)} %</b> od skutočnosti.`
        : 'Zatiaľ nie je dosť porovnaní s minulými mesiacmi. V detaile môžeš vyhodnotiť históriu.';
    const meta = has
        ? `Typicky o ${formatCurrency(metrics.mae)} na kategóriu za mesiac · ${count} porovnaní`
        : 'Presnosť sa zobrazí po vyhodnotení histórie.';
    return `<button type="button" class="accuracy-card" onclick="openForecastDiagnostics()" aria-label="Zobraziť detail presnosti odhadu">
      <span class="accuracy-card-head"><span class="accuracy-card-title">Presnosť odhadu</span><span class="accuracy-chip is-${level}">${label}</span></span>
      <span class="accuracy-card-text">${text}</span>
      <span class="accuracy-card-foot"><span class="accuracy-card-meta">${meta}</span><span class="accuracy-card-cta">Detail <i data-lucide="chevron-right"></i></span></span>
    </button>`;
}

function diagnosticRowsHtml(rows, limit = 6) {
    return rows.slice(0, limit).map(r => {
        const lowSample = r.reliable === false;
        return `<div class="forecast-diagnostic-row"><span>${escPlanning(r.label)}</span><b>${lowSample ? 'málo dát' : r.wape + '%'}</b><small>${r.count} vzoriek · MAE ${formatCurrency(r.mae)}</small></div>`;
    }).join('') || '<div class="planning-muted">Zatiaľ nie je dosť dát.</div>';
}

function openForecastDiagnostics() {
    const d = getForecastDiagnostics();
    const bestCategories = [...d.byCategory].sort((a,b)=>a.wape-b.wape);
    const worstCategories = d.byCategory;
    const worstMonths = d.byMonth;
    const body = `
      <div class="forecast-diagnostic-summary">
        <div><span>Odchýlka odhadu (WAPE)</span><b>${d.overall.count ? d.overall.wape + '%' : '—'}</b><small>${forecastQualityLabel(d.overall.wape)}</small></div>
        <div><span>Odchýlka budgetu (WAPE)</span><b>${d.overall.count ? d.overall.budgetWape + '%' : '—'}</b><small>${d.overall.count} unikátnych backtestov</small></div>
        <div><span>Typická chyba (MAE)</span><b>${d.overall.count ? formatCurrency(d.overall.mae) : '—'}</b><small>Na kategóriu za mesiac</small></div>
        <div><span>Sklon odhadu (bias)</span><b>${d.overall.count ? formatCurrency(d.overall.bias) : '—'}</b><small>${d.overall.bias > 0 ? 'Model skôr nadhodnocuje' : d.overall.bias < 0 ? 'Model skôr podhodnocuje' : 'Bez systematického biasu'}</small></div>
      </div>
      <div class="forecast-diagnostic-section"><h4>Predikcia príjmov</h4>
        <div class="forecast-diagnostic-summary">
          <div><span>Odchýlka príjmov (WAPE)</span><b>${d.incomeOverall.count ? d.incomeOverall.wape + '%' : '—'}</b><small>${d.incomeOverall.count ? forecastQualityLabel(d.incomeOverall.wape) : 'Vyhodnoť históriu'}</small></div>
          <div><span>Typická chyba príjmov (MAE)</span><b>${d.incomeOverall.count ? formatCurrency(d.incomeOverall.mae) : '—'}</b><small>${d.incomeOverall.count} mesačných backtestov</small></div>
          <div><span>Sklon príjmov (bias)</span><b>${d.incomeOverall.count ? formatCurrency(d.incomeOverall.bias) : '—'}</b><small>${d.incomeOverall.bias > 0 ? 'Príjem skôr nadhodnocuje' : d.incomeOverall.bias < 0 ? 'Príjem skôr podhodnocuje' : 'Bez biasu'}</small></div>
          <div><span>Presnosť príjmov</span><b>${d.incomeOverall.count ? Math.max(0,100-d.incomeOverall.wape).toFixed(1)+'%' : '—'}</b><small>Orientačne 100 − WAPE</small></div>
        </div>
        <div class="planning-helper">Príjem sa vyhodnocuje samostatne od výdavkov. Stabilné zdroje (napr. výplata) sa modelujú robustným trendom, nepravidelné príjmy podľa pravdepodobnosti a sezónnosti. Pravidelný príjem z plánu nahrádza rovnaký historický stream, aby sa nezapočítal dvakrát.</div>
      </div>
      <div class="forecast-diagnostic-section"><h4>Najväčší priestor na zlepšenie</h4>${diagnosticRowsHtml(worstCategories)}</div>
      <div class="forecast-diagnostic-section"><h4>Najpresnejšie kategórie</h4>${diagnosticRowsHtml(bestCategories)}</div>
      <div class="forecast-diagnostic-section"><h4>Najťažšie mesiace</h4>${diagnosticRowsHtml(worstMonths)}</div>
      <div class="forecast-diagnostic-section"><h4>Presnosť podľa typu výdavkov</h4>${diagnosticRowsHtml(d.byStructure)}</div>
      <div class="forecast-diagnostic-section"><h4>Presnosť podľa použitého modelu</h4>${diagnosticRowsHtml(d.byMethod)}</div>
      <div class="forecast-diagnostic-section"><h4>Vývoj podľa rokov</h4>${diagnosticRowsHtml(d.byYear, 20)}</div>
      <button type="button" onclick="openChampionComparison()" class="income-edit-btn"><i data-lucide="scale"></i> Porovnať šampiónov s jednoduchým modelom</button>
      <div class="forecast-diagnostic-section"><h4>Ako čítať metriky</h4><div class="planning-helper"><b>WAPE</b> = celková percentuálna chyba vzhľadom na objem skutočných výdavkov. Čím menej, tým lepšie.<br><b>MAE</b> = priemerná absolútna chyba jednej predikcie v eurách.<br><b>Bias</b> = smer chyby. Záporný znamená, že model skôr podhodnocuje; kladný, že skôr nadhodnocuje.</div></div>
      <div class="planning-helper">Diagnostika používa iba unikátne walk-forward backtesty. Výdavkový model má stabilného championa pre každú kategóriu; challenger ho nahradí iba pri jasnom zlepšení na vlastnej historickej validácii kategórie. Príjmový model je nezmenený a backtestuje sa samostatne. Roky s menej než 24 výdavkovými vzorkami sú označené ako „málo dát“.</div>`;
    showPlanningModal('Diagnostika forecastu', `Model ${FLOW_MODEL_VERSION}`, body);
}

// v2.53: Poctivé porovnanie kategórnych „šampiónov“ s jednoduchým modelom.
// Každý mesiac sa predpovedá iba z dát, ktoré boli známe pred ním: šampión sa vyberie zo stavu
// pred daným mesiacom (rovnako ako v appke) a až potom sa stav doplní skutočnosťou.
// Upozornenie: počiatočné priory šampiónov vznikli z tvojho archívu scenárov, teda z rovnakej histórie.
// Porovnanie je preto mierne naklonené v prospech šampióna. Ak ho jednoduchý model aj tak neprekoná,
// zložitosť sa nevypláca.
const FLOW_BACKTEST_BASELINES = ['recent-robust', 'legacy-adaptive'];

function runChampionBacktest(options = {}) {
    const now = options.now instanceof Date ? options.now : new Date();
    const evalMonths = Math.max(6, Number(options.evalMonths) || 24);
    const minHistory = Math.max(18, Number(options.minHistory) || 18);
    const names = ['champion', ...FLOW_BACKTEST_BASELINES];
    const makeAcc = () => Object.fromEntries(names.map(n => [n, { abs: 0, actual: 0, n: 0 }]));
    const total = makeAcc();
    const rows = [];

    categories.filter(c => !isIncomeCategoryLabel(c.id)).forEach(cat => {
        const chron = rowsChronological(getHistoricalCategorySpend(cat.id, now.getFullYear(), now.getMonth()));
        if (chron.length < minHistory + 6) return;

        const state = createOnlineChampionState();
        const acc = makeAcc();
        const used = new Map();
        chron.forEach((row, idx) => {
            if (state.history.length >= minHistory && idx >= chron.length - evalMonths) {
                const sel = selectOnlineChampion(state, cat.id);
                const predict = candidate => Math.max(0, Number(predictForecastCandidate(candidate, state.history, cat.id, row.year, row.month)?.expected) || 0);
                const preds = { champion: predict(sel.candidate) };
                FLOW_BACKTEST_BASELINES.forEach(b => { preds[b] = predict(b); });
                names.forEach(name => {
                    const err = Math.abs(preds[name] - row.value);
                    acc[name].abs += err; acc[name].actual += row.value; acc[name].n++;
                    total[name].abs += err; total[name].actual += row.value; total[name].n++;
                });
                used.set(sel.candidate, (used.get(sel.candidate) || 0) + 1);
            }
            updateOnlineChampionState(state, cat.id, row.year, row.month, row.value);
        });

        if (!acc.champion.n || acc.champion.actual <= 0) return;
        const wape = a => a.actual > 0 ? round2(a.abs / a.actual * 100) : null;
        const topModel = [...used.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
        rows.push({
            category: cat.id, months: acc.champion.n, actual: round2(acc.champion.actual), topModel,
            champion: wape(acc.champion),
            baselines: Object.fromEntries(FLOW_BACKTEST_BASELINES.map(b => [b, wape(acc[b])]))
        });
    });

    const overall = { champion: total.champion.actual > 0 ? round2(total.champion.abs / total.champion.actual * 100) : null, baselines: {}, months: total.champion.n };
    FLOW_BACKTEST_BASELINES.forEach(b => { overall.baselines[b] = total[b].actual > 0 ? round2(total[b].abs / total[b].actual * 100) : null; });
    const bestBaseline = FLOW_BACKTEST_BASELINES
        .filter(b => overall.baselines[b] !== null)
        .sort((a, b) => overall.baselines[a] - overall.baselines[b])[0] || null;

    // Rozdiel sa hodnotí relatívne aj v percentuálnych bodoch: 0,4 b. pri chybe okolo 5 % je šum, nie rozdiel.
    let verdict = 'insufficient';
    let relativeGain = null;
    let gainPoints = null;
    if (overall.champion !== null && bestBaseline) {
        gainPoints = overall.baselines[bestBaseline] - overall.champion;
        relativeGain = gainPoints / Math.max(overall.baselines[bestBaseline], 0.01);
        verdict = gainPoints >= 1 && relativeGain >= 0.10 ? 'champions-better'
            : gainPoints <= -1 && relativeGain <= -0.10 ? 'simple-better'
            : 'similar';
    }
    rows.sort((a, b) => b.actual - a.actual);
    return { rows, overall, bestBaseline, relativeGain: relativeGain === null ? null : round2(relativeGain * 100), gainPoints: gainPoints === null ? null : round2(gainPoints), verdict, evalMonths, categories: rows.length };
}

function openChampionComparison() {
    showPlanningModal('Porovnanie modelov', 'Šampióni vs jednoduchý model', '<div class="planning-muted">Počítam… môže to trvať pár sekúnd.</div>');
    setTimeout(() => {
        let r;
        try { r = runChampionBacktest(); } catch (error) {
            console.error('Champion backtest failed:', error);
            showPlanningModal('Porovnanie modelov', 'Šampióni vs jednoduchý model', '<div class="planning-helper">Porovnanie sa nepodarilo vypočítať.</div>');
            return;
        }
        const label = { 'recent-robust': 'Jednoduchý (posledné mesiace)', 'legacy-adaptive': 'Starší adaptívny' };
        const bestName = label[r.bestBaseline] || '';
        const verdictText = {
            'champions-better': `Šampióni sú presnejší o ${r.gainPoints} b. (${r.relativeGain} %) než najlepší jednoduchý model (${bestName}). Zložitosť sa oplatí.`,
            'similar': `Rozdiel oproti modelu „${bestName}“ je malý (${r.gainPoints} b., ${r.relativeGain} %). Jednoduchší model by stačil a znížil by riziko, že sa výber modelu preučí.`,
            'simple-better': `Model „${bestName}“ je presnejší o ${Math.abs(r.gainPoints)} b. (${Math.abs(r.relativeGain)} %). Výber šampiónov sa neoplatí.`,
            'insufficient': 'Zatiaľ nie je dosť histórie na férové porovnanie (treba aspoň 24 mesiacov v kategórii).'
        }[r.verdict];
        const pct = v => v === null ? '—' : v + ' %';
        const table = r.rows.map(x => `<div class="forecast-diagnostic-row"><span>${escPlanning(x.category)}<small> · ${x.months} mes. · najčastejšie ${escPlanning(x.topModel)}</small></span><b>${pct(x.champion)}</b><small>jednoduchý ${pct(x.baselines['recent-robust'])} · starší ${pct(x.baselines['legacy-adaptive'])}</small></div>`).join('') || '<div class="planning-muted">Zatiaľ nie je dosť dát.</div>';
        const body = `
            <div class="planning-helper"><b>${escPlanning(verdictText)}</b></div>
            <div class="planning-detail-grid">
                <div><span>Šampióni</span><b>${pct(r.overall.champion)}</b></div>
                ${FLOW_BACKTEST_BASELINES.map(b => `<div><span>${escPlanning(label[b])}</span><b>${pct(r.overall.baselines[b])}</b></div>`).join('')}
            </div>
            <div class="forecast-diagnostic-section"><h4>Podľa kategórií (odchýlka WAPE, nižšie je lepšie)</h4>${table}</div>
            <div class="planning-helper">Každý z posledných ${r.evalMonths} mesiacov sa odhadol iba z dát známych pred ním. Počiatočné priory šampiónov vznikli z tvojho archívu scenárov, teda z rovnakej histórie, preto je porovnanie mierne naklonené v prospech šampiónov. Ak ich jednoduchý model neprekoná ani tak, sú zbytočné.</div>`;
        showPlanningModal('Porovnanie modelov', 'Šampióni vs jednoduchý model', body);
    }, 40);
}

function getHistoricalRecurringBaseline(category,targetYear,targetMonth){
    const historical=getHistoricalCategorySpend(category,targetYear,targetMonth);
    const values=historical.map(r=>getIndexedCategoryValue(r.year,r.month,category,'recurringExpense')).filter(v=>v>0);
    return values.length?median(values):0;
}

async function buildForecastArchiveBackfill(onProgress = null) {
    // Linear category-champion walk-forward backtest. Each category keeps one
    // online validation state and one stable champion. This preserves strict
    // no-leakage while avoiding month-level model switching/overfitting.
    const now = new Date();
    const historicalYears = getHistoricalDataYears();
    const startYear = historicalYears.length ? Math.min(...historicalYears) : now.getFullYear();
    const rows = [];
    const expenseCategories = categories.filter(c => !isIncomeCategoryLabel(c.id));
    const existing = new Set(flowForecastArchive.filter(r => String(r.backtest || '') === 'walk-forward').map(r => `${r.targetMonth}|${r.category}|${r.modelVersion}`));
    const periods=[];
    for(let y=startYear;y<=now.getFullYear();y++){
        for(let m=0;m<12;m++){
            if(new Date(y,m,1) >= new Date(now.getFullYear(),now.getMonth()+1,1)) continue;
            periods.push([y,m]);
        }
    }
    const onlineStates=new Map(expenseCategories.map(cat=>[String(cat.id),createOnlineChampionState()]));

    let done=0;
    for (const [y,m] of periods) {
        const keyMonth = getMonthKey(y,m);
        for (const cat of expenseCategories) {
            const state=onlineStates.get(String(cat.id));
            const selection=selectOnlineChampion(state,cat.id);
            const basePrediction=predictForecastCandidate(selection.candidate,state.history,cat.id,y,m);
            const variable={
                ...basePrediction,
                method:`champion-${selection.candidate}`,
                championCandidate:selection.candidate,
                validationCount:selection.validationCount,
                validationWape:selection.validationWape,
                validationBudgetWape:selection.validationBudgetWape,
                validationBias:selection.validationBias,
                monthValidationCount:selection.monthValidationCount,
                monthValidationWape:selection.monthValidationWape,
                baselineWape:selection.baselineWape,
                challengerImprovement:selection.improvementPct,
                challengerRanking:selection.ranking
            };
            const recurringBaseline = getHistoricalRecurringBaseline(cat.id, y, m);
            const forecast = round2((variable.expected ?? variable.value) + recurringBaseline);
            const budget = round2(variable.value + recurringBaseline);
            const actual = getIndexedCategoryValue(y,m,cat.id,'totalExpense');
            const actualVariable = getIndexedCategoryValue(y,m,cat.id,'variableExpense');
            const key = `${keyMonth}|${cat.id}|${FLOW_MODEL_VERSION}`;

            if (!existing.has(key) && !(actual <= 0 && forecast <= 0)) {
                rows.push({
                    id:createUid('fa'), targetMonth:keyMonth, category:cat.id,
                    forecastAmount:forecast, budgetAmount:budget, actualAmount:actual,
                    actualVariableAmount:actualVariable, recurringBaseline:round2(recurringBaseline),
                    modelVersion:FLOW_MODEL_VERSION, generatedAt:new Date(y,m,1).toISOString(),
                    dataMonths:variable.dataMonths, dataYears:variable.dataYears, seasonalYears:variable.seasonalYears,
                    confidence:variable.confidence, method:variable.method,
                    inputsJson:JSON.stringify({variableExpected:variable.expected, variableBudget:variable.value, recurringBaseline, patternType:variable.patternType, occurrenceProbability:variable.occurrenceProbability, seasonalIndex:variable.seasonalIndex, trendFactor:variable.trendFactor, championCandidate:variable.championCandidate, validationCount:variable.validationCount, validationWape:variable.validationWape, validationBudgetWape:variable.validationBudgetWape, monthValidationCount:variable.monthValidationCount, monthValidationWape:variable.monthValidationWape, baselineWape:variable.baselineWape, challengerImprovement:variable.challengerImprovement, challengerRanking:variable.challengerRanking}),
                    evaluatedAt:new Date(y,m+1,1).toISOString(), backtest:'walk-forward'
                });
            }
            // Update candidate scores only after the prediction for this month has
            // been frozen, so actual data from the target month cannot leak into it.
            updateOnlineChampionState(state,cat.id,y,m,actualVariable);
        }

        const incomeForecast = getHistoricalIncomeForecast(y,m);
        const incomeActual = getIndexedIncome(y,m);
        const incomeKey = `${keyMonth}|__INCOME__|${FLOW_MODEL_VERSION}`;
        if (!existing.has(incomeKey) && !(incomeActual <= 0 && incomeForecast.value <= 0)) {
            rows.push({
                id:createUid('fa'), targetMonth:keyMonth, category:'__INCOME__',
                forecastAmount:round2(incomeForecast.value), budgetAmount:round2(incomeForecast.value), actualAmount:round2(incomeActual),
                actualVariableAmount:round2(getIndexedIncomeVariable(y,m)), recurringBaseline:round2(getIndexedIncomeRecurring(y,m)),
                modelVersion:FLOW_MODEL_VERSION, generatedAt:new Date(y,m,1).toISOString(),
                dataMonths:incomeForecast.dataMonths||0, dataYears:0, seasonalYears:0,
                confidence:incomeForecast.confidence, method:incomeForecast.method,
                inputsJson:JSON.stringify({type:'income',components:incomeForecast.components}),
                evaluatedAt:new Date(y,m+1,1).toISOString(), backtest:'walk-forward'
            });
        }
        done++;
        if(typeof onProgress==='function') onProgress(done,periods.length,keyMonth,rows.length);
        if(done%2===0) await new Promise(resolve=>setTimeout(resolve,0));
    }
    return rows;
}

async function archiveForecastRows(rows, options = {}) {
    if (!rows.length) return { saved:0, failed:0 };
    const chunkSize = Math.max(25, Math.min(150, Number(options.chunkSize) || 100));
    rows.forEach(row => flowForecastArchive.push(row));
    planningPersist();

    let saved = 0;
    let failed = 0;
    for (let i = 0; i < rows.length; i += chunkSize) {
        const chunk = rows.slice(i, i + chunkSize);
        try {
            const result = await planningPost({ action: 'archiveForecasts', rows: chunk });
            saved += Number(result?.saved) || chunk.length;
        } catch (error) {
            failed += chunk.length;
            console.warn('Forecast archive cloud save failed:', error);
        }
        if (typeof options.onProgress === 'function') {
            options.onProgress(Math.min(rows.length, i + chunk.length), rows.length, saved, failed);
        }
        await new Promise(resolve => setTimeout(resolve, 0));
    }
    return { saved, failed };
}

async function archiveCurrentForecastSnapshot() {
    const now=new Date(); const y=now.getFullYear(), m=now.getMonth(); const key=getMonthKey(y,m);
    const existing=flowForecastArchive.some(r=>r.targetMonth===key && r.modelVersion===FLOW_MODEL_VERSION && String(r.generatedAt||'').slice(0,10)===getTodayStr());
    if(existing)return;
    const plan=getAnnualPlan(y)[m]; if(!plan)return;
    const rows=plan.categoryRows.filter(r=>r.forecast>0||r.budget>0).map(r=>({
        id:createUid('fa'),targetMonth:key,category:r.category,forecastAmount:r.forecast,budgetAmount:r.budget,actualAmount:r.actual,
        modelVersion:FLOW_MODEL_VERSION,generatedAt:new Date().toISOString(),dataMonths:r.dataMonths,confidence:r.confidence,method:r.method,
        inputsJson:JSON.stringify({expected:r.expected,bufferPct:r.budget>0&&r.expected>0?round2((r.budget-r.recurring-r.expected)/r.expected*100):0,recurring:r.recurring,method:r.method}),
        evaluatedAt:''
    }));
    rows.push({
        id:createUid('fa'),targetMonth:key,category:'__INCOME__',forecastAmount:plan.modelIncome ?? plan.plannedIncome,budgetAmount:plan.plannedIncome,actualAmount:plan.actualIncome,
        modelVersion:FLOW_MODEL_VERSION,generatedAt:new Date().toISOString(),dataMonths:0,confidence:'live',method:'income-live-plan',
        inputsJson:JSON.stringify({type:'income',plannedIncome:plan.plannedIncome,eventIncome:plan.eventIncome}),evaluatedAt:''
    });
    await archiveForecastRows(rows);
}

async function refreshArchiveEvaluations() {
    const changed=[];
    flowForecastArchive.forEach(row=>{
        const [y,m1]=String(row.targetMonth||'').split('-').map(Number);
        if(!y || !m1) return;
        const periodEnd=new Date(y,m1,1);
        if(periodEnd>new Date()) return;
        const actual=isIncomeArchiveRow(row)
            ? getIndexedIncome(y,m1-1)
            : getIndexedCategoryValue(y,m1-1,row.category,'totalExpense');
        const previous=Number(row.actualAmount)||0;
        if(Math.abs(previous-actual)<0.005 && row.errorAmount!==undefined) return;
        const forecast=Number(row.forecastAmount)||0;
        const error=round2(forecast-actual);
        const abs=round2(Math.abs(error));
        const pct=actual>0?round2(error/actual*100):'';
        row.actualAmount=actual; row.errorAmount=error; row.absoluteError=abs; row.errorPct=pct; row.evaluatedAt=new Date().toISOString();
        changed.push(row);
    });
    if(changed.length){
        planningPersist();
        // v2.54.2: v dávkach po 100, aby jedna požiadavka nedržala zámok scriptu dlho.
        for(let i=0;i<changed.length;i+=100){
            try{ await planningPost({action:'archiveForecasts',rows:changed.slice(i,i+100)}); }
            catch(e){ console.warn('Archive evaluation sync failed',e); break; }
        }
    }
}

async function runForecastBackfill() {
    const button = document.querySelector('[data-forecast-backfill-btn]');
    const originalText = button?.textContent || 'Vyhodnotiť históriu';
    try {
        if (button) {
            button.disabled = true;
            button.textContent = 'Pripravujem…';
            button.classList.add('opacity-70','cursor-wait');
        }
        showToast?.({ type:'info', title:'Vyhodnocujem históriu', text:'Pripravujem walk-forward backtest.' });
        await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));

        await refreshArchiveEvaluations();
        const rows = await buildForecastArchiveBackfill((done,total,keyMonth,count) => {
            if (button) button.textContent = `Počítam ${done}/${total}`;
        });
        if (!rows.length) {
            showToast?.({ type:'success', title:'Vyhodnotenie histórie hotové', text:'Historický backtest je aktuálny.' });
        } else {
            if (button) button.textContent = `Ukladám 0/${rows.length}`;
            const result = await archiveForecastRows(rows, {
                chunkSize: 100,
                onProgress: (done,total) => { if (button) button.textContent = `Ukladám ${done}/${total}`; }
            });
            const suffix = result.failed ? `, ${result.failed} sa nepodarilo uložiť do cloudu` : '';
            showToast?.({ type:result.failed?'warning':'success', title:'Vyhodnotenie histórie hotové', text:`Doplnených ${rows.length} historických predikcií${suffix}.` });
        }
        renderPlanningScreens();
        setTimeout(() => openForecastDiagnostics(), 0);
    } catch (error) {
        console.error('Forecast backfill failed:', error);
        showToast?.({ type:'error', title:'Vyhodnotenie zlyhalo', text:String(error?.message || error) });
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = originalText;
            button.classList.remove('opacity-70','cursor-wait');
        }
    }
}

function getPlanningSignedClass(value) {
    const amount = Number(value) || 0;
    if (amount > 0) return 'result-positive';
    if (amount < 0) return 'result-negative';
    return 'result-neutral';
}

function getPlanningSignedSurfaceClass(value) {
    const amount = Number(value) || 0;
    if (amount > 0) return 'result-surface-positive';
    if (amount < 0) return 'result-surface-negative';
    return 'result-surface-neutral';
}

function getPlanningSignedStatus(value) {
    const amount = Number(value) || 0;
    if (amount > 0) return 'V pluse';
    if (amount < 0) return 'V mínuse';
    return 'Na nule';
}

function getPlanningCategoryHealth(budget, forecast) {
    const b = Math.max(0, Number(budget) || 0);
    const f = Math.max(0, Number(forecast) || 0);
    const remaining = round2(b - f);
    const usage = b > 0 ? (f / b) * 100 : (f > 0 ? 100 : 0);
    if (remaining < 0) return { label: 'Nad plánom', tone: 'danger', usage };
    if (usage >= 90) return { label: 'Tesne pri limite', tone: 'warning', usage };
    return { label: 'Rezerva', tone: 'good', usage };
}

function getAnnualMonthStatus(balance) {
    const amount = Number(balance) || 0;
    if (amount < 0) return { label: 'Mínus', tone: 'danger' };
    if (amount === 0) return { label: 'Nula', tone: 'neutral' };
    return { label: 'Plus', tone: 'good' };
}

function renderAnnualYearStrip(months) {
    return `<section id="annual-year-overview" class="annual-year-overview" aria-label="Rýchly prehľad roka">
        <div class="annual-year-overview-head">
            <div><span class="annual-year-eyebrow">Rýchly prehľad</span><strong>12 mesiacov</strong></div>
            <span class="planning-muted">Ťukni na mesiac</span>
        </div>
        <div class="annual-year-strip">${months.map(m => {
            const state = getAnnualMonthStatus(m.plannedBalance);
            const label = new Date(`${m.key}-01T12:00:00`).toLocaleDateString('sk-SK',{month:'short'}).replace('.','');
            const valueLabel = m.closed ? 'Konečný zostatok' : 'Očakávaný zostatok';
            return `<button type="button" class="annual-year-chip tone-${state.tone} ${m.isCurrent?'is-current':''}" onclick="scrollToAnnualMonth('${m.key}')" aria-label="${label}: ${valueLabel} ${formatCurrency(m.plannedBalance)}">
                <span>${label}</span><strong>${formatCurrency(m.plannedBalance)}</strong>${m.isCurrent?'<em>Teraz</em>':''}
            </button>`;
        }).join('')}</div>
    </section>`;
}

function scrollToAnnualMonth(key) {
    const target = document.getElementById(`annual-month-${key}`);
    if (!target) return;
    target.scrollIntoView({behavior:'smooth',block:'start'});
    target.classList.remove('month-focus-pulse');
    requestAnimationFrame(()=>target.classList.add('month-focus-pulse'));
    setTimeout(()=>target.classList.remove('month-focus-pulse'),900);
}

function scrollToAnnualOverview() {
    document.getElementById('annual-year-overview')?.scrollIntoView({behavior:'smooth',block:'start'});
}

function getPlanningProgressWidth(budget, forecast) {
    const b = Math.max(0, Number(budget) || 0);
    const f = Math.max(0, Number(forecast) || 0);
    if (!b) return f > 0 ? 100 : 0;
    return Math.min(100, Math.max(0, (f / b) * 100));
}

function escPlanning(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}


function getPlanningItemDate(item, year, month) {
    if (item && item.date) {
        const d = new Date(`${String(item.date).slice(0,10)}T12:00:00`);
        return Number.isNaN(d.getTime()) ? null : d;
    }
    if (item && item.dayOfMonth) {
        const lastDay = new Date(year, month + 1, 0).getDate();
        return new Date(year, month, Math.min(lastDay, Math.max(1, Number(item.dayOfMonth) || 1)), 12);
    }
    return new Date(year, month, 1, 12);
}

function getFinancialCalendarItems(year, month, daysAhead = 31) {
    const now = new Date();
    const start = year === now.getFullYear() && month === now.getMonth()
        ? new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0,0,0,0)
        : new Date(year, month, 1, 0,0,0,0);
    const end = new Date(start); end.setDate(end.getDate() + Math.max(1, daysAhead));
    const recurring = getRecurringForMonth(year, month).map(plan => ({
        id: plan.id, title: plan.name || plan.category || 'Pravidelná položka',
        type: plan.type === 'income' ? 'income' : 'expense',
        amount: Math.abs(Number(plan.amount)||0),
        date: getPlanningItemDate(plan,year,month),
        source: 'recurring'
    }));
    const events = getPlannedEventsForMonth(year, month).map(event => ({
        id:event.id, title:event.title || 'Plánovaná udalosť',
        type:event.type === 'income' ? 'income' : 'expense',
        amount:Math.abs(Number(event.amount)||0),
        date:getPlanningItemDate(event,year,month),
        source:'event'
    }));
    return recurring.concat(events)
        .filter(item => item.date && item.date >= start && item.date < end)
        .sort((a,b)=>a.date-b.date);
}

function formatPlanningCalendarDate(date) {
    const today = new Date(); today.setHours(0,0,0,0);
    const d = new Date(date); d.setHours(0,0,0,0);
    const diff = Math.round((d-today)/86400000);
    if (diff === 0) return 'Dnes';
    if (diff === 1) return 'Zajtra';
    return `${d.getDate()}. ${MONTH_NAMES_SK[d.getMonth()].toLowerCase()}`;
}

function renderFinancialCalendar(year, month) {
    const items = getFinancialCalendarItems(year, month, 31);
    if (!items.length) return `<section class="financial-calendar"><div class="financial-calendar-head"><div><span>Najbližšie platby</span><small>Čo už Flow vie o najbližších dňoch</small></div><i data-lucide="calendar-days"></i></div><div class="financial-calendar-empty">Na najbližšie dni nemáš naplánované žiadne platby ani príjmy.</div></section>`;
    const expenses=items.filter(x=>x.type==='expense').reduce((s,x)=>s+x.amount,0);
    const income=items.filter(x=>x.type==='income').reduce((s,x)=>s+x.amount,0);
    return `<section class="financial-calendar">
      <div class="financial-calendar-head"><div><span>Najbližšie platby</span><small>Najbližších 31 dní podľa tvojich plánov</small></div><i data-lucide="calendar-days"></i></div>
      <div class="financial-calendar-summary"><div><span>Príde</span><strong class="planning-positive">+${formatCurrency(income)}</strong></div><div><span>Odíde</span><strong class="planning-negative">−${formatCurrency(expenses)}</strong></div><div><span>Rozdiel</span><strong class="${getPlanningSignedClass(income-expenses)}">${income-expenses>=0?'+':''}${formatCurrency(income-expenses)}</strong></div></div>
      <div class="financial-calendar-list">${items.slice(0,5).map(item=>`<div class="financial-calendar-row"><div class="financial-calendar-date">${formatPlanningCalendarDate(item.date)}</div><div class="financial-calendar-name"><strong>${escPlanning(item.title)}</strong><small>${item.source==='recurring'?'Pravidelná položka':'Naplánovaná udalosť'}</small></div><div class="financial-calendar-amount ${item.type==='income'?'planning-positive':'planning-negative'}">${item.type==='income'?'+':'−'}${formatCurrency(item.amount)}</div></div>`).join('')}</div>
      ${items.length>5?`<div class="financial-calendar-more">+ ${items.length-5} ďalších položiek</div>`:''}
    </section>`;
}

function renderAnnualPlanScreen() {
    const el = document.getElementById('annual-plan-content');
    if (!el) return;
    const year = parseInt(document.getElementById('annual-plan-year')?.value || new Date().getFullYear(),10);
    const months = getAnnualPlan(year);
    noteForecastCalculated();
    const totalBudget = months.reduce((s,m)=>s+m.budget,0);
    const totalForecast = months.reduce((s,m)=>s+m.forecast,0);
    const totalIncome = months.reduce((s,m)=>s+m.plannedIncome,0);
    const totalBalance = round2(totalIncome-totalForecast);
    const metrics = calculateForecastMetrics();

    el.innerHTML = `
      <section class="annual-overview-pro">
        <div class="annual-overview-main balance-result-card ${getPlanningSignedSurfaceClass(totalBalance)}">
          <div>
            <span class="annual-overview-eyebrow">${year} · očakávaný výsledok</span>
            <div class="annual-overview-balance ${getPlanningSignedClass(totalBalance)}">${formatCurrency(totalBalance)}</div>
            <div class="annual-overview-status ${getPlanningSignedClass(totalBalance)}"><span class="balance-status-dot"></span>${getPlanningSignedStatus(totalBalance)}</div>
          </div>
          <div class="annual-overview-equation">Príjem ${formatCurrency(totalIncome)} − forecast ${formatCurrency(totalForecast)}</div>
        </div>

        <div class="annual-overview-metrics">
          <div><span>Ročný budget</span><strong>${formatCurrency(totalBudget)}</strong></div>
          <div><span>Forecast výdavkov</span><strong>${formatCurrency(totalForecast)}</strong></div>
          <div><span>Plánovaný príjem</span><strong>${formatCurrency(totalIncome)}</strong></div>
        </div>
      </section>

      <details class="planning-method-details">
        <summary><span><i data-lucide="info"></i> Ako vzniká ročný plán</span><small>Model · presnosť · história</small></summary>
        <div class="planning-method-body">
          <div class="planning-info-card"><div><strong>Model ${FLOW_MODEL_VERSION}</strong><div class="planning-muted">Výdavky používajú stabilného championa pre každú kategóriu; challenger ho nahradí iba pri jasnom zlepšení. Príjmový model zostáva nezmenený.</div></div><button type="button" onclick="runForecastBackfill()" data-forecast-backfill-btn class="planning-small-btn">Vyhodnotiť históriu</button></div>
        </div>
      </details>
      ${renderForecastAccuracyCard(metrics)}
      ${renderFinancialCalendar(year, new Date().getFullYear()===year ? new Date().getMonth() : 0)}
      <div class="annual-month-list">
      ${renderAnnualYearStrip(months)}
        ${months.map(m => {
        const primaryLabel = m.closed ? 'Skutočné výdavky' : 'Mesačný budget';
        const primaryValue = m.closed ? m.actualExpenses : m.budget;
        const balanceLabel = m.closed ? 'Konečný zostatok' : 'Očakávaný zostatok';
        const statusLabel = m.closed ? 'Uzavretý' : m.isCurrent ? 'Aktuálny' : 'Plán';
        return `
        <article id="annual-month-${m.key}" class="annual-month-card ${m.isCurrent ? 'current':''} ${m.closed?'is-closed':'is-open'}">
          <div class="annual-month-top">
            <div>
              <div class="annual-month-title-line"><div class="annual-month-name">${m.monthName}</div><span class="annual-month-status ${m.closed?'closed':m.isCurrent?'current':'future'}">${statusLabel}</span></div>
              <div class="planning-muted">${m.closed ? 'Finálny výsledok mesiaca' : m.isCurrent ? 'Priebežný mesiac · hodnoty sa ešte menia' : 'Plán a forecast budúceho mesiaca'}</div>
            </div>
            <div class="annual-month-primary"><span>${primaryLabel}</span><strong>${formatCurrency(primaryValue)}</strong></div>
          </div>

          ${m.closed ? `
          <div class="annual-month-grid annual-month-grid-final">
            <div><span>Výdavky</span><b>${formatCurrency(m.actualExpenses)}</b><small>skutočnosť</small></div>
            <div><span>Príjem</span><b>${formatCurrency(m.actualIncome)}</b><small>skutočnosť</small></div>
            <div class="balance-result-cell ${getPlanningSignedSurfaceClass(m.plannedBalance)}"><span>${balanceLabel}</span><b class="${getPlanningSignedClass(m.plannedBalance)}">${formatCurrency(m.plannedBalance)}</b><small>príjem − výdavky</small></div>
          </div>` : m.isCurrent ? `
          <div class="annual-month-grid annual-month-grid-live">
            <div><span>Minuté doteraz</span><b>${formatCurrency(m.actualExpenses)}</b><small>skutočnosť</small></div>
            <div><span>Forecast výdavkov</span><b>${formatCurrency(m.forecast)}</b><small>odhad konca mesiaca</small></div>
            <div>${renderIncomeEditCell(m,'Očak. príjem',m.incomeOverridden?'ručne upravené':'skutočnosť + plán')}</div>
            <div class="balance-result-cell ${getPlanningSignedSurfaceClass(m.plannedBalance)}"><span>${balanceLabel}</span><b class="${getPlanningSignedClass(m.plannedBalance)}">${formatCurrency(m.plannedBalance)}</b><small>príjem − forecast</small></div>
          </div>` : `
          <div class="annual-month-grid annual-month-grid-future">
            <div><span>Forecast výdavkov</span><b>${formatCurrency(m.forecast)}</b><small>odhad</small></div>
            <div>${renderIncomeEditCell(m,'Plánovaný príjem',m.incomeOverridden?'ručne upravené':'odhad')}</div>
            <div class="balance-result-cell ${getPlanningSignedSurfaceClass(m.plannedBalance)}"><span>${balanceLabel}</span><b class="${getPlanningSignedClass(m.plannedBalance)}">${formatCurrency(m.plannedBalance)}</b><small>príjem − forecast</small></div>
          </div>`}

          ${m.closed ? renderClosedMonthComparison(m) : m.isCurrent ? renderCurrentMonthProgress(m) : ''}

          ${m.events.length ? `<div class="annual-event-list">${m.events.map(e=>{const done=isPlannedEventCompleted(e);const candidate=!done?getPlannedEventCandidates(e)[0]:null;const suggested=Boolean(candidate&&candidate.score>=70);return `<button type="button" class="annual-event-chip ${done?'is-completed':suggested?'has-match':''}" onclick="openPlannedEventStatus('${escPlanning(e.id)}')" aria-label="Skontrolovať stav udalosti ${escPlanning(e.title)}"><span>${escPlanning(e.title)} <small>${done?'✓ Splnená':suggested?'● Skontrolovať zhodu':'○ Čaká'}</small></span><b>${e.type==='income'?'+':'−'}${formatCurrency(Math.abs(e.amount))}</b></button>`}).join('')}</div>`:''}
          <div class="annual-month-actions annual-month-actions-pro">
            <button type="button" onclick="openPlanningEventModal('${m.key}')">＋ Udalosť</button>
            <button type="button" onclick="openMonthPlanDetail('${m.key}')">Detail mesiaca</button>
            <button type="button" class="annual-back-overview" onclick="scrollToAnnualOverview()" aria-label="Späť na prehľad roka">↑ Prehľad</button>
          </div>
        </article>`;
      }).join('')}
      </div>`;
}

function renderRecurringScreen() {
    const el = document.getElementById('recurring-plan-content');
    if (!el) return;
    const active = flowRecurringPlans.filter(p=>p.active);
    // Pozastavené plány (bez endDate) ostávajú viditeľné, aby sa dali obnoviť. Ukončené plány (s endDate) sa nezobrazujú.
    const paused = flowRecurringPlans.filter(p=>!p.active && !p.deleted && !p.endDate);
    const now = new Date();
    const monthlyExpense = active.filter(p=>p.type!=='income').reduce((sum,p)=>sum+getPlanMonthlyAmount(p,now.getFullYear(),now.getMonth()),0);
    const monthlyIncome = active.filter(p=>p.type==='income').reduce((sum,p)=>sum+getPlanMonthlyAmount(p,now.getFullYear(),now.getMonth()),0);
    el.innerHTML = `
      <div class="annual-hero-grid">
        <div class="annual-hero-card"><div class="annual-label">Mesačné záväzky</div><div class="annual-value">${formatCurrency(monthlyExpense)}</div><div class="annual-sub">Pravidelné výdavky v aktuálnom mesiaci</div></div>
        <div class="annual-hero-card"><div class="annual-label">Pravidelné príjmy</div><div class="annual-value">${formatCurrency(monthlyIncome)}</div><div class="annual-sub">Známe príjmy podľa aktívnych plánov</div></div>
      </div>
      <div class="planning-section-head"><div><div class="budget-section-label">Plány</div><h3 class="budget-section-title">Pravidelné platby a príjmy</h3></div><button type="button" onclick="openRecurringPlanModal()" class="planning-primary-btn">＋ Pridať</button></div>
      <div class="recurring-list">${active.length ? sortRecurringByNext(active).map(renderRecurringCard).join('') : `<div class="empty-state"><div class="empty-state-title">Zatiaľ nemáš pravidelné položky</div><div class="empty-state-text">Pridaj elektrinu, poistku, výplatu alebo inú opakovanú položku.</div></div>`}</div>
      ${paused.length ? `<div class="recurring-paused-head"><div class="budget-section-label">Pozastavené · ${paused.length}</div></div><div class="recurring-list">${paused.map(renderRecurringCard).join('')}</div>` : ''}`;
}

function monthlyEquivalent(plan) {
    const amount=Number(plan.amount)||0;
    if(plan.frequency==='yearly') return amount/12;
    if(plan.frequency==='quarterly') return amount/3;
    if(plan.frequency==='weekly') return amount*4.345;
    return amount;
}

function getRecurringNextOccurrence(plan) {
    if (!plan || !plan.active) return null;
    const from = new Date(); from.setHours(0,0,0,0);
    const to = new Date(from); to.setFullYear(to.getFullYear() + 2);
    const dates = recurringOccurrenceDates(plan, from, to);
    return dates.length ? dates[0] : null;
}

function sortRecurringByNext(plans) {
    const far = Number.MAX_SAFE_INTEGER;
    return plans.map(plan => ({ plan, next: getRecurringNextOccurrence(plan) }))
        .sort((a, b) => (a.next ? a.next.getTime() : far) - (b.next ? b.next.getTime() : far)
            || String(a.plan.name || '').localeCompare(String(b.plan.name || ''), 'sk'))
        .map(x => x.plan);
}

function formatRecurringNext(date) {
    if (!date) return { label: 'bez ďalšej platby', relative: '' };
    const today = new Date(); today.setHours(0,0,0,0);
    const days = Math.round((date.getTime() - today.getTime()) / 86400000);
    // Vlastné skratky mesiacov: výstup Intl pre sk-SK sa medzi zariadeniami líši ("okt" vs "10.").
    const label = `${date.getDate()}. ${['jan','feb','mar','apr','máj','jún','júl','aug','sep','okt','nov','dec'][date.getMonth()]}`;
    let relative;
    if (days <= 0) relative = 'dnes';
    else if (days === 1) relative = 'zajtra';
    else if (days > 45) relative = `o ${Math.round(days / 30)} mes.`;
    else relative = `o ${days} ${days <= 4 ? 'dni' : 'dní'}`;
    return { label, relative };
}

function renderRecurringCard(p) {
    const cat = p.category || 'Nezaradené';
    const freq = {monthly:'mesačne',quarterly:'štvrťročne',yearly:'ročne',weekly:'týždenne'}[p.frequency] || p.frequency;
    const isIncome = p.type === 'income';
    const isPaused = !p.active;
    const title = escPlanning(p.name || cat);
    const meta = `${isIncome ? 'Príjem' : 'Výdavok'} · ${escPlanning(cat)}${p.sub ? ' / ' + escPlanning(p.sub) : ''} · ${freq}`;
    const next = formatRecurringNext(getRecurringNextOccurrence(p));
    const footer = isPaused
        ? `<div class="recurring-next recurring-next-paused"><i data-lucide="pause-circle"></i><span>Pozastavené</span></div>
           <button type="button" class="recurring-resume" onclick="resumeRecurringPlan('${p.id}')">Obnoviť</button>`
        : `<div class="recurring-next"><i data-lucide="calendar"></i><span>Ďalšia platba <b>${next.label}</b>${next.relative ? ` <em>${next.relative}</em>` : ''}</span></div>`;
    return `<div class="recurring-card recurring-card-v2${isPaused ? ' is-paused' : ''}">
      <button type="button" class="recurring-card-main" onclick="openRecurringPlanModal('${p.id}')" aria-label="Upraviť: ${title}">
        <span class="recurring-icon"><i data-lucide="${isIncome ? 'wallet' : 'repeat'}"></i></span>
        <span class="recurring-card-text"><span class="recurring-name">${title}</span><span class="recurring-sub">${meta}</span></span>
        <span class="recurring-amount-wrap"><span class="recurring-amount ${isIncome ? 'text-emerald-600' : ''}">${isIncome ? '+' : ''}${formatCurrency(p.amount)}</span>${p.amountMode === 'variable' ? '<span class="recurring-amount-note">premenlivá</span>' : ''}</span>
      </button>
      <div class="recurring-card-foot">
        ${footer}
        <button type="button" class="recurring-more" onclick="openRecurringActions('${p.id}')" aria-label="Ďalšie akcie: ${title}"><i data-lucide="more-horizontal"></i></button>
      </div>
    </div>`;
}

function openRecurringActions(id) {
    const p = flowRecurringPlans.find(x => String(x.id) === String(id));
    if (!p) return;
    const isPaused = !p.active;
    const row = (icon, label, hint, onclick, danger = false) => `
      <button type="button" class="recurring-action-row${danger ? ' is-danger' : ''}" onclick="${onclick}">
        <i data-lucide="${icon}"></i>
        <span><b>${label}</b><small>${hint}</small></span>
      </button>`;
    showPlanningModal(p.name || p.category || 'Pravidelná položka', 'Akcie', `
      <div class="recurring-action-list">
        <div class="planning-change-summary"><b>${escPlanning(p.name || p.category || '')}</b><span>${p.type === 'income' ? '+' : ''}${formatCurrency(p.amount)}</span></div>
        ${row('pencil', 'Upraviť', 'Suma, deň, frekvencia, kategória alebo začiatok.', `openRecurringPlanModal('${p.id}')`)}
        ${row('history', 'História 12 mesiacov', 'Označ staršie platby, aby sa v odhade nepočítali dvakrát.', `closePlanningModal();openRecurringHistoryMatcher('${p.id}')`)}
        ${isPaused
            ? row('play-circle', 'Obnoviť', 'Plán sa znova začne zohľadňovať a generovať transakcie.', `resumeRecurringPlan('${p.id}')`)
            : row('pause-circle', 'Pozastaviť', 'Plán sa prestane generovať, no zostane uložený a dá sa obnoviť.', `pauseRecurringPlan('${p.id}')`)}
        ${row('trash-2', 'Odstrániť', 'Vyber, či zmizne len jedna platba, budúce alebo všetky.', `openRecurringDeleteChoice('${p.id}')`, true)}
      </div>`);
}

function closePlanningModal() {
    const el = document.getElementById('planning-modal');
    if (el) el.classList.add('hidden');
}

function showPlanningModal(title, kicker, html) {
    document.getElementById('planning-modal-kicker').textContent = kicker || 'Plánovanie';
    document.getElementById('planning-modal-title').textContent = title || 'Plánovanie';
    document.getElementById('planning-modal-body').innerHTML = html;
    document.getElementById('planning-modal').classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
}

// v2.55.1: kategória príjmov sa pozná podľa názvu bez diakritiky a veľkosti písmen (Prijem, Príjmy, Príjem, Prijmy…).
// Predtým formulár pravidelnej platby hľadal presne `Prijem`, takže pri kategórii `Príjmy` bol zoznam kategórií
// aj podkategórií pri pravidelnom príjme prázdny.
function isIncomeCategoryName(id) {
    return /^prij[em]/.test(normalizeForecastCategory(id));
}

function getIncomeCategoriesForRecurring() {
    const byName = categories.filter(c => isIncomeCategoryName(c.id));
    if (byName.length) return byName;
    // Vlastný názov: kategória, v ktorej sú príjmové transakcie.
    const withIncome = new Set((Array.isArray(db) ? db : []).filter(t => t && !t.deleted && t.type === 'income').map(t => String(t.category)));
    const byData = categories.filter(c => withIncome.has(String(c.id)));
    return byData.length ? byData : categories.slice();   // zoznam nikdy nie je prázdny
}

function getRecurringFormCategories(type) {
    if (type === 'income') return getIncomeCategoriesForRecurring();
    return categories.filter(c => !isIncomeCategoryName(c.id));
}

function recurringCategoryOptions(type, selected) {
    const list = getRecurringFormCategories(type).slice();
    // Uložená kategória, ktorá už v zozname nie je (napr. stará `Prijem`), sa pri úprave nestratí.
    if (selected && !list.some(c => String(c.id) === String(selected))) list.push({ id: selected });
    return list.map(c=>`<option value="${escPlanning(c.id)}" ${String(selected)===String(c.id)?'selected':''}>${escPlanning(c.id)}</option>`).join('');
}

function recurringSubOptions(category, selected, type='expense') {
    const cat = categories.find(c=>String(c.id)===String(category));
    const subs = Array.isArray(cat?.subs) ? cat.subs : [];
    const chosen = selected || (type==='income' ? (subs[0] || 'Vyplata') : '');
    return [`<option value="" ${chosen?'':'selected'}>Bez podkategórie</option>`]
        .concat(subs.map(sub=>`<option value="${escPlanning(sub)}" ${String(chosen)===String(sub)?'selected':''}>${escPlanning(sub)}</option>`)).join('');
}

function refreshRecurringPlanFormFields() {
    const typeEl=document.getElementById('rp-type');
    const catEl=document.getElementById('rp-category');
    const subEl=document.getElementById('rp-sub');
    if(!typeEl||!catEl||!subEl)return;
    const type=typeEl.value;
    const previousCat=catEl.value;
    const previousSub=subEl.value;
    const allowed = getRecurringFormCategories(type);
    const nextCat = allowed.some(c=>String(c.id)===String(previousCat)) ? previousCat : (allowed[0]?.id || '');
    catEl.innerHTML=recurringCategoryOptions(type,nextCat);
    catEl.value=nextCat;
    // Podkategória z inej kategórie (napr. po prepnutí Výdavok → Príjem) sa neprenáša.
    const carriedSub = nextCat === previousCat ? previousSub : '';
    subEl.innerHTML=recurringSubOptions(nextCat, type==='income' ? (carriedSub || 'Vyplata') : carriedSub, type);
}

function refreshRecurringSubField() {
    const type=document.getElementById('rp-type')?.value || 'expense';
    const cat=document.getElementById('rp-category')?.value || '';
    const subEl=document.getElementById('rp-sub');
    if(!subEl)return;
    const previous=subEl.value;
    subEl.innerHTML=recurringSubOptions(cat,previous,type);
}


function normalizeRecurringHistoryText(value) {
    return String(value == null ? '' : value)
        .trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g,'')
        .replace(/\s+/g,' ');
}

function recurringHistoryCutoffDate() {
    const d=new Date();
    d.setHours(0,0,0,0);
    d.setFullYear(d.getFullYear()-1);
    return d;
}

function recurringHistoryCandidateScore(tx, plan) {
    const amount=Math.abs(Number(tx?.amount)||0);
    const planAmount=Math.abs(Number(plan?.amount)||0);
    const amountDiff=Math.abs(amount-planAmount);
    const amountTolerance=Math.max(5,planAmount*0.30);
    const amountClose=planAmount>0 && amountDiff<=amountTolerance;

    const txNote=normalizeRecurringHistoryText(tx?.note);
    const planName=normalizeRecurringHistoryText(plan?.name);
    const nameClose=Boolean(txNote && planName && (txNote.includes(planName) || planName.includes(txNote)));

    const clean=getCleanDateStr(tx?.date);
    const day=Number(String(clean||'').slice(8,10))||0;
    const planDay=Number(plan?.dayOfMonth)||0;
    const dayClose=Boolean(day && planDay && Math.abs(day-planDay)<=8);

    return {
        amountClose,
        nameClose,
        dayClose,
        likely: nameClose || (amountClose && dayClose)
    };
}

function getRecurringHistoryCandidates(plan) {
    if(!plan) return [];
    const cutoff=recurringHistoryCutoffDate().getTime();
    const today=new Date();
    today.setHours(23,59,59,999);
    const targetCategoryId=String(plan.categoryId || getCategoryUidByName(plan.category) || '');
    const targetCategory=String(plan.category || '');
    const targetSub=normalizeRecurringHistoryText(plan.sub || '');
    const targetType=String(plan.type || 'expense');

    return (Array.isArray(db)?db:[])
        .filter(tx=>{
            if(!tx || tx.deleted) return false;
            const id=String(tx.id||'');
            // Generated occurrences are managed by the recurring engine, not by
            // this history matcher.
            if(/^tx_/i.test(id) || /^RPOCC_/i.test(id)) return false;

            const dateStr=getCleanDateStr(tx.date);
            if(!dateStr) return false;
            const time=new Date(dateStr+'T12:00:00').getTime();
            if(!Number.isFinite(time) || time<cutoff || time>today.getTime()) return false;

            if(String(tx.type||'expense')!==targetType) return false;

            const txCategoryId=String(tx.categoryId || getCategoryUidByName(tx.category) || '');
            const categoryMatches=(targetCategoryId && txCategoryId===targetCategoryId)
                || String(tx.category||'')===targetCategory;
            if(!categoryMatches) return false;

            if(normalizeRecurringHistoryText(tx.sub||'')!==targetSub) return false;

            const linked=String(tx.recurringPlanId||'');
            if(linked && linked!==String(plan.id)) return false;
            return true;
        })
        .map(tx=>{
            const score=recurringHistoryCandidateScore(tx,plan);
            const already=Boolean(tx.isRecurring && String(tx.recurringPlanId||'')===String(plan.id));
            return {tx,score,already,checked:already || score.likely};
        })
        .sort((a,b)=>String(getCleanDateStr(b.tx.date)).localeCompare(String(getCleanDateStr(a.tx.date))));
}

function openRecurringHistoryMatcher(planId, options={}) {
    const plan=flowRecurringPlans.find(x=>String(x.id)===String(planId));
    if(!plan) return;

    const candidates=getRecurringHistoryCandidates(plan);
    if(!candidates.length){
        if(!options?.silent) showToast?.({
            type:'info',
            title:'Nenašiel som historické platby',
            text:'Za posledných 12 mesiacov nie sú v rovnakej kategórii a podkategórii žiadne vhodné ručné transakcie.'
        });
        return;
    }

    const likely=candidates.filter(x=>x.score.likely && !x.already).length;
    const already=candidates.filter(x=>x.already).length;

    const rows=candidates.map((item,index)=>{
        const tx=item.tx;
        const flags=[];
        if(item.already) flags.push('už označená');
        else {
            if(item.score.amountClose) flags.push('podobná suma');
            if(item.score.nameClose) flags.push('podobný názov');
            if(item.score.dayClose) flags.push('podobný deň');
        }
        const flagHtml=flags.length
            ? `<div class="text-[9px] font-bold text-slate-400 mt-1">${flags.map(escPlanning).join(' · ')}</div>`
            : '';
        return `
          <label class="flex items-start gap-3 p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white/60 dark:bg-slate-900/40">
            <input type="checkbox" class="mt-1 w-4 h-4 accent-emerald-600 recurring-history-check"
              data-tx-id="${escPlanning(String(tx.id||''))}" ${item.checked?'checked':''}>
            <div class="min-w-0 flex-1">
              <div class="flex items-center justify-between gap-3">
                <div class="font-black text-[12px] text-slate-700 dark:text-slate-200">${escPlanning(getCleanDateStr(tx.date) || '')}</div>
                <div class="font-black text-[12px] ${String(tx.type)==='income'?'text-emerald-600':'text-slate-800 dark:text-slate-100'}">${String(tx.type)==='income'?'+':''}${formatCurrency(tx.amount)}</div>
              </div>
              <div class="text-[11px] text-slate-500 dark:text-slate-400 truncate">${escPlanning(tx.note || 'Bez poznámky')}</div>
              ${flagHtml}
            </div>
          </label>`;
    }).join('');

    showPlanningModal('Historické pravidelné platby','Posledných 12 mesiacov',`
      <div class="space-y-4">
        <div class="planning-helper">
          Flow našiel ručné transakcie v rovnakej kategórii a podkategórii ako <b>${escPlanning(plan.name)}</b>.
          Označ iba tie, ktoré naozaj patria k tejto pravidelnej platbe. Tým sa v predikcii prestanú počítať ako variabilné výdavky.
        </div>
        <div class="flex items-center justify-between gap-2 text-[10px] font-bold text-slate-400">
          <span>${candidates.length} kandidátov · ${likely} odporúčaných${already?` · ${already} už označených`:''}</span>
          <button type="button" class="text-emerald-600 font-black" onclick="document.querySelectorAll('.recurring-history-check').forEach(x=>x.checked=true)">Označiť všetky</button>
        </div>
        <div class="space-y-2 max-h-[52vh] overflow-y-auto pr-1">${rows}</div>
        <div class="grid grid-cols-2 gap-2">
          <button type="button" class="planning-choice-btn justify-center" onclick="closePlanningModal()">Zrušiť</button>
          <button type="button" class="planning-primary-btn justify-center" onclick="saveRecurringHistoryMatches('${escPlanning(plan.id)}', this)">Uložiť označenie</button>
        </div>
        <div class="planning-muted">Dátum, suma, poznámka ani ID transakcie sa nemenia. Flow iba doplní príznak pravidelnej platby a prepojenie na plán.</div>
      </div>`);
}

async function saveRecurringHistoryMatches(planId, btn) {
    const plan=flowRecurringPlans.find(x=>String(x.id)===String(planId));
    if(!plan) return;
    if(btn){btn.disabled=true;btn.textContent='UKLADÁM…';btn.classList.add('opacity-70');}

    try{
        const candidates=getRecurringHistoryCandidates(plan);
        const boxes=[...document.querySelectorAll('.recurring-history-check')];
        const selected=new Set(boxes.filter(x=>x.checked).map(x=>String(x.dataset.txId||'')));
        let marked=0, unmarked=0;

        candidates.forEach(({tx,already})=>{
            const id=String(tx.id||'');
            const shouldBeRecurring=selected.has(id);
            if(shouldBeRecurring){
                const needsChange=!tx.isRecurring
                    || String(tx.recurringPlanId||'')!==String(plan.id)
                    || String(tx.frequency||'')!==String(plan.frequency||'');
                if(!needsChange) return;
                tx.isRecurring=true;
                tx.frequency=plan.frequency||'monthly';
                tx.recurringPlanId=plan.id;
                tx.updatedAt=new Date().toISOString();
                tx.version=(Number(tx.version)||1)+1;
                queueMutation(tx);
                marked++;
            } else if(already) {
                // Allow undo only for manual historical rows shown in this modal.
                tx.isRecurring=false;
                tx.frequency='';
                tx.recurringPlanId='';
                tx.updatedAt=new Date().toISOString();
                tx.version=(Number(tx.version)||1)+1;
                queueMutation(tx);
                unmarked++;
            }
        });

        if(!marked && !unmarked){
            closePlanningModal();
            showToast?.({type:'info',title:'Bez zmien',text:'Označenie zostalo rovnaké.'});
            return;
        }

        saveData(false);
        markForecastIndexDirty();
        renderPlanningScreens();
        updateBudgetScreen?.();
        renderList?.();
        closePlanningModal();

        showToast?.({
            type:'info',
            title:'Označenie uložené',
            text:`Označené: ${marked}${unmarked?` · odznačené: ${unmarked}`:''}. Synchronizujem so Sheet1.`
        });

        if(typeof processSyncQueue==='function') await processSyncQueue();

        showToast?.({
            type:'success',
            title:'História pravidelnej platby je upravená',
            text:'Vybrané transakcie sú prepojené s plánom a forecast ich už neberie ako variabilnú časť.'
        });
    }catch(error){
        showToast?.({
            type:'error',
            title:'Označenie sa nepodarilo uložiť',
            text:error?.message || 'Skús to znova po synchronizácii.'
        });
    }finally{
        if(btn){btn.disabled=false;btn.textContent='Uložiť označenie';btn.classList.remove('opacity-70');}
    }
}

function openRecurringPlanModal(id=null) {
    const p = id ? flowRecurringPlans.find(x=>String(x.id)===String(id)) : null;
    const type = p?.type || 'expense';
    const defaultCategory = p?.category || getRecurringFormCategories(type)[0]?.id || '';
    showPlanningModal(p ? 'Upraviť pravidelnú položku' : 'Nová pravidelná položka', 'Pravidelné', `
      <form id="recurring-plan-form" class="space-y-4" onsubmit="submitRecurringPlanForm(event, '${p?.id || ''}')">
        <div><label class="planning-form-label">Názov</label><input id="rp-name" required class="planning-form-input" value="${escPlanning(p?.name || '')}" placeholder="${type==='income'?'Výplata':'Elektrina'}"></div>
        <div class="grid grid-cols-2 gap-2"><div><label class="planning-form-label">Typ</label><select id="rp-type" class="planning-form-input" onchange="refreshRecurringPlanFormFields()"><option value="expense" ${type==='expense'?'selected':''}>Výdavok</option><option value="income" ${type==='income'?'selected':''}>Príjem</option></select></div><div><label class="planning-form-label">Suma</label><input id="rp-amount" required type="number" min="0" step="0.01" class="planning-form-input" value="${p?.amount ?? ''}"></div></div>
        <div class="grid grid-cols-2 gap-2"><div><label class="planning-form-label">Deň</label><input id="rp-day" required type="number" min="1" max="31" class="planning-form-input" value="${p?.dayOfMonth || 1}"></div><div><label class="planning-form-label">Frekvencia</label><select id="rp-frequency" class="planning-form-input"><option value="monthly" ${p?.frequency==='monthly'?'selected':''}>Mesačne</option><option value="quarterly" ${p?.frequency==='quarterly'?'selected':''}>Štvrťročne</option><option value="yearly" ${p?.frequency==='yearly'?'selected':''}>Ročne</option><option value="weekly" ${p?.frequency==='weekly'?'selected':''}>Týždenne</option></select></div></div>
        <div><label class="planning-form-label">Typ sumy</label><select id="rp-mode" class="planning-form-input"><option value="fixed" ${p?.amountMode!=='variable'?'selected':''}>Fixná</option><option value="variable" ${p?.amountMode==='variable'?'selected':''}>Premenlivá</option></select></div>
        <div><label class="planning-form-label">Kategória</label><select id="rp-category" class="planning-form-input" onchange="refreshRecurringSubField()">${recurringCategoryOptions(type,defaultCategory)}</select></div>
        <div><label class="planning-form-label">Podkategória / zdroj</label><select id="rp-sub" class="planning-form-input">${recurringSubOptions(defaultCategory,p?.sub || '',type)}</select></div>
        <div><label class="planning-form-label">Začiatok</label><input id="rp-start" required type="date" class="planning-form-input" value="${normalizePlanDateValue(p?.startDate) || getTodayStr()}"></div>
        <div class="planning-helper">${type==='income'?'Pravidelný príjem má pri predikcii prednosť pred historickým odhadom rovnakého zdroja.':'Pravidelná platba je plán. Po uložení ti Flow ponúkne označenie starších platieb za posledných 12 mesiacov, aby sa v predikcii nezapočítali druhýkrát.'} Do Transakcií sa vytvárajú iba platby pre aktuálne začatý mesiac. Ďalší mesiac sa vytvorí až po jeho začatí.</div>
        <button class="w-full py-3 rounded-xl bg-emerald-600 text-white font-black text-[10px] uppercase">Uložiť</button>
      </form>`);
}

async function submitRecurringPlanForm(event, id) {
    event.preventDefault();
    const form=event?.currentTarget || document.getElementById('recurring-plan-form');
    const submitBtn=form?.querySelector('button[type="submit"], button:not([type])');
    if(submitBtn){
        submitBtn.disabled=true;
        submitBtn.dataset.originalText=submitBtn.textContent;
        submitBtn.textContent='UKLADÁM…';
        submitBtn.classList.add('opacity-70');
    }

    const old = id ? flowRecurringPlans.find(x=>String(x.id)===String(id)) : null;
    const category=document.getElementById('rp-category').value;
    const updated = {
        ...(old || {}), id:id || createUid('rp'),
        name:document.getElementById('rp-name').value.trim(),
        amount:Number(document.getElementById('rp-amount').value)||0,
        dayOfMonth:Number(document.getElementById('rp-day').value)||1,
        frequency:document.getElementById('rp-frequency').value,
        amountMode:document.getElementById('rp-mode').value,
        category,
        categoryId:getCategoryUidByName(category),
        sub:document.getElementById('rp-sub').value || '',
        startDate:document.getElementById('rp-start').value || normalizePlanDateValue(old?.startDate) || getTodayStr(),
        active:true,
        type:document.getElementById('rp-type').value,
        version:(Number(old?.version)||0)+1
    };

    if (old && (Number(old.amount)!==updated.amount || old.frequency!==updated.frequency || old.dayOfMonth!==updated.dayOfMonth || old.type!==updated.type || old.category!==updated.category || (old.sub||'')!==(updated.sub||''))) {
        showRecurringChangeChoice(old, updated);
        return;
    }

    showToast?.({
        type:'info',
        title: old ? 'Ukladám zmenu' : 'Pridávam pravidelnú platbu',
        text:'Zmena sa hneď zobrazí v aplikácii.'
    });

    const savePromise=savePlanningEntity('recurring', updated);
    closePlanningModal();

    // Plan already exists locally before the network request finishes.
    if(typeof processRecurringPayments==='function') processRecurringPayments();
    renderPlanningScreens();

    const result=await savePromise;
    showToast?.({
        type:result?.cloudSaved===false?'warning':'success',
        title:result?.cloudSaved===false?'Uložené lokálne':(old?'Pravidelná platba upravená':'Pravidelná platba pridaná'),
        text:result?.cloudSaved===false?'Cloud sa skúsi zosynchronizovať neskôr.':'Hotovo.'
    });

    if(!old && updated.type==='expense'){
        const historicalCandidates=getRecurringHistoryCandidates(updated);
        if(historicalCandidates.length){
            setTimeout(()=>openRecurringHistoryMatcher(updated.id,{auto:true}),250);
        }
    }
}
function showRecurringChangeChoice(oldPlan, newPlan) {
    const body=document.getElementById('planning-modal-body');
    body.innerHTML=`<div class="space-y-3"><div class="planning-change-summary"><b>${escPlanning(oldPlan.name)}</b><span>${formatCurrency(oldPlan.amount)} → ${formatCurrency(newPlan.amount)}</span></div><div class="planning-muted">Ako zmeníš pravidelnú položku, Flow môže zmenu použiť iba na plán alebo aj na už vytvorené transakcie.</div><button type="button" class="planning-choice-btn" onclick="applyRecurringChange('${oldPlan.id}','future')"><b>Táto a všetky budúce</b><span>Od dneška sa budúce plánované položky prepočítajú.</span></button><button type="button" class="planning-choice-btn" onclick="applyRecurringChange('${oldPlan.id}','all')"><b>Aj historické</b><span>Prepíše aj existujúce transakcie. Použi len ak história nemá zostať pôvodná.</span></button><button type="button" class="planning-choice-btn" onclick="applyRecurringChange('${oldPlan.id}','plan')"><b>Iba pravidelný plán</b><span>Existujúce transakcie sa nemenia.</span></button></div>`;
    window._pendingRecurringChange={old:oldPlan,newPlan:newPlan};
}

async function applyRecurringChange(id, scope) {
    const pending=window._pendingRecurringChange;
    if(!pending || String(pending.old.id)!==String(id))return;
    const {old,newPlan}=pending;

    showToast?.({type:'info',title:'Upravujem pravidelnú platbu',text:'Zmenu zobrazím hneď, synchronizácia prebehne následne.'});

    const savePromise=savePlanningEntity('recurring',newPlan);
    const today=getTodayStr();

    const looksGeneratedForPlan=(tx,plan)=>{
        if(!tx || tx.deleted) return false;
        if(String(tx.recurringPlanId||'')===String(plan.id)) return true;
        if(!/^tx_/i.test(String(tx.id||'')) && !tx.isRecurring) return false;
        return String(tx.category||'')===String(plan.category||'')
            && String(tx.sub||'')===String(plan.sub||'')
            && String(tx.type||'expense')===String(plan.type||'expense')
            && String(tx.note||'')===String(plan.name||'');
    };

    const affected=db.filter(tx=>looksGeneratedForPlan(tx,old));
    affected.forEach(tx=>{
        const txDate=getCleanDateStr(tx.date);
        const allowed=scope==='all' || (scope==='future' && txDate>=today);
        if(!allowed)return;

        tx.amount=newPlan.amount;
        tx.frequency=newPlan.frequency;
        tx.category=newPlan.category;
        tx.categoryId=newPlan.categoryId;
        tx.sub=newPlan.sub||'';
        tx.type=newPlan.type||tx.type;
        tx.note=newPlan.name||tx.note||'';
        tx.isRecurring=true;
        tx.recurringPlanId=newPlan.id;
        tx.updatedAt=new Date().toISOString();
        tx.version=(Number(tx.version)||1)+1;
        queueMutation(tx);
    });

    saveData(false);
    processSyncQueue();
    window._pendingRecurringChange=null;
    closePlanningModal();

    // Reconcile same-date generated rows immediately and keep exactly one
    // occurrence per plan/date.
    if(typeof processRecurringPayments==='function') processRecurringPayments();

    renderList();
    renderPlanningScreens();
    updateBudgetScreen?.();

    const result=await savePromise;
    showToast?.({
        type:result?.cloudSaved===false?'warning':'success',
        title:result?.cloudSaved===false?'Zmena uložená lokálne':'Pravidelná položka upravená',
        text:result?.cloudSaved===false
            ? 'Cloud sa skúsi zosynchronizovať neskôr.'
            : scope==='all'?'Zmenené aj historické transakcie.':scope==='future'?'Zmenené budúce transakcie.':'Zmenený iba plán.'
    });
}
function pauseRecurringPlan(id) {
    const p=flowRecurringPlans.find(x=>String(x.id)===String(id));
    if(!p)return;
    p.active=false;p.version=(Number(p.version)||1)+1;p.updatedAt=new Date().toISOString();
    closePlanningModal();
    savePlanningEntity('recurring',p);
    showToast?.({type:'info',title:'Plán pozastavený',text:`${p.name||p.category||'Položka'} nájdeš dole v sekcii Pozastavené.`});
}

function resumeRecurringPlan(id) {
    const p=flowRecurringPlans.find(x=>String(x.id)===String(id));
    if(!p)return;
    p.active=true;p.version=(Number(p.version)||1)+1;p.updatedAt=new Date().toISOString();
    closePlanningModal();
    savePlanningEntity('recurring',p);
    if(typeof processRecurringPayments==='function') processRecurringPayments();
    showToast?.({type:'success',title:'Plán obnovený',text:`${p.name||p.category||'Položka'} sa znova zohľadňuje.`});
}

function openRecurringDeleteChoice(id) {
    const p = flowRecurringPlans.find(x=>String(x.id)===String(id));
    if (!p) return;
    window._pendingRecurringDelete = p;
    showPlanningModal('Odstrániť pravidelnú položku','Pravidelné',`
      <div class="space-y-3">
        <div class="planning-change-summary"><b>${escPlanning(p.name || p.category)}</b><span>${formatCurrency(p.amount)}</span></div>
        <div class="planning-muted">Vyber, čo sa má odstrániť. História sa štandardne nemení, pokiaľ to výslovne nezvolíš.</div>
        <button type="button" class="planning-choice-btn" onclick="applyRecurringDelete('${p.id}','one')"><b>Iba jedna platba</b><span>Odstráni jednu najbližšiu budúcu transakciu. Pravidlo zostane aktívne.</span></button>
        <button type="button" class="planning-choice-btn" onclick="applyRecurringDelete('${p.id}','future')"><b>Táto a všetky budúce</b><span>Odstráni budúce vygenerované položky a ukončí pravidelný plán. Minulé zostanú.</span></button>
        <button type="button" class="planning-choice-btn" onclick="applyRecurringDelete('${p.id}','all')"><b>Všetky vrátane minulých</b><span>Odstráni všetky transakcie vytvorené týmto pravidelným plánom a ukončí ho.</span></button>
      </div>`);
}

async function applyRecurringDelete(id, scope) {
    const plan = flowRecurringPlans.find(x=>String(x.id)===String(id));
    if (!plan) return;
    const today = getTodayStr();
    let affected = db.filter(tx => !tx.deleted && String(tx.recurringPlanId || '') === String(plan.id));
    affected.sort((a,b) => String(a.date).localeCompare(String(b.date)));

    if (scope === 'one') {
        const one = affected.find(tx => getCleanDateStr(tx.date) >= today);
        if (one) markRecurringTransactionDeleted(one);
    } else if (scope === 'future') {
        affected.filter(tx => getCleanDateStr(tx.date) >= today).forEach(markRecurringTransactionDeleted);
        plan.active = false;
        plan.endDate = today;
        plan.version = (Number(plan.version)||1) + 1;
        plan.updatedAt = new Date().toISOString();
        await savePlanningEntity('recurring', plan);
    } else if (scope === 'all') {
        affected.forEach(markRecurringTransactionDeleted);
        plan.active = false;
        plan.deleted = true;
        plan.endDate = today;
        plan.version = (Number(plan.version)||1) + 1;
        plan.updatedAt = new Date().toISOString();
        await savePlanningEntity('recurring', plan);
        const idx = flowRecurringPlans.findIndex(x=>String(x.id)===String(plan.id));
        if (idx > -1) flowRecurringPlans.splice(idx,1);
        planningPersist();
    }

    saveData(false);
    processSyncQueue();
    closePlanningModal();
    renderList();
    renderPlanningScreens();
    updateAnalytics();
    updateBurnRateTab();
    if (typeof updateBudgetScreen === 'function') updateBudgetScreen();
    showToast?.({type:'success',title:'Pravidelná položka odstránená',text:scope==='one'?'Odstránená jedna budúca položka.':scope==='future'?'Odstránené budúce položky a plán bol ukončený.':'Odstránené všetky položky a plán.'});
    window._pendingRecurringDelete = null;
}

function markRecurringTransactionDeleted(tx) {
    tx.deleted = true;
    tx.action = 'delete';
    tx.updatedAt = new Date().toISOString();
    tx.version = (Number(tx.version)||1) + 1;
    queueMutation(tx);
}


function isPlannedEventCompleted(event){
    return String(event?.status||'pending')==='completed';
}

function plannedEventCandidateScore(event, tx){
    if(!event || !tx || tx.deleted) return -1;
    if(String(tx.type||'expense')!==String(event.type||'expense')) return -1;
    const eventAmount=Math.abs(Number(event.amount)||0);
    const txAmount=Math.abs(Number(tx.amount)||0);
    const tolerance=Math.max(1,eventAmount*0.03);
    if(Math.abs(eventAmount-txAmount)>tolerance) return -1;

    const eventDate=new Date(`${getCleanDateStr(event.date)}T12:00:00`);
    const txDate=new Date(`${getCleanDateStr(tx.date)}T12:00:00`);
    if(!Number.isFinite(eventDate.getTime()) || !Number.isFinite(txDate.getTime())) return -1;
    const days=Math.abs(Math.round((txDate-eventDate)/86400000));
    if(days>31) return -1;

    const normalize=v=>String(v||'').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/\s+/g,' ');
    const title=normalize(event.title);
    const note=normalize(tx.note);
    const nameMatch=Boolean(title && note && (title.includes(note)||note.includes(title)));
    const categoryMatch=String(event.categoryId||'') && String(event.categoryId||'')===String(tx.categoryId||'');
    const exactAmount=Math.abs(eventAmount-txAmount)<0.01;

    let score=0;
    if(exactAmount) score+=55; else score+=35;
    if(days<=3) score+=25; else if(days<=7) score+=18; else if(days<=14) score+=10;
    if(nameMatch) score+=20;
    if(categoryMatch) score+=10;
    return score;
}

function getPlannedEventCandidates(event){
    return (Array.isArray(db)?db:[])
      .filter(tx=>{
          if(!tx || tx.deleted || tx.isRecurring) return false;
          if(String(tx.type||'expense')!==String(event.type||'expense')) return false;
          return plannedEventCandidateScore(event,tx)>=0;
      })
      .map(tx=>({tx,score:plannedEventCandidateScore(event,tx)}))
      .sort((a,b)=>b.score-a.score || String(getCleanDateStr(b.tx.date)).localeCompare(String(getCleanDateStr(a.tx.date))))
      .slice(0,8);
}

// v2.59: po uložení novej transakcie nájde čakajúcu udalosť, ktorej môže zodpovedať (rovnaká skóre ako ručná kontrola).
// Prechádza iba čakajúce udalosti rovnakého typu, takže je to lacné aj pri veľa dátach.
const FLOW_EVENT_SUGGEST_MIN_SCORE = 70;
function findPlannedEventForTransaction(tx){
    if(!tx || tx.deleted || tx.isRecurring || !Array.isArray(flowPlannedEvents) || !flowPlannedEvents.length) return null;
    const type=String(tx.type||'expense');
    let best=null;
    for(const event of flowPlannedEvents){
        if(!event || event.deleted || isPlannedEventCompleted(event)) continue;
        if(String(event.type||'expense')!==type) continue;
        const score=plannedEventCandidateScore(event,tx);
        if(score>=FLOW_EVENT_SUGGEST_MIN_SCORE && (!best || score>best.score)) best={event,score};
    }
    return best;
}

// v2.62: čakajúce udalosti, ktorých dátum už uplynul, k nim najlepšia zhoda. Ukazuje sa v prehľade ako pripomienka.
// Prechádza iba pár čakajúcich udalostí; zhody sa hľadajú len pre tie, ktoré sa naozaj zobrazia.
const FLOW_EVENT_REMINDER_DAYS = 120;
const FLOW_EVENT_REMINDER_MAX = 3;
function getOverdueEventReminders(today = getTodayStr()) {
    if (!Array.isArray(flowPlannedEvents) || !flowPlannedEvents.length) return [];
    const limit = new Date(`${today}T12:00:00`);
    limit.setDate(limit.getDate() - FLOW_EVENT_REMINDER_DAYS);
    const oldest = getCleanDateStr(limit.toISOString());
    return flowPlannedEvents
        .filter(e => e && !e.deleted && !isPlannedEventCompleted(e))
        .map(e => ({ event: e, date: getCleanDateStr(e.date) }))
        .filter(x => x.date < today && x.date >= oldest)
        .sort((a, b) => b.date.localeCompare(a.date))
        .slice(0, FLOW_EVENT_REMINDER_MAX)
        .map(x => {
            const best = getPlannedEventCandidates(x.event)[0];
            return { event: x.event, date: x.date, candidate: best && best.score >= FLOW_EVENT_SUGGEST_MIN_SCORE ? best.tx : null };
        });
}

function openPlannedEventStatus(eventId){
    const item=flowPlannedEvents.find(e=>String(e.id)===String(eventId));
    if(!item) return;
    const candidates=getPlannedEventCandidates(item);
    const completed=isPlannedEventCompleted(item);
    const linked=completed && item.matchedTransactionId
      ? db.find(tx=>String(tx.id)===String(item.matchedTransactionId))
      : null;

    const rows=candidates.map(({tx,score},index)=>{
        const recommended=index===0 && score>=70;
        return `<button type="button" class="w-full text-left p-3 rounded-xl border ${recommended?'border-emerald-300 bg-emerald-50/70 dark:bg-emerald-950/20':'border-slate-200 dark:border-slate-700'}" onclick="confirmPlannedEventMatch('${escPlanning(item.id)}','${escPlanning(String(tx.id||''))}',this)">
          <div class="flex items-center justify-between gap-3">
            <div class="min-w-0"><div class="font-black text-[12px] text-slate-800 dark:text-slate-100">${escPlanning(getCleanDateStr(tx.date))} · ${escPlanning(tx.note||'Bez poznámky')}</div>
            <div class="text-[10px] font-bold text-slate-400">${recommended?'Najpravdepodobnejšia zhoda':'Možná zhoda'}${String(tx.category||'')?` · ${escPlanning(tx.category)}`:''}</div></div>
            <strong class="${String(tx.type)==='income'?'text-emerald-600':'text-slate-800 dark:text-slate-100'}">${String(tx.type)==='income'?'+':'−'}${formatCurrency(Math.abs(Number(tx.amount)||0))}</strong>
          </div>
        </button>`;
    }).join('');

    showPlanningModal(
      completed?'Udalosť je splnená':'Skontrolovať udalosť',
      `${escPlanning(item.title)} · ${formatCurrency(Math.abs(Number(item.amount)||0))}`,
      `<div class="space-y-4">
        <div class="planning-helper">${completed
          ? `Flow túto udalosť už nepočíta medzi to, čo ešte očakávaš.${linked?` Je prepojená s transakciou <b>${escPlanning(getCleanDateStr(linked.date))} · ${escPlanning(linked.note||'Bez poznámky')}</b>.`:''}`
          : `Flow ju zatiaľ považuje za <b>čakajúcu</b>. Nižšie sú reálne transakcie s podobnou sumou a dátumom. Vyber iba tú, ktorá túto udalosť naozaj splnila.`}</div>
        ${!completed && candidates.length ? `<div class="space-y-2">${rows}</div>` : !completed ? `<div class="p-4 rounded-xl bg-slate-50 dark:bg-slate-900 text-[11px] font-bold text-slate-500">Nenašiel som dostatočne podobnú transakciu. Udalosť zostáva čakajúca.</div>`:''}
        <div class="grid grid-cols-2 gap-2">
          <button type="button" class="planning-choice-btn justify-center" onclick="openPlanningEventModal('', '${escPlanning(item.id)}')"><i data-lucide="pencil" class="w-4 h-4"></i> Upraviť</button>
          <button type="button" class="planning-choice-btn justify-center text-rose-600" onclick="openPlannedEventDeleteConfirm('${escPlanning(item.id)}')"><i data-lucide="trash-2" class="w-4 h-4"></i> Odstrániť</button>
          ${completed?`<button type="button" class="planning-choice-btn justify-center col-span-2" onclick="reopenPlannedEvent('${escPlanning(item.id)}',this)">Vrátiť na čaká</button>`:''}
          <button type="button" class="planning-choice-btn justify-center col-span-2" onclick="closePlanningModal()">Zavrieť</button>
        </div>
        <div class="planning-muted">Flow nikdy neoznačí udalosť ako splnenú iba podľa odhadu. Zhodu vždy potvrdíš ty.</div>
      </div>`
    );
}

async function confirmPlannedEventMatch(eventId,txId,btn){
    const item=flowPlannedEvents.find(e=>String(e.id)===String(eventId));
    const tx=db.find(x=>String(x.id)===String(txId));
    if(!item || !tx) return;
    if(btn){btn.disabled=true;btn.classList.add('opacity-60');}

    const updated={...item,status:'completed',matchedTransactionId:String(tx.id),completedAt:new Date().toISOString(),version:(Number(item.version)||1)+1};
    const result=await savePlanningEntity('event',updated);
    closePlanningModal();
    renderPlanningScreens();

    showToast?.({
      type:result?.cloudSaved===false?'warning':'success',
      title:'Udalosť označená ako splnená',
      text:`${item.title}: ${formatCurrency(Math.abs(Number(item.amount)||0))} už Flow nebude počítať medzi očakávané ${item.type==='income'?'príjmy':'výdavky'}.${result?.cloudSaved===false?' Zmena je zatiaľ uložená lokálne.':''}`
    });
}

async function reopenPlannedEvent(eventId,btn){
    const item=flowPlannedEvents.find(e=>String(e.id)===String(eventId));
    if(!item) return;
    if(btn){btn.disabled=true;btn.textContent='UKLADÁM…';}
    const updated={...item,status:'pending',matchedTransactionId:'',completedAt:'',version:(Number(item.version)||1)+1};
    const result=await savePlanningEntity('event',updated);
    closePlanningModal();
    renderPlanningScreens();
    showToast?.({
      type:result?.cloudSaved===false?'warning':'success',
      title:'Udalosť opäť čaká',
      text:`${item.title} sa znovu započítava do plánu mesiaca.${result?.cloudSaved===false?' Zmena je zatiaľ uložená lokálne.':''}`
    });
}

function openPlanningEventModal(monthKey='', eventId='') {
    const existing=eventId ? flowPlannedEvents.find(e=>String(e.id)===String(eventId) && !e.deleted) : null;
    const editing=Boolean(existing);
    const defaultDate=existing?.date || (monthKey ? `${monthKey}-15` : getTodayStr());
    const selectedCategory=existing?.category || categories?.[0]?.id || '';

    showPlanningModal(editing?'Upraviť udalosť':'Naplánovať udalosť',editing?'Zmena plánu':'Ročný plán',`<form id="event-plan-form" class="space-y-4" onsubmit="submitPlanningEvent(event,'${editing?escPlanning(existing.id):''}')">
      ${editing?`<div class="planning-change-summary"><b>${escPlanning(existing.title)}</b><span>${isPlannedEventCompleted(existing)?'✓ Splnená':'○ Čaká'}</span></div>`:''}
      <div><label class="planning-form-label">Názov</label><input id="evt-title" required class="planning-form-input" value="${escPlanning(existing?.title||'')}" placeholder="Dovolenka, bonus, servis..."></div>
      <div class="grid grid-cols-2 gap-2">
        <div><label class="planning-form-label">Suma</label><input id="evt-amount" required type="number" min="0" step="0.01" class="planning-form-input" value="${editing?Math.abs(Number(existing.amount)||0):''}"></div>
        <div><label class="planning-form-label">Typ</label><select id="evt-type" class="planning-form-input">
          <option value="expense" ${existing?.type==='expense'?'selected':''}>Výdavok</option>
          <option value="income" ${existing?.type==='income'?'selected':''}>Príjem</option>
        </select></div>
      </div>
      <div><label class="planning-form-label">Dátum</label><input id="evt-date" required type="date" class="planning-form-input" value="${escPlanning(defaultDate)}"></div>
      <div><label class="planning-form-label">Kategória</label><select id="evt-category" class="planning-form-input">${categories.map(c=>`<option value="${escPlanning(c.id)}" ${String(c.id)===String(selectedCategory)?'selected':''}>${escPlanning(c.id)}</option>`).join('')}</select></div>
      <div><label class="planning-form-label">Poznámka</label><textarea id="evt-notes" class="planning-form-input min-h-[80px]" placeholder="Prečo túto udalosť plánuješ?">${escPlanning(existing?.notes||'')}</textarea></div>
      <div class="planning-helper">${editing
        ? `Po uložení Flow okamžite prepočíta mesiac. Ak zmeníš údaje, podľa ktorých bola splnená udalosť spárovaná s transakciou, prepojenie sa bezpečne zruší a udalosť sa vráti na <b>Čaká</b>.`
        : `Udalosť je iba plán. Nevytvorí automaticky transakciu. Keď Flow nájde podobnú reálnu transakciu, ponúkne ti kontrolu zhody.`}</div>
      <button class="w-full py-3 rounded-xl bg-emerald-600 text-white font-black text-[10px] uppercase">${editing?'Uložiť zmeny':'Pridať do plánu'}</button>
    </form>`);
    if(typeof lucide!=='undefined') lucide.createIcons();
}

async function submitPlanningEvent(event,eventId=''){
    event.preventDefault();
    const btn=event.submitter || event.currentTarget?.querySelector('button[type="submit"],button');
    if(btn){btn.disabled=true;btn.textContent='UKLADÁM…';btn.classList.add('opacity-70');}

    const existing=eventId ? flowPlannedEvents.find(e=>String(e.id)===String(eventId)) : null;
    const category=document.getElementById('evt-category').value;
    const next={
        ...(existing||{}),
        id:existing?.id||createUid('evt'),
        date:document.getElementById('evt-date').value,
        title:document.getElementById('evt-title').value.trim(),
        type:document.getElementById('evt-type').value,
        amount:Math.abs(Number(document.getElementById('evt-amount').value)||0),
        category,
        categoryId:getCategoryUidByName(category),
        sub:existing?.sub||'',
        notes:document.getElementById('evt-notes').value.trim(),
        status:existing?.status||'pending',
        matchedTransactionId:existing?.matchedTransactionId||'',
        completedAt:existing?.completedAt||'',
        version:(Number(existing?.version)||0)+1,
        createdAt:existing?.createdAt||new Date().toISOString(),
        deleted:false
    };

    let matchReset=false;
    if(existing && isPlannedEventCompleted(existing)){
        const matchRelevantChanged=
            String(existing.date||'')!==String(next.date||'') ||
            String(existing.title||'')!==String(next.title||'') ||
            String(existing.type||'')!==String(next.type||'') ||
            Math.abs(Number(existing.amount)||0)!==Math.abs(Number(next.amount)||0) ||
            String(existing.categoryId||'')!==String(next.categoryId||'');

        if(matchRelevantChanged){
            next.status='pending';
            next.matchedTransactionId='';
            next.completedAt='';
            matchReset=true;
        }
    }

    try{
        const result=await savePlanningEntity('event',next);
        closePlanningModal();
        renderPlanningScreens();

        showToast?.({
          type:result?.cloudSaved===false?'warning':'success',
          title:existing?'Udalosť upravená':'Udalosť pridaná',
          text:existing
            ? `${next.title} je uložená.${matchReset?' Pôvodná zhoda s transakciou bola zrušená a udalosť je opäť Čaká.':''}${result?.cloudSaved===false?' Zmena je zatiaľ uložená lokálne a Flow ju skúsi dopísať do cloudu.':''}`
            : `${next.title} je zatiaľ označená ako Čaká. Keď nájdem podobnú reálnu transakciu, ponúknem ti jej potvrdenie.${result?.cloudSaved===false?' Zatiaľ je uložená lokálne.':''}`
        });
    }catch(error){
        showToast?.({type:'error',title:'Udalosť sa nepodarilo uložiť',text:error?.message||'Skús to znova.'});
        if(btn){btn.disabled=false;btn.textContent=existing?'Uložiť zmeny':'Pridať do plánu';btn.classList.remove('opacity-70');}
    }
}

function openPlannedEventDeleteConfirm(eventId){
    const item=flowPlannedEvents.find(e=>String(e.id)===String(eventId) && !e.deleted);
    if(!item) return;
    showPlanningModal('Odstrániť udalosť','Potvrdenie',`
      <div class="space-y-4">
        <div class="p-4 rounded-xl border border-rose-200 dark:border-rose-900/60 bg-rose-50/70 dark:bg-rose-950/20">
          <div class="font-black text-slate-800 dark:text-slate-100">${escPlanning(item.title)}</div>
          <div class="mt-1 text-[12px] font-bold text-slate-500">${escPlanning(getCleanDateStr(item.date))} · ${item.type==='income'?'+':'−'}${formatCurrency(Math.abs(Number(item.amount)||0))}</div>
        </div>
        <div class="planning-helper">Udalosť odstránim iba z plánu. Reálna transakcia, s ktorou bola prípadne prepojená, zostane nedotknutá.</div>
        <div class="grid grid-cols-2 gap-2">
          <button type="button" class="planning-choice-btn justify-center" onclick="openPlannedEventStatus('${escPlanning(item.id)}')">Ponechať</button>
          <button type="button" class="planning-danger-btn justify-center" onclick="deletePlannedEvent('${escPlanning(item.id)}',this)">Odstrániť</button>
        </div>
      </div>`);
}

async function deletePlannedEvent(eventId,btn){
    const idx=flowPlannedEvents.findIndex(e=>String(e.id)===String(eventId));
    if(idx<0) return;
    const original=flowPlannedEvents[idx];
    if(btn){btn.disabled=true;btn.textContent='ODSTRAŇUJEM…';btn.classList.add('opacity-70');}

    const tombstone={
        ...original,
        deleted:true,
        updatedAt:new Date().toISOString(),
        version:(Number(original.version)||1)+1
    };

    // Optimistic delete with a local tombstone. The tombstone is deliberately
    // retained so an older cloud copy cannot reappear after refresh.
    flowPlannedEvents[idx]=tombstone;
    planningPersist();
    renderPlanningScreens();
    closePlanningModal();

    showToast?.({
      type:'info',
      title:'Udalosť odstránená z plánu',
      text:'Aktualizujem cloud. Prepojená reálna transakcia zostáva bez zmeny.'
    });

    let cloudSaved=true;
    try{
        await planningPost({action:'deletePlanning',type:'event',entity:tombstone});
    }catch(error){
        cloudSaved=false;
        console.warn('Planned event delete queued locally:',error);
    }

    showToast?.({
      type:cloudSaved?'success':'warning',
      title:cloudSaved?'Udalosť odstránená':'Odstránené lokálne',
      text:cloudSaved
        ? `${original.title} už nie je súčasťou plánu mesiaca.`
        : `${original.title} už v aplikácii nevidíš. Flow skúsi odstránenie z cloudu znovu pri ďalšom načítaní.`
    });
}


function openMonthPlanDetail(key) {
    const [year,month1]=key.split('-').map(Number); const month=month1-1; const plan=getAnnualPlan(year)[month]; if(!plan)return;
    showPlanningModal(`${plan.monthName} ${year}`,'Detail mesiaca',`<div class="space-y-4"><div class="planning-detail-grid"><div><span>Budget</span><b>${formatCurrency(plan.budget)}</b></div><div><span>Forecast</span><b>${formatCurrency(plan.forecast)}</b></div><div><span>Príjem${plan.incomeOverridden?' · ručne':''}</span><b>${formatCurrency(plan.plannedIncome)}</b></div></div>${plan.closed?'':`<button type="button" onclick="openIncomeOverrideModal('${key}')" class="income-edit-btn"><i data-lucide="pencil"></i> ${plan.incomeOverridden?'Upraviť ručný príjem':'Upraviť plánovaný príjem'}</button>`}<div class="planning-helper"><b>Príjem:</b> známe pravidelné ${formatCurrency(plan.recurringIncome||0)} · historický model ${formatCurrency(plan.incomeForecast?.value||0)} · plánované udalosti ${formatCurrency(plan.eventIncome||0)}. Pri aktuálnom mesiaci Flow odpočíta príjmy, ktoré už eviduje.</div><div class="space-y-2">${plan.categoryRows.filter(r=>r.budget>0).sort((a,b)=>b.budget-a.budget).map(r=>{const remaining=round2(r.budget-r.forecast);const health=getPlanningCategoryHealth(r.budget,r.forecast);const progress=getPlanningProgressWidth(r.budget,r.forecast);return `<div class="planning-category-card tone-${health.tone}">
    <div class="planning-category-card-head">
        <div class="planning-category-main">
            <div class="planning-category-title-row"><b>${escPlanning(r.category)}</b><span class="planning-health-badge tone-${health.tone}">${health.label}</span></div>
            <small>${r.overridden?'Ručná úprava':'Model'}</small>
        </div>
        <button type="button" onclick="openBudgetOverrideModal('${key}','${escPlanning(r.category)}',${r.budget})" class="planning-edit-icon" aria-label="Upraviť budget kategórie"><i data-lucide="pencil"></i></button>
    </div>
    <div class="planning-category-metrics">
        <div><span>Budget</span><strong>${formatCurrency(r.budget)}</strong></div>
        <div><span>Forecast</span><strong>${formatCurrency(r.forecast)}</strong></div>
        <div class="planning-category-balance-metric ${getPlanningSignedSurfaceClass(remaining)}"><span>Zostáva</span><strong class="${getPlanningSignedClass(remaining)}">${formatCurrency(remaining)}</strong></div>
    </div>
    <div class="planning-category-progress" aria-label="Forecast čerpá ${Math.round(health.usage)} percent budgetu">
        <div class="planning-category-progress-fill tone-${health.tone}" style="width:${progress}%"></div>
    </div>
</div>`}).join('')}</div></div>`);
}

function renderIncomeEditCell(m, label, hint) {
    return `<button type="button" class="income-edit-cell${m.incomeOverridden ? ' is-manual' : ''}" onclick="openIncomeOverrideModal('${m.key}')" aria-label="Upraviť plánovaný príjem: ${m.monthName}">
      <span>${label} <i data-lucide="pencil"></i></span><b>${formatCurrency(m.plannedIncome)}</b><small>${hint}</small>
    </button>`;
}

function openIncomeOverrideModal(key) {
    const [year, month1] = key.split('-').map(Number);
    const month = month1 - 1;
    const months = getAnnualPlan(year);
    const plan = months[month];
    if (!plan || plan.closed) return;
    const later = months.filter(m => !m.closed && m.month > month);
    const parts = [];
    if (plan.recurringIncome) parts.push(`pravidelné ${formatCurrency(plan.recurringIncome)}`);
    if (plan.incomeForecast?.value) parts.push(`historický model ${formatCurrency(plan.incomeForecast.value)}`);
    if (plan.eventIncome) parts.push(`plánované udalosti ${formatCurrency(plan.eventIncome)}`);
    const modelText = `Model: ${formatCurrency(plan.modelIncome)}${parts.length ? ' (' + parts.join(' + ') + ')' : ''}`;
    const currentNote = plan.isCurrent
        ? `<div class="planning-helper">Aktuálny mesiac: už prijatých je ${formatCurrency(plan.actualIncome)}. Plán nemôže byť nižší ako táto suma.</div>` : '';
    const laterLabel = later.length === 1 ? 'ďalší mesiac' : later.length < 5 ? 'ďalšie mesiace' : 'ďalších mesiacov';
    showPlanningModal('Plánovaný príjem', `${plan.monthName} ${year}`, `<form class="space-y-4" onsubmit="submitIncomeOverride(event,'${key}')">
      <div class="planning-change-summary"><b>${plan.incomeOverridden ? 'Ručne upravené' : 'Odhad modelu'}</b><span>${formatCurrency(plan.plannedIncome)}</span></div>
      <div class="planning-muted">${modelText}</div>
      <div><label class="planning-form-label" for="income-override-amount">Plánovaný príjem za mesiac (€)</label>
        <input id="income-override-amount" required type="number" inputmode="decimal" min="0" step="0.01" class="planning-form-input" value="${plan.plannedIncome}"></div>
      ${currentNote}
      <div><label class="planning-form-label" for="income-override-note">Poznámka</label>
        <textarea id="income-override-note" class="planning-form-input min-h-[70px]" placeholder="Napr. zvýšená mzda, prémia, neplatené voľno…">${escPlanning(plan.incomeOverrideNote || '')}</textarea></div>
      ${later.length ? `<label class="income-apply-later"><input id="income-override-later" type="checkbox"> <span>Použiť rovnakú sumu aj pre ${later.length} ${laterLabel} do konca roka</span></label>` : ''}
      <button type="submit" class="w-full py-3 rounded-xl bg-emerald-600 text-white font-black text-[11px] uppercase">Uložiť príjem</button>
      ${plan.incomeOverridden ? `<button type="button" onclick="resetIncomeOverride('${key}')" class="w-full py-3 rounded-xl border border-slate-200 dark:border-slate-700 font-black text-[11px] uppercase">Vrátiť na odhad modelu</button>` : ''}
    </form>`);
}

async function submitIncomeOverride(event, key) {
    event.preventDefault();
    const btn = event.submitter || event.target.querySelector('button[type="submit"]');
    if (btn) { btn.disabled = true; btn.textContent = 'UKLADÁM…'; btn.classList.add('opacity-70'); }
    const [year, month1] = key.split('-').map(Number);
    const amount = Math.max(0, Number(document.getElementById('income-override-amount').value) || 0);
    const notes = document.getElementById('income-override-note').value.trim();
    const applyLater = Boolean(document.getElementById('income-override-later')?.checked);
    const targets = getAnnualPlan(year).filter(m => !m.closed && (m.month === month1 - 1 || (applyLater && m.month > month1 - 1)));
    let allCloud = true;
    try {
        for (const m of targets) {
            const old = getIncomeOverride(year, m.month);
            const result = await savePlanningEntity('override', {
                ...(old || {}),
                id: old?.id || createUid('bo'),
                monthKey: m.key,
                category: INCOME_OVERRIDE_CATEGORY,
                amount,
                notes,
                version: (Number(old?.version) || 0) + 1,
                createdAt: old?.createdAt || new Date().toISOString()
            });
            if (result?.cloudSaved === false) allCloud = false;
        }
        closePlanningModal();
        showToast?.({
            type: allCloud ? 'success' : 'warning',
            title: allCloud ? 'Plánovaný príjem uložený' : 'Príjem uložený v aplikácii',
            text: targets.length > 1 ? `Platí pre ${targets.length} mesiacov.` : 'Ročný plán aj budget sa prepočítali.'
        });
    } catch (error) {
        console.warn('Income override save failed:', error);
        if (btn) { btn.disabled = false; btn.textContent = 'Uložiť príjem'; btn.classList.remove('opacity-70'); }
    }
}

async function resetIncomeOverride(key) {
    const [year, month1] = key.split('-').map(Number);
    const old = getIncomeOverride(year, month1 - 1);
    closePlanningModal();
    if (!old) return;
    await deletePlanningEntity('override', old.id);
    showToast?.({ type: 'info', title: 'Príjem vrátený na model', text: 'Mesiac opäť používa odhad modelu.' });
}

function openBudgetOverrideModal(key, category, current) {
    showPlanningModal('Upraviť budget','Ročný plán',`<form class="space-y-4" onsubmit="submitBudgetOverride(event,'${key}','${escPlanning(category)}')"><div class="planning-change-summary"><b>${escPlanning(category)}</b><span>Model: ${formatCurrency(current)}</span></div><div><label class="planning-form-label">Tvoj budget</label><input id="override-amount" required type="number" min="0" step="0.01" class="planning-form-input" value="${current}"></div><div><label class="planning-form-label">Poznámka</label><textarea id="override-note" class="planning-form-input min-h-[70px]" placeholder="Prečo upravuješ plán?"></textarea></div><button class="w-full py-3 rounded-xl bg-emerald-600 text-white font-black text-[10px] uppercase">Uložiť úpravu</button></form>`);
}

async function submitBudgetOverride(event,key,category){
    event.preventDefault();
    const btn=event.submitter || event.target.querySelector('button[type="submit"],button');
    if(btn){btn.disabled=true;btn.textContent='UKLADÁM…';btn.classList.add('opacity-70');}

    const old=flowBudgetOverrides.find(o=>!o.deleted&&o.monthKey===key&&o.category===category);
    const entity={
        ...(old||{}),
        id:old?.id||createUid('bo'),
        monthKey:key,
        category,
        amount:Number(document.getElementById('override-amount').value)||0,
        notes:document.getElementById('override-note').value.trim(),
        version:(Number(old?.version)||0)+1,
        createdAt:old?.createdAt||new Date().toISOString()
    };

    try{
        const result=await savePlanningEntity('override',entity);
        closePlanningModal();

        if(result?.cloudSaved===false){
            showToast?.({
                type:'warning',
                title:'Budget uložený v aplikácii',
                text:'Ručná hodnota zostane zachovaná aj po obnovení. Cloud sa skúsi opraviť pri ďalšom načítaní.'
            });
        }else{
            showToast?.({
                type:'success',
                title:'Ručný budget uložený',
                text:'Táto hodnota má prednosť pred modelom a po obnovení sa neprepíše.'
            });
        }
    }finally{
        if(btn){btn.disabled=false;btn.textContent='Uložiť úpravu';btn.classList.remove('opacity-70');}
    }
}

function renderPlanningScreens() {
    // Do not calculate the entire 12-month model while another tab is visible.
    const planScreen = document.getElementById('screen-plan');
    if (planScreen && !planScreen.classList.contains('hidden')) renderAnnualPlanScreen();
    const recurringScreen = document.getElementById('screen-recurring');
    if (recurringScreen && !recurringScreen.classList.contains('hidden')) renderRecurringScreen();
    // v2.62: pripomienka udalostí v prehľade sa prekreslí po každej zmene plánu (potvrdenie, úprava, zmazanie).
    if (typeof window.refreshFinancialCockpitIfChanged === 'function') window.refreshFinancialCockpitIfChanged();
    if (typeof window.refreshCategoriesScreenIfVisible === 'function') window.refreshCategoriesScreenIfVisible();
    if(window.lucide) lucide.createIcons();
}

function initPlanning() {
    if (typeof refreshYearSelectors === 'function') refreshYearSelectors();
    markForecastIndexDirty();
    planningPersist();
    // Planning data is loaded in the background. Historical backfill is explicit
    // (button) so first app open remains fast.
    loadPlanningData().then(()=>{
        // Re-evaluate only after the app has become idle; never block first paint.
        const runIdle = window.requestIdleCallback || (cb => setTimeout(cb, 1200));
        runIdle(async()=>{
            await refreshArchiveEvaluations();

            // Archive the current month's real Budget/Forecast state so that
            // its accuracy can be shown after the month closes.
            try {
                await archiveCurrentForecastSnapshot();
            } catch (error) {
                console.warn('Current forecast snapshot save failed:', error);
            }

            // One-time repair for ALL older closed months.
            // Each historical month uses only information available before it.
            try {
                const repairKey = `flowHistoricalAccuracyRepair:${FLOW_MODEL_VERSION}:v2446`;
                if (localStorage.getItem(repairKey) !== 'done') {
                    const missingRows = await buildForecastArchiveBackfill();
                    if (missingRows.length) {
                        await archiveForecastRows(missingRows, { chunkSize: 100 });
                        await refreshArchiveEvaluations();
                    }
                    localStorage.setItem(repairKey, 'done');
                }
            } catch (error) {
                console.warn('Historical month accuracy repair failed:', error);
            }

            // v2.54: dopočítať chýbajúce snímky ukončených mesiacov a hneď ich uložiť (lokálne aj do cloudu).
            try {
                await ensureClosedMonthSnapshots();
            } catch (error) {
                console.warn('Closed month snapshots failed:', error);
            }

            if (document.visibilityState !== 'hidden') renderPlanningScreens();
        });
    });
}

window.addEventListener('flow:data-changed', ()=>{ markForecastIndexDirty(); if(document.getElementById('screen-plan')?.classList.contains('hidden') && document.getElementById('screen-recurring')?.classList.contains('hidden')) return; renderPlanningScreens(); });

