'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, CATEGORIES, NOW } = require('../helpers');

const event = o => ({ id: 'E1', title: 'Dovolenka', type: 'expense', amount: 500, date: '2026-10-20', status: 'pending', category: 'Darčeky', categoryId: '', deleted: false, ...o });
const tx = o => ({ id: 'T1', date: '2026-10-22', amount: 500, type: 'expense', category: 'Strava', note: 'Booking', ...o });

function find(events, t) {
    const app = createApp({ now: NOW });
    app.setData({ categories: CATEGORIES, transactions: [] });
    app.run(`flowPlannedEvents = ${JSON.stringify(events)}`);
    const r = app.run(`findPlannedEventForTransaction(${JSON.stringify(t)})`);
    return r ? { id: r.event.id, score: r.score } : null;
}

test('zhoda sumy a dátumu navrhne udalosť', () => {
    assert.equal(find([event()], tx())?.id, 'E1');
});
test('iná suma, ďaleký dátum, iný typ, splnená alebo zmazaná udalosť nenavrhnú nič', () => {
    assert.equal(find([event()], tx({ amount: 80 })), null);
    assert.equal(find([event()], tx({ date: '2026-12-30' })), null);
    assert.equal(find([event()], tx({ type: 'income' })), null);
    assert.equal(find([event({ status: 'completed' })], tx()), null);
    assert.equal(find([event({ deleted: true })], tx()), null);
});
test('pravidelná platba a zmazaná transakcia sa neponúkajú', () => {
    assert.equal(find([event()], tx({ isRecurring: true })), null);
    assert.equal(find([event()], tx({ deleted: true })), null);
});
test('vyberie najlepšiu z viacerých udalostí', () => {
    const r = find([event({ id: 'E1', date: '2026-10-05' }), event({ id: 'E2', date: '2026-10-21' })], tx());
    assert.equal(r.id, 'E2');
});
test('bez udalostí je to hneď null (rýchla cesta)', () => {
    assert.equal(find([], tx()), null);
});

test('handleSave: nová transakcia zhodná s udalosťou ukáže toast s akciou „Priradiť“, úprava nie', () => {
    const app = createApp({ now: NOW });
    app.setData({ categories: CATEGORIES, transactions: [] });
    app.run(`flowPlannedEvents = ${JSON.stringify([event()])}`);
    app.run(`
      globalThis.__toasts = [];
      showToast = t => globalThis.__toasts.push(t);
      closeModal = renderList = updateAnalytics = updateBurnRateTab = processSyncQueue = processRecurringPayments = saveData = () => {};
      selectedCat = 'Strava'; selectedSub = ''; curType = 'expense';
      const vals = { 'entry-id': '', 'f-date': '2026-10-22', 'f-amount': '500', 'f-note': 'Booking', 'f-recurring': { checked: false }, 'f-frequency': { value: 'monthly' } };
      document.getElementById = id => (typeof vals[id] === 'object' ? vals[id] : { value: vals[id] });
      globalThis.__vals = vals;
    `);
    app.run(`handleSave({ preventDefault() {} })`);
    const t = app.run('globalThis.__toasts');
    assert.equal(t.length, 1);
    assert.equal(t[0].action.label, 'Priradiť');
    assert.match(t[0].text, /Dovolenka/);
    app.run(`__vals['entry-id'] = db[0].id; handleSave({ preventDefault() {} })`);
    assert.equal(app.run('__toasts[1].action'), undefined);
});

test('handleSave: nulová, záporná a prázdna suma sa neuloží', () => {
    for (const amount of ['0', '-5', '']) {
        const app = createApp({ now: NOW });
        app.setData({ categories: CATEGORIES, transactions: [] });
        app.run(`
          globalThis.__toasts = [];
          showToast = t => globalThis.__toasts.push(t);
          closeModal = renderList = updateAnalytics = updateBurnRateTab = processSyncQueue = processRecurringPayments = saveData = () => {};
          selectedCat = 'Strava'; selectedSub = ''; curType = 'expense';
          const vals = { 'entry-id': '', 'f-date': '2026-10-22', 'f-amount': ${JSON.stringify(amount)}, 'f-note': '', 'f-recurring': { checked: false }, 'f-frequency': { value: 'monthly' } };
          document.getElementById = id => (typeof vals[id] === 'object' ? vals[id] : { value: vals[id] });
        `);
        app.run(`handleSave({ preventDefault() {} })`);
        assert.equal(app.run('db.length'), 0, `suma "${amount}"`);
        assert.match(app.run('__toasts[0].title'), /väčšiu ako 0/);
    }
});
