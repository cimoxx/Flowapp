'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, CATEGORIES, NOW } = require('../helpers');

const row = (category, spent, forecast, recommended, tone = 'good', label = 'V norme') => ({ category, icon: 'circle', spent, forecast, recommended, status: { tone, label } });

function html(rows, { current = true } = {}) {
    const app = createApp({ now: NOW });
    app.setData({ categories: CATEGORIES, transactions: [] });
    app.run(`formatCurrency = n => Number(n).toFixed(0) + ' €'`);
    const year = current ? 2026 : 2026, month = current ? 9 : 5;
    return app.run(`window.flowCategoryCardHtml({ categoryRows: ${JSON.stringify(rows)}, year: ${year}, month: ${month} }, { isCurrent: ${current}, label: 'Október 2026' })`);
}

test('kategórie sú zoradené podľa väčšej z hodnôt (minuté, odhad) a majú spoločnú mierku', () => {
    const h = html([row('Malá', 10, 20, 30), row('Veľká', 100, 400, 300, 'danger', 'Riziko prekročenia')]);
    assert.ok(h.indexOf('Veľká') < h.indexOf('Malá'));
    assert.match(h, /catv-budget" style="left:75\.0%"/, 'rozpočet 300 z mierky 400');
    assert.match(h, /catv-forecast tone-danger" style="left:25\.0%;width:75\.0%"/);
    assert.match(h, /Riziko prekročenia/);
    assert.match(h, /odhad do konca/);
});

test('viac než 6 kategórií: zvyšok je v rozbaľovači s počtom', () => {
    const rows = Array.from({ length: 9 }, (_, i) => row(`K${i}`, 10 + i, 20 + i, 30));
    const h = html(rows);
    assert.match(h, /Ukázať všetky kategórie \(9\)/);
    assert.equal((h.match(/class="catv-row"/g) || []).length, 9);
    assert.equal((h.split('<details')[0].match(/class="catv-row"/g) || []).length, 6);
});

test('prázdne kategórie sa nezobrazia a bez dát je karta prázdna', () => {
    assert.equal(html([row('Nič', 0, 0, 0)]), '');
    assert.doesNotMatch(html([row('Nič', 0, 0, 0), row('Má', 5, 5, 0)]), /Nič/);
});

test('uzavretý mesiac ukáže iba minuté, bez odhadu a rozpočtu', () => {
    const h = html([row('Strava', 250, 250, 250)], { current: false });
    assert.doesNotMatch(h, /catv-budget|catv-forecast|odhad/);
    assert.match(h, /spolu/);
});

test('názov kategórie s apostrofom a HTML sa neprelomí ani nevloží ako značka', () => {
    const h = html([row(`Tom's <b>x</b>`, 10, 20, 30)]);
    assert.ok(!h.includes('<b>x</b>'));
    assert.match(h, /flowShowCategory\('Tom\\&#39;s/);
});
