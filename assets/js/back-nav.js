/* Flow v2.68 – krok späť na telefóne (aj tlačidlo späť v prehliadači) vracia o jeden krok v appke
   namiesto jej zatvorenia. Vrstvy zhora: okno (modal) → detail kategórie v Nastaveniach → predchádzajúca obrazovka.
   Pre každú otvorenú vrstvu existuje jeden záznam v histórii prehliadača; na Prehľade bez okien späť appku zavrie. */
const flowNav = (function () {
    const MODALS = [
        ['modal-overlay', () => closeModal()],
        ['changelog-modal', () => closeChangelogModal()],
        ['planning-modal', () => closePlanningModal()]
    ];
    let stack = ['home'];   // navštívené obrazovky, posledná je aktuálna
    let pushed = 0;         // koľko záznamov sme pridali do histórie
    let pendingGo = false;  // čakáme na popstate po vlastnom history.go
    let scheduled = false;

    const shown = id => {
        const el = document.getElementById(id);
        return Boolean(el) && !el.classList.contains('hidden');
    };
    const openModals = () => MODALS.filter(([id]) => shown(id));
    const catDetailOpen = () => shown('settings-screen') && shown('settings-cat-detail');
    const depth = () => stack.length - 1 + (catDetailOpen() ? 1 : 0) + openModals().length;

    function reconcile() {
        scheduled = false;
        if (pendingGo || typeof history === 'undefined' || !history.pushState) return;
        const wanted = depth();
        while (pushed < wanted) history.pushState({ flow: ++pushed }, '');
        if (pushed > wanted) {
            const steps = wanted - pushed;
            pushed = wanted;
            pendingGo = true;
            history.go(steps);
        }
    }
    function schedule() {
        if (scheduled) return;
        scheduled = true;
        Promise.resolve().then(reconcile);
    }

    // Zatvorí najvyššiu vrstvu. Vráti false, keď už nie je čo zatvoriť.
    function closeTop() {
        const modals = openModals();
        if (modals.length) { modals[modals.length - 1][1](); return true; }
        if (catDetailOpen()) { closeCatDetail(); return true; }
        if (stack.length > 1) {
            stack.pop();
            showScreen(stack[stack.length - 1], { fromHistory: true });
            return true;
        }
        return false;
    }

    function onPopState() {
        if (pendingGo) { pendingGo = false; schedule(); return; }
        if (pushed > 0) pushed--;
        closeTop();
        schedule();
    }

    // Volá showScreen. Klepnutie na Prehľad začína odznova; prechod z Kategórií na transakcie (keepHistory) sa dá vrátiť.
    function visit(screen, options = {}) {
        if (options.fromHistory) return;
        if (screen === 'home' && !options.keepHistory) stack = ['home'];
        else {
            const at = options.keepHistory ? -1 : stack.indexOf(screen);
            if (at >= 0) stack.length = at + 1;
            else if (stack[stack.length - 1] !== screen) stack.push(screen);
        }
        schedule();
    }

    if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('popstate', onPopState);
    if (typeof MutationObserver !== 'undefined') {
        const observer = new MutationObserver(schedule);
        [...MODALS.map(([id]) => id), 'settings-cat-detail', 'settings-screen'].forEach(id => {
            const el = document.getElementById(id);
            if (el) observer.observe(el, { attributes: true, attributeFilter: ['class'] });
        });
    }

    return { visit, back: () => { if (closeTop()) schedule(); }, depth };
})();
