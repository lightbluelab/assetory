function contributionGroup(row){
  const prefix=row.cls==="liability"?"负债":"资产";
  return prefix+"·"+(row.group||ASSET_CLASSES[row.cls]?.name||"未分组");
}
function contributionLabel(name){
  return name.startsWith("资产·")?name.slice(3):name;
}
function balanceBucket(row,value){
  return value>=0?"asset":row.cls==="stock"?"short":"debt";
}
function balanceTotals(balance,fxRates){
  let net=0, assets=0, liab=0, investments=0, cash=0, positiveAssets=0, longInvestments=0;
  for(const row of balance||[]){
    const sign=ASSET_CLASSES[row.cls]?.sign||1;
    const rate=Number(fxRates?.[row.currency||"CNY"]||1);
    const value=rowNative(row)*rate*sign;
    net+=value;
    if(row.cls==="cash") cash+=value;
    const bucket=balanceBucket(row,value);
    if(bucket==="debt"){
      liab+=value;
      continue;
    }
    assets+=value;
    if(bucket==="asset") positiveAssets+=value;
    if(row.cls==="stock"||row.cls==="fund"){
      investments+=value;
      if(bucket==="asset") longInvestments+=value;
    }
  }
  return {net,assets,liab,investments,cash,positiveAssets,longInvestments};
}
// 期初是账本的显式数据，不再从期末反向猜测。快照只保存会变化的数值字段，
// 展示和汇总所需的分组、币种等元数据从当月资产行合并。
function openingBaseline(mKey){
  const m=ledger.months[mKey];
  const currentById=new Map((m?.balance||[]).map(row=>[row.id,row]));
  const balance=(m?.opening||[]).map(open=>({...currentById.get(open.id),...open}));
  return {balance,fxRates:m?.fxRates||{CNY:1}};
}
function periodOpeningTotals(firstKey){
  const previous=previousAvailableMonthKey(firstKey);
  const {balance,fxRates}=ledger.months[previous]||openingBaseline(firstKey);
  return balanceTotals(balance,fxRates);
}

function tradeInAssetCurrency(flow,cny,rate){
  if(flow.holdingAmount!=null) return flow.holdingAmount;
  if(flow.qty && flow.price>0) return flow.qty*flow.price;
  return cny/rate;
}

// 按持仓方向记录数量与成本。买入和回补为正，卖出和开空为负。
// 区间内建仓用逐笔成交额，期初已有的多仓优先使用已记录的人民币成本。
function recordTrade(entry,position,{flow,units,native,cny}){
  const sale=flow.kind==="sell" && native<0;
  const proceeds=-cny;
  const recordedCost=flow.costReductionCNY || (flow.realizedPnlCNY!=null ? proceeds-flow.realizedPnlCNY : 0);
  const known=sale && recordedCost>0 && !(flow.costAddedCNY>0);
  if(!units || (sale && entry.row.cls!=="stock" && !position.units)){
    // 只有金额的旧流水无法按数量分摊成本。
    if(known){
      entry.realized+=proceeds-recordedCost;
      entry.realizedNative+=(proceeds-recordedCost)/entry.rate;
    }else if(sale) entry.incomplete=true;
    return;
  }
  if(position.units*units>=0){
    position.units+=units;
    position.native+=native;
    position.cny+=cny;
    return;
  }

  const share=Math.min(1,Math.abs(units/position.units));
  const costNative=position.native*share, costCNY=position.cny*share;
  if(position.missing && !known){
    entry.incomplete=true;
  }else{
    const useRecorded=position.opening && known;
    const realized=proceeds-(useRecorded?recordedCost:costCNY);
    entry.realized+=realized;
    if(position.missing) entry.realizedNative+=realized/entry.rate;
    else if(useRecorded && entry.row.currency==="CNY") entry.realizedNative+=-native-recordedCost;
    else entry.realizedNative+=-native-costNative;
    if(sale){
      entry.estimated ||= !known && (position.opening || Boolean(entry.fundPrice?.estimated));
      entry.estimatedNative ||= position.opening && entry.row.currency!=="CNY";
    }
  }
  position.native-=costNative;
  position.cny-=costCNY;
  position.units+=units;
  if(share===1){
    position.units=0;
    position.opening=false;
    position.missing=false;
  }
}

// 申赎只改变持有份额，估值才改变基金单价。
function adjustFundValue(price,position,delta){
  const before=position.units;
  position.units+=delta;
  if(before<0 || position.units<0) price.insufficient=true;
  else if(before>0) price.factor*=position.units/before;
}

function attributeHolding(entry,positions){
  const {id,row,events,start}=entry;
  const units=row.cls==="stock" ? start?.row.qty||0 : start?.native||0;
  let position=positions.get(id);
  if(!position || !units || !position.units){
    position={units,native:start?.native||0,cny:start?.cny||0,opening:units!==0,missing:units!==0 && !start?.native};
    positions.set(id,position);
  }else{
    // 旧股票流水可能只记金额，按月末实际股数延续每股成本。
    if(row.cls==="stock" && position.units!==units){
      position.native*=units/position.units;
      position.cny*=units/position.units;
    }
    position.units=units;
  }

  const fund=row.cls==="fund";
  if(fund) entry.fundPrice={factor:1,observed:units>0};
  // 原币盈亏已扣除申赎。再扣除显式估值，即为只体现在月末余额里的变动。
  let unrecorded=entry.pnlNative-(entry.valuations||0);

  // 补录或修改日期后，流水在账本中的顺序可能不同于成交顺序。同日保留录入顺序。
  events.sort((a,b)=>(a.flow.date||"").localeCompare(b.flow.date||""));
  for(const event of events){
    if(event.flow.kind==="valuation"){
      if(fund) adjustFundValue(entry.fundPrice,position,event.units);
      else position.units+=event.units;
      continue;
    }
    if(fund){
      const price=entry.fundPrice;
      price.observed ||= event.units>0;
      if(Math.abs(unrecorded)>1e-8){
        price.estimated=true;
        if(event.units<0 && position.units>0 && position.units+unrecorded+event.units>=-1e-8){
          adjustFundValue(price,position,unrecorded);
          unrecorded=0;
        }
      }
      if(position.units+event.units < -1e-8) price.insufficient=true;
    }else if(row.cls==="stock"){
      const price=event.flow.price>0?event.flow.price:Math.abs(event.native/event.units);
      if(Number.isFinite(price)){
        const quote={price,direction:Math.sign(event.units||event.native)};
        entry.firstTrade ||= quote;
        entry.lastTrade=quote;
      }
    }
    recordTrade(entry,position,event);
  }
  if(fund && Math.abs(unrecorded)>1e-8) adjustFundValue(entry.fundPrice,position,unrecorded);
}

function assetProfitAttribution(mKey,prevKey,positions=new Map(),m=ledger.months[mKey]){
  if(!m) return {m:mKey,rowPnl:{},entries:[],deltas:{},netDelta:0,isBaseline:true};
  const previous=ledger.months[prevKey]||openingBaseline(mKey);
  const entries=new Map(), rowPnl={}, deltas={};
  let netDelta=0;
  function addBalance(row,field,fxRates){
    const {id}=row;
    if(!entries.has(id)) entries.set(id,{id,events:[],pnl:0,pnlNative:0,income:0,incomeNative:0,
      realized:0,realizedNative:0,estimated:false,incomplete:false});
    const entry=entries.get(id);
    const native=rowNative(row), cny=native*(fxRates[row.currency]??1);
    const direction=field==="end"?1:-1;
    const signed=direction*cny*ASSET_CLASSES[row.cls].sign;
    entry[field]={row,native,cny};
    entry.row=row;
    entry.rate=fxRate(row.currency,mKey);
    entry.pnl+=signed;
    entry.pnlNative+=direction*native;
    netDelta+=signed;
  }
  previous.balance.forEach(row=>addBalance(row,"start",previous.fxRates));
  m.balance.forEach(row=>addBalance(row,"end",m.fxRates));

  // 先扣除流水对余额的直接影响。持仓变动只换算一次，供成本和单价计算共用。
  function offset(entry,native,cny){
    entry.pnl-=cny;
    entry.pnlNative-=native;
  }
  function contribute(name,value){
    deltas[name]=(deltas[name]||0)+value;
  }
  for(const flow of m.flows){
    const from=entries.get(flow.fromAssetId), to=entries.get(flow.toAssetId);
    const amount=flowAmount(flow), value=flowCNY(flow,mKey);
    if(flow.kind==="buy" || flow.kind==="sell" || flow.kind==="income"){
      const income=flow.kind==="income", sell=flow.kind==="sell";
      const holding=sell?from:to;
      const direction=sell?-1:1;
      const cny=direction*value;
      const native=income?amount:direction*tradeInAssetCurrency(flow,value,holding.rate);
      offset(holding,native,cny);
      if(income) contribute("收入",value);
      else offset(sell?to:from,-direction*amount,-cny);
      if(holding.row.cls==="cash") continue;
      if(income && holding.row.cls==="stock" && !incomeUsesQuantity(flow,holding.row)) continue;
      const units=holding.row.cls==="stock"?direction*flow.qty:native;
      holding.events.push({flow,units,native,cny});
    }else if(flow.kind==="assetIncome"){
      offset(to,amount,value);
      from.income+=value;
      from.incomeNative+=flow.holdingAmount??value/from.rate;
    }else if(flow.kind==="expense"){
      offset(from,-amount,-value);
      contribute("支出",-value);
    }else if(flow.kind==="transfer"){
      offset(from,-amount,-value);
      // 转入端以实际转出款为人民币成本，成交汇率与月末汇率的差额属于现金汇兑。
      offset(to,flow.toAmount??amount,value);
    }else if(flow.kind==="repay"){
      const principal=repaymentPrincipal(flow);
      const rate=fxRate(flow.currency||"CNY",mKey);
      const principalCNY=principal*rate;
      offset(from,-amount,-value);
      offset(to,-principal,principalCNY);
      to.repay=(to.repay||0)+principalCNY;
      const interest=repaymentInterest(flow);
      if(interest) contribute("支出",-interest*rate);
    }else if(flow.kind==="valuation"){
      if(to.row.cls==="fund" || to.row.cls==="fixed") to.events.push({flow,units:amount});
      if(to.row.cls==="fund") to.valuations=(to.valuations||0)+amount;
      if(!valuationContributesToPnl(to.row)){
        const signed=value*ASSET_CLASSES[to.row.cls].sign;
        offset(to,amount,signed);
        contribute("其它贡献",signed);
      }
    }
  }

  for(const entry of entries.values()){
    const {id,row}=entry;
    if(row.cls==="liability"){
      if(entry.pnl) contribute("其它贡献",entry.pnl);
      entry.pnl=entry.pnlNative=0;
    }else if(row.cls==="cash"){
      entry.manualAdjustment=entry.pnlNative*entry.rate;
      entry.fxImpact=entry.pnl-entry.manualAdjustment;
    }else{
      attributeHolding(entry,positions);
    }
    entry.pnl+=entry.income;
    entry.pnlNative+=entry.incomeNative;
    entry.realized+=entry.income;
    entry.realizedNative+=entry.incomeNative;
    entry.unrealized=entry.pnl-entry.realized;
    rowPnl[id]=entry.pnl;
    if(row.cls!=="liability") contribute(contributionGroup(row),entry.pnl);
  }
  return {m:mKey,rowPnl,entries:[...entries.values()],deltas,netDelta,isBaseline:!ledger.months[prevKey]};
}

function profitAttribution(mKey,prevKey,positions){
  const asset=assetProfitAttribution(mKey,prevKey,positions);
  const {deltas,netDelta}=asset;
  const explained=Object.values(deltas).reduce((sum,value)=>sum+value,0);
  const residual=netDelta-explained;
  if(Math.abs(residual)>0.01) deltas["未解释调整"]=residual;
  return asset;
}

function periodAttributions(keys){
  const positions=new Map();
  const previous=previousAvailableMonthKey(keys[0]);
  return keys.map((key,index)=>profitAttribution(key,keys[index-1]||previous,positions));
}

// ================= 趋势区 =================
const trendState={win:"12",customMode:"range",count:6,from:null,to:null,view:"profit",scope:"all",mode:"amount"};
for(const [id,field] of [["trendView","view"],["distributionScope","scope"],["distributionMode","mode"]]){
  $(id).addEventListener("click",event=>{
    const button=event.target.closest("button");
    if(!button||trendState[field]===button.value) return;
    trendState[field]=button.value;
    for(const option of $(id).querySelectorAll("button")) option.setAttribute("aria-pressed",String(option===button));
    renderTrend();
  });
}
function trendWindowError(){
  if(trendState.win!=="custom") return "";
  const {customMode,count,from,to}=trendState;
  if(customMode==="recent") return Number.isSafeInteger(count)&&count>0?"":"请输入大于零的整数月数";
  if(!isValidMonthKey(from)||!isValidMonthKey(to)) return "请选择开始和结束月份";
  return from>to?"开始月份不能晚于结束月份":"";
}
function trendMonthKeys(){
  const all=monthKeys();
  if(!all.length) return [];
  if(trendState.win==="12") return all.slice(-12);
  if(trendState.win==="ytd"){
    const today=new Date(), year=today.getFullYear();
    const current=year+"-"+String(today.getMonth()+1).padStart(2,"0");
    return all.filter(key=>key>=year+"-01" && key<=current);
  }
  if(trendState.win==="custom"){
    if(trendWindowError()) return [];
    if(trendState.customMode==="recent") return all.slice(-trendState.count);
    return all.filter(k=>k>=trendState.from && k<=trendState.to);
  }
  return all;
}
function palette(i){ const c=["#2e6f4e","#b8923f","#2f4858","#a6392f","#7d5ba6","#3d7ea6","#c77b3a","#6b8e3d","#9c5a4a","#5a6b8c"]; return c[i%c.length]; }
function renderTrend(){
  const keys=trendMonthKeys();
  const distribution=trendState.view==="distribution";
  distributionObserver?.disconnect();
  distributionObserver=null;
  $("distributionPanel").hidden=!distribution||!keys.length;
  $("distributionChart").innerHTML="";
  $("trendCharts").innerHTML="";
  window.__profitHover=null;
  $("trendFxWarning").hidden=true;
  const details=$("trendDetails"), body=$("trendDetailsBody");
  body.innerHTML="";
  details.ontoggle=null;
  details.hidden=distribution||!keys.length;
  if(!keys.length){
    $("trendSummary").innerHTML=ledger?`<div class="mut" role="status">${trendWindowError()||"暂无数据"}</div>`:"";
    details.open=false;
    return;
  }
  const base=periodOpeningTotals(keys[0]), last=monthTotals(keys.at(-1));
  renderTrendSummary(base,last);
  const previous=previousAvailableMonthKey(keys[0]);
  $("trendFxWarning").hidden=![...keys,...(previous?[previous]:[])].some(key=>unconfirmedCurrencies(key).length);
  if(distribution){
    renderDistribution(keys);
    return;
  }
  const months=periodAttributions(keys);
  $("trendCharts").innerHTML=profitChart(keys,months);
  // 首次展开时复用图表的计算结果，切换日期或账本后才需要重绘。
  function updateDetails(){
    details.querySelector(".details-action").textContent=details.open?"收起详情":"查看详情";
    if(details.open && !body.firstChild) renderTrendDetails(keys,months);
  }
  details.ontoggle=updateDetails;
  updateDetails();
}
// 趋势图悬停 tooltip
document.addEventListener("mouseover", e=>{
  if(!e.target.classList) return;
  const isProfit=e.target.classList.contains("profit-hover-col");
  if(!isProfit) return;
  const i=Number(e.target.dataset.i);
  const H=window.__profitHover; if(!H||!H.data[i]) return;
  const d=H.data[i];
  const wrap=e.target.closest(".svg-wrap");
  const tip=wrap.querySelector(".chart-tip");
  const line=wrap.querySelector(".hover-line");
  // 竖线定位(用命中区中心)
  const cx=Number(e.target.getAttribute("x"))+Number(e.target.getAttribute("width"))/2;
  if(line){ line.setAttribute("x1",cx); line.setAttribute("x2",cx); line.style.display=""; }
  const rows=H.names.map((name,index)=>({name,index,value:d.deltas[name]||0}))
    .filter(row=>row.value!==0)
    .sort((a,b)=>Math.abs(b.value)-Math.abs(a.value));
  let body=rows.map(row=>`<div class="tip-row"><span><i style="background:${H.colorFor(row.name,row.index)}"></i>${escapeHTML(row.name)}</span><b class="num ${row.value>0?"pos":"neg"}">${row.value>0?"+":""}${fmtTrend(row.value)}</b></div>`).join("");
  body+=`<div class="tip-row tip-net"><span>净资产变动</span><b class="num ${d.netDelta>0?"pos":d.netDelta<0?"neg":""}">${d.netDelta>0?"+":""}${fmtTrend(d.netDelta)}</b></div>`;
  tip.innerHTML=`<div class="tip-title">${escapeHTML(d.m)} · 盈亏归因</div>${body}`;
  tip.style.display="block";
  // 定位: 靠近鼠标, 右侧优先, 越界翻到左侧
  const wr=wrap.getBoundingClientRect();
  const px = (cx/getVbW(wrap)) * wr.width;
  const tipW=tip.offsetWidth||150;
  let left = px + 12; if(left+tipW>wr.width) left = px - tipW - 12; if(left<0) left=4;
  tip.style.left=left+"px"; tip.style.top="8px";
});
function getVbW(wrap){ const svg=wrap.querySelector("svg"); const vb=svg&&svg.getAttribute("viewBox"); return vb?Number(vb.split(" ")[2]):wrap.clientWidth; }
document.addEventListener("mouseout", e=>{
  if(!e.target.classList?.contains("profit-hover-col")) return;
  const wrap=e.target.closest(".svg-wrap"); if(!wrap) return;
  const tip=wrap.querySelector(".chart-tip"); const line=wrap.querySelector(".hover-line");
  if(tip) tip.style.display="none"; if(line) line.style.display="none";
});

function renderTrendSummary(base,last){
  const signed=(n)=>`${n>0?"+":""}${amount(n)}`;
  const changeCard=(label,cur,b)=>{
    const d=cur-b, tone=d>0?"pos":d<0?"neg":"neutral";
    return `<div class="card trend-card ${tone}">
      <div class="change-label"><span>${label}</span></div>
      <div class="change-value num ${tone==="neutral"?"":tone}">${signed(d)}</div>
      <div class="change-meta"><span>期初 ${amount(b)}</span><span>期末 ${amount(cur)}</span></div>
    </div>`;
  };
  $("trendSummary").innerHTML=`<div class="cards metric-cards">
    ${changeCard("净资产", last.net, base.net)}
    ${changeCard("总资产", last.assets, base.assets)}
    ${changeCard("投资净市值", last.investments, base.investments)}
    ${changeCard("可用现金流", last.cash, base.cash)}
  </div>`;
}

// 平滑折线路径(Catmull-Rom → 贝塞尔)
function smoothPath(pts){
  if(pts.length<2) return pts.length?`M${pts[0][0]},${pts[0][1]}`:"";
  let d=`M${pts[0][0]},${pts[0][1]}`;
  for(let i=0;i<pts.length-1;i++){
    const p0=pts[i-1]||pts[i], p1=pts[i], p2=pts[i+1], p3=pts[i+2]||p2;
    const c1x=p1[0]+(p2[0]-p0[0])/6, c1y=p1[1]+(p2[1]-p0[1])/6;
    const c2x=p2[0]-(p3[0]-p1[0])/6, c2y=p2[1]-(p3[1]-p1[1])/6;
    d+=` C${c1x},${c1y} ${c2x},${c2y} ${p2[0]},${p2[1]}`;
  }
  return d;
}
// 期初、期末按各自分组和汇率入账，期间收益按发生月分组，与趋势图一致。
function periodProfitDetails(keys,months=periodAttributions(keys)){
  const groups=new Map(), loans=new Map(), prices=new Map();
  const cashCategories={income:new Map(),expense:new Map()};
  const empty=()=>({start:0,end:0,pnl:0,realized:0});
  function assetPrices(id){
    if(!prices.has(id)) prices.set(id,{});
    return prices.get(id);
  }
  function asset(row){
    const group=contributionGroup(row);
    if(!groups.has(group)) groups.set(group,new Map());
    const rows=groups.get(group);
    if(!rows.has(row.id)) rows.set(row.id,{row,native:empty(),cny:empty(),estimated:false,incomplete:false});
    const item=rows.get(row.id);
    item.row=row;
    return item;
  }
  function loan(row){
    if(!loans.has(row.id)) loans.set(row.id,{row,start:0,end:0,repay:0});
    return loans.get(row.id);
  }
  function boundary(field,{row,native,cny}){
    const item=asset(row);
    item.native[field]=native;
    item.cny[field]=cny;
    if(row.cls==="stock" && row.qty){
      const range=assetPrices(row.id);
      range[field==="start"?"direction":"endDirection"]=Math.sign(row.qty);
      if(Number.isFinite(row.price)&&row.price>=0) range[field]=row.price;
    }
  }
  for(const {m:key,entries} of months){
    const first=key===keys[0], last=key===keys.at(-1);
    for(const flow of ledger.months[key].flows){
      const categories=cashCategories[flow.kind==="repay"?"expense":flow.kind];
      if(!categories) continue;
      const isRepay=flow.kind==="repay";
      const value=isRepay?repaymentInterest(flow)*fxRate(flow.currency||"CNY",key):flowCNY(flow,key);
      if(isRepay&&!value) continue;
      const name=isRepay?"利息":flow.subcat||"未分类";
      categories.set(name,(categories.get(name)||0)+value);
    }
    for(const entry of entries){
      const {row}=entry;
      if(row.cls==="cash") continue;
      if(row.cls==="liability"){
        const debt=loan(row);
        if(first) debt.start=entry.start?.cny||0;
        if(last) debt.end=entry.end?.cny||0;
        debt.repay+=entry.repay||0;
        continue;
      }
      if(first && entry.start) boundary("start",entry.start);
      if(last && entry.end) boundary("end",entry.end);
      const item=asset(row);
      if(entry.firstTrade){
        const range=assetPrices(row.id);
        range.firstTrade ||= entry.firstTrade;
        range.lastTrade=entry.lastTrade;
      }
      if(entry.fundPrice?.observed){
        const range=assetPrices(row.id);
        range.factor=(range.factor??1)*entry.fundPrice.factor;
        range.estimated ||= entry.fundPrice.estimated;
        range.insufficient ||= entry.fundPrice.insufficient;
      }
      item.cny.pnl+=entry.pnl;
      item.native.pnl+=entry.pnlNative;
      item.cny.realized+=entry.realized;
      item.native.realized+=entry.realizedNative;
      item.estimated ||= entry.estimated;
      item.estimatedNative ||= entry.estimatedNative;
      item.incomplete ||= entry.incomplete;
    }
  }
  return {groups,loans,cashCategories,prices};
}

function priceChangeCell(row,range={}){
  let change=null, title="此类资产仅记录市值，无法计算单价变化";
  if(row.cls==="fund"){
    title="根据市值及申赎金额，按申赎时估值比例推算单价变化";
    if(range.estimated) title+="，未记录的估值差额按可用月度市值估算";
    if(range.factor!=null&&!range.insufficient) change=(range.factor-1)*100;
  }else if(row.cls==="stock"){
    const {start,end,firstTrade}=range;
    // 区间内只有一个价格观测点时，不能把同一笔成交当作两个端点。
    const lastTrade=start==null&&end==null&&range.lastTrade===firstTrade?null:range.lastTrade;
    const opening=start??firstTrade?.price;
    const closing=end??lastTrade?.price;
    const direction=range.direction||firstTrade?.direction||range.endDirection||1;
    const startLabel=start!=null?"期初":firstTrade?"首笔成交":"期初无价格";
    const endLabel=end!=null?"期末":lastTrade?"末笔成交":"期末无价格";
    if(opening>0&&closing!=null) change=(closing/opening-1)*100*direction;
    title=`${startLabel} ${fmtPrice(opening)} → ${endLabel} ${fmtPrice(closing)} ${row.currency||"CNY"}${direction<0?" · 空头方向":""}`;
  }
  if(change!=null) change=Number(change.toFixed(2));
  const tone=change>0?"pos":change<0?"neg":"mut";
  const pct=change!=null?`${range.estimated?"≈":""}${change>0?"+":""}${change.toFixed(2)}%`:"—";
  return `<td class="detail-price-change" title="${escapeAttr(title)}"><span class="num ${tone}">${pct}</span></td>`;
}

function profitDetailValue(value,signed=false,currency="CNY",display=roundedMoney(value)){
  const tone=display<0?"neg":signed&&display>0?"pos":"";
  const formatter=n=>(signed&&n>0?"+":"")+fmtMoney(n);
  return `<span class="num ${tone}" title="${fmtFull(value)} ${escapeAttr(currency)}">${moneyCell(display,currency,formatter)}</span>`;
}

function renderTrendDetails(keys,months){
  if(!keys.length) return;
  const {groups,loans,cashCategories,prices}=periodProfitDetails(keys,months);
  const emptyTotals={start:0,end:0,pnl:0,realized:0,estimated:false,incomplete:false};
  const totals={...emptyTotals};
  function addTotals(target,item){
    for(const field of ["start","end","pnl","realized"]) target[field]+=item[field];
    target.estimated ||= item.estimated;
    target.incomplete ||= item.incomplete;
  }
  function assetCells({start,end,pnl,realized,estimated,incomplete},currency="CNY",priceCell='<td class="detail-price-change">—</td>'){
    // 显示到整数，尾差归入持仓收益，悬停仍展示原始精度。
    const holding=roundedMoney(pnl)-roundedMoney(realized);
    return `<td>${profitDetailValue(start,false,currency)}</td><td>${profitDetailValue(end,false,currency)}</td>${priceCell}<td>${profitDetailValue(pnl,true,currency)}</td>
      <td>${estimated?"≈":""}${profitDetailValue(realized,true,currency)}${incomplete?"*":""}</td>
      <td>${incomplete?"—":profitDetailValue(pnl-realized,true,currency,holding)}</td>`;
  }
  const projectCell=({name,account})=>{
    const label=account?`${name} · ${account}`:name;
    return `<th scope="row"><span class="profit-detail-project" title="${escapeAttr(label)}">${escapeHTML(name)}${account?`<small> · ${escapeHTML(account)}</small>`:""}</span></th>`;
  };
  let hasEstimate=false;
  const assetRows=[...groups].map(([group,rows])=>{
    const subtotal={...emptyTotals};
    const contents=[...rows.values()].sort((a,b)=>a.row.name.localeCompare(b.row.name,"zh-CN")).map(item=>{
      const {row,native,cny,estimated,incomplete}=item;
      addTotals(subtotal,{...cny,estimated,incomplete});
      const approximate=estimated||item.estimatedNative;
      hasEstimate ||= approximate;
      return `<tr>${projectCell(row)}${assetCells({...native,estimated:approximate,incomplete},row.currency||"CNY",priceChangeCell(row,prices.get(row.id)))}</tr>`;
    }).join("");
    addTotals(totals,subtotal);
    return `<tbody><tr class="detail-subtotal"><th scope="row">${escapeHTML(contributionLabel(group))}小计</th>${assetCells(subtotal)}</tr>${contents}</tbody>`;
  }).join("");
  const assetTable=groups.size?`<div class="detail-table-wrap" tabindex="0" role="region" aria-label="投资盈亏"><table class="profit-detail-table">
    <thead><tr><th scope="col">项目</th><th scope="col">期初</th><th scope="col">期末</th><th scope="col" title="持仓方向的单价涨跌幅，基金按估值及申赎比例推算">单价变化</th><th scope="col">区间收益</th><th scope="col">已实现收益</th><th scope="col">持仓收益</th></tr></thead>
    ${assetRows}<tfoot><tr><th scope="row">投资合计</th>${assetCells(totals)}</tr></tfoot></table></div>`:`<p class="hint">该区间暂无投资数据。</p>`;
  const loanTotals={start:0,end:0,repay:0};
  const loanCells=item=>["start","end","repay"].map(field=>`<td>${profitDetailValue(item[field])}</td>`).join("");
  const loanRows=[...loans.values()].map(item=>{
    for(const field of ["start","end","repay"]) loanTotals[field]+=item[field];
    return `<tr>${projectCell(item.row)}${loanCells(item)}</tr>`;
  }).join("");
  const loanTable=loans.size?`<div class="detail-table-wrap detail-loans"><table class="profit-detail-table detail-cash-table" aria-label="负债与还款">
    <thead><tr><th scope="col">负债与还款</th><th scope="col">期初欠款</th><th scope="col">期末欠款</th><th scope="col">区间已还本金</th></tr></thead>
    <tbody>${loanRows}</tbody><tfoot><tr><th scope="row">合计</th>${loanCells(loanTotals)}</tr></tfoot></table></div>
    <p class="hint">已还本金减少欠款，利息计入下方支出分类。</p>`:"";
  const categoryTable=(kind,label)=>{
    const categories=[...cashCategories[kind]].sort(([a],[b])=>a.localeCompare(b,"zh-CN"));
    const sign=kind==="expense"?-1:1;
    const total=categories.reduce((sum,[,value])=>sum+value,0)*sign;
    const rows=categories.map(([name,value])=>`<tr><th scope="row">${escapeHTML(name)}</th><td>${profitDetailValue(value*sign,true)}</td></tr>`).join("");
    return `<div class="detail-table-wrap"><table class="profit-detail-table detail-cash-table" aria-label="${label}分类">
      <thead><tr><th scope="col">${label}分类</th><th scope="col">金额</th></tr></thead>
      <tbody>${rows||`<tr><td colspan="2">暂无${label}</td></tr>`}</tbody>
      <tfoot><tr><th scope="row">${label}合计</th><td>${profitDetailValue(total,true)}</td></tr></tfoot>
    </table></div>`;
  };
  const range=keys.length===1?keys[0]:`${keys[0]} 至 ${keys[keys.length-1]}`;
  $("trendDetailsBody").innerHTML=`<p class="hint">${range} · 投资项目显示原币。人民币小计和合计按期初、期末各自汇率折算余额，流水按当月汇率折算。单价变化按持仓方向计算，区间收益含资产收益。账本首月取期初快照。</p>
    ${assetTable}
    ${hasEstimate?`<p class="hint">≈ 缺少成本时按所选区间的期初价格和汇率估算。按金额记账的资产以期初市值为成本，按赎回前的市值比例分摊。</p>`:""}
    ${totals.incomplete?`<p class="hint">* 部分卖出缺少成本或可用的期初价格。已实现收益显示可计算的部分，持仓收益以「—」表示。</p>`:""}
    ${loanTable}
    <div class="detail-cash-grid">${categoryTable("income","收入")}${categoryTable("expense","支出")}</div>`;
}
function compactProfitContributions(rawNames,rawData,maxVisible=6){
  const totals={};
  rawData.forEach(d=>rawNames.forEach(name=>totals[name]=(totals[name]||0)+(d.deltas[name]||0)));
  const pinned=["收入","支出"].filter(name=>Math.abs(totals[name]||0)>0.01);
  const remaining=rawNames.filter(name=>name!=="其它贡献"&&!pinned.includes(name)&&Math.abs(totals[name]||0)>0.01)
    .sort((a,b)=>Math.abs(totals[b])-Math.abs(totals[a]));
  const kept=[...pinned,...remaining.slice(0,Math.max(0,maxVisible-pinned.length))];
  const hidden=rawNames.filter(name=>!kept.includes(name));
  const data=rawData.map(d=>{
    const deltas={};
    kept.forEach(name=>deltas[name]=d.deltas[name]||0);
    const other=hidden.reduce((sum,name)=>sum+(d.deltas[name]||0),0);
    if(Math.abs(other)>0.01) deltas["其它贡献"]=other;
    return {m:d.m,netDelta:d.netDelta,deltas};
  });
  const names=[...kept];
  if(data.some(d=>Math.abs(d.deltas["其它贡献"]||0)>0.01)) names.push("其它贡献");
  return {names,data};
}
function profitColor(name,index){
  if(name==="收入") return "var(--green)";
  if(name==="支出") return "var(--red)";
  if(name==="其它贡献"||name==="未解释调整") return "var(--muted)";
  return palette(index);
}
function profitSummaryCards(names,data,colorFor){
  const totals={};
  data.forEach(d=>names.forEach(name=>totals[name]=(totals[name]||0)+(d.deltas[name]||0)));
  const rows=Object.entries(totals).filter(([,value])=>Math.abs(value)>0.01)
    .sort((a,b)=>Math.abs(b[1])-Math.abs(a[1]));
  if(!rows.length) return "";
  const cards=rows.map(([name,value])=>{
    const tone=value>0?"pos":value<0?"neg":"neutral";
    const label=contributionLabel(name);
    const index=names.indexOf(name);
    return `<div class="card profit-card ${tone}"><div class="label"><i class="profit-swatch" style="background:${colorFor(name,index)}"></i>${escapeHTML(label)}</div><div class="profit-value num ${tone==="neutral"?"":tone}">${value>0?"+":""}${amount(value)}</div></div>`;
  }).join("");
  return `<div class="profit-summary"><div class="cards">${cards}</div></div>`;
}
// 净资产盈亏归因：投资分组按期末价值变化扣除买入成本、加回卖出成交额和资产收益。
function profitChart(keys,rawData=periodAttributions(keys)){
  const W=Math.max(520,keys.length*72), H=160, PL=8, PR=8, PT=14, PB=22;
  const rawNames=[...new Set(rawData.flatMap(month=>Object.keys(month.deltas)))];
  const compact=compactProfitContributions(rawNames,rawData);
  const names=compact.names, data=compact.data;
  const colorFor=profitColor;
  const maxV=Math.max(1,...data.map(d=>{
    const values=names.map(name=>d.deltas[name]||0);
    return Math.max(values.reduce((sum,v)=>sum+Math.max(0,v),0),-values.reduce((sum,v)=>sum+Math.min(0,v),0),Math.abs(d.netDelta));
  }));
  const x=i=>keys.length<=1?W/2:PL+i*(W-PL-PR)/(keys.length-1);
  const zeroY=PT+(H-PT-PB)/2, scale=(H-PT-PB)/2/maxV;
  const bw=Math.max(12,Math.min(38,(W-PL-PR)/keys.length*.58));
  let bars="";
  data.forEach((d,i)=>{
    let pos=0,neg=0;
    names.forEach((name,ni)=>{
      const value=d.deltas[name]||0; if(!value) return;
      const h=Math.abs(value)*scale, y=value>0?zeroY-(pos+value)*scale:zeroY+neg*scale;
      if(value>0) pos+=value; else neg+=Math.abs(value);
      bars+=`<rect x="${x(i)-bw/2}" y="${y}" width="${bw}" height="${h}" rx="2" fill="${colorFor(name,ni)}" fill-opacity=".86"><title>${escapeHTML(name)} ${value>0?"+":""}${fmtTrend(value)}</title></rect>`;
    });
  });
  const line=smoothPath(data.map((d,i)=>[x(i),zeroY-d.netDelta*scale]));
  const dots=data.map((d,i)=>`<circle cx="${x(i)}" cy="${zeroY-d.netDelta*scale}" r="2.6" fill="var(--bg)" stroke="var(--text)" stroke-width="1.5"/>`).join("");
  const hover=keys.map((k,i)=>{
    const cw=(W-PL-PR)/Math.max(1,keys.length);
    return `<rect class="profit-hover-col" x="${x(i)-cw/2}" y="0" width="${cw}" height="${H}" fill="transparent" data-i="${i}"/>`;
  }).join("");
  window.__profitHover={data,names,colorFor};
  const summary=profitSummaryCards(names,data,colorFor);
  return `<div class="chart-block profit-analysis"><div class="profit-analysis-head"><div class="chart-title">盈亏趋势</div><span class="profit-line-key"><i></i>净资产变动</span></div>
    ${summary}
    <div class="svg-wrap" style="position:relative"><svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      <line x1="${PL}" y1="${zeroY}" x2="${W-PR}" y2="${zeroY}" class="zero-line"/>
      ${bars}
      <path d="${line}" fill="none" stroke="var(--text)" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
      ${dots}
      <line class="hover-line" x1="0" y1="0" x2="0" y2="${H}" stroke="var(--text)" stroke-width="1" stroke-dasharray="3 3" style="display:none"/>
      ${hover}
    </svg><div class="chart-tip" style="display:none"></div></div>${xAxisLabels(keys)}</div>`;
}
// 月份标签行(HTML, 避免SVG拉伸变形)
function xAxisLabels(keys){
  return `<div class="xaxis">${keys.map(k=>`<span>${k.slice(2)}</span>`).join("")}</div>`;
}

// 月末分布只读当月资产行。负数按来源拆分，不能再把月表的 liab 作为一层叠加。
function distributionMonths(keys,investment){
  return keys.map((key,index)=>{
    const totals=monthTotals(key);
    const positive=new Map(), negative=new Map();
    let estimated=false;
    for(const row of ledger.months[key].balance){
      const holding=row.cls==="stock"||row.cls==="fund";
      if(investment&&!holding) continue;
      const value=rowCNY(row,key);
      if(!value) continue;
      estimated ||= unconfirmedCurrenciesForRate(ledger.months[key].fxRates,row.currency||"CNY");
      const target=value>0?positive:negative;
      let name;
      if(value<0) name=balanceBucket(row,value)==="short"?"股票空头":row.cls==="liability"?"负债":"其他负余额";
      else if(investment) name=row.group||"未分组";
      else name=holding?"投资":row.cls==="liability"?"其他资产":ASSET_CLASSES[row.cls].name;
      target.set(name,(target.get(name)||0)+value);
    }
    // 柱高和占比分母都用正余额；净额单独展示，避免多空抵消隐藏持仓。
    return {key,positive,negative,estimated,total:investment?totals.longInvestments:totals.positiveAssets,
      netTotal:investment?totals.investments:totals.assets,
      net:totals.net,gap:index>0&&previousMonthKey(key)!==keys[index-1]};
  });
}

function distributionSeries(months,investment){
  const classes=[["固定资产","#567989"],["投资","#43836c"],["现金","#d5a34f"],["其他资产","#9286ad"]];
  const debts=[["负债","#c9735e"],["股票空头","#904353"],["其他负余额","#a47856"]];
  const series=(name,color,negative=false)=>({name,color,negative,
    values:months.map(m=>(negative?m.negative:m.positive).get(name)||0)});
  const visible=s=>s.values.some(Boolean);
  let positive;
  if(!investment){
    positive=classes.map(([name,color])=>series(name,color)).filter(visible);
  }else{
    const totals=new Map();
    for(const m of months) for(const [name,value] of m.positive) totals.set(name,(totals.get(name)||0)+value);
    const ranked=[...totals.keys()].sort((a,b)=>totals.get(b)-totals.get(a));
    const colors=["#43836c","#567989","#d5a34f","#8871a5","#ba8053","#639da0","#839553"];
    const kept=ranked.length>colors.length?ranked.slice(0,colors.length-1):ranked;
    // 按全账本首次出现顺序分配色号，避免区间内市值排名变化导致颜色互换。
    const order=new Set();
    for(const key of monthKeys()) for(const row of ledger.months[key].balance){
      if(row.cls==="stock"||row.cls==="fund") order.add(row.group||"未分组");
    }
    const assigned=new Map();
    let index=0;
    for(const name of order){
      let slot=index++%colors.length;
      if(!kept.includes(name)) continue;
      while(assigned.has(colors[slot])) slot=(slot+1)%colors.length;
      assigned.set(colors[slot],name);
    }
    positive=[...assigned].map(([color,name])=>series(name,color));
    if(kept.length<ranked.length){
      const rest=ranked.slice(kept.length);
      positive.push({name:"其他（合并）",color:"#aaa393",rest,
        values:months.map(m=>rest.reduce((sum,name)=>sum+(m.positive.get(name)||0),0))});
    }
  }
  return [...positive,...debts.map(([name,color])=>series(name,color,true)).filter(visible)];
}

function distributionScale(months,share){
  if(share){
    // 正负两侧使用同一个分母和线性刻度，负净值时允许负侧超过 100%。
    let depth=0;
    for(const m of months){
      if(!m.total) continue;
      const debt=[...m.negative.values()].reduce((sum,v)=>sum-v,0);
      depth=Math.max(depth,debt/m.total*100);
    }
    const step=depth<=100?25:depth<=300?50:Math.ceil(depth/400)*100;
    const ticks=step===25?[0,25,50,75,100]:step===50?[0,50,100]:[0,100];
    for(let i=1;i<=Math.ceil(depth/step);i++) ticks.unshift(-i*step);
    return {ticks,low:ticks[0],high:100};
  }
  const top=Math.max(...months.map(m=>m.total));
  const bottom=Math.min(...months.map(m=>[...m.negative.values()].reduce((a,b)=>a+b,0)));
  if(top-bottom<1000) return {ticks:[0],low:bottom,high:top===bottom?1:top};
  const step=(top-bottom)/5;
  const unit=10**Math.floor(Math.log10(step));
  // 刻度间隔取整千，避免不同网格线显示相同的 K 值。
  const tick=Math.ceil([1,2,2.5,5,10].find(n=>n*unit>=step)*unit/1000)*1000;
  const ticks=[];
  for(let i=Math.floor(bottom/tick);i<=Math.ceil(top/tick);i++) ticks.push(i*tick);
  return {ticks,low:ticks[0],high:ticks.at(-1)};
}

function distributionPlot(months,series,share,netLine,width){
  const height=210, pad=8, slot=width/months.length, bar=Math.min(60,slot*.62);
  const {ticks,low,high}=distributionScale(months,share);
  const y=value=>pad+(high-value)/(high-low)*(height-2*pad);
  const axis=ticks.map(t=>`<span style="top:${y(t)}px">${share?t+"%":fmtTrend(t)}</span>`).join("");
  let grid=ticks.map(t=>`<line x2="${width}" y1="${y(t)}" y2="${y(t)}" class="${t?"grid":"zero-line"}"/>`).join("");
  let bars="",line="",dots="",targets="";
  const stride=Math.ceil(38/slot);
  months.forEach((m,i)=>{
    const left=i*slot, x=left+slot/2;
    if(m.gap) grid+=`<line x1="${left}" x2="${left}" y2="${height}" stroke="var(--muted)" stroke-dasharray="3 4"/>`;
    let pos=0,neg=0;
    for(const s of series){
      const value=s.values[i];
      if(!value||(share&&!m.total)) continue;
      const v=share?value/m.total*100:value;
      const start=v>0?pos:neg;
      if(v>0) pos+=v; else neg+=v;
      bars+=`<rect x="${x-bar/2}" width="${bar}" y="${y(Math.max(start,start+v))}" height="${Math.abs(y(start)-y(start+v))}" fill="${s.color}"/>`;
    }
    if(netLine){
      const cy=y(m.net);
      line+=(i&&!m.gap?"L":"M")+x+","+cy;
      dots+=`<circle cx="${x}" cy="${cy}" r="3" stroke="var(--text)" stroke-width="1.7" fill="var(--panel)"/>`;
    }
    if(share&&!m.total) bars+=`<text x="${x}" y="${height/2}">—</text>`;
    if((months.length-1-i)%stride===0){
      const tx=Math.max(19,Math.min(width-19,x));
      bars+=`<text x="${tx}" y="${height+14}">${escapeHTML(m.key.slice(2))}</text>`;
    }
    targets+=`<rect class="distribution-hit" data-i="${i}" x="${left}" width="${slot}" height="${height+20}"/>`;
  });
  const net=netLine?`<path d="${line}" fill="none" stroke="var(--text)" stroke-width="2"/>${dots}`:"";
  return {axis,svg:`<svg width="${width}" height="${height+20}" aria-hidden="true">${grid}${bars}${net}${targets}</svg>`};
}

function distributionBreakdown(m,series,index,investment,netLine){
  const row=(label,value,showShare,cls="")=>{
    const pct=showShare&&m.total?(value/m.total*100).toFixed(1)+"%":"—";
    return `<div class="dist-row ${cls}"><span>${label}</span><b>${amount(value,fmtTrend)}</b><span>${pct}</span></div>`;
  };
  function item(s){
    const label=`<i class="profit-swatch" style="background:${s.color}"></i>${escapeHTML(s.name)}`;
    const main=row(label,s.values[index],true);
    if(!s.rest) return main;
    const rest=s.rest.map(name=>row(escapeHTML(name),m.positive.get(name)||0,true,"dist-child")).join("");
    return `<details><summary>${main}</summary>${rest}</details>`;
  }
  const positive=series.filter(s=>!s.negative).map(item).join("");
  const negative=series.filter(s=>s.negative).map(item).join("");
  const total=row(investment?"投资多头合计":"正资产合计",m.total,true,"dist-total");
  const netTotal=m.negative.has("股票空头")?row(investment?"投资净市值":"总资产（含空头）",m.netTotal,false,"dist-total"):"";
  const net=netLine?row('<i class="dist-line"></i>月末净资产',m.net,false,"dist-total"):"";
  return `<div class="dist-row dist-heading"><span>${m.estimated?"汇率暂估":"分组"}</span><span>金额（千元）</span><span>占比</span></div>${positive}${total}${negative}${netTotal}${net}`;
}

let distributionObserver;
function renderDistribution(keys){
  const investment=trendState.scope==="investment", share=trendState.mode==="share";
  const netLine=!investment&&!share;
  const months=distributionMonths(keys,investment), series=distributionSeries(months,investment);
  const chart=$("distributionChart");
  if(!series.length){
    chart.innerHTML=`<p class="dist-empty">该区间暂无${investment?"投资持仓":"资产或负债余额"}。</p>`;
    return;
  }
  const gaps=months.some(m=>m.gap)?" · 虚线表示缺月":"";
  const base=investment?"投资多头合计":"正资产合计";
  const caption=share?`以${base}为 100%${series.some(s=>s.negative)?"，负值向下显示":""}`:"月末金额（K = 千元）";
  chart.innerHTML=`<div class="distribution-layout">
    <div class="dist-figure">
      <div class="dist-caption">${caption}${gaps}</div>
      <div class="dist-plot"><div class="dist-axis num"></div><div class="dist-scroll" tabindex="0" role="region" aria-label="月末资产分布，使用左右方向键切换月份"></div></div>
    </div>
    <div class="dist-info num">
      <div class="dist-month"><button aria-label="上一个有记录的月份">‹</button><strong></strong><button aria-label="下一个有记录的月份">›</button></div>
      <div class="dist-values"></div>
    </div>
  </div>`;
  const plot=chart.querySelector(".dist-scroll"), values=chart.querySelector(".dist-values");
  const [prev,next]=chart.querySelectorAll(".dist-month button");
  let selected=keys.indexOf(chart.dataset.month);
  if(selected<0) selected=keys.length-1;

  function select(index,reveal=false){
    if(index<0||index>=keys.length) return;
    plot.querySelector(".selected")?.classList.remove("selected");
    selected=index;
    const hit=plot.querySelector(`[data-i="${index}"]`);
    hit.classList.add("selected");
    if(reveal){
      const x=Number(hit.getAttribute("x")), w=Number(hit.getAttribute("width"));
      if(x<plot.scrollLeft) plot.scrollLeft=x;
      else if(x+w>plot.scrollLeft+plot.clientWidth) plot.scrollLeft=x+w-plot.clientWidth;
    }
    chart.querySelector(".dist-month strong").textContent=keys[index];
    prev.disabled=index===0;
    next.disabled=index===keys.length-1;
    const expanded=values.querySelector("details[open]");
    values.innerHTML=distributionBreakdown(months[index],series,index,investment,netLine);
    if(share&&!months[index].total) values.insertAdjacentHTML("beforeend",`<div class="hint">${base}为零，无法计算占比。</div>`);
    if(expanded) values.querySelector("details").open=true;
  }
  function move(index,reveal){
    if(index===selected||index<0||index>=keys.length) return;
    chart.dataset.month=keys[index];
    select(index,reveal);
  }
  prev.onclick=()=>move(selected-1,true);
  next.onclick=()=>move(selected+1,true);
  plot.onkeydown=e=>{
    if(e.key!=="ArrowLeft"&&e.key!=="ArrowRight") return;
    e.preventDefault();
    move(selected+(e.key==="ArrowLeft"?-1:1),true);
  };
  plot.onpointerover=e=>{
    if(e.pointerType==="mouse"&&e.target.dataset.i!=null) move(Number(e.target.dataset.i),false);
  };
  plot.onclick=e=>{
    if(e.target.dataset.i!=null) move(Number(e.target.dataset.i),false);
  };

  let lastWidth=0;
  function draw(){
    if(!plot.clientWidth||lastWidth===plot.clientWidth) return;
    lastWidth=plot.clientWidth;
    // 最近十二个月尽量同屏展示。长区间滚动时为点按和边缘标签留足整列空间。
    const columns=Math.max(1,Math.floor(lastWidth/32));
    const width=keys.length<=12||keys.length*20<=lastWidth?lastWidth:lastWidth*keys.length/columns;
    const {axis,svg}=distributionPlot(months,series,share,netLine,width);
    chart.querySelector(".dist-axis").innerHTML=axis;
    plot.innerHTML=svg;
    select(selected,true);
  }
  draw();
  distributionObserver=new ResizeObserver(draw);
  distributionObserver.observe(plot);
}

// 两种自定义方式各自保留输入，只有当前方式参与筛选。
function selectTrendMode(mode){
  trendState.customMode=mode;
  $(mode==="recent"?"trendRecent":"trendRange").checked=true;
  renderTrend();
}
$("trendWindow").addEventListener("change",e=>{
  if(e.target.value==="custom"&&!trendState.from&&!trendState.to){
    const current=trendMonthKeys(), keys=current.length?current:monthKeys();
    $("trendFrom").value=trendState.from=keys[0]||"";
    $("trendTo").value=trendState.to=keys.at(-1)||"";
  }
  trendState.win=e.target.value;
  $("trendCustom").hidden=trendState.win!=="custom";
  renderTrend();
});
for(const id of ["trendRange","trendRecent"]){
  $(id).addEventListener("change",e=>selectTrendMode(e.target.value));
}
for(const id of ["trendFrom","trendTo","trendCount"]){
  const mode=id==="trendCount"?"recent":"range";
  $(id).addEventListener("click",()=>{
    if(trendState.customMode!==mode) selectTrendMode(mode);
  });
  $(id).addEventListener(mode==="recent"?"input":"change",()=>{
    if(mode==="recent") trendState.count=Number($("trendCount").value);
    else{
      trendState.from=$("trendFrom").value;
      trendState.to=$("trendTo").value;
    }
    selectTrendMode(mode);
  });
}
