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

// --- ročný pohľad (v2.65) ---
const { appWith } = require('../helpers');
const J = v => JSON.parse(JSON.stringify(v));

function yearHtml(app) {
    app.run(`formatCurrency = n => Number(n).toFixed(0) + ' €'; selectedMonths = [9]`);
    return app.run('window.flowCategoryYearHtml(2026)');
}
const cellsOf = (html, cat) => {
    const row = html.split('<tr>').find(r => r.includes(`>${cat}</span>`)) || '';
    return [...row.matchAll(/<td class="catv-cell([^"]*)"[^>]*><button[^>]*>([^<]*)<\/button>/g)].map(m => ({ cls: m[1], text: m[2] }));
};

test('ročný pohľad: 12 mesiacov na kategóriu, zatvorené mesiace skutočnosť, aktuálny a budúce odhad', () => {
    const html = yearHtml(appWith({ months: 40 }));
    const cells = cellsOf(html, 'Strava');
    assert.equal(cells.length, 12);
    assert.ok(cells.slice(0, 9).every(c => !c.cls.includes('is-est')), 'jan–sep sú skutočnosť');
    assert.ok(cells.slice(9).every(c => c.cls.includes('is-est')), 'okt–dec sú odhad');
    assert.match(html, /Spolu/);
    assert.match(html, /aria-label="Strava, Jan 2026: /);
});

test('ročný pohľad: súčet riadku sedí so zobrazenými bunkami a riadky idú podľa ročnej sumy', () => {
    const html = yearHtml(appWith({ months: 40 }));
    const num = t => Number(t.replace(/[\s\u202f]/g, '').replace('–', '0'));
    const rowTotal = cat => {
        const row = html.split('<tr>').find(r => r.includes(`>${cat}</span>`));
        return num(row.match(/<td class="catv-totalcol">([^<]*)</)[1]);
    };
    const sum = cat => cellsOf(html, cat).reduce((a, c) => a + num(c.text), 0);
    for (const cat of ['Strava', 'Doprava']) assert.ok(Math.abs(rowTotal(cat) - sum(cat)) <= 6, `${cat} ${rowTotal(cat)} vs ${sum(cat)}`);
    assert.ok(html.indexOf('>Strava</span>') < html.indexOf('>Darčeky</span>'), 'Strava (500/mes.) pred Darčeky (60/mes.)');
});

test('ročný pohľad: najvyšší mesiac kategórie je zvýraznený a príjmová kategória nie je riadkom', () => {
    const html = yearHtml(appWith({ months: 60, seasonal: { Darčeky: { 11: 4 } } }));
    const g = cellsOf(html, 'Darčeky');
    assert.equal(g.findIndex(c => c.cls.includes('is-peak')), 11);
    assert.ok(!html.includes('>Príjmy</span>'));
});

test('ročný pohľad: rok bez výdavkov ukáže prázdny stav', () => {
    const app = appWith({ months: 40 });
    app.run(`formatCurrency = n => String(n)`);
    assert.match(app.run('window.flowCategoryYearHtml(2019)'), /zatiaľ nie sú výdavky/);
});

test('ročný prehľad je samostatná karta „Rok po kategóriách“ a mesačná karta nemá prepínač', () => {
    const app = appWith({ months: 40 });
    const year = yearHtml(app);
    assert.match(year, /<h3>Rok po kategóriách<\/h3>/);
    assert.doesNotMatch(year, /catv-seg|Mesiac<\/button>/);
    const month = html([row('Strava', 10, 20, 30)]);
    assert.match(month, /<h3>Kam idú peniaze<\/h3>/);
    assert.doesNotMatch(month, /catv-seg|aria-pressed/);
});
