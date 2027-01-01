'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Malý model prehliadača: história (pushState/go s popstate) a okná, ktoré sa skrývajú triedou „hidden“.
function browser() {
    const hidden = new Set(['modal-overlay', 'changelog-modal', 'planning-modal', 'settings-screen', 'settings-cat-detail']);
    const listeners = [];
    const state = { index: 0, exited: false, screen: 'home' };
    const ctx = {
        Promise,
        window: { addEventListener: (_, fn) => listeners.push(fn) },
        document: { getElementById: id => ({ classList: { contains: () => hidden.has(id) } }) },
        history: {
            pushState: () => { state.index++; },
            go: n => { state.index += n; queueMicrotask(() => listeners.forEach(fn => fn())); }
        },
        closeModal: () => hidden.add('modal-overlay'),
        closeChangelogModal: () => hidden.add('changelog-modal'),
        closePlanningModal: () => hidden.add('planning-modal'),
        closeCatDetail: () => hidden.add('settings-cat-detail')
    };
    ctx.showScreen = (screen, options) => {
        state.screen = screen;
        if (screen === 'settings') hidden.delete('settings-screen'); else hidden.add('settings-screen');
        ctx.nav.visit(screen, options);
    };
    vm.createContext(ctx);
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'assets', 'js', 'back-nav.js'), 'utf8');
    vm.runInContext(src + '\nglobalThis.nav = flowNav;', ctx);
    const tick = () => new Promise(r => setImmediate(r));
    return {
        state, hidden, tick,
        async go(screen, options) { ctx.showScreen(screen, options); await tick(); },
        // tlačidlo späť na telefóne
        async back() {
            if (state.index === 0) { state.exited = true; return; }
            state.index--; listeners.forEach(fn => fn()); await tick();
        },
        async tapBack() { ctx.nav.back(); await tick(); }
    };
}

test('z Nastavení sa krok späť vráti na predchádzajúcu obrazovku a až z Prehľadu appku zavrie', async () => {
    const b = browser();
    await b.go('categories');
    await b.go('settings');
    await b.back();
    assert.equal(b.state.screen, 'categories');
    await b.back();
    assert.equal(b.state.screen, 'home');
    assert.equal(b.state.index, 0);
    await b.back();
    assert.equal(b.state.exited, true);
});

test('detail kategórie v Nastaveniach je samostatný krok', async () => {
    const b = browser();
    await b.go('settings');
    b.hidden.delete('settings-cat-detail');
    await b.go('settings'); // prekreslenie histórie po otvorení detailu
    b.hidden.delete('settings-cat-detail');
    await b.go('settings', {});
    assert.equal(b.state.index, 2);
    await b.back();
    assert.equal(b.state.screen, 'settings');
    assert.ok(b.hidden.has('settings-cat-detail'));
    await b.back();
    assert.equal(b.state.screen, 'home');
});

test('klepnutie na Prehľad upratuje históriu, prechod z Kategórií na transakcie sa dá vrátiť', async () => {
    const b = browser();
    await b.go('categories');
    await b.go('plan');
    await b.go('home');
    assert.equal(b.state.index, 0, 'žiadne zvyšné kroky');
    await b.go('categories');
    await b.go('home', { keepHistory: true });
    await b.back();
    assert.equal(b.state.screen, 'categories');
});

test('šípka späť v Nastaveniach robí to isté ako tlačidlo telefónu', async () => {
    const b = browser();
    await b.go('recurring');
    await b.go('settings');
    await b.tapBack();
    assert.equal(b.state.screen, 'recurring');
    assert.equal(b.state.index, 1);
});
