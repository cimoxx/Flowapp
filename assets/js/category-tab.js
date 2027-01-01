/* Flow v2.66 – záložka „Kategórie“: výdavky a odhad po kategóriách za mesiac a ročná tabuľka kategória × mesiac.
   Iba zobrazuje čísla z getBudgetDataset a getAnnualPlan, nič nové nepočíta. */
(function () {
    function esc(value) { return String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch])); }
    // v2.64: karta „Kam idú peniaze“. Pre každú kategóriu jeden pruh: minuté (plná výplň), odhad do konca mesiaca
    // (šrafovaný dosah) a rozpočet (zvislá značka). Všetky pruhy majú spoločnú mierku, takže sa dajú porovnať.
    const CAT_CARD_VISIBLE=6;
    function categoryCardHtml(data,meta){
        const rows=(data.categoryRows||[])
            .filter(r=>(Number(r.spent)||0)>0||(Number(r.forecast)||0)>0||(Number(r.recommended)||0)>0)
            .map(r=>({...r,spent:Math.max(0,Number(r.spent)||0),forecast:Math.max(Number(r.forecast)||0,Number(r.spent)||0,0),budget:Math.max(0,Number(r.recommended)||0)}))
            .sort((a,b)=>Math.max(b.forecast,b.spent)-Math.max(a.forecast,a.spent));
        if(!rows.length)return '';
        const scale=Math.max(1,...rows.map(r=>Math.max(r.spent,r.forecast,r.budget)));
        const pct=v=>Math.max(0,Math.min(100,v/scale*100)).toFixed(1);
        const showForecast=meta.isCurrent||data.year>new Date().getFullYear()||(data.year===new Date().getFullYear()&&data.month>new Date().getMonth());
        const hasBudget=showForecast;
        const row=r=>{
            const tone=(r.status&&r.status.tone)||'neutral', label=(r.status&&r.status.label)||'';
            const left=Math.max(0,r.budget-r.spent);
            const sub=showForecast
                ?`Minuté ${formatCurrency(r.spent)}${r.budget>0?` z ${formatCurrency(r.budget)}`:''}`
                :`Minuté ${formatCurrency(r.spent)}`;
            const aria=`${r.category}: minuté ${formatCurrency(r.spent)}${showForecast?`, odhad do konca ${formatCurrency(r.forecast)}`:''}${hasBudget&&r.budget>0?`, rozpočet ${formatCurrency(r.budget)}`:''}${label?`, ${label}`:''}. Zobraziť transakcie.`;
            return `<button type="button" class="catv-row" onclick="flowShowCategory('${esc(String(r.category).replace(/\\/g,'\\\\').replace(/'/g,"\\'"))}')" aria-label="${esc(aria)}">
              <span class="catv-top"><span class="catv-name"><i data-lucide="${esc(r.icon||'circle')}"></i>${esc(r.category)}</span><span class="catv-value">${formatCurrency(showForecast?r.forecast:r.spent)}<small>${showForecast?'odhad':'spolu'}</small></span></span>
              <span class="catv-bar" aria-hidden="true"><i class="catv-spent tone-${tone}" style="width:${pct(r.spent)}%"></i>${showForecast&&r.forecast>r.spent?`<i class="catv-forecast tone-${tone}" style="left:${pct(r.spent)}%;width:${(pct(r.forecast)-pct(r.spent)).toFixed(1)}%"></i>`:''}${hasBudget&&r.budget>0?`<b class="catv-budget" style="left:${pct(r.budget)}%"></b>`:''}</span>
              <span class="catv-sub"><span>${sub}</span>${showForecast&&label?`<span class="catv-status tone-${tone}">${esc(label)}</span>`:''}</span>
            </button>`;
        };
        const first=rows.slice(0,CAT_CARD_VISIBLE).map(row).join('');
        const rest=rows.slice(CAT_CARD_VISIBLE);
        const more=rest.length?`<details class="catv-more"><summary>Ukázať všetky kategórie (${rows.length})</summary>${rest.map(row).join('')}</details>`:'';
        const legend=showForecast
            ?`<div class="catv-legend" aria-hidden="true"><span><i class="catv-key spent"></i>minuté</span><span><i class="catv-key forecast"></i>odhad do konca</span>${rows.some(r=>r.budget>0)?'<span><i class="catv-key budget"></i>rozpočet</span>':''}</div>`
            :'';
        return `<section class="catv-card" aria-label="Výdavky podľa kategórií">${catCardHead(esc(meta.label),'Kam idú peniaze')}${legend}<div class="catv-list">${first}</div>${more}</section>`;
    }
    // v2.66: samostatná karta s ročným prehľadom. Tabuľka kategória × mesiac, intenzita farby je v rámci riadku (kedy sa v kategórii míňa najviac).
    function catCardHead(eyebrow,title){
        return `<div class="catv-head"><div><span class="cockpit-eyebrow"><i data-lucide="pie-chart"></i>${eyebrow}</span><h3>${title}</h3></div></div>`;
    }
    const MONTH_SHORT=['Jan','Feb','Mar','Apr','Máj','Jún','Júl','Aug','Sep','Okt','Nov','Dec'];
    function fmtWhole(v){
        const n=Math.round(Number(v)||0);
        if(n===0)return '–';
        return n.toLocaleString('sk-SK',{maximumFractionDigits:0}).replace(/\u00a0/g,'\u202f');
    }
    function buildYearMatrix(year,plan){
        const byCat=new Map();
        plan.forEach((m,mi)=>{
            (m.categoryRows||[]).forEach(r=>{
                const est=!m.closed;
                const v=Number(est?r.forecast:r.actual)||0;
                if(!byCat.has(r.category))byCat.set(r.category,{category:r.category,icon:r.icon,cells:new Array(12).fill(0),total:0});
                const row=byCat.get(r.category);
                row.cells[mi]=v; row.total+=v;
            });
        });
        const rows=[...byCat.values()].filter(r=>r.cells.some(v=>Math.round(v)!==0)).sort((a,b)=>b.total-a.total);
        const monthTotals=new Array(12).fill(0);
        rows.forEach(r=>r.cells.forEach((v,i)=>{monthTotals[i]+=v;}));
        return {rows,monthTotals,estimate:plan.map(m=>!m.closed),current:plan.findIndex(m=>m.isCurrent)};
    }
    function yearViewHtml(year){
        if(typeof getAnnualPlan!=='function')return '';
        let plan;
        try{plan=getAnnualPlan(year);}catch(_){return '';}
        const mx=buildYearMatrix(year,plan);
        const selected=Array.isArray(selectedMonths)?selectedMonths:[];
        if(!mx.rows.length)return `<section class="catv-card" aria-label="Ročný prehľad výdavkov">${catCardHead(String(year),'Rok po kategóriách')}<p class="catv-empty">Za rok ${year} zatiaľ nie sú výdavky.</p></section>`;
        const head=`<tr><th class="catv-corner" scope="col">Kategória</th><th class="catv-totalcol" scope="col">Spolu</th>${MONTH_SHORT.map((m,i)=>`<th scope="col" class="${selected.includes(i)?'is-selected':''}${i===mx.current?' is-current':''}">${m}</th>`).join('')}</tr>`;
        const body=mx.rows.map(r=>{
            const max=Math.max(1,...r.cells.map(v=>Math.max(0,v)));
            const peak=r.cells.indexOf(Math.max(...r.cells));
            const cats=esc(String(r.category).replace(/\\/g,'\\\\').replace(/'/g,"\\'"));
            const cells=r.cells.map((v,i)=>{
                const empty=Math.round(v)===0;
                const t=empty?0:Math.max(0,v)/max;
                const label=`${r.category}, ${MONTH_SHORT[i]} ${year}: ${empty?'bez výdavkov':fmtWhole(v)+' €'}${mx.estimate[i]?' (odhad)':''}`;
                return `<td class="catv-cell${mx.estimate[i]?' is-est':''}${empty?' is-empty':''}${i===peak&&!empty?' is-peak':''}" style="--t:${t.toFixed(2)}"><button type="button" onclick="flowShowCategoryMonth('${cats}',${i})" aria-label="${esc(label)}">${fmtWhole(v)}</button></td>`;
            }).join('');
            return `<tr><th scope="row" class="catv-rowhead"><button type="button" onclick="flowShowCategoryYear('${cats}')" aria-label="${esc(r.category+' za celý rok '+year)}"><i data-lucide="${esc(r.icon||'circle')}"></i><span>${esc(r.category)}</span></button></th><td class="catv-totalcol">${fmtWhole(r.total)}</td>${cells}</tr>`;
        }).join('');
        const grand=mx.monthTotals.reduce((a,b)=>a+b,0);
        const foot=`<tr><th scope="row" class="catv-rowhead">Spolu</th><td class="catv-totalcol">${fmtWhole(grand)}</td>${mx.monthTotals.map((v,i)=>`<td class="catv-foot${mx.estimate[i]?' is-est':''}">${fmtWhole(v)}</td>`).join('')}</tr>`;
        return `<section class="catv-card" aria-label="Ročný prehľad výdavkov">${catCardHead(String(year),'Rok po kategóriách')}
          <div class="catv-legend" aria-hidden="true"><span><i class="catv-key spent"></i>skutočnosť</span><span><i class="catv-key forecast"></i>odhad</span><span>tmavšia = viac v rámci kategórie</span></div>
          <div class="catv-scroll" id="catv-scroll"><table class="catv-table"><thead>${head}</thead><tbody>${body}</tbody><tfoot>${foot}</tfoot></table></div>
          <p class="catv-note">Sumy v €. Klepnutím na sumu sa ukážu transakcie kategórie v danom mesiaci, klepnutím na názov za celý rok. Odhad nezahŕňa naplánované udalosti.</p></section>`;
    }
    function selectedYear(){
        const v=parseInt(document.getElementById('filter-year')?.value,10);
        return Number.isFinite(v)?v:new Date().getFullYear();
    }
    function scrollYearViewToCurrent(){
        const box=document.getElementById('catv-scroll');
        if(!box)return;
        const th=box.querySelector('th.is-current')||box.querySelector('th.is-selected');
        if(th)box.scrollLeft=Math.max(0,th.offsetLeft-box.clientWidth/2+th.offsetWidth/2);
    }
    // Klepnutie na kategóriu alebo sumu prepne na Prehľad s filtrom, aby sa hneď ukázali transakcie.
    function openTransactionsFor(cat,months){
        selectedMonths=months;
        activeCategoryFilter=cat;
        window.activeSubFilter=null;
        if(typeof renderMonthChips==='function')renderMonthChips();
        if(typeof showScreen==='function')showScreen('home',{keepHistory:true});
        if(typeof updateAnalytics==='function')updateAnalytics();
        if(typeof updateBurnRateTab==='function')updateBurnRateTab();
        const target=document.querySelector('.home-toolbar');
        if(target&&target.scrollIntoView)target.scrollIntoView({behavior:'smooth',block:'start'});
    }
    window.flowShowCategory=function(cat){
        const m=typeof getBudgetTargetMonthYear==='function'?getBudgetTargetMonthYear().month:new Date().getMonth();
        openTransactionsFor(cat,[m]);
    };
    window.flowShowCategoryMonth=function(cat,month){openTransactionsFor(cat,[month]);};
    window.flowShowCategoryYear=function(cat){openTransactionsFor(cat,[0,1,2,3,4,5,6,7,8,9,10,11]);};
    window.flowCategoryYearHtml=yearViewHtml;
    window.flowCategoryCardHtml=categoryCardHtml;

    // --- samostatná záložka „Kategórie“ ---
    function periodMeta(year,month){
        const now=new Date();
        const label=new Date(year,month,1).toLocaleDateString('sk-SK',{month:'long',year:'numeric'});
        return {isCurrent:now.getFullYear()===year&&now.getMonth()===month,label:label.charAt(0).toUpperCase()+label.slice(1)};
    }
    function screenVisible(){
        const el=document.getElementById('screen-categories');
        return Boolean(el)&&!el.classList.contains('hidden');
    }
    function renderCategoriesScreen(){
        const monthBox=document.getElementById('categories-month-card');
        const yearBox=document.getElementById('categories-year-card');
        if(!monthBox||!yearBox||typeof getBudgetDataset!=='function')return;
        const {month,year}=getBudgetTargetMonthYear();
        const meta=periodMeta(year,month);
        const label=document.getElementById('categories-period-label');
        if(label)label.textContent=meta.label;
        let monthHtml='';
        try{monthHtml=categoryCardHtml(getBudgetDataset(),meta);}catch(_){monthHtml='';}
        renderSummary(month,year);
        monthBox.innerHTML=monthHtml||`<section class="catv-card"><div class="catv-head"><div><span class="cockpit-eyebrow"><i data-lucide="pie-chart"></i>${esc(meta.label)}</span><h3>Kam idú peniaze</h3></div></div><p class="catv-empty">Za tento mesiac zatiaľ nie sú výdavky ani odhad.</p></section>`;
        yearBox.innerHTML=yearViewHtml(year);
        if(window.lucide)lucide.createIcons();
        scrollYearViewToCurrent();
    }
    // Mesačný súhrn (rozpočet, zostáva, minuté, odhad) – predtým na samostatnej záložke Rozpočet.
    function renderSummary(month,year){
        if(typeof renderBudgetHeroCards!=='function')return;
        try{
            const data=getBudgetDataset();
            renderBudgetHeroCards(data);
            renderBudgetRiskSummary(data);
        }catch(_){/* súhrn nesmie zhodiť zvyšok záložky */}
    }
    // Obdobie je rovnaké ako v Prehľade (zdieľaný výber mesiaca), preto krok mení aj ten.
    window.flowCategoriesStep=function(delta){
        const {month,year}=getBudgetTargetMonthYear();
        let m=month+delta,y=year;
        if(m<0){m=11;y--;}
        if(m>11){m=0;y++;}
        if(y!==year){
            const sel=document.getElementById('filter-year');
            if(!sel||![...sel.options].some(o=>Number(o.value)===y))return;
            sel.value=String(y);
        }
        selectedMonths=[m];
        if(typeof renderMonthChips==='function')renderMonthChips();
        renderCategoriesScreen();
    };
    window.renderCategoriesScreen=renderCategoriesScreen;
    window.refreshCategoriesScreenIfVisible=function(){if(screenVisible())renderCategoriesScreen();};
})();
