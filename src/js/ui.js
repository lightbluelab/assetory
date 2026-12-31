// ---------- 渲染: 顶部 ----------
function applyLedgerIdentity(){
  $("pageTitle").textContent = ledger ? `${APP_NAME} - ${ledger.name}` : APP_NAME;
  $("brandName").textContent = ledger ? ledger.name : "资产、负债与净值";
}
function renderLedgerManager(){
  renderPasskeyControl();
  const names=Object.keys(registry).sort();
  $("ledgerManagerCurrent").innerHTML = ledger ? `当前账本：<b>${escapeHTML(ledger.name)}</b>` : "当前未打开账本";
  $("btnBackup").disabled=!ledger;
  $("btnManagerRename").disabled=!ledger;
  $("btnManagerPassword").disabled=!ledger;
  $("btnUpgradeEncryption").hidden=encryptionMeta?.schema!==LEGACY_ENCRYPTION;
  $("btnManagerPassword").textContent=encryptionKey?"修改密码":"设置密码";
  $("ledgerManagerList").innerHTML = names.length
    ? names.map(n=>`<div class="ledger-item"><button class="ledger-switch" data-ledger-switch="${escapeAttr(n)}"><span class="ledger-name">${escapeHTML(n)}</span><span class="ledger-state">${ledger&&n===ledger.name?"当前":"切换"}</span></button><button class="mini danger" data-ledger-remove="${escapeAttr(n)}">删除记录</button></div>`).join("")
    : `<div class="empty">尚未打开或创建账本</div>`;
}
function renderStorageInfo(){
  if(!ledger){ $("storageInfo").textContent=""; return; }
  $("storageInfo").textContent=demoMode?"示例账本":fileHandle?"本地文件自动保存":fallbackDirty?"有未备份修改":"导入账本";
}
let assetDialogLedger=null;
const autoMonthSuppressed=new WeakMap();

// ---------- 渲染: 年、月两级导航 ----------
function renderMonthTabs(){
  const nav = $("monthTabs");
  const keys = monthKeys();
  if(activeMonth && !ledger.months[activeMonth]) activeMonth=null;
  if(!activeMonth && keys.length) activeMonth = keys[keys.length-1];
  const latestKey=keys[keys.length-1];
  const activeYear=activeMonth?.slice(0,4);
  // 月份已按时间排序，每年保留最后一个实际月份作为切换年份时的入口。
  const years=new Map(keys.map(k=>[k.slice(0,4),k]));
  const yearOptions=[...years.keys()].map(year=>`<option value="${year}"${year===activeYear?" selected":""}>${year}年</option>`).join("");
  const monthTabs=keys.filter(k=>k.slice(0,4)===activeYear).map(k=>`
    <div class="month-tab ${k===activeMonth?"active":""}" data-m="${k}">
      <button type="button" class="month-select" aria-pressed="${k===activeMonth}" aria-label="${k}">${Number(k.slice(5))}月</button>
      ${k===latestKey?`<button type="button" class="close" data-del="${k}" title="删除此月（将先下载备份）" aria-label="删除 ${k}">✕</button>`:""}
    </div>`).join("");
  nav.innerHTML=`<div class="month-navigation">
    <h2 id="monthHeading">月度明细</h2>
    ${yearOptions?`<select class="year-select" aria-label="选择年份">${yearOptions}</select>
    <div class="month-list" role="group" aria-label="选择月份">${monthTabs}</div>`:""}
    <button type="button" class="add-tab" id="btnAddMonth">＋ 添加月份</button>
  </div>`;

  function selectMonth(key){
    if(activeMonth===key) return;
    balanceEditMode=false; flowEditMode=false;
    activeMonth=key; fxExpanded=false; renderMonthTabs(); renderMonthPanel();
    if(key===localMonthKey()) requestNeededQuotes(key);
  }
  nav.querySelector(".year-select")?.addEventListener("change",e=>selectMonth(years.get(e.target.value)));
  nav.querySelectorAll(".month-tab").forEach(el=>{
    el.addEventListener("click",()=>selectMonth(el.dataset.m));
  });
  nav.querySelectorAll(".close").forEach(el=>{
    el.addEventListener("click",async e=>{
      e.stopPropagation();
      const k=el.dataset.del;
      const account=ledger;
      // 只允许删除最新月
      if(k!==latestKey){
        alert(`只允许删除最新月份（${latestKey}）。\n「${k}」是旧月份，无法删除以防止数据链断裂。`);
        return;
      }
      // 检查是否被后续月份依赖（理论上最新月不会被依赖，但保险起见）
      const hasDep=Object.values(ledger.months).some(m=>m.copiedFrom===k);
      if(hasDep){
        alert(`「${k}」被后续月份引用，无法删除。`);
        return;
      }
      if(!confirm(`删除 ${k} 的全部数据？\n⚠️ 将先自动备份当前 JSON 文件，然后删除。`)) return;
      const backupName=(ledger.name||"ledger").replace(/_ledger_data\.json$/,"")+`_backup_before_del_${k}.json`;
      if(!(await backupCurrentLedger(backupName))) return;
      if(ledger!==account){ alert("账本已变化，请重新选择月份"); return; }
      const previousActive=activeMonth;
      if(activeMonth===k) activeMonth=null;
      const ok=await transact("删除月份",()=>{ delete ledger.months[k]; });
      if(ok&&k===localMonthKey()) autoMonthSuppressed.set(account,k);
      if(!ok){
        activeMonth=previousActive;
        renderMonthTabs(); renderMonthPanel();
      }
    });
  });
  $("btnAddMonth").addEventListener("click",addMonth);
  requestAnimationFrame(revealActiveMonth);
}

function revealActiveMonth(){
  const list=$("monthTabs").querySelector(".month-list");
  const active=list?.querySelector(".month-tab.active");
  if(!active) return;
  const left=active.offsetLeft, right=left+active.offsetWidth;
  if(left<list.scrollLeft) list.scrollLeft=left;
  else if(right>list.scrollLeft+list.clientWidth) list.scrollLeft=right-list.clientWidth;
}

async function addMonth(){
  const k=prompt("添加月份 (YYYY-MM):",localMonthKey());
  if(!k) return;
  if(!isValidMonthKey(k)||k>localMonthKey()){ alert("请输入当前月份或更早的有效月份（YYYY-MM）"); return; }
  if(ledger.months[k]){
    activeMonth=k; balanceEditMode=false; flowEditMode=false; fxExpanded=false;
    renderMonthTabs(); renderMonthPanel(); if(k===localMonthKey()) requestNeededQuotes(k); return;
  }
  await createMonth(k);
}
async function createMonth(k){
  if(ledger.months[k]) return true;
  const previousActive=activeMonth;
  const next=monthKeys().find(key=>key>k), prev=previousAvailableMonthKey(k);
  const ok=await transact("添加月份",()=>{
    const month=newMonth();
    if(prev){
      const parent=ledger.months[prev];
      month.balance=parent.balance.map(row=>{
        const copy={...row};
        for(const field of ["openedThisMonth","priceChecks","priceStatus","priceAt","priceCheckedOn","manualPriceAt","costBasisFxPending"]) delete copy[field];
        if(copy.auto) copy.priceStatus="pending";
        if(isClosed(copy)) copy.inactive=true; else delete copy.inactive;
        return copy;
      });
      // 保留上次汇率作暂用值，新月份重新判断有效性和手动确认状态。
      for(const [currency,rate] of Object.entries(parent.fxRates)) if(!currency.startsWith("_")) month.fxRates[currency]=rate;
      month.fxRates._status=Object.fromEntries(Object.keys(month.fxRates).filter(c=>c!=="CNY"&&!c.startsWith("_")).map(c=>[c,"pending"]));
      month.copiedFrom=prev; month.sourceRevision=parent.revision;
      month.opening=month.balance.map(balanceSnapshotRow);
    }
    ledger.months[k]=month;
    if(prev&&next&&ledger.months[next].copiedFrom===prev){
      ledger.months[next].copiedFrom=k;
      ledger.months[next].sourceRevision=-1;
    }
    activeMonth=k; balanceEditMode=false; flowEditMode=false; fxExpanded=false;
  });
  if(!ok){ activeMonth=previousActive; renderMonthTabs(); renderMonthPanel(); return false; }
  requestNeededQuotes(k);
  return true;
}
// 跨过多个自然月只补当前月，保留中间空档供用户补录。
async function prepareLedgerMonth(){
  if(!ledger||demoMode) return;
  const account=ledger;
  while(transactionInProgress) await transactionInProgress;
  if(ledger!==account) return;
  const today=localMonthKey(), latest=monthKeys().at(-1);
  if(!ledger.months[today]&&(!latest||latest<today)&&autoMonthSuppressed.get(ledger)!==today){
    await createMonth(today);
  }else if(monthKeys().some(key=>{
    const month=ledger.months[key], parent=ledger.months[month.copiedFrom];
    return parent&&parent.revision>month.sourceRevision;
  })){
    await transact("自动更新后续月份",()=>{});
  }
  if(ledger===account&&activeMonth===today) requestNeededQuotes(today);
}

// ---------- 渲染: 月面板 (资产负债表) ----------
function syncTableColumnSpan(table){
  const visibleColumns=[...table.tHead.rows[0].cells].filter(cell=>getComputedStyle(cell).display!=="none").length;
  table.querySelectorAll("tbody td[colspan]").forEach(cell=>{ cell.colSpan=visibleColumns; });
}
window.addEventListener("resize",()=>{
  revealActiveMonth();
  $("monthPanel").querySelectorAll("table.balance,table.flow").forEach(syncTableColumnSpan);
});

function bucketShare(value,totals,bucket){
  const base=bucket==="debt"?totals.liab:totals.positiveAssets;
  return base?(value/base*100).toFixed(1)+"%":value?"—":"0.0%";
}
function balanceShare(row,value,totals){
  return bucketShare(value,totals,balanceBucket(row,value));
}
function balanceSubtotal(items,totals,rowPnl,values){
  const sums={asset:0,short:0,debt:0};
  let profit=0;
  for(const {r} of items){
    const value=values.get(r.id);
    sums[balanceBucket(r,value)]+=value;
    profit+=rowPnl[r.id]||0;
  }
  const parts=[["asset","资"],["short","空"],["debt","债"]].filter(([key])=>sums[key]);
  const share=parts.map(([key,label])=>`${parts.length>1?label+" ":""}${bucketShare(sums[key],totals,key)}`).join(" · ")||"0.0%";
  return {sum:sums.asset+sums.short+sums.debt,profit,share};
}

function manuallyAdjustedIds(month){
  // 新盘点按录入时是否修改判断，旧记录只能依据调整差额。
  return new Set(month.flows.filter(f=>f.kind==="valuation"&&(f.directEdit??(Math.abs(f.amount)>1e-8)))
    .map(f=>f.toAssetId));
}
function priceStatusBadge(row,adjustedIds){
  const badge=(state,icon,label)=>{
    const text=escapeAttr(label);
    return `<span class="badge price-status ${state}" role="img" aria-label="${text}" title="${text}">${icon}</span>`;
  };
  if(row.cls!=="stock"&&row.cls!=="fund"){
    if(!adjustedIds?.has(row.id)) return "";
    return badge("manual-ok","手",row.cls==="fixed"?"本月手动修改过估值":"本月手动修改过余额");
  }
  if(row.manualPriceAt===activeMonth||(!row.manualPriceAt&&row.priceStatus==="manual"))
    return badge("manual-ok","手","本月已手动确认");
  if(!row.auto) return "";
  if(row.priceStatus==="ok") return badge("ok","✓","自动更新成功"+(row.priceAt?" · "+row.priceAt:""));
  if(row.priceStatus==="warn") return badge("warn","!","自动更新失败，尚未手动调整");
  return "";
}

// 先用整张表的人民币金额排序，再按流水用途筛选，避免过滤负债后改变分组顺序。
function balanceLayout(month,rowPnl){
  const groups=new Map(), balanceValues=new Map();
  month.balance.forEach((r,idx)=>{
    if(r.inactive&&!rowPnl[r.id]) return;
    const name=r.group||"未分组", value=rowCNY(r);
    if(!groups.has(name)) groups.set(name,{name,total:0,items:[]});
    const group=groups.get(name);
    group.total+=value;
    group.items.push({r,idx});
    balanceValues.set(r.id,value);
  });
  const sortedGroups=[...groups.values()].sort((a,b)=>b.total-a.total);
  for(const group of sortedGroups) group.items.sort((a,b)=>balanceValues.get(b.r.id)-balanceValues.get(a.r.id));
  return {balanceValues,sortedGroups};
}

function renderMonthPanel(){
  const el = $("monthPanel");
  if(inventoryEditor?.account!==ledger||inventoryEditor?.key!==activeMonth){
    inventoryEditor={account:ledger,key:activeMonth,drafts:new Map(),confirmed:new Set(),expanded:false,correction:null};
  }
  if(!balanceEditMode){ inventoryEditor.drafts.clear(); inventoryEditor.confirmed.clear(); }
  const focused=document.activeElement;
  const restoreId=balanceEditMode&&focused?.dataset.inventory;
  const selection=restoreId?[focused.selectionStart,focused.selectionEnd]:null;
  const scrollLeft=el.querySelector(".balance-table-wrap")?.scrollLeft||0;
  if(!ledger){ el.innerHTML = `<div class="empty">请先「新建账本」或「打开…」一个账本。</div>`; return; }
  if(!activeMonth){ el.innerHTML = `<div class="empty">还没有月份，点上方「＋ 添加月份」开始。</div>`; return; }
  const m = ledger.months[activeMonth];
  const records=inventoryRecords(m);
  const t = monthTotals(activeMonth);
  const net = t.net || 0;
  const prevKey=previousAvailableMonthKey(activeMonth);
  const prevTotals=prevKey ? monthTotals(prevKey) : periodOpeningTotals(activeMonth);
  const cashFlow=cashFlowTotals(activeMonth);
  const prevCashFlow=prevKey ? cashFlowTotals(prevKey) : null;
  const assetPnl=assetProfitAttribution(activeMonth,prevKey);
  let pnlDetails=new Map(assetPnl.entries.map(entry=>[entry.id,entry]));
  const adjustedIds=manuallyAdjustedIds(m);
  const manualQty=new Set();
  for(const issue of reconcile(activeMonth)?.issues||[]){
    if(issue.field==="value") adjustedIds.add(issue.id);
    if(issue.field==="qty") manualQty.add(issue.id);
  }
  const metricCard=(label,value,prevValue)=>{
    const valueClass=value<0?"neg":"";
    if(prevValue==null) return `<div class="card"><div class="label">${label}</div><div class="value num ${valueClass}">${amount(value)}</div></div>`;
    const delta=value-prevValue, deltaClass=delta>0?"pos":delta<0?"neg":"";
    const pct=prevValue===0 ? "—" : `${delta>0?"+":""}${(delta/Math.abs(prevValue)*100).toFixed(1)}%`;
    return `<div class="card"><div class="label">${label}</div><div class="value num ${valueClass}">${amount(value)}</div>
      <div class="cf-sub mut">月环比 <span class="num ${deltaClass}">${delta>0?"+":""}${amount(delta)}</span> · <span class="${deltaClass}">${pct}</span></div></div>`;
  };
  const pnlCell=(value,id)=>{
    const display=roundedMoney(value);
    const tone=display>0?"pos":display<0?"neg":"pnl-zero";
    const detail=pnlDetails.get(id);
    let title=`本月盈亏：${fmtFull(value)} CNY`;
    if(detail?.row.cls==="cash"){
      title+=`\n汇率影响：${fmtFull(detail.fxImpact)}\n资产收益：${fmtFull(detail.income)}\n余额调整：${fmtFull(detail.manualAdjustment)}`;
    }else if(detail && detail.row.cls!=="liability"){
      const realized=fmtFull(detail.realized);
      title+=detail.incomplete ? `\n已实现收益（可计算部分）：${realized}\n持仓收益：缺少成本数据`
        : `\n已实现收益：${detail.estimated?"≈":""}${realized}\n持仓收益：${fmtFull(detail.unrealized)}`;
    }
    return `<span class="amount ${tone}" title="${escapeAttr(title)}">${display>0?"+":""}${fmtMoney(display)}</span>`;
  };

  const {balanceValues,sortedGroups}=balanceLayout(m,assetPnl.rowPnl);
  let body = "";
  if(!sortedGroups.length){
    body = `<tr><td colspan="9" class="empty">本月暂无资产条目，点「＋ 添加资产」开始。</td></tr>`;
  }else{
    sortedGroups.forEach(({name:g,items})=>{
      // 分组标题行
      body += `<tr class="group-head"><td colspan="9">${escapeHTML(g)}</td></tr>`;
      // 资产行
      body += items.map(({r,idx})=>{
        const cls=ASSET_CLASSES[r.cls], cny=balanceValues.get(r.id);
        const pnl=assetPnl.rowPnl[r.id]||0;
        const qtyBadge=manualQty.has(r.id)?`<span class="badge manual" title="该字段存在未由流水解释的手动调整">手调</span> `:"";
        const priceCell=cls.hasQty?moneyCell(r.price,r.currency||"CNY",fmtPrice):moneyCell(rowNative(r),r.currency||"CNY");
        const autoBtn = (cls&&cls.hasAuto&&r.auto)
          ? `<button class="mini icon-btn" data-price="${idx}" title="更新股价：${escapeAttr(r.market||"")}:${escapeAttr(r.symbol||"")}" aria-label="更新股价">↻</button>` : "";
        return `<tr data-balance-row="${idx}">
          <td>${escapeHTML(r.name||"-")}${r.symbol?` <span class="mut">${escapeHTML(r.market||"")}${r.market?":":""}${escapeHTML(r.symbol)}</span>`:""} ${positionBadge(r)}</td>
          <td>${escapeHTML(cls?cls.name:r.cls)}</td>
          <td>${escapeHTML(cls&&cls.hasAccount?(r.account||"-"):"-")}</td>
          <td class="num">${cls&&cls.hasQty?qtyBadge+fmtQuantity(r.qty):"-"}</td>
          <td class="num">${balanceEditMode?inventoryInput(r):priceCell}${priceStatusBadge(r,adjustedIds)}</td>
          <td class="num ${cny<0?"neg":""}"><span data-total>${fmtMoney(cny)}</span></td>
          <td class="num mut" data-share>${balanceShare(r,cny,t)}</td>
          <td class="num" data-pnl>${pnlCell(pnl,r.id)}</td>
          <td><div class="ops">${autoBtn}<button class="mini icon-btn" data-edit="${idx}" title="资产设置" aria-label="资产设置">⚙</button><button class="mini danger icon-btn" data-del="${idx}" title="删除资产" aria-label="删除资产">×</button></div></td>
        </tr>`;
      }).join("");
      // 分组汇总行
      const {sum,profit,share}=balanceSubtotal(items,t,assetPnl.rowPnl,balanceValues);
      body += `<tr class="subtotal"><td class="subtotal-label">小计</td><td></td><td></td><td></td><td></td>
        <td class="num subtotal-amount ${sum<0?"neg":""}">${fmtMoney(sum)}</td><td class="num mut subtotal-pct">${share}</td><td class="num" data-pnl>${pnlCell(profit)}</td><td></td></tr>`;
    });
  }
  const mobileBalance = sortedGroups.map(({name:g,items})=>{
    return `<div class="mobile-group">${escapeHTML(g)}</div>`+items.map(({r,idx})=>{
      const cls=ASSET_CLASSES[r.cls], cny=balanceValues.get(r.id);
      const pnl=assetPnl.rowPnl[r.id]||0;
      const price=cls.hasQty?`${fmtQuantity(r.qty)} × ${fmtPrice(r.price)} ${escapeHTML(r.currency||"CNY")}`:moneyCell(rowNative(r),r.currency||"CNY");
      const autoBtn=(cls.hasAuto&&r.auto)?`<button class="mini icon-btn" data-price="${idx}" title="更新股价">↻</button>`:"";
      return `<article class="mobile-asset" data-balance-row="${idx}"><div class="mobile-title"><span>${escapeHTML(r.name||"-")} ${positionBadge(r)}</span><span data-total class="${cny<0?"neg":""}">${fmtMoney(cny)}</span></div>
        <div class="mobile-meta"><span>${escapeHTML(cls.name)} · ${escapeHTML(r.account||r.currency||"-")}</span><span>占<span data-share>${balanceShare(r,cny,t)}</span></span></div>
        <div class="mobile-values"><span>${balanceEditMode?(cls.hasQty?fmtQuantity(r.qty)+" 股":"原币余额"):price}${priceStatusBadge(r,adjustedIds)}</span><span>本月盈亏 <span data-pnl>${pnlCell(pnl,r.id)}</span></span></div>
        ${inventoryInput(r)}<div class="mobile-ops">${autoBtn}<button class="mini icon-btn" data-edit="${idx}" title="资产设置" aria-label="资产设置">⚙</button><button class="mini danger icon-btn" data-del="${idx}" title="删除资产">×</button></div></article>`;
    }).join("");
  }).join("");

  el.innerHTML = `
    ${renderDemoBanner()}
    ${unconfirmedCurrencies(activeMonth).length?'<p class="fx-warning">⚠ 汇率待确认，人民币金额为暂估值。可在下方汇率栏调整。</p>':""}

    <div class="cards metric-cards">
      ${metricCard("净资产", net, prevTotals?.net)}
      ${metricCard("总资产", t.assets, prevTotals?.assets)}
      ${metricCard("总负债", t.liab, prevTotals?.liab)}
      ${metricCard("净现金流", cashFlow.net, prevCashFlow?.net)}
    </div>
    <div class="tbl-head">
      <h3>资产负债表 · ${activeMonth}</h3>
      <div>
        ${m.balance.some(r=>r.auto&&r.symbol&&!r.inactive)?'<button class="mini" id="btnUpdateAll">↻ 更新行情</button>':""}
        <button class="mini" id="btnBalanceEdit">编辑</button>
        <button class="primary mini" id="btnAddAsset">＋ 添加资产</button>
      </div>
    </div>
    ${balanceEditMode?`<div class="inventory-help">按原币盘点 · ${manualValuationDate(activeMonth)}
      <span>表内实时预览，完成编辑后保存。回车可确认原值并移到下一行，Esc 撤回本行。</span>
      <span id="inventoryStatus" role="status"></span></div>`:""}
    <div class="table-wrap balance-table-wrap"><table class="balance">
      <thead><tr><th>项目</th><th>类别</th><th>账户</th><th>数量</th><th>单价 / 余额</th><th>金额(¥)</th><th>占比</th><th>本月盈亏</th><th>操作</th></tr></thead>
      <tbody>${body}</tbody>
    </table></div>
    <div class="balance-mobile">${mobileBalance||`<div class="empty">本月暂无资产条目</div>`}</div>
    ${renderFxBar()}
    <div class="tbl-head" style="margin-top:24px">
      <h3>流水表 · ${activeMonth}</h3>
      <div><button class="mini" id="btnFlowEdit">编辑</button><button class="primary mini" id="btnAddFlow">＋ 添加流水</button></div>
    </div>
    ${renderFlowSummary(cashFlow)}
    <div class="table-wrap"><table class="flow">
      <thead><tr><th>日期</th><th>类型</th><th>流出方</th><th>流入方</th><th>金额</th><th>备注</th><th>操作</th></tr></thead>
      <tbody>${renderFlowRows()}</tbody>
    </table></div>
    ${renderInventoryHistory(records)}
    <p class="hint">流水会自动更新资产负债表及后续月份。已确认的余额按盘点日期保护，盘点后的流水继续生效。</p>`;

  // 事件
  const demoBackup=$("btnDemoBackup"); if(demoBackup) demoBackup.addEventListener("click",()=>backupCurrentLedger());
  const demoCreate=$("btnDemoCreate"); if(demoCreate) demoCreate.addEventListener("click",openCreateDialog);
  const setTableEditing=(selector,button,editing)=>{
    const table=el.querySelector(selector);
    table.classList.toggle("editing",editing);
    if(selector===".balance"){
      el.querySelector(".balance-mobile")?.classList.toggle("editing",editing);
    }
    syncTableColumnSpan(table);
    button.textContent=editing?(selector===".balance"?"完成编辑":"完成"):"编辑";
  };
  setTableEditing(".balance",$("btnBalanceEdit"),balanceEditMode);
  setTableEditing(".flow",$("btnFlowEdit"),flowEditMode);
  $("btnBalanceEdit").addEventListener("click",()=>{
    if(balanceEditMode) return saveInventory();
    balanceEditMode=true;
    renderMonthPanel();
  });
  if(balanceEditMode) bindInventoryInputs(el,preview=>{
    const pnl=preview===m?assetPnl:assetProfitAttribution(activeMonth,prevKey,new Map(),preview);
    pnlDetails=new Map(pnl.entries.map(entry=>[entry.id,entry]));
    const totals=balanceTotals(preview.balance,preview.fxRates);
    const values=new Map(preview.balance.map(r=>[r.id,rowCNY(r)]));
    el.querySelectorAll("[data-balance-row]").forEach(line=>{
      const row=m.balance[+line.dataset.balanceRow], {id}=row, value=values.get(id);
      const total=line.querySelector("[data-total]");
      total.textContent=fmtMoney(value);
      (total.closest("td")||total).classList.toggle("neg",value<0);
      line.querySelector("[data-share]").textContent=balanceShare(row,value,totals);
      line.querySelector("[data-pnl]").innerHTML=pnlCell(pnl.rowPnl[id],id);
    });
    el.querySelectorAll(".balance .subtotal").forEach((line,i)=>{
      const {sum,profit,share}=balanceSubtotal(sortedGroups[i].items,totals,pnl.rowPnl,values);
      const total=line.querySelector(".subtotal-amount");
      total.textContent=fmtMoney(sum);
      total.classList.toggle("neg",sum<0);
      line.querySelector(".subtotal-pct").textContent=share;
      line.querySelector("[data-pnl]").innerHTML=pnlCell(profit);
    });
  });
  bindInventoryHistory(records);
  el.querySelector(".balance-table-wrap").scrollLeft=scrollLeft;
  if(restoreId) focusInventory(restoreId,selection);
  $("btnFlowEdit").addEventListener("click",e=>{ flowEditMode=!flowEditMode; setTableEditing(".flow",e.currentTarget,flowEditMode); });
  $("btnAddAsset").addEventListener("click",()=>openAssetDialog(null));
  $("btnUpdateAll")?.addEventListener("click",()=>requestNeededQuotes(activeMonth,{retry:true}));
  el.querySelectorAll("[data-edit]").forEach(b=>b.addEventListener("click",()=>openAssetDialog(+b.dataset.edit)));
  el.querySelectorAll("[data-del]").forEach(b=>b.addEventListener("click",async()=>{
    const account=ledger, monthKey=activeMonth;
    const row=m.balance[+b.dataset.del];
    if(!row) return;
    const keys=monthKeys().filter(key=>key>=activeMonth);
    const related=keys.reduce((count,key)=>count+(ledger.months[key].flows||[]).filter(flow=>flow.fromAssetId===row.id||flow.toAssetId===row.id).length,0);
    if(!confirm(`删除资产「${row.name}」将影响 ${keys.length} 个月，并删除 ${related} 条相关流水。\n系统会先下载完整备份，是否继续？`)) return;
    if(!(await backupCurrentLedger())) return;
    if(ledger!==account||activeMonth!==monthKey){ alert("账本或月份已变化，请重新选择资产"); return; }
    await transact("删除资产",()=>{
      keys.forEach(key=>{
        const month=ledger.months[key];
        month.flows=(month.flows||[]).filter(flow=>flow.fromAssetId!==row.id&&flow.toAssetId!==row.id);
        month.balance=(month.balance||[]).filter(asset=>asset.id!==row.id);
        if(month.opening) month.opening=month.opening.filter(asset=>asset.id!==row.id);
      });
    });
  }));
  el.querySelectorAll("[data-price]").forEach(b=>b.addEventListener("click",()=>updateOnePrice(+b.dataset.price)));
  $("btnAddFlow").addEventListener("click",()=>openFlowDialog(null));
  el.querySelectorAll("[data-fedit]").forEach(b=>b.addEventListener("click",()=>openFlowDialog(b.dataset.fedit)));
  el.querySelectorAll("[data-fdel]").forEach(b=>b.addEventListener("click",()=>deleteFlow(b.dataset.fdel)));
  bindFxBar();

}

// ---------- 流水表渲染 ----------
function renderDemoBanner(){
  if(!demoMode) return "";
  return `<div class="banner info">当前为示例账本，数据仅在本次浏览器会话中展示，不会自动保存。
    <button class="mini" id="btnDemoBackup">下载示例副本</button>
    <button class="mini" id="btnDemoCreate">新建自己的账本</button>
  </div>`;
}
function assetLabel(assetId){
  const m=ledger.months[activeMonth]; const r=m.balance.find(row=>row.id===assetId);
  if(!r) return "(已删除)";
  const acc = r.account? r.account+"·" : "";
  return acc + (r.name||"");
}
function renderFlowSummary({inflow,outflow,net,detail}){
  return `<div class="cashflow">
    <div class="cf-main">
      <div class="cf-item in"><span class="cf-lbl">现金流入</span><span class="cf-val num">+${amount(inflow)}</span>
        <span class="cf-sub mut">现金收入 ${fmt(detail.income)} · 资产收益 ${fmt(detail.assetIncome)} · 卖出 ${fmt(detail.sell)}${detail.nonCashIncome?` · 非现金收入 ${fmt(detail.nonCashIncome)}（不计现金流）`:""}</span></div>
      <div class="cf-arrow">→</div>
      <div class="cf-item out"><span class="cf-lbl">现金流出</span><span class="cf-val num">-${amount(outflow)}</span>
        <span class="cf-sub mut">支出 ${fmt(detail.expense)} · 买入 ${fmt(detail.buy)} · 还款本金 ${fmt(detail.repay)}</span></div>
      <div class="cf-arrow">=</div>
      <div class="cf-item net"><span class="cf-lbl">净现金流</span>
        <span class="cf-val num ${net<0?"neg":"pos"}">${net>=0?"+":""}${amount(net)}</span>
        <span class="cf-sub mut">内部转账 ${fmt(detail.transfer)}（不计净额）</span></div>
    </div>
  </div>`;
}
function renderFlowRows(){
  const m=ledger.months[activeMonth];
  // 内部事件保留给对账、同步与回滚，不占用用户的日常流水表。
  const visibleFlows=(m.flows||[]).filter(f=>!isInternalFlow(f));
  if(!visibleFlows.length)
    return `<tr><td colspan="7" class="empty">本月暂无流水，点「＋ 添加流水」开始。</td></tr>`;
  const sorted = visibleFlows.map((f,i)=>({f,i})).sort((a,b)=>(a.f.date||"").localeCompare(b.f.date||""));
  return sorted.map(({f,i})=>{
    const ft=FLOW_TYPES[f.kind];
    const fromTxt = escapeHTML(f.fromAssetId ? assetLabel(f.fromAssetId) : (f.fromText||"-"));
    const toTxt   = escapeHTML(f.toAssetId ? assetLabel(f.toAssetId) : (f.toText||"-"));
    const currency=f.currency||"CNY";
    const amt=moneyCell(f.amount,currency);
    const details=[];
    if(f.qty!=null&&f.price!=null)
      details.push(`${fmtQuantity(f.qty)} × ${fmtPrice(f.price)} ${escapeHTML(f.holdingCurrency||currency)}`);
    if(f.holdingAmount!=null&&f.holdingCurrency&&f.holdingCurrency!==currency)
      details.push(`原币 ${fmtFull(f.holdingAmount)} ${escapeHTML(f.holdingCurrency)}`);
    if(f.kind==="transfer"&&f.toAmount!=null&&f.toCurrency&&f.toCurrency!==currency)
      details.push(`到账 ${fmtFull(f.toAmount)} ${escapeHTML(f.toCurrency)}`);
    if(f.kind==="repay"){
      details.push(`本金 ${fmtFull(repaymentPrincipal(f))} · 利息 ${fmtFull(repaymentInterest(f))}`);
    }
    const manualNote=escapeHTML(f.note||"");
    const note=details.length?`<span class="mut flow-detail">${details.join(" · ")}</span>${manualNote?`<br>${manualNote}`:""}`:manualNote;
    const typeCell = escapeHTML(ft?ft.name:f.kind) + (f.subcat?` <span class="mut">/${escapeHTML(f.subcat)}</span>`:"");
    const direction=f.kind==="transfer"?"flow-transfer":
      ["income","assetIncome","sell"].includes(f.kind)?"flow-in":"flow-out";
    return `<tr>
      <td>${escapeHTML(f.date||"-")}</td>
      <td class="${direction}">${typeCell}</td>
      <td>${fromTxt}<span class="flow-route-mobile">→ ${toTxt}</span></td>
      <td>${toTxt}</td>
      <td class="num ${direction}">${amt}</td>
      <td>${note}</td>
      <td class="ops">${f.kind==="valuation"?"":`<button class="mini" data-fedit="${escapeAttr(f.id)}">编辑</button>`}<button class="mini danger" data-fdel="${escapeAttr(f.id)}">删</button></td>
    </tr>`;
  }).join("");
}

let fxExpanded=false;
function renderFxBar(){
  const currencies=usedCurrencies().filter(currency=>currency!=="CNY");
  if(!currencies.length) return "";
  const rates=curFx();
  const missing=currencies.filter(c=>!rates[c]);
  const legacy=currencies.filter(c=>rates[c]===1&&!rates._status?.[c]);
  const warnings=currencies.filter(c=>rates._status?.[c]==="warn");
  const pending=currencies.filter(c=>rates._status?.[c]==="pending");
  const summary=currencies.map(c=>`${escapeHTML(c)} ${rates[c]?fmtPrice(rates[c]):"待填写"}`).join(" · ");
  const items=currencies.map(c=>`<label class="fx">${escapeHTML(c)}
    <input type="number" step="any" min="0" data-fx="${escapeAttr(c)}" value="${rates[c]||""}" placeholder="待填写" />
    <button class="mini" type="button" data-confirm-fx="${escapeAttr(c)}">确认</button>
    ${rates._status?.[c]==="warn"?'<span class="badge warn">获取失败</span>':""}</label>`).join("");
  return `<details class="fxbar" id="fxDetails" ${fxExpanded?"open":""}><summary>汇率（人民币） · ${summary}<span class="mut"> 调整</span></summary>
    ${missing.length?'<p class="fx-warning">缺少汇率，人民币汇总暂按 1:1 估算，请补充实际汇率。</p>':""}
    ${legacy.length?'<p class="fx-warning">旧账本有未确认的 1:1 汇率，请核实。</p>':""}
    ${pending.length?'<p class="fx-warning">暂用上月汇率，等待本月报价。</p>':""}
    ${warnings.length?'<p class="fx-warning">部分汇率获取失败，已有汇率暂时沿用，可重试或手动填写。</p>':""}
    <div class="fx-inputs">${items}<button class="mini" id="btnAutoFx">重试获取汇率</button></div></details>`;
}
function bindFxBar(){
  const details=$("fxDetails");
  if(!details) return;
  details.addEventListener("toggle",()=>{ fxExpanded=details.open; });
  details.querySelectorAll("[data-fx]").forEach(inp=>{
    const saveRate=async()=>{
      const value=Number(inp.value);
      if(!Number.isFinite(value)||value<=0){ alert("请输入大于 0 的汇率"); renderMonthPanel(); return; }
      await transact("手动确认汇率",()=>{
        const fx=curFx();
        fx[inp.dataset.fx]=value;
        fx._status={...fx._status,[inp.dataset.fx]:"manual"};
      });
    };
    inp.addEventListener("change",saveRate);
    inp.parentElement.querySelector("[data-confirm-fx]").addEventListener("click",saveRate);
  });
  $("btnAutoFx").addEventListener("click",()=>requestNeededQuotes(activeMonth,{retry:true,stocks:false}));
}

// ---------- 资产录入/编辑对话框 ----------
function manualValuationDate(monthKey){
  const today=ymd(new Date());
  if(today.slice(0,7)===monthKey) return today;
  const [year,month]=monthKey.split("-").map(Number);
  return `${monthKey}-${String(new Date(year,month,0).getDate()).padStart(2,"0")}`;
}
function inventoryValue(row){ return row.cls==="stock"?row.price:row.value; }
function inventoryDisplay(row){
  // 与浏览态共用小数位规则，输入框不带千分位分隔符。
  const format=row.cls==="stock"?fmtPrice:fmtMoney;
  return format(inventoryValue(row)).replaceAll(",","");
}
function parseInventoryValue(row,raw,relative=false){
  const text=String(raw).trim();
  const value=Number(text);
  if(!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)||!Number.isFinite(value))
    throw new Error("请填写有效数字");
  if(!relative&&value<0&&row.cls!=="cash") throw new Error("仅现金账户可填写负余额");
  return value;
}
// 股票只改变月末单价，不参与数量和现金的流水重放。
function recordInventory(row,value,month=ledger.months[activeMonth]){
  const date=manualValuationDate(activeMonth);
  if(row.cls==="stock"){
    (row.priceChecks??=[]).push({id:uid("p"),date,before:row.price,price:value,
      priorStatus:row.priceStatus??null,priorManual:row.manualPriceAt===activeMonth});
    row.price=value;
    row.manualPriceAt=activeMonth;
    if(row.auto) row.priceStatus="manual";
  }else if(valuationPolicy(row)?.record){
    month.flows.push({id:uid("f"),kind:"valuation",date,toAssetId:row.id,
      amount:0,targetValue:value,directEdit:value!==row.value,currency:row.currency,note:"手工盘点"});
    if(valuationPolicy(row).trackFreshness) row.manualPriceAt=activeMonth;
  }
}
function inventoryInput(row){
  if(!balanceEditMode) return "";
  const value=inventoryEditor.drafts.get(row.id)??inventoryDisplay(row);
  const label=row.cls==="stock"?"单价":"余额";
  return `<label class="inventory-input">
    <input data-inventory="${escapeAttr(row.id)}" inputmode="decimal" enterkeyhint="next" aria-label="${escapeAttr(assetLabel(row.id)+" "+label)}" value="${escapeAttr(value)}"><span>${escapeHTML(row.currency)}</span>
  </label>`;
}
function visibleInventoryInputs(){
  return [...$("monthPanel").querySelectorAll("[data-inventory]")].filter(input=>input.getClientRects().length);
}
function focusInventory(id,selection){
  const input=visibleInventoryInputs().find(field=>field.dataset.inventory===id);
  if(!input) return;
  input.focus({preventScroll:!!selection});
  if(selection) input.setSelectionRange(...selection);
  else { input.select(); input.scrollIntoView({block:"nearest",inline:"nearest"}); }
}
function inventoryChanges(state){
  const updates=[], errors=new Map();
  for(const [id,raw] of state.drafts){
    const row=assetById(id);
    if(!row) continue;
    try{
      // 未输入就按回车时确认账本原值，不能用显示值覆盖原始精度。
      const value=raw===null?inventoryValue(row):parseInventoryValue(row,raw);
      if(state.confirmed.has(id)||value!==inventoryValue(row)) updates.push({id,value});
    }catch(error){ errors.set(id,`${row.name}：${error.message}`); }
  }
  return {updates,errors};
}
// 只在副本中重放本月。输入过程中不写账本、不触发跨月同步，也不重排正在编辑的行。
function inventoryPreview(month,updates){
  if(!updates.length) return month;
  const preview=structuredClone({...month,changeLog:[]});
  const rows=new Map(preview.balance.map(row=>[row.id,row]));
  for(const {id,value} of updates) recordInventory(rows.get(id),value,preview);
  if(preview.flows.length!==month.flows.length) replayMonth(activeMonth,month,preview);
  return preview;
}
async function saveInventory(){
  const state=inventoryEditor;
  const {updates,errors}=inventoryChanges(state);
  if(errors.size){
    const [id,message]=errors.entries().next().value;
    focusInventory(id); alert(message);
    return false;
  }
  if(!updates.length){
    balanceEditMode=false;
    renderMonthPanel();
    return true;
  }
  const entries=new Map(state.drafts);
  const ok=await transact("手工盘点",()=>{
    for(const {id,value} of updates) recordInventory(assetById(id),value);
  },{render:false});
  if(ok&&inventoryEditor===state){
    for(const [id,raw] of entries) if(state.drafts.get(id)===raw){
      state.drafts.delete(id);
      state.confirmed.delete(id);
    }
    if(!state.drafts.size) balanceEditMode=false;
  }
  renderMonthTabs(); renderMonthPanel(); renderTrend();
  return ok;
}
function bindInventoryInputs(el,paint){
  const fields=[...el.querySelectorAll("[data-inventory]")], state=inventoryEditor;
  const refresh=()=>{
    const {updates,errors}=inventoryChanges(state);
    const changed=new Set(updates.map(u=>u.id));
    const status=$("inventoryStatus");
    for(const field of fields){
      const id=field.dataset.inventory;
      field.classList.toggle("pending",changed.has(id));
      field.setAttribute("aria-invalid",String(errors.has(id)));
    }
    status.textContent=errors.size?errors.values().next().value:updates.length?`待保存 ${updates.length} 项`:"";
    const month=ledger.months[activeMonth];
    let preview;
    try{ preview=inventoryPreview(month,updates); }
    catch(error){ status.textContent=error.message; preview=month; }
    paint(preview);
  };
  for(const input of fields){
    const id=input.dataset.inventory;
    const sync=()=>{
      for(const field of fields) if(field!==input&&field.dataset.inventory===id) field.value=input.value;
      refresh();
    };
    input.addEventListener("input",()=>{
      state.confirmed.delete(id);
      state.drafts.set(id,input.value);
      sync();
    });
    input.addEventListener("keydown",e=>{
      if(e.isComposing||e.repeat) return;
      if(e.key==="Escape"){
        state.drafts.delete(id); state.confirmed.delete(id);
        input.value=inventoryDisplay(assetById(id));
        sync();
        return;
      }
      if(e.key!=="Enter") return;
      e.preventDefault();
      if(!state.drafts.has(id)) state.drafts.set(id,null);
      state.confirmed.add(id);
      sync();
      if(input.getAttribute("aria-invalid")==="true") return;
      const visible=visibleInventoryInputs(), next=visible[visible.indexOf(input)+1];
      if(next) focusInventory(next.dataset.inventory);
      else input.blur();
    });
  }
  if(state.drafts.size) refresh();
}

// 金额盘点取重放产生的实际差额。旧相对调整没有可据以推断的确认值。
function inventoryRecords(month){
  const records=month.flows.filter(f=>f.kind==="valuation").map(f=>({
    id:f.id,date:f.date,assetId:f.toAssetId,delta:f.amount,target:f.targetValue,
    before:f.targetValue==null?null:f.targetValue-f.amount,relative:f.targetValue==null
  }));
  for(const row of month.balance) for(const check of row.priceChecks||[]){
    records.push({id:check.id,date:check.date,assetId:row.id,before:check.before,
      target:check.price,delta:check.price-check.before,stock:true});
  }
  return records.sort((a,b)=>a.date.localeCompare(b.date));
}
function reviseInventory(record,value,date){
  const month=ledger.months[activeMonth], row=assetById(record.assetId);
  const remove=value==null;
  if(record.stock){
    const checks=row.priceChecks, index=checks.findIndex(c=>c.id===record.id);
    const check=checks[index], next=checks[index+1];
    if(!check) throw new Error("找不到原单价盘点");
    // 后续手动确认接续前值。重新配置报价后，旧记录不再控制当前单价。
    if(next?.priorManual){
      next.before=remove?check.before:value;
      if(remove){ next.priorManual=check.priorManual; next.priorStatus=check.priorStatus; }
    }else if(!next&&row.manualPriceAt===activeMonth){
      row.price=remove?check.before:value;
      if(remove){
        row.priceStatus=check.priorStatus;
        row.manualPriceAt=check.priorManual?activeMonth:null;
      }
    }
    if(remove) checks.splice(index,1); else check.price=value;
    if(!checks.length) delete row.priceChecks;
    return;
  }
  const index=month.flows.findIndex(f=>f.kind==="valuation"&&f.id===record.id&&f.toAssetId===row.id);
  if(index<0) throw new Error("找不到原盘点");
  const flow=month.flows[index];
  if(remove) month.flows.splice(index,1);
  else{
    flow.date=date;
    if(flow.targetValue==null) flow.amount=value;
    else if(value!==flow.targetValue){
      flow.directEdit=value!==record.before;
      flow.targetValue=value;
    }
  }
  if(valuationPolicy(row)?.trackFreshness&&!record.relative){
    row.manualPriceAt=month.flows.some(f=>f.toAssetId===row.id&&f.targetValue!=null)?activeMonth:null;
  }
}
function renderInventoryHistory(records){
  if(!records.length) return "";
  return `<details id="inventoryHistory" ${inventoryEditor.expanded?"open":""}>
    <summary>盘点记录 · ${records.length} 笔</summary>
    ${records.map((r,i)=>{
      const row=assetById(r.assetId);
      const kind=r.stock?"单价":r.relative?"旧相对调整":"余额";
      const editing=inventoryEditor.correction?.id===r.id&&inventoryEditor.correction.assetId===r.assetId;
      const draft=inventoryEditor.correction;
      return `<article class="check-row" data-check="${i}">
        <div><strong>${escapeHTML(assetLabel(row.id))}</strong> · ${escapeHTML(row.currency)}
          <div class="mut">${escapeHTML(r.date)} · ${kind}</div></div>
        <div><span>盘点前推算</span>${r.relative?"—":fmtFull(r.before)}</div>
        <div><span>确认值</span>${r.relative?"未记录":fmtFull(r.target)}</div>
        <div><span>调整差额</span>${r.delta>0?"+":""}${fmtFull(r.delta)}</div>
        <div class="check-actions"><button class="mini" data-correct>修正</button>
          <button class="mini danger" data-undo>${r.relative?"撤销调整":"取消盘点"}</button></div>
        ${editing?`<form class="check-form">
          ${r.stock?"":`<label>日期 <input type="date" name="date" value="${escapeAttr(draft.date)}" required></label>`}
          <label>${r.relative?"调整差额":"确认值"} <input name="value" inputmode="decimal" value="${escapeAttr(draft.value)}" required></label>
          <button class="mini primary">保存</button><button type="button" class="mini" data-abort>放弃</button>
        </form>`:""}
      </article>`;
    }).join("")}
  </details>`;
}
function bindInventoryHistory(records){
  const details=$("inventoryHistory");
  if(!details) return;
  const state=inventoryEditor;
  details.addEventListener("toggle",()=>{ if(details.isConnected) state.expanded=details.open; });
  for(const item of details.querySelectorAll("[data-check]")){
    const record=records[+item.dataset.check];
    item.querySelector("[data-correct]").onclick=()=>{
      state.expanded=true;
      state.correction={...record,value:String(record.target??record.delta)};
      renderMonthPanel();
      $("inventoryHistory").querySelector('[name="value"]').select();
    };
    const apply=async(value,date)=>{
      state.expanded=true;
      if(await transact(value==null?"撤销盘点":"修正盘点",()=>reviseInventory(record,value,date),{render:false})){
        state.correction=null;
      }
      renderMonthTabs(); renderMonthPanel(); renderTrend();
    };
    item.querySelector("[data-undo]").onclick=()=>{
      if(confirm(`撤销 ${record.date}「${assetLabel(record.assetId)}」的这笔记录？将重新计算本月及后续月份。`)) apply(null);
    };
    const form=item.querySelector("form");
    if(!form) continue;
    const draft=state.correction;
    form.oninput=()=>{
      draft.value=form.elements.value.value;
      draft.date=form.elements.date?.value??record.date;
    };
    form.onsubmit=e=>{
      e.preventDefault();
      if(!isValidDateKey(draft.date,activeMonth)){ alert("日期必须在本月内"); return; }
      try{ apply(parseInventoryValue(assetById(record.assetId),draft.value,record.relative),draft.date); }
      catch(error){ alert(error.message); }
    };
    form.querySelector("[data-abort]").onclick=()=>{ state.correction=null; renderMonthPanel(); };
  }
}

function openAssetDialog(editIdx){
  const m = ledger.months[activeMonth];
  refreshAssetSuggestions();
  const editing = editIdx!=null;
  const r = editing ? m.balance[editIdx] : {cls:"stock",currency:"CNY",auto:false};
  const dlg = $("assetDialog");
  $("assetDlgTitle").textContent = editing ? "资产设置" : "添加资产";
  $("adCls").value = r.cls||"stock";
  $("adGroup").value = r.group||"";
  $("adName").value = r.name||"";
  $("adAccount").value = r.account||"";
  $("adQty").value = r.qty!=null?r.qty:"";
  $("adPrice").value = r.price!=null?r.price:"";
  $("adValue").value = r.value!=null?r.value:"";
  $("adCurrency").value = r.currency||"CNY";
  $("adAuto").checked = !!r.auto;
  $("adMarket").value = r.market||"cn";
  $("adSymbol").value = r.symbol||"";
  dlg.dataset.edit = editing ? String(editIdx) : "";
  assetDialogLedger=ledger;
  dlg.dataset.assetId=editing?r.id:"";
  dlg.dataset.month=activeMonth;
  applyAssetFields();
  dlg.hidden=false;
  dlg.querySelector(".modal-box").scrollTop=0;
}
for(const [id,kind] of [["adBuy","buy"],["adSell","sell"]]){
  $(id).addEventListener("click",()=>{
    const dlg=$("assetDialog");
    dlg.hidden=true;
    if(ledger!==assetDialogLedger||activeMonth!==dlg.dataset.month){ alert("账本或月份已变化，请重新添加资产"); return; }
    openFlowDialog(null,kind);
  });
}
// 根据大类显示/隐藏字段
function applyAssetFields(){
  const cls = ASSET_CLASSES[$("adCls").value];
  const show=(id,on)=>{ $(id).style.display = on?"":"none"; };
  const editing=!!$("assetDialog").dataset.edit;
  const canTrade=["stock","fund","fixed"].includes($("adCls").value);
  show("adEntry",!editing&&canTrade);
  show("adSell",cls.hasQty);
  $("btnAssetOk").textContent=editing?"保存设置":"记入期初";
  show("f-account", cls.hasAccount);
  show("f-qty", !editing&&cls.hasQty);
  show("f-price", !editing&&cls.hasQty);      // 股票用 数量+价格
  show("f-value", !editing&&!cls.hasQty);     // 其它用 直接金额
  show("f-auto", cls.hasAuto);
  const autoOn = cls.hasAuto && $("adAuto").checked;
  show("f-market", autoOn);
  show("f-symbol", autoOn);
  $("f-value").querySelector("span").textContent = ($("adCls").value==="liability"||$("adCls").value==="fixed")
    ? "金额/价值(原币)" : "金额(原币)";
  ["adCls","adName","adAccount","adCurrency"].forEach(id=>$(id).disabled=editing);
}
$("adCls").addEventListener("change",applyAssetFields);
$("adAuto").addEventListener("change",applyAssetFields);
$("btnAssetCancel").addEventListener("click",()=>{ $("assetDialog").hidden=true; });
$("btnAssetOk").addEventListener("click",async()=>{
  const m = ledger.months[activeMonth];
  const dialog=$("assetDialog");
  if(assetDialogLedger!==ledger||dialog.dataset.month!==activeMonth){ alert("账本或月份已变化，请重新打开资产"); dialog.hidden=true; return; }
  const idx = dialog.dataset.edit;
  if(idx!==""){
    const row=m.balance.find(r=>r.id===dialog.dataset.assetId);
    if(!row) return;
    const isStock=row.cls==="stock";
    if(isStock&&$("adAuto").checked&&!textValue($("adSymbol").value,30)){ alert("开启自动更新时必须填写股票代码"); return; }
    const ok=await transact(`更新资产：${row.name||"未命名资产"}`,()=>{
      row.group=textValue($("adGroup").value,80)||"未分组";
      if(isStock){
        const auto=$("adAuto").checked;
        const market=auto?textValue($("adMarket").value,16):"";
        const symbol=auto?textValue($("adSymbol").value,30):"";
        if(!!row.auto!==auto||auto&&(row.market!==market||row.symbol!==symbol)){
          Object.assign(row,{auto,market,symbol,priceStatus:auto?"pending":null});
          delete row.priceAt; delete row.priceCheckedOn; delete row.manualPriceAt;
        }
      }
    });
    if(ok){ $("assetDialog").hidden=true; requestNeededQuotes(activeMonth); }
    return;
  }
  const cls = ASSET_CLASSES[$("adCls").value];
  const row = {
    cls: $("adCls").value,
    group: textValue($("adGroup").value,80)||"未分组",
    name: textValue($("adName").value,80),
    account: cls.hasAccount ? textValue($("adAccount").value,80) : "",
    currency: textValue($("adCurrency").value,12)||"CNY",
  };
  if(!row.name){ alert("请填写项目名称"); return; }
  if(cls.hasQty){
    row.qty = Number($("adQty").value);
    row.price = Number($("adPrice").value);
    if(!Number.isFinite(row.qty)||!Number.isFinite(row.price)||row.qty<0||row.price<0){ alert("数量和价格不能小于 0"); return; }
    row.auto = cls.hasAuto && $("adAuto").checked;
    if(row.auto){
      row.market=textValue($("adMarket").value,16); row.symbol=textValue($("adSymbol").value,30);
      if(!row.symbol){ alert("开启自动更新时必须填写股票代码"); return; }
    }
    else { row.priceStatus=null; row.market=""; row.symbol=""; }  // 手动价: 不显示自动状态标识
    row.manualPriceAt = row.auto ? null : activeMonth;
    if(row.auto) row.priceStatus="pending";
  }else{
    row.value = Number($("adValue").value);
    if(!Number.isFinite(row.value)||row.value<0){ alert("请输入不小于 0 的金额"); return; }
    row.manualPriceAt = valuationPolicy(row)?.trackFreshness ? activeMonth : null;
  }
  // 缺少确认汇率时标记初始成本待校正。
  row.costBasisCNY=Math.abs((row.cls==="stock"?row.qty*row.price:row.value)*fxRate(row.currency));
  if(!["cash","liability"].includes(row.cls)&&unconfirmedCurrenciesForRate(curFx(),row.currency)) row.costBasisFxPending=true;
  const ok=await transact(`添加资产：${row.name}`,()=>{
    row.id=uid("a"); m.balance.push(row); m.opening.push(balanceSnapshotRow(row));
  });
  if(ok){ $("assetDialog").hidden=true; requestNeededQuotes(activeMonth); }
});


// ---------- 事件绑定 ----------
$("btnLedgerManager").addEventListener("click",()=>{ renderLedgerManager(); $("ledgerManagerDialog").hidden=false; });
$("btnBackup").addEventListener("click",()=>backupCurrentLedger());
$("fallbackJsonInput").addEventListener("change",async e=>{
  const file=e.target.files?.[0]; e.target.value="";
  if(file) await importFallbackFile(file);
});
$("btnManagerDone").addEventListener("click",()=>$("ledgerManagerDialog").hidden=true);
$("btnManagerCreate").addEventListener("click",()=>{ $("ledgerManagerDialog").hidden=true; openCreateDialog(); });
$("btnManagerOpen").addEventListener("click",async()=>{ $("ledgerManagerDialog").hidden=true; await openFromFile(); });
$("btnManagerRename").addEventListener("click",renameCurrentLedger);
$("btnPasskey").addEventListener("click",togglePasskey);
$("btnManagerPassword").addEventListener("click",()=>setLedgerPassword());
$("btnUpgradeEncryption").addEventListener("click",()=>setLedgerPassword(true));
$("ledgerManagerList").addEventListener("click",e=>{
  const remove=e.target.closest("[data-ledger-remove]"); if(remove){ removeLedgerRecord(remove.dataset.ledgerRemove); return; }
  const switcher=e.target.closest("[data-ledger-switch]"); if(switcher) switchLedger(switcher.dataset.ledgerSwitch);
});
