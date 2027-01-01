'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { appWith } = require('../helpers');

const read = f => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8');

test('záložka Kategórie je v navigácii, obrazovke, showScreen, sw.js a načítaná po cockpit.js', () => {
    const html = read('index.html');
    assert.match(html, /id="nav-categories"[^>]*showScreen\('categories'\)/);
    assert.match(html, /<main id="screen-categories"/);
    assert.match(html, /id="categories-month-card"/);
    assert.match(html, /id="categories-year-card"/);
    assert.match(html, /grid-cols-8/);
    assert.doesNotMatch(html, /screen-budget|nav-budget/);
    assert.match(html, /id="budget-hero-cards"/);
    assert.ok(html.indexOf('assets/js/cockpit.js') < html.indexOf('assets/js/category-tab.js'));
    assert.match(read('sw.js'), /assets\/js\/category-tab\.js/);
    const app = read('assets/js/app.js');
    assert.equal((app.match(/'categories'/g) || []).length >= 2, true);
    assert.match(app, /renderCategoriesScreen/);
});

test('karty kategórií už nie sú v Prehľade (cockpit.js)', () => {
    const cockpit = read('assets/js/cockpit.js');
    assert.doesNotMatch(cockpit, /categoryCardHtml|yearViewHtml|catv-/);
});

test('krok obdobia mení jediný mesiac, na hraniciach roka zmení rok a nepustí mimo dostupných rokov', () => {
    const app = appWith({ months: 40 });
    app.run(`
      globalThis.__els = {
        'filter-year': { value: '2026', options: [{ value: '2025' }, { value: '2026' }] },
        'categories-period-label': { textContent: '' },
        'categories-month-card': { innerHTML: '' }, 'categories-year-card': { innerHTML: '' }
      };
      document.getElementById = id => __els[id] || null;
      renderMonthChips = () => {};
      selectedMonths = [0];
    `);
    app.run('flowCategoriesStep(-1)');
    assert.equal(app.run('__els["filter-year"].value'), '2025');
    assert.deepEqual(JSON.parse(JSON.stringify(app.run('selectedMonths'))), [11]);
    app.run('flowCategoriesStep(-1)');
    assert.deepEqual(JSON.parse(JSON.stringify(app.run('selectedMonths'))), [10]);
    app.run(`__els['filter-year'].value = '2025'; selectedMonths = [0]; flowCategoriesStep(-1)`);
    assert.equal(app.run('__els["filter-year"].value'), '2025', 'rok 2024 nie je dostupný');
    assert.deepEqual(JSON.parse(JSON.stringify(app.run('selectedMonths'))), [0]);
    assert.match(app.run('__els["categories-period-label"].textContent'), /\d{4}/);
    assert.match(app.run('__els["categories-year-card"].innerHTML'), /Rok po kategóriách/);
});
