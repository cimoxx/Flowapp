'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, CATEGORIES, NOW } = require('../helpers');

let seq = 0;
const tx = o => ({ id: `R-${++seq}`, amount: 10, type: 'expense', sub: '', note: '', processed: false, version: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...o });
const J = v => JSON.parse(JSON.stringify(v));

function appOf(transactions, categories = CATEGORIES) {
    const app = createApp({ now: NOW });
    app.setData({ categories, transactions });
    return app;
}
const idx = (app, cat, field, month = 9) => app.run(`rebuildForecastIndex(), getIndexedCategoryValue(2026, ${month}, ${JSON.stringify(cat)}, '${field}')`);
const aggregate = (app, mode, level = 'cat') => J(app.run(`buildAggregateData(db.filter(t => !t.deleted), '${mode}', '${level}')`).sums);

const purchase = o => tx({ date: '2026-10-05', category: 'Strava', sub: 'Potraviny', amount: 100, ...o });
const refund = o => tx({ date: '2026-10-08', category: 'Strava', sub: 'Potraviny', amount: 100, type: 'income', ...o });
const salary = () => tx({ date: '2026-10-01', category: 'Príjmy', sub: 'Lukáš', amount: 2000, type: 'income' });

test('nákup 100 + dobropis 100 v tej istej kategórii = výdavky 0 a príjem sa nenafúkne', () => {
    const app = appOf([purchase(), refund(), salary()]);
    assert.equal(idx(app, 'Strava', 'totalExpense'), 0);
    assert.equal(idx(app, 'Strava', 'income'), 0);
    assert.equal(idx(app, 'Príjmy', 'income'), 2000);
});

test('čiastočný dobropis 40 z nákupu 100 = 60', () => {
    const app = appOf([purchase(), refund({ amount: 40 })]);
    assert.equal(idx(app, 'Strava', 'totalExpense'), 60);
    assert.equal(idx(app, 'Strava', 'variableExpense'), 60);
});

test('príjem v kategórii Príjmy ostáva príjmom (aj bez výdavkov)', () => {
    const app = appOf([salary(), tx({ date: '2026-10-02', category: 'Príjmy', sub: 'Lukáš', amount: 50, type: 'income' })]);
    assert.equal(idx(app, 'Príjmy', 'income'), 2050);
    assert.equal(idx(app, 'Príjmy', 'totalExpense'), 0);
});

test('vlastná čisto príjmová kategória (bez výdavkov) ostáva príjmom', () => {
    const cats = CATEGORIES.concat({ id: 'Brigáda', icon: 'coins', subs: [] });
    const app = appOf([tx({ date: '2026-10-03', category: 'Brigáda', amount: 300, type: 'income' })], cats);
    assert.equal(idx(app, 'Brigáda', 'income'), 300);
    assert.equal(idx(app, 'Brigáda', 'totalExpense'), 0);
});

test('zmazaný nákup z kategórie ju nerobí „výdavkovou“: dobropis sa vtedy berie ako príjem', () => {
    const app = appOf([purchase({ deleted: true }), refund()]);
    assert.equal(idx(app, 'Strava', 'income'), 100);
});

test('dobropis v neskoršom mesiaci: skutočnosť môže byť záporná, história modelu nie', () => {
    const app = appOf([purchase({ date: '2026-08-05' }), refund({ date: '2026-09-02' })]);
    assert.equal(idx(app, 'Strava', 'totalExpense', 7), 100);
    assert.equal(idx(app, 'Strava', 'totalExpense', 8), -100);
    const hist = J(app.run(`getHistoricalCategorySpend('Strava', 2026, 10)`));
    assert.ok(hist.length > 0 && hist.every(r => r.value >= 0), 'história nesmie byť záporná');
});

test('analytika: výdavky sú čisté, príjmy bez dobropisu, bilancia dobropis pripočíta', () => {
    const app = appOf([purchase(), refund({ amount: 30 }), salary()]);
    assert.deepEqual(aggregate(app, 'expense'), { Strava: 70 });
    assert.deepEqual(aggregate(app, 'income'), { 'Príjmy': 2000 });
    assert.equal(aggregate(app, 'balance').Strava, -70);
});

test('analytika: úplný dobropis kategóriu z výdavkov úplne vynechá', () => {
    const app = appOf([purchase(), refund(), salary()]);
    assert.deepEqual(aggregate(app, 'expense'), {});
    const nested = J(app.run(`buildNestedBreakdown(db, 'expense')`));
    assert.deepEqual(nested, {});
});

test('rozpočet: totalSpent a totalIncome počítajú dobropis ako zníženie výdavkov', () => {
    const app = appOf([purchase(), refund({ amount: 100 }), salary()]);
    const ds = app.run('getBudgetDataset()');
    const strava = ds.categoryRows.find(r => r.category === 'Strava');
    assert.equal(ds.totalSpent, 0);
    assert.equal(strava.spent, 0);
    assert.ok(ds.totalIncome <= 2000, `príjem ${ds.totalIncome}`);
});

test('zoznam: súčet kategórie je čistý (nákup 100 − dobropis 100 = 0)', () => {
    const app = appOf([purchase(), refund()]);
    const isRefund = app.run('buildRefundClassifier()');
    assert.equal(isRefund(app.run('db').find(t => t.type === 'income')), true);
    assert.equal(app.run('expenseContribution(db.find(t => t.type === "income"), buildRefundClassifier())'), -100);
});

test('rýchle filtre: príjmové kategórie majú vlastné dlaždice a dobropis medzi ne nepatrí', () => {
    const app = appOf([purchase({ amount: 80 }), refund({ amount: 30 }), salary()]);
    app.run(`document.getElementById = () => ({ classList: { contains: () => false }, set innerHTML(v) { globalThis.__chips = v; } })`);
    app.run(`renderSummary({ Strava: 50 }, db, { 'Príjmy': 2000 })`);
    const html = app.run('globalThis.__chips');
    assert.match(html, /\+2000\.00 €/);
    assert.match(html, /50\.00 €/);
    assert.ok(html.indexOf('Príjmy') < html.indexOf('Strava'), 'príjmy idú prvé');
    app.run(`activeCategoryFilter = 'Príjmy'`);
    app.run(`renderSummary({}, db, {})`);
    assert.match(app.run('globalThis.__chips'), /Lukáš[\s\S]*\+2000\.00 €/);
});

test('príjmová kategória (Príjmy aj Prijem) nie je riadkom výdavkového plánu', () => {
    const app = appOf([purchase(), salary()]);
    const rows = J(app.run('getAnnualPlan(2026)'))[9].categoryRows.map(r => r.category);
    assert.ok(rows.includes('Strava'));
    assert.ok(!rows.includes('Príjmy'), rows.join(','));
});
