/* Flow v2.44.2 — Simplified Financial Cockpit
   Read-only presentation layer. Reuses existing Budget/Planning data only. */
(function () {
    function esc(value) { return String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch])); }
    function signedClass(value) { const n=Number(value)||0; return n>0?'is-positive':n<0?'is-negative':'is-neutral'; }
    function getPeriodMeta(year, month) {
        const now=new Date(), isCurrent=now.getFullYear()===year&&now.getMonth()===month;
        const end=new Date(year,month+1,0).getDate(), remaining=isCurrent?Math.max(0,end-now.getDate()):null;
        const daysInclusive=isCurrent?Math.max(1,remaining+1):null;
        const label=new Date(year,month,1).toLocaleDateString('sk-SK',{month:'long',year:'numeric'});
        return {isCurrent,remaining,daysInclusive,label:label.charAt(0).toUpperCase()+label.slice(1)};
    }
    function buildSafeToSpend(data,meta){
        if(!meta.isCurrent)return null;
        // v2.53: rezerva = rozpočet − už minuté − pravidelné platby, ktoré ešte len prídu − plánované udalosti.
        // Ušetrené peniaze ju zvyšujú, nadmerné míňanie znižuje. Starý údaj (rozpočet − odhad) ostáva
        // iba ako náhrada, ak plán nie je k dispozícii.
        const hasFree=Number.isFinite(Number(data.freeToSpend));
        const available=hasFree?Number(data.freeToSpend):(Number(data.safeToSpend)||0);
        const days=Math.max(1,Number(meta.remaining)||Number(meta.daysInclusive)||1);
        const daily=available>0?available/days:0;
        const sevenDay=available>0?Math.min(available,daily*Math.min(7,days)):0;
        const budgetBase=hasFree&&data.freeBreakdown?Number(data.freeBreakdown.budget)||0:data.totalRecommended;
        const ratio=budgetBase>0?available/budgetBase:0;
        const projectedMargin=Number(data.safeToSpend)||0; // rozpočet − odhad na koniec mesiaca (zohľadňuje tempo)
        const status=available<0
            ? {tone:'danger',label:'Treba ubrať',text:'Rozpočet je už vyčerpaný, vrátane platieb, ktoré ešte prídu.'}
            : projectedMargin<0
                ? {tone:'warn',label:'Pozor na tempo',text:'Pri súčasnom tempe rozpočet do konca mesiaca nevyjde.'}
                : ratio<0.08
                    ? {tone:'warn',label:'Rezerva je malá',text:'Do rozpočtu ostáva už len malý priestor.'}
                    : {tone:'good',label:'V pohode',text:'Podľa doterajšieho tempa zostáva priestor v rozpočte.'};
        const breakdown=hasFree?data.freeBreakdown:null;
        const incomeLeft=breakdown&&Number.isFinite(Number(breakdown.incomeLeft))?Number(breakdown.incomeLeft):null;
        return {available,daily,sevenDay,days,status,breakdown,incomeLeft};
    }
    // v2.62: pripomienka udalostí, ktorých dátum už uplynul a nie sú potvrdené. Odhad ich zatiaľ počíta ako budúci výdavok.
    function eventReminderHtml(){
        if(typeof getOverdueEventReminders!=='function')return '';
        let items=[];
        try{items=getOverdueEventReminders();}catch(_){return '';}
        if(!items.length)return '';
        const fmtDate=d=>String(d).split('-').reverse().map(Number).join('. ');
        const rows=items.map(({event,date,candidate})=>{
            const sign=event.type==='income'?'+':'−';
            const amount=`${sign}${formatCurrency(Math.abs(Number(event.amount)||0))}`;
            const match=candidate?`<button type="button" class="event-reminder-yes" onclick="confirmPlannedEventMatch('${esc(event.id)}','${esc(candidate.id)}',this)" aria-label="Priradiť udalosť ${esc(event.title)} k transakcii z ${esc(fmtDate(getCleanDateStr(candidate.date)))}">Priradiť k ${esc(fmtDate(getCleanDateStr(candidate.date)))}</button>`:'';
            return `<div class="event-reminder-row"><button type="button" class="event-reminder-open" onclick="openPlannedEventStatus('${esc(event.id)}')"><span><b>${esc(event.title||'Udalosť')}</b><small>${esc(fmtDate(date))}${candidate?' · našla sa zhodná transakcia':' · zatiaľ bez zápisu'}</small></span><strong>${amount}</strong></button>${match}</div>`;
        }).join('');
        return `<section class="event-reminder" aria-label="Udalosti na potvrdenie"><div class="event-reminder-head"><i data-lucide="calendar-check"></i><div><strong>Stalo sa to?</strong><small>Tieto udalosti už mali byť. Kým ich nepotvrdíš, odhad ich ešte počíta.</small></div></div>${rows}</section>`;
    }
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
        return `<section class="catv-card" aria-label="Výdavky podľa kategórií">${catCardHead(esc(meta.label))}${legend}<div class="catv-list">${first}</div>${more}</section>`;
    }
    // v2.65: ročný pohľad. Tabuľka kategória × mesiac, intenzita farby je v rámci riadku (kedy sa v kategórii míňa najviac).
    function catCardMode(){
        try{return localStorage.getItem('flow_catcard_mode')==='year'?'year':'month';}catch(_){return 'month';}
    }
    function catCardHead(eyebrow){
        const mode=catCardMode();
        return `<div class="catv-head"><div><span class="cockpit-eyebrow"><i data-lucide="pie-chart"></i>${eyebrow}</span><h3>Kam idú peniaze</h3></div>
          <div class="catv-seg" role="group" aria-label="Obdobie karty"><button type="button" aria-pressed="${mode==='month'}" onclick="flowSetCatCardMode('month')">Mesiac</button><button type="button" aria-pressed="${mode==='year'}" onclick="flowSetCatCardMode('year')">Rok</button></div></div>`;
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
        if(!mx.rows.length)return `<section class="catv-card" aria-label="Ročný prehľad výdavkov">${catCardHead(String(year))}<p class="catv-empty">Za rok ${year} zatiaľ nie sú výdavky.</p></section>`;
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
        return `<section class="catv-card" aria-label="Ročný prehľad výdavkov">${catCardHead(String(year))}
          <div class="catv-legend" aria-hidden="true"><span><i class="catv-key spent"></i>skutočnosť</span><span><i class="catv-key forecast"></i>odhad</span><span>tmavšia = viac v rámci kategórie</span></div>
          <div class="catv-scroll" id="catv-scroll"><table class="catv-table"><thead>${head}</thead><tbody>${body}</tbody><tfoot>${foot}</tfoot></table></div>
          <p class="catv-note">Sumy v €. Klepnutím na sumu sa ukážu transakcie kategórie v danom mesiaci, klepnutím na názov za celý rok. Odhad nezahŕňa naplánované udalosti.</p></section>`;
    }
    function selectedYear(){
        const v=parseInt(document.getElementById('filter-year')?.value,10);
        return Number.isFinite(v)?v:new Date().getFullYear();
    }
    // Karta podľa zvoleného pohľadu. Ročný pohľad nezávisí od výberu mesiacov.
    function categoryCardForMode(data,meta){
        if(catCardMode()==='year')return yearViewHtml(selectedYear());
        return data&&meta?categoryCardHtml(data,meta):'';
    }
    function scrollYearViewToCurrent(){
        const box=document.getElementById('catv-scroll');
        if(!box)return;
        const th=box.querySelector('th.is-current')||box.querySelector('th.is-selected');
        if(th)box.scrollLeft=Math.max(0,th.offsetLeft-box.clientWidth/2+th.offsetWidth/2);
    }
    window.flowSetCatCardMode=function(mode){
        try{localStorage.setItem('flow_catcard_mode',mode==='year'?'year':'month');}catch(_){}
        renderFinancialCockpit();
    };
    function openTransactionsFor(cat,months){
        selectedMonths=months;
        activeCategoryFilter=cat;
        window.activeSubFilter=null;
        if(typeof renderMonthChips==='function')renderMonthChips();
        if(typeof processRecurringPayments==='function')processRecurringPayments();
        if(typeof renderList==='function')renderList();
        if(typeof updateAnalytics==='function')updateAnalytics();
        if(typeof updateBurnRateTab==='function')updateBurnRateTab();
        const target=document.querySelector('.home-toolbar');
        if(target&&target.scrollIntoView)target.scrollIntoView({behavior:'smooth',block:'start'});
    }
    window.flowShowCategoryMonth=function(cat,month){openTransactionsFor(cat,[month]);};
    window.flowShowCategoryYear=function(cat){openTransactionsFor(cat,[0,1,2,3,4,5,6,7,8,9,10,11]);};
    window.flowCategoryYearHtml=yearViewHtml;
    window.flowCategoryCardHtml=categoryCardHtml;
    window.flowShowCategory=function(cat){
        if(typeof activeCategoryFilter!=='undefined'&&activeCategoryFilter!==cat&&typeof toggleFilter==='function')toggleFilter(cat);
        const target=document.querySelector('.home-toolbar');
        if(target&&target.scrollIntoView)target.scrollIntoView({behavior:'smooth',block:'start'});
    };
    function renderFinancialCockpitNow(){
        const root=document.getElementById('financial-cockpit');
        if(!root||typeof getBudgetDataset!=='function')return;
        if(!Array.isArray(selectedMonths)||selectedMonths.length!==1){
            root.innerHTML=eventReminderHtml()+`<section class="cockpit-shell cockpit-empty"><div class="cockpit-empty-icon"><i data-lucide="layout-dashboard"></i></div><div><strong>Prehľad mesiaca</strong><span>Vyber jeden mesiac pre finančný súhrn.</span></div></section>`+categoryCardForMode(null,null);
            if(window.lucide)lucide.createIcons();
            scrollYearViewToCurrent(); return;
        }
        const data=getBudgetDataset(), meta=getPeriodMeta(data.year,data.month);
        const projectedBalance=Number.isFinite(Number(data.plannedBalance))?Number(data.plannedBalance):(Number(data.totalIncome)||0)-(Number(data.totalForecast)||0);
        const budgetUsage=data.totalRecommended>0?Math.round((data.totalSpent/data.totalRecommended)*100):0;
        const progressWidth=Math.max(0,Math.min(100,budgetUsage));
        const safe=buildSafeToSpend(data,meta);
        const primaryLabel=meta.isCurrent?'Očakávaný zostatok':'Odhadovaný zostatok';
        root.innerHTML=eventReminderHtml()+`<section class="cockpit-shell cockpit-simple" aria-label="Finančný prehľad pre ${esc(meta.label)}">
          <div class="cockpit-simple-head"><div><div class="cockpit-eyebrow"><i data-lucide="layout-dashboard"></i>${meta.isCurrent?'Tento mesiac':'Vybraný mesiac'}</div><h2>${esc(meta.label)}</h2></div><button type="button" class="cockpit-budget-link" onclick="showScreen('budget')">Rozpočet <i data-lucide="arrow-up-right"></i></button></div>
          <div class="cockpit-hero ${signedClass(projectedBalance)}"><span>${primaryLabel}</span><strong>${formatCurrency(projectedBalance)}</strong><small>očakávaný príjem mínus odhad výdavkov</small></div>
          <div class="cockpit-glance cockpit-glance-two">
            <div><span>Minuté</span><strong>${formatCurrency(data.totalSpent)}</strong><small>${budgetUsage}% z rozpočtu</small></div>
            <div><span>Odhad výdavkov</span><strong>${formatCurrency(data.totalForecast)}</strong><small>${data.forecastRange&&meta.isCurrent?`typicky ${formatCurrency(data.forecastRange.low)} – ${formatCurrency(data.forecastRange.high)}`:'do konca mesiaca'}</small></div>
          </div>
          <div class="cockpit-progress-row"><div><span>Čerpanie rozpočtu</span><b>${budgetUsage}%</b></div><div class="cockpit-progress"><i style="width:${progressWidth}%"></i></div></div>
          ${safe?`<section class="safe-spend-card tone-${safe.status.tone}" aria-label="Koľko ešte môžem minúť">
            <div class="safe-spend-head"><div><span>Koľko ešte môžem minúť?</span><small>${safe.status.text}</small></div><span class="safe-spend-status tone-${safe.status.tone}">${safe.status.label}</span></div>
            <div class="safe-spend-main ${signedClass(safe.available)}"><strong>${formatCurrency(safe.available)}</strong><span>${safe.available>=0?`≈ ${formatCurrency(safe.daily)} denne do konca mesiaca`:'Rozpočet už podľa odhadu nestačí'}</span></div>
            ${safe.incomeLeft!==null?`<div class="safe-spend-income ${signedClass(safe.incomeLeft)}"><span>Z príjmu mesiaca ostáva</span><b>${formatCurrency(safe.incomeLeft)}</b></div>`:''}
            <details class="safe-spend-details"><summary>Ako sme k tomu prišli? <i data-lucide="chevron-down"></i></summary><div class="safe-spend-breakdown">
              ${safe.breakdown?`<div><span>Rozpočet kategórií</span><b>${formatCurrency(safe.breakdown.budget)}</b></div>
              <div><span>Minuté doteraz</span><b>− ${formatCurrency(safe.breakdown.spent)}</b></div>
              <div><span>Pravidelné platby, ktoré ešte prídu</span><b>− ${formatCurrency(safe.breakdown.remainingRecurring)}</b></div>
              <div><span>Plánované udalosti</span><b>− ${formatCurrency(safe.breakdown.pendingEvents)}</b></div>`:`<div><span>Rozpočet na mesiac</span><b>${formatCurrency(data.totalRecommended)}</b></div>
              <div><span>Odhad výdavkov do konca</span><b>${formatCurrency(data.totalForecast)}</b></div>`}
              <div class="safe-spend-result"><span>Môžeš ešte minúť</span><b class="${signedClass(safe.available)}">${formatCurrency(safe.available)}</b></div>
              ${safe.breakdown&&safe.incomeLeft!==null?`<div class="safe-spend-subhead">Z príjmu mesiaca</div>
              <div><span>Očakávaný príjem mesiaca</span><b>${formatCurrency(safe.breakdown.income)}</b></div>
              <div><span>Minuté doteraz</span><b>− ${formatCurrency(safe.breakdown.spent)}</b></div>
              <div><span>Pravidelné platby, ktoré ešte prídu</span><b>− ${formatCurrency(safe.breakdown.remainingRecurring)}</b></div>
              <div><span>Plánované udalosti</span><b>− ${formatCurrency(safe.breakdown.pendingEvents)}</b></div>
              <div class="safe-spend-result"><span>Z príjmu mesiaca ostáva</span><b class="${signedClass(safe.incomeLeft)}">${formatCurrency(safe.incomeLeft)}</b></div>`:''}
            </div><p>Stav „Pozor na tempo“ vychádza z odhadu na koniec mesiaca: zohľadňuje, koľko doteraz míňaš v porovnaní s obvyklým tempom. „Z príjmu mesiaca ostáva“ je ešte pred ďalšími bežnými výdavkami: rozpočet je strop na výdavky, príjem ukazuje, koľko peňazí mesiac celkovo prinesie.</p></details>
          </section>`:''}
          <details class="cockpit-more"><summary>Ďalšie údaje <i data-lucide="chevron-down"></i></summary><div class="cockpit-more-grid">
            <div><span>Rozpočet</span><strong>${formatCurrency(data.totalRecommended)}</strong></div>
            <div><span>Očakávaný príjem</span><strong>${formatCurrency(data.totalIncome)}</strong></div>
            ${safe?`<div><span>Do konca mesiaca</span><strong>${meta.remaining} dní</strong></div>`:''}
          </div></details>
        </section>`+categoryCardForMode(data,meta);
        if(window.lucide)lucide.createIcons();
        scrollYearViewToCurrent();
    }
    // v2.53: karta sa prekreslí, kedykoľvek sa zmenia dáta (nová transakcia, sync, úprava plánu),
    // nielen pri prepnutí obrazovky. Podpis je lacný, takže ho renderList() smie kontrolovať často.
    let lastCockpitSignature='';
    function hashText(text){let h=5381;for(let i=0;i<text.length;i++)h=((h<<5)+h+text.charCodeAt(i))|0;return h;}
    function cockpitSignature(){
        const parts=[
            Array.isArray(selectedMonths)?selectedMonths.join(','):'',
            document.getElementById('filter-year')?.value||'',
            typeof getForecastIndexSignature==='function'?getForecastIndexSignature():'',
            Array.isArray(categories)?categories.length:0,
            new Date().toDateString()
        ];
        try{
            parts.push(hashText(JSON.stringify([
                typeof flowRecurringPlans!=='undefined'?flowRecurringPlans:[],
                typeof flowPlannedEvents!=='undefined'?flowPlannedEvents:[],
                typeof flowBudgetOverrides!=='undefined'?flowBudgetOverrides:[]
            ])));
        }catch(_){}
        return parts.join('|');
    }
    function renderFinancialCockpit(){
        renderFinancialCockpitNow();
        lastCockpitSignature=cockpitSignature();
    }
    function refreshFinancialCockpitIfChanged(){
        if(cockpitSignature()!==lastCockpitSignature)renderFinancialCockpit();
    }
    window.flowEventReminderHtml=eventReminderHtml;
    window.renderFinancialCockpit=renderFinancialCockpit;
    window.refreshFinancialCockpitIfChanged=refreshFinancialCockpitIfChanged;
    document.addEventListener('click',e=>{if(e.target.closest('#filter-months-container'))setTimeout(renderFinancialCockpit,0);});
    document.addEventListener('change',e=>{if(e.target?.id==='filter-year')setTimeout(renderFinancialCockpit,0);});
})();
