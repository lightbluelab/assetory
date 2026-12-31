// ---------- 流水 → 资产负债 联动引擎 ----------
function flowAmount(f){ return Number(f.amount||0); }  // 保存时已算好(股票=数量×价格; 其它=直填)
// 还款 amount 为总付款，分别保留录入的本金和利息，旧流水全部视为本金。
function repaymentInterest(f){ return f.interestAmount??0; }
function repaymentPrincipal(f){ return f.principalAmount??flowAmount(f); }
function holdingFlowAmount(f){ return Number(f.holdingAmount!=null?f.holdingAmount:f.amount||0); }
function incomeUsesQuantity(f,target){
  return target?.cls==="stock"&&f.incomeAssetMode==="quantity";
}
function applyFlowToBalance(balance,f,sign){
  const byId=id=>balance.find(row=>row.id===id);
  const requireRow=id=>{ const row=byId(id); if(!row) throw new Error("流水引用的资产不存在，请先修复或删除该流水"); return row; };
  const addVal=(id,d)=>{ const row=requireRow(id); row.value=(Number(row.value)||0)+d; if(Number(row.value)!==0) delete row.inactive; };
  const addQty=(id,d)=>{ const row=requireRow(id); row.qty=(Number(row.qty)||0)+d; if(Number(row.qty)!==0) delete row.inactive; };
  const addHolding=(id,qty,amount,direction)=>{ const row=byId(id); if(!row) throw new Error("流水引用的资产不存在"); if(row.cls==="stock") addQty(id,qty*direction); else addVal(id,amount*direction); };
  const addCost=(id,d)=>{ const row=requireRow(id); row.costBasisCNY=Math.max(0,Number(row.costBasisCNY||0)+d); };
  const amt=flowAmount(f), toAmt=Number(f.toAmount!=null?f.toAmount:f.amount||0), holdAmt=holdingFlowAmount(f), q=Number(f.qty||0);
  switch(f.kind){
    case "income": {
      const target=requireRow(f.toAssetId);
      const quantityMode=incomeUsesQuantity(f,target);
      if(quantityMode) addQty(f.toAssetId,q*sign); else addVal(f.toAssetId,+amt*sign);
      if(f.nonCashIncome===true) addCost(f.toAssetId,Number(f.costAddedCNY||0)*sign);
      break;
    }
    case "assetIncome": addVal(f.toAssetId,+amt*sign); break;
    case "expense": addVal(f.fromAssetId,-amt*sign); break;
    case "transfer": addVal(f.fromAssetId,-amt*sign); addVal(f.toAssetId,+toAmt*sign); break;
    case "buy": addVal(f.fromAssetId,-amt*sign); addHolding(f.toAssetId,q,holdAmt,+sign); addCost(f.toAssetId,(Number(f.costAddedCNY||0)-Number(f.costReductionCNY||0))*sign); break;
    case "sell": addVal(f.toAssetId,+amt*sign); addHolding(f.fromAssetId,q,holdAmt,-sign); addCost(f.fromAssetId,(Number(f.costAddedCNY||0)-Number(f.costReductionCNY||0))*sign); break;
    case "repay": addVal(f.fromAssetId,-amt*sign); addVal(f.toAssetId,-repaymentPrincipal(f)*sign); break;
    case "valuation": addVal(f.toAssetId,+amt*sign); break;
  }
}
// ---------- 按日期重放同月和后续月份 ----------
// 旧期初快照没有成本字段。已有成本变动明细可以从期末成本还原；
// 缺少成交成本明细的旧账本使用期初市值作为估算，首次重放后保存期初成本。
function openingCost(open,row,before){
  if(open.costBasisCNY!=null) return open.costBasisCNY;
  const trades=before.flows.filter(f=>f.kind==="buy"&&f.toAssetId===row.id||f.kind==="sell"&&f.fromAssetId===row.id||f.kind==="income"&&f.toAssetId===row.id&&f.nonCashIncome);
  if(trades.every(f=>f.costAddedCNY!=null||f.costReductionCNY!=null||f.realizedPnlCNY!=null)){
    const delta=trades.reduce((sum,f)=>sum+Number(f.costAddedCNY||0)-Number(f.costReductionCNY||0),0);
    return Math.max(0,Number(row.costBasisCNY||0)-delta);
  }
  return Math.abs(rowNative(open)*Number(before.fxRates[row.currency]||1));
}
// Retain unrecorded historical differences as relative adjustments, without
// inventing a historical inventory date or an absolute target.
function legacyBalanceDifferences(before){
  if(!before.balance.length) return new Map();
  const opening=new Map(before.opening.map(row=>[row.id,row]));
  const expected=before.balance.map(row=>{
    const start=opening.get(row.id);
    return {...row,qty:start?.qty??0,value:start?.value??0};
  });
  for(const flow of before.flows) applyFlowToBalance(expected,flow,1);
  return new Map(expected.map((row,index)=>{
    const field=row.cls==="stock"?"qty":"value";
    return [row.id,Number(before.balance[index][field]||0)-Number(row[field]||0)];
  }));
}
function replayMonth(monthKey,before=structuredClone(ledger.months[monthKey]),month=ledger.months[monthKey],preserveLegacy=true){
  const oldRows=new Map(before.balance.map(row=>[row.id,row]));
  const residuals=preserveLegacy?legacyBalanceDifferences(before):new Map();
  const rows=new Map(month.balance.map(row=>[row.id,row]));
  const parent=ledger.months[month.copiedFrom];
  month.balance=month.opening.map(open=>{
    const row=rows.get(open.id);
    if(!row) throw new Error(`期初资产「${open.name}」不存在`);
    const result={...row,...open};
    // 期末价格是独立估值，不参与数量和成本的重放。
    if(row.cls==="stock") result.price=row.price;
    if(!["cash","liability"].includes(row.cls)){
      if(open.costBasisCNY==null&&parent?.revision===month.sourceRevision){
        const inherited=parent.balance.find(asset=>asset.id===open.id);
        if(inherited&&inherited.qty===open.qty&&inherited.value===open.value&&inherited.price===open.price)
          open.costBasisCNY=inherited.costBasisCNY;
      }
      if(open.costBasisFxPending&&!unconfirmedCurrenciesForRate(month.fxRates,row.currency)){
        open.costBasisCNY=Math.abs(rowNative(open)*month.fxRates[row.currency]);
        delete open.costBasisFxPending;
      }
      open.costBasisCNY=openingCost(open,oldRows.get(row.id)||row,before);
      result.costBasisCNY=open.costBasisCNY;
      if(open.costBasisFxPending) result.costBasisFxPending=true; else delete result.costBasisFxPending;
    }
    delete result.openedThisMonth;
    if(isClosed(result)&&row.inactive) result.inactive=true; else delete result.inactive;
    return result;
  });
  const openingIds=new Set(month.opening.map(row=>row.id));
  for(const row of rows.values()){
    if(openingIds.has(row.id)) continue;
    if(!row.openedThisMonth) throw new Error(`资产「${row.name}」缺少期初记录`);
    const base={...row,costBasisCNY:0};
    if(row.cls==="stock") base.qty=0; else base.value=0;
    month.balance.push(base);
  }
  // 稳定排序：同日按流水原有保存顺序，编辑保留原位置，补录排在同日末尾。
  for(const flow of month.flows.slice().sort((a,b)=>a.date.localeCompare(b.date))){
    try{
      const type=FLOW_TYPES[flow.kind];
      for(const side of ["from","to"]){
        if(type[side]==="free") continue;
        const row=assetByFlow(month,flow,side);
        if(!row||!endpointMatches(type[side],row)) throw new Error("流水引用的资产不存在或类别已变化");
      }
      if(flow.kind==="valuation"&&flow.targetValue!=null){
        const row=assetByFlow(month,flow,"to");
        // 旧账本可能只有期末差额。把它作为第一笔盘点的推算基准，
        // 在盘点差额之外保留，才能在撤销最后一笔盘点时恢复原余额。
        const residual=residuals.get(row.id)||0;
        if(Math.abs(residual)>=1e-8) row.value+=residual;
        residuals.delete(row.id);
        flow.amount=flow.targetValue-Number(row.value||0);
      }
      // 兼容旧账本的负金额卖出回补，仍使用原始流水方向写入余额。
      const trade=(flow.kind==="sell"||flow.kind==="buy")&&flow.qty<0
        ? {...flow,kind:flow.kind==="sell"?"buy":"sell",fromAssetId:flow.toAssetId,toAssetId:flow.fromAssetId,
          qty:-flow.qty,amount:-flow.amount,holdingAmount:flow.holdingAmount==null?undefined:-flow.holdingAmount}
        : flow;
      validateFlowCapacity(month,trade);
      refreshFlowCostMetadata(month,trade,monthKey);
      if(trade!==flow){
        for(const key of ["costAddedCNY","costReductionCNY","realizedPnlCNY"]){
          if(trade[key]!=null) flow[key]=trade[key]; else delete flow[key];
        }
      }
      applyFlowToBalance(month.balance,flow,1);
    }catch(error){ throw new Error(`${monthKey} ${flow.date} ${FLOW_TYPES[flow.kind].name}：${error.message}`); }
  }
  for(const row of month.balance){
    const delta=residuals.get(row.id)||0;
    if(Math.abs(delta)<1e-8) continue;
    const field=row.cls==="stock"?"qty":"value";
    row[field]=Number(row[field]||0)+delta;
  }
  removeUnreferencedOpenedAssets(month);
}
// 继承来源月期末，保留本月新增资产和本月独立报价；再使用统一流水重放。
function rebuildChildFromParent(parentKey,childKey,before=structuredClone(ledger.months[childKey]),oldParent=ledger.months[parentKey]){
  const parent=ledger.months[parentKey], child=ledger.months[childKey];
  const parentIds=new Set(parent.balance.map(row=>row.id));
  const oldParentIds=new Set(oldParent?.balance.map(row=>row.id)||[]);
  const oldRows=new Map(child.balance.map(row=>[row.id,row]));
  const ownOpening=child.opening.filter(row=>!parentIds.has(row.id)&&!oldParentIds.has(row.id));
  const ownIds=new Set(ownOpening.map(row=>row.id));
  const ownRows=child.balance.filter(row=>ownIds.has(row.id)||row.openedThisMonth&&!parentIds.has(row.id)&&!oldParentIds.has(row.id));
  const inherited=parent.balance.map(row=>{
    const result={...row};
    delete result.openedThisMonth;
    delete result.priceChecks;
    delete result.costBasisFxPending;
    if(isClosed(result)) result.inactive=true; else delete result.inactive;
    return result;
  });
  child.opening=inherited.map(balanceSnapshotRow).concat(ownOpening);
  child.balance=inherited.map(row=>{
    const own=oldRows.get(row.id);
    if(!own){
      for(const key of ["priceStatus","priceAt","priceCheckedOn","manualPriceAt"]) delete row[key];
      if(row.auto) row.priceStatus="pending";
      return row;
    }
    const result={...row};
    for(const key of ["price","priceChecks","group","auto","market","symbol","priceStatus","priceAt","priceCheckedOn","manualPriceAt"]){
      if(hasOwn(own,key)) result[key]=own[key]; else delete result[key];
    }
    return result;
  }).concat(ownRows);
  replayMonth(childKey,before);
  child.sourceRevision=parent.revision;
}
// 所有内容事务在一次写入前沿 copiedFrom 链处理，来源版本只用于识别旧账本遗留的待更新月份。
function updateChangedMonths(snapshot,label){
  for(const key of monthKeys()){
    const month=ledger.months[key], before=snapshot.months[key];
    const parent=ledger.months[month.copiedFrom];
    const stale=parent&&parent.revision>month.sourceRevision;
    const locallyChanged=before&&JSON.stringify(month)!==JSON.stringify(before);
    const oldParent=snapshot.months[before?.copiedFrom||month.copiedFrom];
    const parentChanged=stale&&(!oldParent||before?.copiedFrom!==month.copiedFrom||oldParent.revision>before?.sourceRevision||
      JSON.stringify(parent.balance.map(balanceSnapshotRow))!==JSON.stringify(oldParent.balance.map(balanceSnapshotRow)));
    if(parentChanged){
      rebuildChildFromParent(month.copiedFrom,key,before||structuredClone(month),oldParent);
    }else if(locallyChanged&&(JSON.stringify(month.flows)!==JSON.stringify(before.flows)||
      JSON.stringify(month.opening)!==JSON.stringify(before.opening)||usedCurrencies(key).some(currency=>month.fxRates[currency]!==before.fxRates[currency]||
        unconfirmedCurrenciesForRate(before.fxRates,currency)&&!unconfirmedCurrenciesForRate(month.fxRates,currency)))){
      replayMonth(key,before);
    }
    if(stale) month.sourceRevision=parent.revision;
    if(parentChanged||locallyChanged) markMonthChanged(key,label,describeMonthChanges(before,month,label));
  }
}

// 持仓状态标识: 建仓(本月新开)/清仓(归零)/绿黄红灯(价格更新新鲜度)
function positionBadge(r){
  if(r.cls!=="stock"&&r.cls!=="fixed"&&r.cls!=="fund") return "";
  const closed = r.cls==="stock" ? Number(r.qty||0)===0 : Number(r.value||0)===0;
  if(closed) return `<span class="badge closed" title="持仓已归零">清仓</span>`;
  if(r.cls==="stock"&&Number(r.qty||0)<0) return `<span class="badge short" title="负数量持仓">做空</span>`;
  if(r.openedThisMonth) return `<span class="badge opened" title="本月交易建仓">建仓</span>`;
  return "";
}
function isClosed(r){
  if(r.cls==="stock") return Number(r.qty||0)===0;
  if(r.cls==="fixed"||r.cls==="fund") return Number(r.value||0)===0;
  if(r.cls==="cash"||r.cls==="liability") return Number(r.value||0)===0;
  return false;
}
function findFlow(id){ const m=ledger.months[activeMonth]; const i=m.flows.findIndex(x=>x.id===id); return {m,i,f:m.flows[i]}; }

// ---------- 对账: 期末 = 期初 + 流水 + 价格更新, 找出不符合预期的变更 ----------
function reconcile(mKey){
  const m=ledger.months[mKey];
  if(!m.opening) return null;
  const openMap={}; m.opening.forEach(o=>openMap[o.id]=o);
  const dQty={}, dVal={};
  const bal=m.balance;
  const rowById=id=>bal.find(row=>row.id===id);
  const isFixed=id=>["fixed","fund"].includes(rowById(id)?.cls);
  (m.flows||[]).forEach(f=>{
    const a=Number(f.amount||0), t=Number(f.toAmount!=null?f.toAmount:f.amount||0), h=holdingFlowAmount(f), q=Number(f.qty||0);
    switch(f.kind){
      case "income":{ const id=f.toAssetId; if(id){ const quantityMode=incomeUsesQuantity(f,rowById(id)); if(quantityMode) dQty[id]=(dQty[id]||0)+q; else dVal[id]=(dVal[id]||0)+a; } break; }
      case "assetIncome":{ const id=f.toAssetId; if(id) dVal[id]=(dVal[id]||0)+a; break; }
      case "expense": { const id=f.fromAssetId; if(id) dVal[id]=(dVal[id]||0)-a; break; }
      case "transfer":{ const i1=f.fromAssetId,i2=f.toAssetId; if(i1)dVal[i1]=(dVal[i1]||0)-a; if(i2)dVal[i2]=(dVal[i2]||0)+t; break; }
      case "buy":  { const c=f.fromAssetId; if(c)dVal[c]=(dVal[c]||0)-a;
                     const hold=f.toAssetId; if(hold){ if(isFixed(hold)) dVal[hold]=(dVal[hold]||0)+h; else dQty[hold]=(dQty[hold]||0)+q; } break; }
      case "sell": { const c=f.toAssetId; if(c)dVal[c]=(dVal[c]||0)+a;
                     const hold=f.fromAssetId; if(hold){ if(isFixed(hold)) dVal[hold]=(dVal[hold]||0)-h; else dQty[hold]=(dQty[hold]||0)-q; } break; }
      case "repay":{ const c=f.fromAssetId,l=f.toAssetId; if(c)dVal[c]=(dVal[c]||0)-a; if(l)dVal[l]=(dVal[l]||0)-repaymentPrincipal(f); break; }
      case "valuation":{ const id=f.toAssetId; if(id) dVal[id]=(dVal[id]||0)+a; break; }
    }
  });
  const EPS=0.01, issues=[];
  bal.forEach(r=>{
    const o=openMap[r.id];
    if(!o){ if(r.openedThisMonth) return; issues.push({msg:`新增资产「${r.name}」（期初不存在，且非交易建仓）`}); return; }
    if(r.cls==="stock"){
      const exp=Number(o.qty||0)+(dQty[r.id]||0);
      if(Math.abs(Number(r.qty||0)-exp)>EPS) issues.push({id:r.id,field:"qty",msg:`「${r.name}」数量 期望 ${fmt(exp)}，实际 ${fmt(r.qty)}（差 ${fmt(r.qty-exp)}）`});
    }else{
      if(r.cls==="fund") return;   // 基金价值靠手动更新, 不计入异常提示
      const exp=Number(o.value||0)+(dVal[r.id]||0);
      if(Math.abs(Number(r.value||0)-exp)>EPS){
        const tag=r.cls==="fixed"?"（固定资产手动更新）":"";
        issues.push({id:r.id,field:"value",msg:`「${r.name}」金额 期望 ${fmt(exp)}，实际 ${fmt(r.value)}（差 ${fmt(r.value-exp)}）${tag}`});
      }
    }
  });
  m.opening.forEach(o=>{ if(!bal.some(r=>r.id===o.id)) issues.push({msg:`资产「${o.name}」已被删除`}); });
  return { from:m.copiedFrom, issues };
}

async function deleteFlow(id){
  if(!confirm("删除该流水?其对资产负债表的影响将被回滚。")) return;
  await transact("删除流水",()=>{
    const {m,i,f}=findFlow(id); if(i<0) throw new Error("流水不存在");
    m.flows.splice(i,1);
  });
}

// ---------- 流水录入/编辑对话框 ----------
function assetIncomeRows(){
  const month=ledger.months[activeMonth];
  const {rowPnl}=assetProfitAttribution(activeMonth,previousAvailableMonthKey(activeMonth));
  return balanceLayout(month,rowPnl).sortedGroups.flatMap(group=>group.items.map(item=>item.r));
}
function assetOptions(side,selId,incomeRows=null){
  const rows=incomeRows??ledger.months[activeMonth].balance;
  const opts=rows.filter(r=>endpointMatches(side,r)&&(!incomeRows||(!r.inactive&&(side==="cash"||!isClosed(r)))));
  // 编辑旧收益时保留原引用，避免把已清仓项目的收益转给其他资产。
  if(incomeRows&&selId&&!opts.some(r=>r.id===selId)){
    const original=assetById(selId);
    if(original&&endpointMatches(side,original)) opts.push(original);
  }
  return opts.map(r=>`<option value="${escapeAttr(r.id)}" ${r.id===selId?"selected":""}>${escapeHTML(assetLabel(r.id))} (${escapeHTML(r.currency||"CNY")})</option>`).join("");
}
let flowDialogLedger=null;
function openFlowDialog(id,tradeKind=null){
  const editing = id!=null;
  refreshAssetSuggestions();
  const f = editing ? findFlow(id).f : {kind:tradeKind||"expense",date:manualValuationDate(activeMonth)};
  const dlg=$("flowDialog");
  $("flowDlgTitle").textContent = editing?"编辑流水":"添加流水";
  $("fdKind").value=f.kind||"expense";
  $("fdDate").value=f.date;
  $("fdAmount").value=f.holdingAmount??f.amount??"";
  $("fdPrincipal").value=f.kind==="repay"?repaymentPrincipal(f):"";
  $("fdInterest").value=f.kind==="repay"?(f.interestAmount??""):"";
  $("fdQty").value=f.qty!=null?f.qty:"";
  $("fdPrice").value=f.price!=null?f.price:"";
  $("fdNote").value=f.note||"";
  $("fdSubcat").value=f.subcat||"";
  if($("fdLiquidate")) $("fdLiquidate").checked=false;
  dlg.dataset.edit = editing?id:"";
  flowDialogLedger=ledger;
  dlg.dataset.month=activeMonth;
  const initial={Cls:"stock",Currency:"CNY",Market:"cn"};
  for(const field of ["Cls","Name","Group","Account","Currency","Symbol","Market"]){
    $("ni"+field).value=tradeKind?$("ad"+field).value:(initial[field]||"");
  }
  $("niAuto").checked=!!tradeKind&&$("adAuto").checked;
  if(tradeKind){
    f[tradeKind==="buy"?"toAssetId":"fromAssetId"]="__new__";
    $("fdQty").value=$("adQty").value;
    $("fdPrice").value=$("adPrice").value;
    $("fdAmount").value=$("adValue").value;
    $("flowDlgTitle").textContent=tradeKind==="buy"?"买入建仓":"卖出开空";
  }
  buildFlowFields(f);
  dlg.hidden=false;
  dlg.querySelector(".modal-box").scrollTop=0;
}
// 收集已用过的二级分类(按类型)供 datalist 提示
function refreshSubcatList(){
  const kind=$("fdKind").value;
  const set=new Set();
  Object.values(ledger.months).forEach(m=>(m.flows||[]).forEach(f=>{ if(f.kind===kind&&f.subcat) set.add(f.subcat); }));
  $("subcatList").innerHTML=[...set].map(s=>`<option value="${escapeAttr(s)}">`).join("");
}
// 依据类型渲染 流出方/流入方 控件
function buildFlowFields(f){
  const ft=FLOW_TYPES[$("fdKind").value];
  $("fdFromLabel").textContent=ft.fromLabel||"流出方";
  $("fdToLabel").textContent=ft.toLabel||"流入方";
  $("fdAmountLabel").textContent=ft.assetIncome?"资产收益金额":"金额";
  const incomeRows=ft.assetIncome?assetIncomeRows():null;
  const mkSide=(side, wrapId, selId, curVal, curText)=>{
    const wrap=$(wrapId);
    if(side==="free"){
      wrap.innerHTML=`<input id="${selId}" placeholder="自定义填写(可空)" value="${escapeAttr(curText||"")}" />`;
    }else{
      const label = side==="cash"?"现金账户":(side==="holding"?"持有资产":(side==="asset"?"已有资产":"负债"));
      let opts=assetOptions(side,curVal,incomeRows);
      if((side==="holding"&&ft.newHolding)||(side==="asset"&&ft.newAsset)) opts += `<option value="__new__">＋ 新建资产…</option>`;
      if(!opts){ wrap.innerHTML=`<span class="mut">无可选${escapeHTML(label)}，请先在资产负债表添加</span>`; return; }
      wrap.innerHTML=`<select id="${selId}">${opts}</select>`;
      if(curVal) $(selId).value=curVal;
      $(selId).addEventListener("change",()=>{ toggleNewInvest(); refreshExchangeRate(); refreshInventoryHint(); });
    }
  };
  mkSide(ft.from,"fd-from-wrap","fdFrom", f?f.fromAssetId:null, f?f.fromText:"");
  mkSide(ft.to,"fd-to-wrap","fdTo", f?f.toAssetId:null, f?f.toText:"");
  // 金额 vs 数量+价格
  $("fd-amount").style.display = ft.needQtyPrice?"none":"";
  $("fd-qp").style.display = ft.needQtyPrice?"":"none";
  $("fd-subcat").style.display = ft.subcat?"":"none";
  refreshSubcatList();
  toggleNewInvest();
  refreshExchangeRate(f);
  refreshInventoryHint();
}
function refreshInventoryHint(){
  const hint=$("fdInventoryHint"), date=$("fdDate").value;
  const m=ledger.months[activeMonth], ft=FLOW_TYPES[$("fdKind").value];
  const ids=new Set();
  if(ft.from!=="free"&&!ft.assetIncome) ids.add($("fdFrom")?.value);
  if(ft.to!=="free") ids.add($("fdTo")?.value);
  const pos=m.flows.findIndex(f=>f.id===$("flowDialog").dataset.edit);
  const affected=m.flows.filter((f,i)=>f.kind==="valuation"&&f.targetValue!=null&&ids.has(f.toAssetId)&&
    (date<f.date||date===f.date&&pos>=0&&pos<i));
  hint.hidden=!isValidDateKey(date,activeMonth)||!affected.length;
  const labels=[...new Set(affected.map(f=>assetLabel(f.toAssetId)))].join("、");
  hint.textContent=hint.hidden?"":"本笔排在「"+labels+"」的盘点之前，保存后将重算盘点差额，保留确认值。";
}
// 以最后编辑的一端为准。重新打开时优先保留实际到账，避免用显示汇率反算。
function transferFromRate(amount,rate){
  // 仅去掉乘法带来的浮点尾差，用户直接录入的到账金额始终原样保留。
  return Number((amount*rate).toPrecision(15));
}
function syncTransfer(source){
  const box=$("fd-received");
  if(box.hidden) return;
  if(source) box.dataset.source=source;
  const received=box.dataset.source==="received";
  const dependent=$(received?"fdFxRate":"fdReceived");
  try{
    const amount=parseArithmetic($("fdAmount").value);
    const input=received?parseArithmetic($("fdReceived").value):Number($("fdFxRate").value);
    const value=received?input/amount:transferFromRate(amount,input);
    dependent.value=amount>0&&input>0&&value>0&&Number.isFinite(value)?String(value):"";
  }catch{ dependent.value=""; }
}
function refreshExchangeRate(f=null){
  const transfer=$("fdKind").value==="transfer";
  $("fd-received").hidden=true;
  $("fdReceived").value="";
  if(transfer) $("fdAmountLabel").textContent="转出金额";
  const ft=FLOW_TYPES[$("fdKind").value];
  const holdSel=(ft.from==="holding"||ft.from==="asset")?$("fdFrom"):(ft.to==="holding"?$("fdTo"):null);
  const cashSel=ft.from==="cash"?$("fdFrom"):(ft.to==="cash"?$("fdTo"):null);
  const box=$("fd-fx");
  let baseCur, quoteCur;
  if(holdSel&&cashSel){
    const holding=assetById(holdSel.value), cash=assetById(cashSel.value);
    baseCur=holdSel.value==="__new__"?$("niCurrency").value:holding?.currency||"CNY"; quoteCur=cash?.currency||"CNY";
  }else if(ft.from==="cash"&&ft.to==="cash"&&$("fdFrom")&&$("fdTo")){
    const from=assetById($("fdFrom").value), to=assetById($("fdTo").value);
    baseCur=from?.currency||"CNY"; quoteCur=to?.currency||"CNY";
  }else{ box.hidden=true; return; }
  if(ft.assetIncome) $("fdAmountLabel").textContent="资产收益金额（"+baseCur+"）";
  if(baseCur===quoteCur){ box.hidden=true; return; }
  const rates=curFx();
  const usable=c=>rates[c]&&!(c!=="CNY"&&rates[c]===1&&!rates._status?.[c]);
  const rate=usable(baseCur)&&usable(quoteCur)?rates[baseCur]/rates[quoteCur]:null;
  $("fdFxLabel").textContent=`汇率（1 ${baseCur} = ? ${quoteCur}）`;
  $("fdFxRate").value=f?.fxRate??rate??"";
  box.hidden=false;
  if(transfer){
    $("fdAmountLabel").textContent="转出金额（"+baseCur+"）";
    $("fdReceivedLabel").textContent="到账金额（"+quoteCur+"）";
    $("fd-received").hidden=false;
    $("fdReceived").value=f?.toAmount??"";
    syncTransfer(f?.toAmount!=null?"received":"rate");
  }
}
function assetById(id){ return ledger.months[activeMonth]?.balance.find(row=>row.id===id)||null; }
function flowAssetSelector(){
  const ft=FLOW_TYPES[$("fdKind").value];
  if(ft.from==="holding") return $("fdFrom");
  if(ft.to==="holding"||ft.to==="asset"&&ft.newAsset) return $("fdTo");
  return null;
}
// 当交易持有端或收入流入端选择“新建资产”时，展开新建字段。
function toggleNewInvest(){
  const assetSel=flowAssetSelector();
  const show=assetSel&&assetSel.value==="__new__";
  $("fd-newinv").style.display = show ? "" : "none";
  updateNiCls();
}
// 判断买入/卖出当前选中的持有端是否为"按金额"类(固定资产/基金),股票才用数量×价格
function holdingIsFixed(){
  const holdSel=flowAssetSelector();
  if(!holdSel) return false;
  if(holdSel.value==="__new__"){ const c=$("niCls")&&$("niCls").value; return c!=="stock"; }
  const r=assetById(holdSel.value);
  return r&&r.cls!=="stock";
}
function flowUsesQtyPrice(){
  const ft=FLOW_TYPES[$("fdKind").value];
  if(ft.needQtyPrice) return !holdingIsFixed();
  return $("fdKind").value==="income"&&!holdingIsFixed();
}
function refreshQtyPriceMode(){
  const kind=$("fdKind").value;
  // 清仓仅适用于卖出，还清仅适用于还款。
  const canLiq = (kind==="sell"&&$("fdFrom")?.value!=="__new__")||kind==="repay";
  $("fd-liquidate").hidden = !canLiq;
  $("fdLiqLabel").textContent = kind==="repay" ? "还清（结清全部本金）" : "清仓（全部卖出当前持仓）";
  if(!canLiq && $("fdLiquidate")) $("fdLiquidate").checked=false;
  const usesQtyPrice=flowUsesQtyPrice();
  $("fd-qp").style.display=usesQtyPrice?"":"none";
  $("fd-amount").style.display=usesQtyPrice||kind==="repay"?"none":"";
  $("fd-repay").style.display=kind==="repay"?"":"none";
  applyLiquidate();
}
// 清仓/还清: 用当前全部持仓/负债余额填满并锁定输入
function applyLiquidate(){
  const kind=$("fdKind").value, on=(kind==="sell"||kind==="repay")&&$("fdLiquidate").checked;
  for(const field of ["fdQty","fdAmount","fdPrincipal"]) $(field).disabled=false;
  if(!on) return;
  const id=$(kind==="repay"?"fdTo":"fdFrom")?.value;
  if(!id||id==="__new__") return;
  const month=ledger.months[activeMonth], date=$("fdDate").value;
  const editId=$("flowDialog").dataset.edit;
  const editIndex=month.flows.findIndex(flow=>flow.id===editId);
  const prefix=structuredClone(month);
  prefix.flows=prefix.flows.filter((flow,index)=>flow.id!==editId&&(flow.date<date||flow.date===date&&(editIndex<0||index<editIndex)));
  try{ replayMonth(activeMonth,month,prefix,false); }catch(error){ return; }
  const row=prefix.balance.find(asset=>asset.id===id);
  const field=kind==="repay"?"fdPrincipal":row?.cls==="stock"?"fdQty":"fdAmount";
  $(field).value=Math.max(0,Number(row?.cls==="stock"?row.qty:row?.value)||0);
  $(field).disabled=true;
}
// 新建资产: 股票显示数量/自动更新, 固定资产不显示
function updateNiCls(){
  const kind=$("fdKind").value;
  for(const opt of $("niCls").options){
    opt.disabled=kind==="sell"?opt.value!=="stock":kind==="buy"&&opt.value==="cash";
    if(opt.disabled&&opt.selected) $("niCls").value="stock";
  }
  const isStock=$("niCls").value==="stock";
  if($("ni-stock-only")) $("ni-stock-only").style.display = isStock?"":"none";
  if(!isStock && $("ni-auto-fields")) $("ni-auto-fields").style.display="none";
  else if($("niAuto")) $("ni-auto-fields").style.display=$("niAuto").checked?"":"none";
  refreshQtyPriceMode();
}
$("niAuto").addEventListener("change",()=>{ $("ni-auto-fields").style.display=$("niAuto").checked?"":"none"; });
$("fdLiquidate").addEventListener("change",applyLiquidate);
$("fdDate").addEventListener("change",()=>{ applyLiquidate(); refreshInventoryHint(); });
$("fdDate").addEventListener("input",refreshInventoryHint);
$("fdAmount").addEventListener("input",()=>syncTransfer());
$("fdReceived").addEventListener("input",()=>syncTransfer("received"));
$("fdFxRate").addEventListener("input",()=>syncTransfer("rate"));
$("niCls").addEventListener("change",updateNiCls);
$("niCurrency").addEventListener("change",refreshExchangeRate);
$("fdKind").addEventListener("change",()=>{
  if(!$("flowDialog").dataset.edit) $("flowDlgTitle").textContent="添加流水";
  buildFlowFields(null);
});
$("btnFlowCancel").addEventListener("click",()=>{ $("flowDialog").hidden=true; });
function buildFlowDraft(){
  const m=ledger.months[activeMonth], kind=$("fdKind").value, ft=FLOW_TYPES[kind];
  if(!ft) throw new Error("请选择有效流水类型");
  const readSide=(side,selId)=>{
    const el=$(selId);
    if(side==="free") return {text:textValue(el?.value,160)};
    if(!el) throw new Error("缺少可选资产，请先添加对应账户");
    if(el.value==="__new__") return {isNew:true};
    const asset=assetById(el.value);
    if(!asset) throw new Error("所选资产已不存在，请重新选择");
    return {asset};
  };
  const from=readSide(ft.from,"fdFrom"), to=readSide(ft.to,"fdTo");
  const holdIsNew=(ft.to==="holding"&&to.isNew)||(ft.from==="holding"&&from.isNew)||(ft.to==="asset"&&ft.newAsset&&to.isNew);
  let newAsset=null;
  if(holdIsNew){
    const name=textValue($("niName").value,80), cls=$("niCls").value;
    if(!name) throw new Error("请填写新建资产的项目名称");
    if(!["stock","fund","cash","fixed"].includes(cls)) throw new Error("新建资产类型无效");
    if(kind==="buy"&&cls==="cash") throw new Error("买入仅支持股票、基金或固定资产");
    if(kind==="sell"&&cls!=="stock") throw new Error("做空仅支持股票资产");
    newAsset={id:uid("a"),cls,group:textValue($("niGroup").value,80)||"未分组",name,account:textValue($("niAccount").value,80),currency:textValue($("niCurrency").value,12)||"CNY",openedThisMonth:true};
    if(cls==="stock"){
      newAsset.qty=0; newAsset.price=Number($("fdPrice").value);
      if(!Number.isFinite(newAsset.price)||newAsset.price<=0) throw new Error("请填写有效价格");
      newAsset.auto=$("niAuto").checked;
      if(newAsset.auto){
        newAsset.priceStatus="pending"; newAsset.market=$("niMarket").value; newAsset.symbol=textValue($("niSymbol").value,30);
        if(!newAsset.symbol) throw new Error("开启自动更新时必须填写股票代码");
      }
    }else{ newAsset.value=0; if(cls==="fixed") newAsset.account=""; }
    if(ft.to==="holding"||ft.to==="asset") to.asset=newAsset; else from.asset=newAsset;
  }
  const hold=ft.from==="holding"||ft.from==="asset"?from.asset:((ft.to==="holding"||ft.to==="asset"&&ft.newAsset)?to.asset:null);
  const usesQtyPrice=flowUsesQtyPrice();
  const date=$("fdDate").value;
  if(!isValidDateKey(date,activeMonth)) throw new Error("流水日期必须是当前月份内的有效日期");
  if(kind==="transfer"&&from.asset?.id===to.asset?.id) throw new Error("转出与转入账户不能相同");
  if(kind==="repay"&&(from.asset?.currency||"CNY")!==(to.asset?.currency||"CNY")) throw new Error("跨币种还款请先转账换汇，再从同币种现金账户还款");
  const rec={kind,date,note:textValue($("fdNote").value,240)};
  if(ft.subcat) rec.subcat=textValue($("fdSubcat").value,80);
  if(kind==="repay"){
    const readOptional=(id,label)=>$(id).value.trim()?parseArithmetic($(id).value,label):0;
    const principal=readOptional("fdPrincipal","本金");
    const interest=readOptional("fdInterest","利息");
    rec.amount=principal+interest;
    if(principal<0||interest<0||!Number.isFinite(rec.amount)||rec.amount<=0)
      throw new Error("本金和利息不能为负数，至少填写一项大于 0 的金额");
    rec.principalAmount=principal;
    rec.interestAmount=interest;
  }else if(usesQtyPrice){
    rec.qty=Number($("fdQty").value); rec.price=Number($("fdPrice").value); rec.amount=rec.qty*rec.price;
    if(!Number.isFinite(rec.qty)||!Number.isFinite(rec.price)||rec.qty<=0||rec.price<=0) throw new Error("数量和价格必须大于 0");
  }else{
    rec.amount=parseArithmetic($("fdAmount").value,"金额");
    if(!Number.isFinite(rec.amount)||rec.amount<=0) throw new Error("金额必须大于 0");
  }
  if(ft.from==="free") rec.fromText=from.text; else setFlowAsset(rec,"from",from.asset);
  if(ft.to==="free") rec.toText=to.text; else setFlowAsset(rec,"to",to.asset);
  if(kind==="income"){
    rec.nonCashIncome=to.asset?.cls!=="cash";
    rec.incomeAssetMode=usesQtyPrice?"quantity":"value";
  }
  const holdCur=hold?.currency||null;
  const cash=ft.from==="cash"?from.asset:(ft.to==="cash"?to.asset:null);
  const cashCur=cash?.currency||null;
  if(holdCur&&cashCur&&holdCur!==cashCur){
    const rate=Number($("fdFxRate").value);
    if(!Number.isFinite(rate)||rate<=0) throw new Error("请填写有效换汇汇率");
    rec.holdingAmount=rec.amount; rec.amount=rec.holdingAmount*rate;
    rec.fxRate=rate; rec.holdingCurrency=holdCur; rec.currency=cashCur;
  }else if(ft.from==="cash"&&ft.to==="cash"&&from.asset.currency!==to.asset.currency){
    const byAmount=$("fd-received").dataset.source==="received";
    rec.toAmount=byAmount?parseArithmetic($("fdReceived").value,"到账金额"):transferFromRate(rec.amount,Number($("fdFxRate").value));
    rec.fxRate=byAmount?rec.toAmount/rec.amount:Number($("fdFxRate").value);
    if(!Number.isFinite(rec.toAmount)||rec.toAmount<=0||!Number.isFinite(rec.fxRate)||rec.fxRate<=0)
      throw new Error("到账金额与换汇汇率必须大于 0");
    rec.toCurrency=to.asset.currency; rec.currency=from.asset.currency;
  }else rec.currency=(from.asset||to.asset)?.currency||"CNY";
  return {rec,newAsset};
}
function refreshFlowCostMetadata(month,rec,monthKey=activeMonth){
  delete rec.costAddedCNY; delete rec.costReductionCNY; delete rec.realizedPnlCNY;
  if(rec.kind==="income"&&rec.nonCashIncome===true){
    const target=assetByFlow(month,rec,"to");
    if(target&&target.cls!=="cash") rec.costAddedCNY=Math.abs(flowCNY(rec,monthKey));
  }else if(rec.kind==="buy"){
    const hold=assetByFlow(month,rec,"to");
    if(!hold) return;
    if(hold.cls!=="stock"){ rec.costAddedCNY=flowCNY(rec,monthKey); return; }
    const position=Number(hold.qty||0), quantity=Number(rec.qty||0), trade=flowCNY(rec,monthKey);
    if(position>=0){ rec.costAddedCNY=trade; return; }
    const reduction=Number(hold.costBasisCNY||0)*quantity/(-position);
    if(reduction) rec.costReductionCNY=reduction;
    rec.realizedPnlCNY=reduction-trade;
  }else if(rec.kind==="sell"){
    const hold=assetByFlow(month,rec,"from");
    if(!hold) return;
    if(hold.cls!=="stock"){
      const held=Math.abs(Number(hold.value||0)), sold=Math.abs(Number(rec.holdingAmount!=null?rec.holdingAmount:rec.amount||0));
      const reduction=Number(hold.costBasisCNY||0)*(held>0?Math.min(1,sold/held):0);
      rec.costReductionCNY=reduction; rec.realizedPnlCNY=flowCNY(rec,monthKey)-reduction;
      return;
    }
    const position=Number(hold.qty||0), quantity=Number(rec.qty||0), trade=flowCNY(rec,monthKey);
    if(position<=0){ rec.costAddedCNY=trade; rec.realizedPnlCNY=0; return; }
    const reduction=Number(hold.costBasisCNY||0)*quantity/position;
    if(reduction) rec.costReductionCNY=reduction;
    rec.realizedPnlCNY=trade-reduction;
  }
}
function validateFlowCapacity(month,rec){
  const EPS=0.000001;
  if(rec.kind==="buy"){
    const holding=assetByFlow(month,rec,"to");
    if(!holding) throw new Error("买入资产不存在");
    const position=Number(holding.qty||0), bought=Number(rec.qty||0);
    if(holding.cls==="stock"&&position<0&&bought>-position+EPS)
      throw new Error(`买入数量会从空头穿过零仓。请先回补 ${fmtQuantity(-position)} 股至 0，再用第二笔买入建立多头`);
  }else if(rec.kind==="sell"){
    const holding=assetByFlow(month,rec,"from");
    if(!holding) throw new Error("卖出资产不存在");
    const available=holding.cls==="stock"?Number(holding.qty||0):Number(holding.value||0);
    const sold=holding.cls==="stock"?Number(rec.qty||0):holdingFlowAmount(rec);
    if(holding.cls==="stock"&&available>0&&sold>available+EPS)
      throw new Error(`卖出数量会从多头穿过零仓。请先卖出 ${fmtQuantity(available)} 股至 0，再用第二笔卖出建立空头`);
    if(holding.cls!=="stock"&&sold>available+EPS) throw new Error(`卖出金额超过当前持仓（可用 ${fmtFull(available)}）`);
  }else if(rec.kind==="repay"){
    const liability=assetByFlow(month,rec,"to");
    if(!liability) throw new Error("还款负债不存在");
    const principal=repaymentPrincipal(rec);
    if(principal>0&&principal>Number(liability.value||0)+EPS) throw new Error(`还款本金超过当前负债余额（可还 ${fmtFull(liability.value)}）`);
  }
}
function removeUnreferencedOpenedAssets(month){
  const refs=new Set(month.flows.flatMap(flow=>[flow.fromAssetId,flow.toAssetId]).filter(Boolean));
  month.balance=month.balance.filter(row=>!row.openedThisMonth||refs.has(row.id));
}

$("btnFlowOk").addEventListener("click",async()=>{
  if(flowDialogLedger!==ledger||$("flowDialog").dataset.month!==activeMonth){ alert("账本或月份已变化，请重新打开流水"); $("flowDialog").hidden=true; return; }
  let draft;
  try{ draft=buildFlowDraft(); }catch(error){ alert(error.message); return; }
  const editId=$("flowDialog").dataset.edit;
  const flowLabel=`${editId?"修改":"新增"}流水：${FLOW_TYPES[draft.rec.kind]?.name||draft.rec.kind}`;
  const ok=await transact(flowLabel,()=>{
    const m=ledger.months[activeMonth], {rec,newAsset}=draft;
    if(editId){
      const pos=m.flows.findIndex(flow=>flow.id===editId);
      if(pos<0) throw new Error("原流水不存在");
      rec.id=editId; m.flows[pos]=rec;
    }else{ rec.id=uid("f"); m.flows.push(rec); }
    if(newAsset) m.balance.push(newAsset);
  });
  if(ok){ $("flowDialog").hidden=true; requestNeededQuotes(activeMonth); }
});

function renderAll(){
  const hasLedger=Boolean(ledger);
  if(hasLedger) document.body.classList.remove("launch-mode");
  document.querySelector(".trend-area").hidden = !hasLedger;
  $("monthTabs").hidden = !hasLedger;
  $("monthPanel").hidden = !hasLedger;
  applyLedgerIdentity(); renderLedgerManager();
  if(hasLedger){ renderMonthTabs(); renderMonthPanel(); renderTrend(); }
  else { $("monthTabs").innerHTML=""; $("monthPanel").innerHTML=""; renderTrend(); }
  renderStorageInfo();
}
