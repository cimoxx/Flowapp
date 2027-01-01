'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { appWith } = require('../helpers');

// Po vymazaní prehliadača sú transakcie z cloudu, ale zoznam plánov sa ešte nemusí dať načítať.
// Flow vtedy nesmie z histórie vytvárať pravidelné plány (a z nich nové platby).
function setup(fetchImpl) {
    const app = appWith({ months: 3 });
    app.run(`
      db.push({ id: 'RPOCC_rp_old_2026-09-09', date: '2026-09-09', category: 'Deti', sub: 'Krúžky', amount: 100, type: 'expense',
        note: 'Q3 florbal', isRecurring: true, frequency: 'monthly', recurringPlanId: 'rp_old', version: 1 });
      flowRecurringPlans = [];
      processSyncQueue = () => {};
      showToast = () => {};
    `);
    app.sandbox.fetch = fetchImpl;
    return app;
}

for (const [name, fetchImpl] of [
    ['zlyhá sieť', async () => { throw new Error('offline'); }],
    ['server vráti chybu (napr. neprihlásený)', async () => ({ ok: true, json: async () => ({ status: 'error', message: 'Unauthorized' }) })],
    ['cloud vráti prázdny zoznam plánov', async () => ({ ok: true, json: async () => ({ recurring: [] }) })]
]) {
    test(`zrušená pravidelná platba sa nevráti, keď ${name}`, async () => {
        const app = setup(fetchImpl);
        const before = app.run('db.length');
        await app.run('loadPlanningData()');
        assert.equal(app.run('flowRecurringPlans.length'), 0, 'nevznikol nový plán');
        assert.equal(app.run('db.length'), before, 'nevznikla nová platba');
    });
}
