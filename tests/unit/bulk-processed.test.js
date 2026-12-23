'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, CATEGORIES, NOW } = require('../helpers');

const J = v => JSON.parse(JSON.stringify(v));
const tx = (id, o = {}) => ({ id, date: '2026-10-20', amount: 10, type: 'expense', category: 'Strava', sub: '', note: '', processed: false, version: 1, ...o });

function setup(transactions) {
    const app = createApp({ now: NOW });
    app.setData({ categories: CATEGORIES, transactions });
    app.run(`
      globalThis.__toasts = []; globalThis.__saves = 0;
      showToast = t => globalThis.__toasts.push(t);
      renderList = updateAnalytics = updateBurnRateTab = processSyncQueue = () => {};
      saveData = () => { globalThis.__saves++; };
      syncQueue = [];
    `);
    return app;
}

test('hromadné označenie: nastaví zapísané, zvýši verziu, jedno uloženie a jedna fronta pre každú položku', () => {
    const app = setup([tx('A'), tx('B'), tx('C', { processed: true, version: 4 })]);
    app.run(`visibleUnprocessedIds = ['A', 'B']; markVisibleProcessed()`);
    const db = J(app.run('db'));
    assert.deepEqual(db.map(t => t.processed), [true, true, true]);
    assert.deepEqual(db.map(t => t.version), [2, 2, 4], 'už zapísaná položka sa nemení');
    assert.equal(app.run('__saves'), 1);
    assert.equal(app.run('syncQueue.length'), 2);
    assert.match(app.run('__toasts[0].title'), /Označené 2/);
});

test('Späť vráti iba tie isté položky medzi nové', () => {
    const app = setup([tx('A'), tx('B'), tx('C')]);
    app.run(`visibleUnprocessedIds = ['A', 'B']; markVisibleProcessed(); __toasts[0].action.onClick()`);
    assert.deepEqual(J(app.run('db')).map(t => t.processed), [false, false, false]);
});

test('zmazané a neexistujúce ID sa preskočia, prázdny výber nič neukladá ani neukáže', () => {
    const app = setup([tx('A', { deleted: true })]);
    app.run(`visibleUnprocessedIds = ['A', 'X']; markVisibleProcessed()`);
    assert.equal(app.run('__saves'), 0);
    assert.equal(app.run('__toasts.length'), 0);
});

test('tlačidlo: počet v texte, skryté keď nie je čo označiť', () => {
    const app = setup([]);
    app.run(`
      globalThis.__btn = { hidden: null, text: '', setAttribute() {}, classList: { toggle: (c, on) => { __btn.hidden = on; } }, set textContent(v) { __btn.text = v; } };
      document.getElementById = () => __btn;
      visibleUnprocessedIds = ['A', 'B', 'C']; updateMarkAllButton();
    `);
    assert.equal(app.run('__btn.hidden'), false);
    assert.match(app.run('__btn.text'), /\(3\)/);
    app.run(`visibleUnprocessedIds = []; updateMarkAllButton()`);
    assert.equal(app.run('__btn.hidden'), true);
});

test('pred hromadným označením sa opýta; po zamietnutí sa nič nezmení', () => {
    const app = setup([tx('A'), tx('B'), tx('C')]);
    app.run(`globalThis.__asked = []; confirm = msg => { __asked.push(msg); return false; }; visibleUnprocessedIds = ['A', 'B', 'C']; markVisibleProcessed()`);
    assert.equal(app.run('__asked.length'), 1);
    assert.match(app.run('__asked[0]'), /Označiť 3 transakcie ako zapísané/);
    assert.deepEqual(J(app.run('db')).map(t => t.processed), [false, false, false]);
    assert.equal(app.run('__saves'), 0);
    app.run(`confirm = () => true; markVisibleProcessed()`);
    assert.deepEqual(J(app.run('db')).map(t => t.processed), [true, true, true]);
});

test('jedna transakcia sa označí bez otázky, päť a viac používa správny tvar slova', () => {
    const app = setup([tx('A')]);
    app.run(`globalThis.__asked = 0; confirm = () => { __asked++; return true; }; visibleUnprocessedIds = ['A']; markVisibleProcessed()`);
    assert.equal(app.run('__asked'), 0);
    assert.equal(app.run('db[0].processed'), true);
    assert.match(app.run('buildBulkConfirmText(7)'), /7 transakcií/);
    assert.match(app.run('buildBulkConfirmText(2)'), /2 transakcie/);
});
