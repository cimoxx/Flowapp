'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, CATEGORIES, NOW } = require('../helpers');

const J = v => JSON.parse(JSON.stringify(v));
const event = o => ({ id: 'E1', title: 'Dovolenka', type: 'expense', amount: 500, date: '2026-10-20', status: 'pending', deleted: false, ...o });
const tx = o => ({ id: 'T1', date: '2026-10-22', amount: 500, type: 'expense', category: 'Strava', note: 'Booking', processed: false, version: 1, ...o });

function setup(events, transactions = []) {
    const app = createApp({ now: NOW });   // 24. 10. 2026
    app.setData({ categories: CATEGORIES, transactions });
    app.run(`flowPlannedEvents = ${JSON.stringify(events)}`);
    return app;
}

test('pripomenie iba čakajúce udalosti s dátumom v minulosti', () => {
    const app = setup([
        event({ id: 'PAST' }),
        event({ id: 'TODAY', date: '2026-10-24' }),
        event({ id: 'FUTURE', date: '2026-11-05' }),
        event({ id: 'DONE', status: 'completed' }),
        event({ id: 'DEL', deleted: true })
    ]);
    assert.deepEqual(J(app.run('getOverdueEventReminders()')).map(r => r.event.id), ['PAST']);
});

test('zastaralé (nad 120 dní) sa nepripomínajú, ukáže sa najviac 3 a najnovšie prvé', () => {
    const app = setup([
        event({ id: 'OLD', date: '2026-05-01' }),
        event({ id: 'A', date: '2026-10-01' }), event({ id: 'B', date: '2026-10-05' }),
        event({ id: 'C', date: '2026-10-10' }), event({ id: 'D', date: '2026-10-15' })
    ]);
    assert.deepEqual(J(app.run('getOverdueEventReminders()')).map(r => r.event.id), ['D', 'C', 'B']);
});

test('nájde zhodnú transakciu a ponúkne priradenie; bez zhody ostane iba pripomienka', () => {
    const matched = J(setup([event()], [tx()]).run('getOverdueEventReminders()'))[0];
    assert.equal(matched.candidate.id, 'T1');
    const alone = J(setup([event()], [tx({ amount: 80 })]).run('getOverdueEventReminders()'))[0];
    assert.equal(alone.candidate, null);
});

test('HTML: obsahuje názov, tlačidlo Priradiť pri zhode a escapuje text', () => {
    const app = setup([event({ title: '<b>Dovolenka</b>' })], [tx()]);
    app.run(`formatCurrency = n => n.toFixed(2) + ' €'`);
    const html = app.run('window.flowEventReminderHtml()');
    assert.match(html, /Stalo sa to\?/);
    assert.match(html, /Priradiť k 22\. 10\. 2026/);
    assert.ok(!html.includes('<b>Dovolenka</b>'), 'názov sa musí escapovať');
    assert.equal(setup([event({ date: '2026-12-01' })]).run('window.flowEventReminderHtml()'), '');
});
