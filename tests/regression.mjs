import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import {webcrypto} from "node:crypto";

const source=file=>fs.readFileSync(new URL(`../${file}`,import.meta.url),"utf8");
const functionSource=(text,name,nextName)=>{
  const start=text.indexOf(`function ${name}(`);
  const end=text.indexOf(`function ${nextName}(`,start);
  assert.ok(start>=0&&end>start,`无法提取 ${name}`);
  return text.slice(start,end);
};

// 无文件句柄时，事务持久化必须标记未备份修改；下载备份后才允许清除。
{
  const listeners={};
  const context={
    window:{addEventListener:(name,fn)=>listeners[name]=fn},
    document:{addEventListener(){},createElement(){ return {click(){},href:"",download:""}; }},
    location:{href:"https://example.test/assetory.html"}, confirm:()=>false,
    setStatus(){},renderStorageInfo(){},setTimeout(fn){fn();},URL:{createObjectURL:()=>"blob:test",revokeObjectURL(){}},
    Blob,console
  };
  vm.createContext(context);
  const core=source("src/js/core.js"), storage=source("src/js/storage.js");
  await vm.runInContext(`${core}\n${storage}\n(async()=>{
    setStatus=()=>{}; renderStorageInfo=()=>{}; serializeLedger=async()=>ledger;
    ledger={name:"测试账本",months:{}}; demoMode=false; fileHandle=null; fallbackDirty=false;
    await persist();
    if(!hasUnsavedFallbackChanges()) throw new Error("内存修改未标记 dirty");
    await backupCurrentLedger();
    if(hasUnsavedFallbackChanges()) throw new Error("备份后 dirty 未清除");
  })()`,context);
  assert.equal(typeof listeners.beforeunload,"function");
}

// 在独立账本中调用真实的交易、月度和区间计算，避免测试重复实现计算逻辑。
function checkTrends(test){
  const dummy={addEventListener(){}};
  const context={assert,source,structuredClone,document:{addEventListener(){},getElementById:()=>dummy},window:{}};
  const modules=["core","transactions","trends"].map(name=>source(`src/js/${name}.js`));
  vm.runInNewContext([...modules,`(${test})();`].join("\n"),context);
}

// 首月用显式快照，跨缺失月份用前一个实际月末。今年至今排除未来月份。
checkTrends(()=>{
  const cash={id:"c",cls:"cash",currency:"CNY",value:100};
  ledger={months:{"2026-01":{balance:[cash],opening:[{...cash,value:40}],fxRates:{CNY:1}}}};
  assert.equal(periodOpeningTotals("2026-01").net,40);
  assert.equal(periodOpeningTotals("2026-03").net,100);
  assert.equal(periodOpeningTotals("2026-01").cash,40);
  assert.equal(periodOpeningTotals("2026-03").cash,100);
  assert.equal(monthTotals("2026-01").investments,0);
  const totals=balanceTotals([cash,{cls:"stock",qty:2,price:10,currency:"USD"},{cls:"stock",qty:-2,price:10,currency:"USD"},
    {cls:"fund",value:50},{cls:"fixed",value:1000},{cls:"liability",value:200}],{USD:7});
  assert.deepEqual(totals,{investments:50,cash:100,assets:1150,liab:-200,net:950,positiveAssets:1290,longInvestments:190});
  assert.equal(totals.assets+totals.liab,totals.net);
  renderTrendSummary(periodOpeningTotals("2026-01"),monthTotals("2026-01"));
  assert.match($("trendSummary").innerHTML,/投资净市值.*期初.*完整金额：0.*期末.*完整金额：0/s);
  assert.match($("trendSummary").innerHTML,/可用现金流.*完整金额：60.*期初.*完整金额：40.*期末.*完整金额：100/s);
  assert.doesNotMatch($("trendSummary").innerHTML,/金融资产|总负债|净现金流|窗口变化|窗口累计/);
  const year=new Date().getFullYear();
  ledger.months={[year+"-01"]:{},[year+1+"-01"]:{}};
  trendState.win="ytd";
  assert.deepEqual(trendMonthKeys(),[year+"-01"]);
});

// 汇总卡与月度卡共用紧凑格式，分布明细和图表刻度仍用千元。
checkTrends(()=>{
  const totals=n=>({net:n,assets:n,investments:n,cash:n});
  renderTrendSummary(totals(19362000),totals(18274500));
  assert.match($("trendSummary").innerHTML,/>-1\.09M<.*>19\.36M<.*>18\.27M</s);
  const summary=profitSummaryCards(["收入","支出"],[{deltas:{收入:1000000,支出:-1255000}}],profitColor);
  assert.match(summary,/>1\.00M</);
  assert.match(summary,/>-1\.25M</);
  assert.equal(fmtTrend(2133617.5),"2,133K");
  assert.equal(fmtTrend(-797500),"-797K");
  assert.equal(fmtTrend(999),"＜1K");
  assert.equal(fmtTrend(0),"0K");
  assert.match(amount(2133617.5),/>2.13M</);
  assert.match(amount(2133617.5,fmtTrend),/完整金额：2,133,617.5">2,133K</);
  const months=[{total:12000,negative:new Map([["负债",-3000]])}];
  assert.ok(distributionScale(months,false).ticks.every(n=>n%1000===0));
});

// 分布按当月末持仓和当月汇率计算。空头、借款、现金负余额各计一次。
checkTrends(()=>{
  const stock={id:"s",cls:"stock",qty:2,price:5,group:"中概股",market:"US",currency:"USD"};
  const balance=[stock,{...stock,id:"short",qty:-1.5},{cls:"fund",value:40,group:"中概股"},
    {cls:"fund",value:25,group:"债券"},{cls:"fixed",value:1000,group:"债券"},
    {cls:"cash",value:100},{cls:"cash",value:-20},{cls:"liability",value:1400}];
  ledger={months:{
    "2026-01":{balance,fxRates:{CNY:1,USD:8}},
    "2026-03":{balance:[{...stock,group:"美股"}],fxRates:{CNY:1,USD:7}},
    "2026-04":{balance:[{...stock,qty:-1}],fxRates:{CNY:1}},
    "2026-05":{balance:[],fxRates:{CNY:1}}
  }};
  const before=JSON.stringify(ledger);
  const keys=monthKeys(), all=distributionMonths(keys,false), inv=distributionMonths(keys,true);
  assert.deepEqual([...all[0].positive],[["投资",145],["固定资产",1000],["现金",100]]);
  assert.deepEqual([...all[0].negative],[["股票空头",-60],["其他负余额",-20],["负债",-1400]]);
  assert.equal(all[0].total,1245);
  assert.equal(all[0].netTotal,1185);
  assert.equal(monthTotals(keys[0]).liab,-1420);
  assert.equal(all[0].net,-235);
  assert.deepEqual([...inv[0].positive],[["中概股",120],["债券",25]]);
  assert.deepEqual([...inv[0].negative],[["股票空头",-60]]);
  assert.equal(inv[0].total,145);
  assert.equal(inv[0].netTotal,85);
  assert.deepEqual([...inv[1].positive],[["美股",70]]);
  assert.deepEqual(inv.map(m=>m.gap),[false,true,false,false]);
  assert.equal(inv[2].total,0);
  assert.equal(inv[2].netTotal,-5);
  assert.equal(all[2].net,-5);
  assert.equal(monthTotals(keys[2]).liab,0);
  assert.equal(inv[2].estimated,true);
  assert.equal(inv[2].negative.get("股票空头"),-5);
  assert.equal(inv[1].estimated,false);
  assert.equal(distributionSeries([inv[3]],true).length,0);
  const groups=distributionSeries(inv,true);
  assert.match(distributionBreakdown(inv[0],groups,0,true,false),/82\.8%/);
  assert.doesNotMatch(distributionBreakdown(inv[2],groups,2,true,false),/%|NaN|Infinity/);
  const classes=distributionSeries(all,false);
  const amount=distributionPlot(all,classes,false,true,400);
  assert.match(amount.svg,/<path d="M[^"]+M[^"]+L/);
  assert.equal(amount.svg.match(/<circle /g).length,4);
  const share=distributionPlot(all,classes,true,false,400);
  assert.doesNotMatch(share.svg,/<path|<circle|NaN|Infinity/);
  assert.match(share.axis,/100%/);
  assert.match(share.axis,/-150%/);
  for(const debt of classes.filter(s=>s.negative)) assert.ok(share.svg.includes(debt.color));
  const info=distributionBreakdown(all[0],classes,0,false,false);
  assert.match(info,/正资产合计.*100\.0%.*负债.*-112\.4%.*股票空头.*-4\.8%.*其他负余额.*-1\.6%.*总资产（含空头）/s);
  assert.match(distributionBreakdown(inv[0],groups,0,true,false),/股票空头.*-41\.4%.*投资净市值/);
  const investment=distributionPlot(inv,groups,true,false,400);
  assert.match(investment.axis,/-50%/);
  assert.ok(investment.svg.includes(groups.find(s=>s.negative).color));
  assert.equal(distributionScale([inv[1]],true).low,0);
  const noLong=distributionPlot([inv[2]],distributionSeries([inv[2]],true),true,false,240);
  assert.match(noLong.svg,/>—</);
  assert.doesNotMatch(noLong.svg,/NaN|Infinity/);
  const onlyShort=distributionPlot([inv[2]],distributionSeries([inv[2]],true),false,false,240);
  assert.doesNotMatch(onlyShort.svg,/NaN|Infinity/);
  assert.ok(onlyShort.svg.includes(groups.find(s=>s.negative).color));
  assert.equal(JSON.stringify(ledger),before);
});

// 演示账本每月的图中各层与月表交叉核对，包括汇率小数和流水引用。
checkTrends(()=>{
  ledger=loadLedger(JSON.parse(source("assetory-demo-ledger.json")));
  const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-7);
  const keys=monthKeys();
  for(const investment of [false,true]){
    const months=distributionMonths(keys,investment), series=distributionSeries(months,investment);
    months.forEach((m,i)=>{
      const totals=monthTotals(m.key);
      const sum=negative=>series.filter(s=>s.negative===negative).reduce((a,s)=>a+s.values[i],0);
      near(sum(false),investment?totals.longInvestments:totals.positiveAssets);
      const shorts=m.negative.get("股票空头")||0;
      near(sum(false)+shorts,investment?totals.investments:totals.assets);
      if(investment){
        near(sum(false)+sum(true),totals.investments);
      }else{
        near(sum(true)-shorts,totals.liab);
        near(sum(false)+sum(true),m.net);
        near(totals.assets+totals.liab,totals.net);
        near(m.net,totals.net);
      }
    });
  }
  for(const {balance,flows} of Object.values(ledger.months)){
    const ids=new Set(balance.map(r=>r.id));
    for(const flow of flows) for(const id of [flow.fromAssetId,flow.toAssetId]) if(id) assert.ok(ids.has(id));
  }
});

// 组合名称来自账本，合并层可展开，用户自定义的「其他」和特殊字符必须保留。
checkTrends(()=>{
  const names=["其他","A股","美股","债券","股票空头","__proto__","<小组>","", "小组2"];
  const balance=names.map((group,i)=>({cls:"fund",value:100-i,group}));
  ledger={months:{}};
  for(let i=0;i<30;i++){
    const key=(2022+Math.floor(i/12))+"-"+String(1+i%12).padStart(2,"0");
    ledger.months[key]={balance,fxRates:{CNY:1}};
  }
  assert.equal(trendState.view,"profit");
  assert.deepEqual(trendMonthKeys(),monthKeys().slice(-12));
  trendState.win="all";
  const months=distributionMonths(trendMonthKeys(),true), series=distributionSeries(months,true);
  assert.equal(months.length,30);
  assert.equal(series.length,7);
  assert.equal(new Set(series.map(s=>s.color)).size,7);
  assert.deepEqual(series.at(-1).rest,["<小组>","未分组","小组2"]);
  assert.equal(series.reduce((sum,s)=>sum+s.values[0],0),months[0].total);
  const html=distributionBreakdown(months[0],series,0,true,false);
  assert.match(html,/<details>.*&lt;小组&gt;.*未分组.*小组2/s);
  assert.doesNotMatch(html,/<小组>/);
  const single=distributionSeries([months.at(-1)],true);
  assert.deepEqual(single.map(s=>s.color),series.map(s=>s.color));
  assert.doesNotMatch(distributionPlot(months,series,true,false,960).svg,/NaN|Infinity/);
});

// 允许恰好归零和从零开空；禁止一笔交易穿过零仓。
{
  const tx=source("src/js/transactions.js");
  const code=functionSource(tx,"validateFlowCapacity","removeUnreferencedOpenedAssets");
  const context={
    assetByFlow:(month,rec,side)=>month.balance.find(row=>row.id===rec[`${side}AssetId`]),
    holdingFlowAmount:rec=>Number(rec.holdingAmount??rec.amount??0),flowAmount:rec=>Number(rec.amount??0),
    fmtQuantity:value=>String(value),fmtFull:value=>String(value),Error
  };
  vm.createContext(context); vm.runInContext(code,context);
  const validate=(qty,rec)=>vm.runInContext(`validateFlowCapacity({balance:[{id:"s",cls:"stock",qty:${qty}}]},${JSON.stringify(rec)})`,context);
  assert.doesNotThrow(()=>validate(10,{kind:"sell",fromAssetId:"s",qty:10}));
  assert.throws(()=>validate(10,{kind:"sell",fromAssetId:"s",qty:11}),/穿过零仓/);
  assert.doesNotThrow(()=>validate(0,{kind:"sell",fromAssetId:"s",qty:5}));
  assert.doesNotThrow(()=>validate(-10,{kind:"buy",toAssetId:"s",qty:10}));
  assert.throws(()=>validate(-10,{kind:"buy",toAssetId:"s",qty:11}),/穿过零仓/);
}

// 最新 schema 强制显式 opening；规范 demo 可导入、对账并在同步后保持期末数值。
{
  const dummy=new Proxy({dataset:{},style:{},value:"",checked:false,hidden:false,addEventListener(){},querySelector(){return dummy;},querySelectorAll(){return[];}},{get:(target,key)=>key in target?target[key]:()=>{}});
  const context={console,structuredClone,Date,Math,Number,Map,Set,JSON,Error,document:{getElementById:()=>dummy,addEventListener(){}},window:{showOpenFilePicker(){},showDirectoryPicker(){}},alert(){},confirm:()=>true,prompt:()=>null};
  vm.createContext(context);
  vm.runInContext(`${source("src/js/core.js")}\n${source("src/js/transactions.js")}\nthis.api={loadLedger,reconcile,rebuildChildFromParent,applyFlowToBalance};`,context);
  const unsupported={schema:"unsupported-ledger",name:"旧格式",months:{}};
  assert.throws(()=>context.api.loadLedger(unsupported),/版本不受支持/);
  const invalid={schema:"assetory-ledger-v1",name:"缺字段",createdAt:"2026-01-01T00:00:00.000Z",months:{"2026-01":{balance:[],flows:[],fxRates:{CNY:1}}}};
  assert.throws(()=>context.api.loadLedger(invalid),/opening/);
  const demo=JSON.parse(source("assetory-demo-ledger.json"));
  context.ledger=context.api.loadLedger(structuredClone(demo));
  vm.runInContext("ledger=globalThis.ledger",context);
  assert.ok(Object.keys(context.ledger.months).every(key=>Array.isArray(context.ledger.months[key].opening)));
  assert.ok(Object.keys(context.ledger.months).every(key=>context.api.reconcile(key)!==null));
  const before=structuredClone(context.ledger.months["2026-02"].balance);
  context.api.rebuildChildFromParent("2026-01","2026-02");
  const values=rows=>rows.map(row=>[row.id,row.qty??null,row.value??null,row.price??null]);
  assert.deepEqual(values(context.ledger.months["2026-02"].balance),values(before));

  const stock=[{id:"s",cls:"stock",qty:0,value:0}];
  context.api.applyFlowToBalance(stock,{kind:"income",incomeAssetMode:"value",toAssetId:"s",amount:100,qty:null,price:null},1);
  assert.equal(stock[0].qty,0);
  assert.equal(stock[0].value,100);
  const malformed=structuredClone(demo);
  delete malformed.months["2026-01"].flows[0].incomeAssetMode;
  assert.throws(()=>context.api.loadLedger(malformed),/资产计量模式/);

  const missingAssetId=structuredClone(demo);
  delete missingAssetId.months["2026-01"].balance[0].id;
  assert.throws(()=>context.api.loadLedger(missingAssetId),/必填字段 id/);
  const missingFlowId=structuredClone(demo);
  delete missingFlowId.months["2026-01"].flows[0].id;
  assert.throws(()=>context.api.loadLedger(missingFlowId),/必填字段 id/);
  const missingCost=structuredClone(demo);
  delete missingCost.months["2026-01"].balance.find(row=>row.cls==="stock").costBasisCNY;
  assert.throws(()=>context.api.loadLedger(missingCost),/costBasisCNY/);
  const missingMetadata=structuredClone(demo);
  delete missingMetadata.months["2026-01"].revision;
  assert.throws(()=>context.api.loadLedger(missingMetadata),/revision/);
  const wrongEndpoint=structuredClone(demo);
  wrongEndpoint.months["2026-01"].flows.find(flow=>flow.kind==="expense").fromAssetId="stock-voo";
  assert.throws(()=>context.api.loadLedger(wrongEndpoint),/资产类别无效/);
  const invalidOpening=structuredClone(demo);
  invalidOpening.months["2026-01"].opening[0].cls="stock";
  assert.throws(()=>context.api.loadLedger(invalidOpening),/资产类型与期末资产不一致/);
  const openingWithoutCost=structuredClone(demo);
  assert.equal(Object.hasOwn(openingWithoutCost.months["2026-01"].opening.find(row=>row.cls==="stock"),"costBasisCNY"),false);
  assert.doesNotThrow(()=>context.api.loadLedger(openingWithoutCost));
}

// 趋势与月面板统一使用显式期初和上一个实际存在月份。
{
  const trends=source("src/js/trends.js"), ui=source("src/js/ui.js");
  assert.match(trends,/const balance=\(m\?\.opening\|\|\[\]\)/);
  assert.doesNotMatch(trends,/stackedChart|资产规模趋势/);
  assert.match(ui,/const prevKey=previousAvailableMonthKey\(activeMonth\)/);
  assert.doesNotMatch(ui,/const pnlPrevKey=/);
  assert.doesNotMatch(trends,/trendHiddenGroups|__stackHover|__cashHover|cash-hover-col|grp-toggle/);
  assert.doesNotMatch(source("src/js/transactions.js"),/opened=|childValuationAdjustments/);
}

// 演示账本二月转出 14,000 元，到账 1,950 美元，月末折合 14,001 元。
checkTrends(()=>{
  ledger=loadLedger(JSON.parse(source("assetory-demo-ledger.json")));
  const before=JSON.stringify(ledger);
  for(const month of periodAttributions(monthKeys())){
    assert.equal(month.deltas["未解释调整"],undefined);
    const opening=periodOpeningTotals(month.m);
    assert.ok(Math.abs(month.netDelta-(monthTotals(month.m).net-opening.net))<1e-6);
    if(month.m==="2026-02"){
      const usd=month.entries.find(entry=>entry.id==="cash-usd");
      assert.equal(usd.fxImpact,45); // 原有持仓汇兑 44 元，加上本次换汇的 1 元。
      assert.equal(usd.manualAdjustment,0);
    }
  }
  assert.equal(JSON.stringify(ledger),before);
});

// 历史还款按全额本金处理，编辑拆分后只调整本金余额，且利息进入支出。
checkTrends(()=>{
  ledger=newLedger("还款测试");
  const jan=newMonth(), feb=newMonth();
  const cash={id:"c",cls:"cash",name:"现金",currency:"USD",group:"现金",account:"",value:1000};
  const loan={id:"l",cls:"liability",name:"房贷",currency:"USD",group:"房贷",account:"",value:300};
  jan.balance=[cash,loan];
  jan.opening=jan.balance.map(balanceSnapshotRow);
  jan.fxRates.USD=7;
  ledger.months={"2026-01":jan,"2026-02":feb};
  const old={id:"old",kind:"repay",date:"2026-01-05",fromAssetId:"c",toAssetId:"l",currency:"USD",amount:100};
  jan.flows=[old];
  applyFlowToBalance(jan.balance,old,1);
  assert.equal(repaymentPrincipal(old),100);
  assert.equal(cashFlowTotals("2026-01").detail.expense,0);
  assert.doesNotThrow(()=>loadLedger(ledger));

  feb.copiedFrom="2026-01";
  feb.fxRates.USD=8;
  const principalOnly={...old,id:"principal",date:"2026-02-05",amount:200,principalAmount:200,interestAmount:0};
  const interestOnly={...old,id:"interest",date:"2026-02-06",amount:20,principalAmount:0,interestAmount:20};
  assert.doesNotThrow(()=>validateFlowCapacity(jan,{...principalOnly,amount:220,interestAmount:20}));
  assert.throws(()=>validateFlowCapacity(jan,{...principalOnly,amount:201,principalAmount:201}),/本金超过/);
  const expenseInterest={id:"expense-interest",kind:"expense",date:"2026-02-07",fromAssetId:"c",currency:"USD",amount:10,subcat:"利息"};
  feb.flows=[principalOnly,interestOnly,expenseInterest];
  rebuildChildFromParent("2026-01","2026-02");
  assert.deepEqual(feb.balance.map(row=>row.value),[670,0]);
  assert.doesNotThrow(()=>validateFlowCapacity(feb,interestOnly));

  const edited={...old,principalAmount:75,interestAmount:25};
  applyFlowToBalance(jan.balance,old,-1);
  jan.flows[0]=edited;
  applyFlowToBalance(jan.balance,edited,1);
  assert.deepEqual(jan.balance.map(row=>row.value),[900,225]);
  assert.deepEqual(reconcile("2026-01").issues,[]);
  const monthly=cashFlowTotals("2026-01");
  assert.deepEqual([monthly.detail.repay,monthly.detail.expense,monthly.outflow],[525,175,700]);
  const attribution=profitAttribution("2026-01",null);
  assert.equal(attribution.netDelta,-175);
  assert.equal(attribution.deltas["支出"],-175);
  assert.equal(attribution.deltas["未解释调整"],undefined);
  assert.match(flowChangeSummary(edited,jan,"修改后"),/本金 75，利息 25/);
  rebuildChildFromParent("2026-01","2026-02");
  assert.deepEqual(feb.balance.map(row=>row.value),[670,25]);
  assert.deepEqual(reconcile("2026-02").issues,[]);
  assert.equal(profitAttribution("2026-02","2026-01").deltas["未解释调整"],undefined);
  const period=periodProfitDetails(monthKeys());
  assert.equal(period.loans.get("l").repay,2125);
  assert.deepEqual([...period.cashCategories.expense],[["利息",415]]);
  assert.equal(loadLedger(ledger).months["2026-01"].flows[0].interestAmount,25);
  const invalid=structuredClone(ledger);
  invalid.months["2026-01"].flows[0].interestAmount=101;
  assert.throws(()=>loadLedger(invalid),/本金或利息金额无效/);
  applyFlowToBalance(jan.balance,edited,-1);
  assert.deepEqual(jan.balance.map(row=>row.value),[1000,300]);
  const decimal=[{...cash,value:1},{...loan,value:0.1}];
  applyFlowToBalance(decimal,{...old,amount:0.1+0.2,principalAmount:0.1,interestAmount:0.2},1);
  assert.equal(decimal[1].value,0);
});

// 区间明细复用月度归因，合并交易盈亏和资产收益，单列收支与贷款。
checkTrends(()=>{
  const asset={id:"s",name:"股票",group:"美股",cls:"stock",currency:"USD",account:"证券账户",qty:2,price:10};
  const cash={id:"c",name:"测试现金账户",cls:"cash",currency:"CNY",value:100};
  const loan={id:"l",name:"房贷",group:"房贷",cls:"liability",currency:"CNY",value:100.5};
  const dormant={id:"fund",name:"基金",cls:"fund",currency:"CNY",value:40};
  ledger={months:{
    "2026-01":{opening:[{...asset,qty:1},cash,loan],balance:[asset,cash,loan],flows:[],fxRates:{USD:7}},
    "2026-03":{balance:[{...asset,qty:1,price:12},{...cash,value:176},dormant,loan],fxRates:{USD:8},flows:[
      {kind:"sell",fromAssetId:"s",toAssetId:"c",amount:72,currency:"CNY",realizedPnlCNY:16},
      {kind:"assetIncome",fromAssetId:"s",toAssetId:"c",amount:4,currency:"CNY"},
      {kind:"income",toAssetId:"c",amount:10,currency:"USD",subcat:"工资"},
      {kind:"expense",fromAssetId:"c",amount:80,currency:"CNY",subcat:"生活"}
    ]},
    "2026-04":{balance:[{...asset,group:"中概股",qty:0,price:13},{...cash,value:248},{...loan,value:70.5}],fxRates:{USD:8},flows:[
      {kind:"sell",fromAssetId:"s",toAssetId:"c",qty:1,amount:104,currency:"CNY"},
      {kind:"expense",fromAssetId:"c",amount:2,currency:"CNY"},
      {kind:"expense",fromAssetId:"c",amount:5,currency:"CNY",subcat:"生活"},
      {kind:"repay",fromAssetId:"c",toAssetId:"l",amount:30,currency:"CNY"}
    ]}
  }};
  const march=periodProfitDetails(["2026-03"]), item=march.groups.get("资产·美股").get("s");
  assert.deepEqual(item.native,{start:20,end:12,pnl:1.5,realized:2.5});
  assert.deepEqual(item.cny,{start:140,end:96,pnl:32,realized:20});
  const monthly=assetProfitAttribution("2026-03","2026-01").entries.find(entry=>entry.id==="s");
  assert.deepEqual([monthly.pnl,monthly.realized,monthly.unrealized],[32,20,12]);
  assert.deepEqual(march.prices.get("s"),{start:10,direction:1,end:12,endDirection:1});
  assert.match(priceChangeCell(item.row,march.prices.get("s")),/期初 10[.]00 → 期末 12[.]00 USD.*[+]20[.]00%/s);
  assert.deepEqual([...march.cashCategories.income],[["工资",80]]);
  assert.deepEqual([...march.cashCategories.expense],[["生活",80]]);
  const range=periodProfitDetails(["2026-03","2026-04"]);
  const stock=range.groups.get("资产·美股").get("s"), fund=range.groups.get("资产·基金").get("fund");
  const regrouped=range.groups.get("资产·中概股").get("s");
  assert.deepEqual(stock.cny,{start:140,end:0,pnl:32,realized:20});
  assert.deepEqual(regrouped.cny,{start:0,end:0,pnl:8,realized:34});
  assert.deepEqual(regrouped.native,{start:0,end:0,pnl:1,realized:3});
  assert.equal(regrouped.estimated,true);
  assert.equal(regrouped.incomplete,false);
  const april=periodProfitDetails(["2026-04"]).groups.get("资产·中概股").get("s");
  assert.equal(april.native.pnl,1);
  assert.equal(april.native.realized,1);
  assert.equal(range.groups.has("负债·房贷"),false);
  const {start,end,repay}=range.loans.get("l");
  assert.deepEqual([start,end,repay],[100.5,70.5,30]);
  assert.equal(assetProfitAttribution("2026-04","2026-03").rowPnl.l,0);
  assert.equal(range.groups.has("资产·现金"),false);
  assert.deepEqual([fund.native.start,fund.native.end],[0,0]);
  assert.deepEqual([...range.cashCategories.expense],[["生活",85],["未分类",2]]);
  renderTrendDetails(["2026-03","2026-04"]);
  const html=$("trendDetailsBody").innerHTML;
  assert.match(html,/美股小计/);
  assert.match(html,/中概股小计/);
  assert.match(html,/期初<.*期末<.*单价变化<.*区间收益</s);
  assert.doesNotMatch(html,/交易总额/);
  assert.match(html,/期初 10[.]00 → 末笔成交 13[.]00 USD.*[+]30[.]00%/s);
  assert.match(html,/根据市值及申赎金额，按申赎时估值比例推算单价变化/);
  assert.match(html,/负债与还款.*区间已还本金.*房贷/s);
  assert.ok(html.includes('<span>101</span><span class="currency-code">CNY</span>'));
  assert.ok(html.includes('<span>20</span><span class="currency-code">USD</span>'));
  assert.ok(html.includes('<span>+20</span><span class="currency-code">CNY</span>'));
  assert.ok(html.includes('title="股票 · 证券账户">股票<small> · 证券账户</small>'));
  assert.doesNotMatch(html,/测试现金账户|资产收益 [<]| · 交易/);
  const categories=html.slice(html.indexOf('<div class="detail-cash-grid">'));
  assert.match(categories,/收入分类.*工资.*[+]80<.*收入合计/s);
  assert.match(categories,/支出分类.*生活.*-85<.*支出合计.*-87</s);
  assert.match(html,/按所选区间的期初价格和汇率估算/);
  assert.doesNotMatch(html,/部分卖出缺少成本或可用的期初价格/);
  assert.equal(periodProfitDetails(["2026-01"]).groups.get("资产·美股").get("s").cny.start,70);

  const sale=ledger.months["2026-04"].flows[0];
  sale.costReductionCNY=90;
  const knownCost=periodProfitDetails(["2026-04"]).groups.get("资产·中概股").get("s");
  assert.deepEqual([knownCost.cny.realized,knownCost.estimated,knownCost.incomplete],[14,false,false]);
  // 人民币成本已知，原币按期初价估算，清仓后不留下汇兑差额。
  assert.equal(knownCost.native.realized,1);
  assert.equal(knownCost.estimatedNative,true);
  delete sale.costReductionCNY;
  delete sale.qty;
  const missingQuantity=periodProfitDetails(["2026-04"]).groups.get("资产·中概股").get("s");
  assert.equal(missingQuantity.incomplete,true);
});

// 空头以负持仓计价，区间期初已有空仓按期初市值计算回补差额。
checkTrends(()=>{
  const stock={id:"s",name:"空头",group:"美股",cls:"stock",currency:"USD",qty:0,price:100};
  const cash={id:"c",name:"现金",cls:"cash",currency:"USD",value:0};
  const balance=(qty,price,value)=>[{...stock,qty,price},{...cash,value}];
  ledger={months:{
    "2026-01":{opening:[stock,cash],balance:balance(-10,90,1000),fxRates:{USD:7},flows:[
      {kind:"sell",fromAssetId:"s",toAssetId:"c",qty:10,price:100,amount:1000,currency:"USD"}
    ]},
    "2026-02":{balance:balance(-6,70,680),fxRates:{USD:8},flows:[
      {kind:"buy",fromAssetId:"c",toAssetId:"s",qty:4,price:80,amount:320,currency:"USD",realizedPnlCNY:240}
    ]},
    "2026-03":{balance:balance(0,110,80),fxRates:{USD:8},flows:[
      {kind:"buy",fromAssetId:"c",toAssetId:"s",qty:6,price:100,amount:600,currency:"USD"}
    ]}
  }};
  const pnl=(...keys)=>periodProfitDetails(keys).groups.get("资产·美股").get("s");
  const jan=pnl("2026-01");
  assert.deepEqual(jan.native,{start:0,end:-900,pnl:100,realized:0});
  assert.equal(jan.incomplete,false);
  const quote=keys=>periodProfitDetails(keys).prices.get("s");
  assert.match(priceChangeCell(stock,quote(["2026-01"])),/首笔成交 100[.]00 → 期末 90[.]00 USD.*[+]10[.]00%/s);
  const feb=pnl("2026-02");
  assert.deepEqual(feb.native,{start:-900,end:-420,pnl:160,realized:40});
  assert.deepEqual(feb.cny,{start:-6300,end:-3360,pnl:380,realized:-40});
  const march=pnl("2026-03");
  assert.deepEqual(march.native,{start:-420,end:0,pnl:-180,realized:-180});
  assert.match(priceChangeCell(stock,quote(["2026-03"])),/期初 70[.]00 → 末笔成交 100[.]00 USD.*-42[.]86%/s);
  const all=pnl("2026-01","2026-02","2026-03");
  assert.deepEqual(all.native,{start:0,end:0,pnl:80,realized:80});
  assert.deepEqual(all.cny,{start:0,end:0,pnl:-360,realized:-360});
  // 旧账本使用负卖出回补，计算与买入相同，不能改写流水。
  const cover=ledger.months["2026-03"].flows[0];
  Object.assign(cover,{kind:"sell",fromAssetId:"s",toAssetId:"c",qty:-6,amount:-600});
  assert.deepEqual(pnl("2026-03"),march);
  assert.deepEqual(pnl("2026-01","2026-02","2026-03"),all);
  assert.equal(cover.qty,-6);
  const {detail,inflow,outflow}=cashFlowTotals("2026-03");
  assert.deepEqual([detail.buy,detail.sell,inflow,outflow],[4800,0,0,4800]);
  assert.match(priceChangeCell(stock,quote(["2026-03"])),/期初 70[.]00 → 末笔成交 100[.]00 USD.*-42[.]86%/s);

  // 区间内建仓，原币使用实际成交成本，人民币使用各月汇率。
  ledger.months["2026-01"]= {opening:[stock,cash],balance:balance(10,90,-800),fxRates:{USD:7},flows:[
    {kind:"buy",fromAssetId:"c",toAssetId:"s",qty:10,price:80,amount:800,currency:"USD"}
  ]};
  ledger.months["2026-02"]={balance:balance(0,90,100),fxRates:{USD:8},flows:[
    {kind:"sell",fromAssetId:"s",toAssetId:"c",qty:10,price:90,amount:900,currency:"USD",costReductionCNY:5600}
  ]};
  const closed=pnl("2026-01","2026-02");
  assert.deepEqual([closed.native.realized,closed.cny.realized,closed.estimated],[100,1600,false]);
  assert.match(priceChangeCell(stock,quote(["2026-01","2026-02"])),/首笔成交 80[.]00 → 末笔成交 90[.]00 USD.*[+]12[.]50%/s);
  // 修改买入记录后，卖出流水上缓存的旧成本不能覆盖区间内的实际成本。
  ledger.months["2026-02"].flows[0].costReductionCNY=6200;
  assert.equal(pnl("2026-01","2026-02").cny.realized,1600);
  const single={price:2,date:"2026-03-01"};
  assert.match(priceChangeCell(stock,{firstTrade:single,lastTrade:single}),/首笔成交 2[.]00 → 期末无价格 - USD/);
  assert.doesNotMatch(priceChangeCell(stock,{firstTrade:single,lastTrade:single}),/0[.]00%/);

  // 基金期初 100，涨至 120 后赎回一半，再清仓。缩短窗口后成本随期初重置。
  const fund=value=>({id:"f",name:"组合",cls:"fund",currency:"CNY",value});
  const redemption={kind:"sell",fromAssetId:"f",toAssetId:"c",amount:60,currency:"CNY"};
  ledger.months={
    "2026-01":{opening:[fund(100),cash],balance:[fund(120),cash],fxRates:{CNY:1},flows:[]},
    "2026-02":{balance:[fund(60),cash],fxRates:{CNY:1},flows:[redemption]},
    "2026-03":{balance:[fund(0),cash],fxRates:{CNY:1},flows:[redemption]}
  };
  const result=keys=>periodProfitDetails(keys).groups.get("资产·基金").get("f");
  assert.equal(result(monthKeys().slice(0,2)).native.realized,10);
  assert.equal(result(["2026-02"]).native.realized,0);
  const redeemed=result(monthKeys());
  assert.deepEqual([redeemed.native.realized,redeemed.estimated,redeemed.incomplete],[20,true,false]);
  const fundChange=keys=>periodProfitDetails(keys).prices.get("f");
  assert.match(priceChangeCell(fund(0),fundChange(monthKeys())),/[+]20[.]00%/);
  assert.equal(fundChange(["2026-02"]).factor,1);
  ledger.months["2026-03"].flows.push({kind:"assetIncome",fromAssetId:"f",toAssetId:"c",amount:10000.6,currency:"CNY"});
  assert.match(priceChangeCell(fund(0),fundChange(monthKeys())),/[+]20[.]00%/);
  renderTrendDetails(monthKeys().slice(0,2));
  assert.doesNotMatch($("trendDetailsBody").innerHTML,/<td>—/);
  renderTrendDetails(monthKeys());
  assert.match($("trendDetailsBody").innerHTML,/[+]10,021</);

  // 未单列估值的历史赎回，按卖出前推算市值分摊成本。
  ledger.months={
    "2026-01":{opening:[fund(100),cash],balance:[fund(60),cash],fxRates:{CNY:1},flows:[redemption]},
    "2026-02":{balance:[fund(0),cash],fxRates:{CNY:1},flows:[redemption]}
  };
  const partial=result(["2026-01"]);
  assert.deepEqual([partial.native.pnl,partial.native.realized],[20,10]);
  assert.match(priceChangeCell(fund(60),fundChange(["2026-01"])),/≈[+]20[.]00%/);
  assert.equal(result(monthKeys()).native.realized,20);
  assert.match(priceChangeCell(fund(0),fundChange(monthKeys())),/≈[+]20[.]00%/);

  // 显式估值发生在赎回之后时，只影响剩余份额。
  ledger.months["2026-01"].flows.push({kind:"valuation",toAssetId:"f",amount:20,currency:"CNY"});
  assert.equal(result(["2026-01"]).native.realized,0);
  assert.match(priceChangeCell(fund(60),fundChange(["2026-01"])),/[+]50[.]00%/);
  assert.equal(result(monthKeys()).native.realized,20);

  // 补录较早的估值后，按实际日期分摊，不能原地重排账本。
  const janFlows=ledger.months["2026-01"].flows;
  redemption.date="2026-01-20";
  janFlows[1].date="2026-01-02";
  assert.equal(result(["2026-01"]).native.realized,10);
  assert.match(priceChangeCell(fund(60),fundChange(["2026-01"])),/[+]20[.]00%/);
  assert.equal(janFlows[0],redemption);
  // 市场估值只计入基金盈亏，不重复计入其它贡献。
  ledger.months["2026-01"].balance[1]={...cash,value:60,currency:"CNY"};
  const attribution=profitAttribution("2026-01",null);
  assert.equal(attribution.rowPnl.f,20);
  assert.equal(attribution.deltas["资产·基金"],20);
  assert.equal(attribution.deltas["其它贡献"]||0,0);
  assert.equal(attribution.netDelta,20);
});

// 跨币种结算差额只进入人民币收益，非现金股票收入也可以提供首笔价格。
checkTrends(()=>{
  const stock={id:"s",name:"股票",cls:"stock",qty:0,price:120,currency:"CNY"};
  const cash={id:"c",name:"现金",cls:"cash",currency:"USD",value:0};
  const grant={kind:"income",nonCashIncome:true,incomeAssetMode:"quantity",toAssetId:"s",qty:1,amount:100,price:100,currency:"CNY"};
  const sale={kind:"sell",fromAssetId:"s",toAssetId:"c",qty:1,price:120,holdingAmount:120,amount:18,currency:"USD",costReductionCNY:100};
  const month={opening:[stock,cash],balance:[{...stock,qty:1},cash],fxRates:{CNY:1,USD:7},flows:[grant]};
  ledger={months:{"2026-01":month}};
  assert.match(priceChangeCell(stock,periodProfitDetails(monthKeys()).prices.get("s")),/[+]20[.]00%/);
  assert.equal(cashFlowTotals("2026-01").inflow,0);
  month.balance=[stock,{...cash,value:18}];
  month.flows.push(sale);
  const {native,cny}=periodProfitDetails(monthKeys()).groups.get("资产·股票").get("s");
  assert.deepEqual([native.pnl,native.realized,cny.pnl,cny.realized],[20,20,26,26]);
});

// 内部估值记录不渲染；普通业务流水仍渲染。
{
  const ui=source("src/js/ui.js");
  const code=functionSource(ui,"renderFlowRows","renderFxBar");
  const context={
    ledger:{months:{"2026-02":{balance:[],flows:[{id:"internal-value",kind:"valuation",date:"2026-02-28",amount:20,currency:"CNY"},{id:"visible-income",kind:"income",date:"2026-02-28",amount:10,currency:"CNY"}]}}}, activeMonth:"2026-02",
    isInternalFlow:flow=>flow.kind==="valuation", FLOW_TYPES:{valuation:{name:"手工估值调整"},income:{name:"收入"}}, assetLabel:id=>id,
    escapeHTML:String, escapeAttr:String, moneyCell:(value,currency)=>`${value} ${currency}`, fmtQuantity:String, fmtPrice:String, fmtFull:String,
    repaymentPrincipal:flow=>flow.principalAmount, repaymentInterest:flow=>flow.interestAmount
  };
  vm.createContext(context); vm.runInContext(code,context);
  const html=vm.runInContext("renderFlowRows()",context);
  assert.doesNotMatch(html,/internal-value|>20 CNY</);
  assert.match(html,/visible-income/);
  assert.match(html,/>10 CNY</);
  const detailCases=[
    [{kind:"buy",amount:100,qty:2,price:50},"2 × 50 CNY"],
    [{kind:"sell",amount:700,qty:2,price:50,holdingAmount:100,holdingCurrency:"USD"},"2 × 50 USD · 原币 100 USD"],
    [{kind:"income",amount:100,qty:2,price:50},"2 × 50 CNY"],
    [{kind:"assetIncome",amount:700,holdingAmount:100,holdingCurrency:"USD"},"原币 100 USD"],
    [{kind:"transfer",amount:700,toAmount:100,toCurrency:"USD"},"到账 100 USD"],
    [{kind:"repay",amount:700,principalAmount:600,interestAmount:100},"本金 600 · 利息 100"],
    [{kind:"expense",amount:100},""]
  ];
  for(const [flow,detail] of detailCases){
    context.ledger.months["2026-02"].flows=[{...flow,id:"test",date:"2026-02-28",currency:"CNY",note:"手填备注"}];
    const row=vm.runInContext("renderFlowRows()",context);
    assert.ok(row.includes(`>${flow.amount} CNY</td>`));
    if(flow.kind==="transfer") assert.equal(row.match(/flow-transfer/g).length,2);
    else assert.doesNotMatch(row,/flow-transfer/);
    assert.ok(row.includes(detail?`<td><span class="mut flow-detail">${detail}</span><br>手填备注</td>`:"<td>手填备注</td>"));
  }
}

// 完整金额保留小数，币种文本进入 HTML 前必须转义。
{
  const core=source("src/js/core.js");
  const format=functionSource(core,"fmtFull","fmtCompact");
  const money=functionSource(core,"moneyCell","setStatus");
  const context={escapeHTML:value=>String(value).replaceAll("<","&lt;")}; vm.createContext(context); vm.runInContext(format+money,context);
  assert.equal(vm.runInContext("fmtFull(1234.56)",context),"1,234.56");
  assert.match(vm.runInContext('moneyCell(1,"<img>",String)',context),/&lt;img>/);
}


// 真实事务入口：同月补录、编辑、删除与跨月重放共享算法，且整笔只持久化一次。
function checkWorkflow(test){
  const elements=new Map();
  const getElement=id=>{
    if(!elements.has(id)) elements.set(id,{id,dataset:{},style:{},value:"",checked:false,hidden:false,listeners:{},options:[],
      addEventListener(name,fn){this.listeners[name]=fn;},querySelector(){return getElement("child");},querySelectorAll(){return[];}});
    return elements.get(id);
  };
  const context={assert,source,structuredClone,console:{error(){},warn(){}},document:{getElementById:getElement,addEventListener(){}},
    window:{addEventListener(){}},alert:message=>context.alerts.push(message),alerts:[],confirm:()=>true,prompt:()=>null};
  const modules=["core","storage","transactions","quotes","trends","ui"].map(name=>source(`src/js/${name}.js`));
  return vm.runInNewContext([...modules,`(async()=>{
    let writes=0, failWrite=false, trendRenders=0;
    globalThis.persist=async()=>{ writes++; if(failWrite) throw new Error("模拟写入失败"); };
    renderMonthTabs=()=>{}; renderMonthPanel=()=>{}; renderTrend=()=>{ trendRenders++; };
    const requestQuotes=requestNeededQuotes;
    requestNeededQuotes=async()=>{};
    const row=(id,cls,fields)=>({id,cls,name:id,account:"",group:"测试",currency:"CNY",...fields});
    const cash=(value)=>row("c","cash",{value});
    const addRoot=(key,rows)=>{
      const m=newMonth(); m.balance=rows; m.opening=rows.map(balanceSnapshotRow); ledger.months={[key]:m}; activeMonth=key; return m;
    };
    const by=(key,id)=>ledger.months[key].balance.find(r=>r.id===id);
    const event=(kind,id,date,fields)=>({kind,id,date,currency:"CNY",amount:0,...fields});
    const expense=(id,date,amount)=>event("expense",id,date,{fromAssetId:"c",amount});
    const inventory=(id,date,targetValue,toAssetId="c")=>event("valuation",id,date,{toAssetId,targetValue});
    await (${test})();
  })()`].join("\n"),context);
}

await checkWorkflow(async()=>{
  ledger=newLedger("盘点");
  const key="2025-11", next="2025-12", end="2026-01";
  const first=addRoot(key,[cash(100),row("f","fund",{value:100,costBasisCNY:80}),row("l","liability",{value:100}),row("h","fixed",{value:200,costBasisCNY:200})]);
  await createMonth(next); await createMonth(end);
  const startWrites=writes;
  assert.ok(await transact("盘点与支出",()=>{
    first.flows.push(inventory("p1",key+"-10",100),expense("e1",key+"-17",10),inventory("p2",key+"-20",95),expense("e2",key+"-25",5));
    first.flows.push(inventory("fund",key+"-10",100,"f"),inventory("loan",key+"-10",100,"l"),inventory("home",key+"-10",200,"h"));
  }));
  assert.equal(writes,startWrites+1);
  assert.equal(by(end,"c").value,90);
  assert.deepEqual(first.flows.slice(0,4).map(f=>f.amount),[0,10,5,5]);
  assert.ok(await transact("补录",()=>{
    first.flows.push(expense("before",key+"-02",30),expense("between",key+"-15",20),expense("after",key+"-22",4));
    first.flows.push(event("buy","fund-buy",key+"-02",{fromAssetId:"c",toAssetId:"f",amount:30}),
      event("repay","loan-pay",key+"-02",{fromAssetId:"c",toAssetId:"l",amount:20,principalAmount:15,interestAmount:5}));
  }));
  assert.equal(by(key,"c").value,86);
  assert.equal(first.flows.find(f=>f.id==="p1").amount,80);
  assert.equal(first.flows.find(f=>f.id==="p2").amount,25);
  assert.equal(by(end,"c").value,86);
  assert.equal(by(end,"l").value,100);
  assert.equal(by(end,"f").value,100);
  assert.equal(by(end,"h").value,200);
  assert.equal(by(end,"f").costBasisCNY,110);
  assert.equal(cashFlowTotals(key).detail.expense,74);
  assert.equal(cashFlowTotals(key).detail.repay,15);
  assert.deepEqual(reconcile(key).issues,[]);
  // 旧盘点仍为相对差额；同日新增流水保存于盘点之后。
  assert.ok(await transact("同日补录",()=>first.flows.push(expense("same",key+"-20",3))));
  assert.equal(by(end,"c").value,83);
  activeMonth=key;
  await deleteFlow("after");
  assert.equal(by(end,"c").value,87);
  assert.ok(await transact("编辑日期",()=>{ first.flows.find(f=>f.id==="same").date=key+"-01"; }));
  assert.equal(by(end,"c").value,90);
  assert.ok(trendRenders>=5);
  assert.doesNotThrow(()=>loadLedger(ledger));
  const bad=structuredClone(ledger); bad.months[key].flows[0].targetValue="bad";
  assert.throws(()=>loadLedger(bad),/盘点目标值无效/);
});

await checkWorkflow(async()=>{
  ledger=newLedger("历史买卖");
  const jan="2025-01", feb="2025-02", mar="2025-03";
  addRoot(jan,[cash(1000),row("s","stock",{qty:0,price:10,costBasisCNY:0})]);
  const buy=event("buy","buy",jan+"-20",{fromAssetId:"c",toAssetId:"s",amount:100,qty:10,price:10});
  await transact("买入",()=>ledger.months[jan].flows.push(buy));
  await createMonth(feb);
  const sell=event("sell","sell",feb+"-15",{fromAssetId:"s",toAssetId:"c",amount:75,qty:5,price:15});
  await transact("卖出",()=>{
    ledger.months[feb].flows.push(sell); by(feb,"s").price=20; ledger.months[feb].fxRates.USD=7.6;
  });
  await createMonth(mar);
  assert.equal(by(feb,"s").costBasisCNY,50);
  assert.equal(sell.realizedPnlCNY,25);
  assert.ok(await transact("修改历史买入",()=>{ buy.amount=200; buy.price=20; }));
  assert.equal(by(feb,"s").costBasisCNY,100);
  assert.equal(sell.realizedPnlCNY,-25);
  assert.equal(by(mar,"s").qty,5);
  assert.equal(by(feb,"s").price,20);
  assert.equal(ledger.months[feb].fxRates.USD,7.6);
  const before=JSON.stringify(ledger), count=writes;
  assert.equal(await transact("冲突",()=>{ ledger.months[jan].flows[0].qty=2; }),false);
  assert.equal(JSON.stringify(ledger),before);
  assert.equal(writes,count);
  assert.match(alerts.at(-1),/2025-02.*穿过零仓.*回滚/);
  failWrite=true;
  assert.equal(await transact("写失败",()=>{ ledger.months[jan].flows[0].amount=120; }),false);
  assert.equal(JSON.stringify(ledger),before);
  assert.match(alerts.at(-1),/模拟写入失败.*回滚/);
});

await checkWorkflow(async()=>{
  ledger=newLedger("月份");
  assert.deepEqual(monthKeys(),[localMonthKey()]);
  assert.equal(localMonthKey(new Date(2025,11,31,23,59)),"2025-12");
  assert.equal(localMonthKey(new Date(2026,0,1,0,0)),"2026-01");
  const old="2020-12", middle="2021-01", today=localMonthKey();
  addRoot(old,[cash(100)]);
  await prepareLedgerMonth();
  assert.deepEqual(monthKeys(),[old,today]);
  assert.equal(ledger.months[today].copiedFrom,old);
  assert.deepEqual(ledger.months[today].flows,[]);
  assert.equal(by(today,"c").value,100);
  const count=writes;
  await prepareLedgerMonth();
  assert.equal(writes,count);
  await createMonth(middle);
  assert.equal(ledger.months[today].copiedFrom,middle);
  const future=newMonth(); ledger.months["9999-01"]=future;
  delete ledger.months[today];
  await prepareLedgerMonth();
  assert.equal(ledger.months[today],undefined);
  demoMode=true; delete ledger.months["9999-01"];
  await prepareLedgerMonth();
  assert.equal(ledger.months[today],undefined);
});

await checkWorkflow(async()=>{
  ledger=newLedger("旧账本");
  const jan="2025-01",feb="2025-02";
  const first=addRoot(jan,[cash(100),row("f","fund",{value:100,costBasisCNY:100})]);
  await createMonth(feb);
  const oldVal=event("valuation","old",feb+"-28",{toAssetId:"c",amount:15});
  await transact("旧估值",()=>ledger.months[feb].flows.push(oldVal));
  assert.ok(await transact("历史修改",()=>first.flows.push(expense("e",jan+"-01",10))));
  assert.equal(by(feb,"c").value,105);
  assert.equal(oldVal.amount,15);
  assert.equal(oldVal.targetValue,undefined);
  // 直接修改分组不产生盘点；明确确认相同余额会新增零额盘点。
  activeMonth=feb;
  openAssetDialog(0);
  $("adGroup").value="更新分组";
  await $("btnAssetOk").listeners.click();
  assert.equal(ledger.months[feb].flows.length,1);
  assert.equal($("f-value").style.display,"none");
  assert.doesNotMatch(source("src/js/ui.js"),/openPriceEditor|priceOnly|adConfirmValue/);
  inventoryEditor={account:ledger,key:feb,drafts:new Map([["c","105"]]),confirmed:new Set(["c"])};
  assert.ok(await saveInventory());
  const records=inventoryRecords(ledger.months[feb]);
  assert.equal(records[0].relative,true);
  assert.equal(records[0].before,null);
  assert.match(renderInventoryHistory(records),/旧相对调整.*未记录/s);
  assert.equal(records[1].before,105);
  assert.equal(ledger.months[feb].flows.at(-1).targetValue,105);
  assert.equal(ledger.months[feb].flows.at(-1).amount,0);
  assert.equal(renderFxBar(),"");
  assert.doesNotMatch(source("src/index.template.html"),/trendRefresh|刷新趋势|btnSyncNext|btnSyncAll/);
  assert.doesNotMatch(source("src/js/ui.js"),/renderCopyBanner|renderMonthMeta|KB\$/);
});

await checkWorkflow(async()=>{
  ledger=newLedger("行情");
  const key=localMonthKey(), previous=previousMonthKey(key);
  const stock=id=>row(id,"stock",{qty:2,price:20,costBasisCNY:40,auto:true,market:"us",symbol:"AAPL",currency:"USD",priceStatus:"pending"});
  addRoot(previous,[cash(100)]);
  await createMonth(key);
  await transact("添加自动资产",()=>{
    const month=ledger.months[key];
    for(const asset of [stock("s1"),stock("s2"),row("usd","cash",{currency:"USD",value:20}),row("hkd","cash",{currency:"HKD",value:30})]){
      month.balance.push(asset); month.opening.push(balanceSnapshotRow(asset));
    }
    month.fxRates.USD=7;
  });
  assert.equal(ledger.months[key].fxRates.HKD,undefined);
  assert.match(renderFxBar(),/HKD 待填写/);
  assert.match(renderFxBar(),/暂按 1:1 估算/);
  let stockCalls=0, fxCalls=0, resolveStock, resolveFx;
  fetchStockUpdate=()=>{ stockCalls++; return new Promise(resolve=>{resolveStock=resolve;}); };
  fetchFxRates=(currencies,month)=>{
    fxCalls++; assert.equal(month,key); assert.deepEqual(currencies,["USD","HKD"]);
    return new Promise(resolve=>{resolveFx=resolve;});
  };
  requestNeededQuotes=requestQuotes;
  const first=requestNeededQuotes(key), duplicate=requestNeededQuotes(key);
  await duplicate;
  assert.equal(stockCalls,1); assert.equal(fxCalls,1);
  await transact("手工确认",()=>{
    const asset=by(key,"s1"); asset.price=22; asset.manualPriceAt=key; asset.priceStatus="manual";
    const fx=ledger.months[key].fxRates; fx.USD=7.2; fx._status={USD:"manual"};
  });
  activeMonth=previous;
  resolveStock({price:25,priceAt:ymd(new Date()),date:ymd(new Date())});
  resolveFx({rates:{USD:7.5,HKD:0.9},date:ymd(new Date())});
  await first;
  assert.equal(by(key,"s1").price,22);
  assert.equal(by(key,"s2").price,25);
  assert.equal(ledger.months[key].fxRates.USD,7.2);
  assert.equal(ledger.months[key].fxRates.HKD,0.9);
  assert.equal(ledger.months[previous].fxRates.USD,undefined);
  assert.equal(activeMonth,previous);
  await requestNeededQuotes(key);
  assert.equal(stockCalls,1); assert.equal(fxCalls,1);
  // 请求进行中切换账本，结果不得写入同名月份或资产 ID。
  await transact("需重试",()=>{by(key,"s2").priceStatus="pending";});
  const oldLedger=ledger, request=requestNeededQuotes(key,{fx:false});
  ledger=newLedger("其他账本"); addRoot(key,[stock("s2")]);
  resolveStock({price:99,priceAt:ymd(new Date()),date:ymd(new Date())});
  await request;
  assert.equal(by(key,"s2").price,20);
  assert.equal(oldLedger.months[key].balance.find(row=>row.id==="s2").price,25);
});

await checkWorkflow(async()=>{
  ledger=newLedger("离线");
  const key=localMonthKey();
  const month=addRoot(key,[row("s","stock",{qty:1,price:10,costBasisCNY:10,auto:true,market:"us",symbol:"AAPL",priceStatus:"pending"}),
    row("usd","cash",{value:20,currency:"USD"}),row("hkd","cash",{value:30,currency:"HKD"})]);
  month.fxRates.USD=7;
  fetchStockUpdate=async()=>{throw new Error("offline");};
  fetchFxRates=async()=>{throw new Error("offline");};
  requestNeededQuotes=requestQuotes;
  await requestNeededQuotes(key);
  assert.equal(by(key,"s").price,10);
  assert.equal(by(key,"s").priceStatus,"warn");
  assert.equal(month.fxRates.USD,7);
  assert.equal(month.fxRates.HKD,undefined);
  assert.equal(month.fxRates._status.HKD,"warn");
  assert.deepEqual(unconfirmedCurrencies(key),["USD","HKD"]);
  let retried=0;
  fetchFxRates=async()=>{retried++; return {rates:{USD:7.1,HKD:0.91},date:ymd(new Date())};};
  await requestNeededQuotes(key,{stocks:false});
  assert.equal(retried,0);
  await requestNeededQuotes(key,{stocks:false,retry:true});
  assert.equal(retried,1);
  assert.deepEqual(unconfirmedCurrencies(key),[]);
  demoMode=true;
  await requestNeededQuotes(key);
  assert.equal(retried,1);
});

await checkWorkflow(async()=>{
  ledger=newLedger("short replay");
  const jan="2025-01", feb="2025-02";
  addRoot(jan,[cash(1000),row("s","stock",{qty:0,price:10,costBasisCNY:0})]);
  await transact("short",()=>ledger.months[jan].flows.push(event("sell","short",jan+"-01",{fromAssetId:"s",toAssetId:"c",amount:100,qty:10,price:10})));
  await createMonth(feb);
  const cover=event("sell","legacy-cover",feb+"-03",{fromAssetId:"s",toAssetId:"c",amount:-60,qty:-6,price:10});
  await transact("legacy cover",()=>ledger.months[feb].flows.push(cover));
  assert.equal(by(feb,"s").qty,-4);
  assert.equal(by(feb,"s").costBasisCNY,40);
  assert.equal(cover.realizedPnlCNY,0);
  await transact("earlier short cost",()=>{ledger.months[jan].flows[0].amount=120;});
  assert.equal(by(feb,"s").costBasisCNY,48);
  assert.equal(cover.realizedPnlCNY,12);
  assert.equal(cover.qty,-6);
  assert.deepEqual(reconcile(feb).issues,[]);
});

await checkWorkflow(async()=>{
  ledger=newLedger("legacy balance and deletion");
  const jan="2025-01",feb="2025-02",mar="2025-03";
  const root=addRoot(jan,[cash(100),row("f","fund",{value:100,costBasisCNY:80})]);
  // An older ledger may contain an implicit relative fund adjustment.
  root.balance[1].value=110;
  await transact("首次确认",()=>recordInventory(by(jan,"f"),110));
  assert.equal(root.flows[0].amount,0);
  await transact("再次盘点",()=>recordInventory(by(jan,"f"),112));
  assert.equal(root.flows[1].amount,2);
  await transact("撤销首次",()=>reviseInventory(inventoryRecords(root)[0],null));
  assert.equal(root.flows[0].amount,2);
  await transact("撤销末次",()=>reviseInventory(inventoryRecords(root)[0],null));
  assert.equal(by(jan,"f").value,110);
  await createMonth(feb);
  await transact("historical expense",()=>root.flows.push(expense("expense",jan+"-04",5)));
  assert.equal(by(jan,"f").value,110);
  assert.equal(by(feb,"f").value,110);
  await transact("open stock",()=>{
    root.balance.push(row("s","stock",{qty:0,price:10,costBasisCNY:0,openedThisMonth:true}));
    root.flows.push(event("buy","opened",jan+"-10",{fromAssetId:"c",toAssetId:"s",qty:5,amount:50,price:10}));
  });
  await createMonth(mar);
  await transact("sale",()=>ledger.months[feb].flows.push(event("sell","sold",feb+"-12",{fromAssetId:"s",toAssetId:"c",qty:2,amount:20,price:10})));
  activeMonth=jan;
  const before=JSON.stringify(ledger);
  await deleteFlow("opened");
  assert.equal(JSON.stringify(ledger),before);
  assert.match(alerts.at(-1),/流水引用的资产不存在/);
  activeMonth=feb; await deleteFlow("sold");
  activeMonth=jan; await deleteFlow("opened");
  assert.equal(by(jan,"s"),undefined);
  assert.equal(by(feb,"s"),undefined);
  assert.equal(by(mar,"s"),undefined);
  assert.equal(by(mar,"c").value,95);
});

await checkWorkflow(async()=>{
  ledger=newLedger("流水日期");
  const today=localMonthKey();
  addRoot(today,[cash(100)]);
  openFlowDialog(null);
  assert.equal($("fdDate").value,ymd(new Date()));
  assert.equal(manualValuationDate("2025-02"),"2025-02-28");
  const key="2024-02",month=addRoot(key,[cash(100),row("other","cash",{value:100})]);
  month.flows.push(expense("before",key+"-15",10),inventory("v",key+"-15",90));
  openFlowDialog(null);
  assert.equal($("fdDate").value,"2024-02-29");
  $("fdDate").value=key+"-14"; $("fdFrom").value="c"; refreshInventoryHint();
  assert.equal($("fdInventoryHint").hidden,false);
  $("fdFrom").value="other"; refreshInventoryHint();
  assert.equal($("fdInventoryHint").hidden,true);
  $("fdFrom").value="c"; $("fdDate").value=key+"-15"; refreshInventoryHint();
  assert.equal($("fdInventoryHint").hidden,true);
  openFlowDialog("before");
  assert.equal($("fdDate").value,key+"-15");
  assert.equal($("fdInventoryHint").hidden,false);
  $("fdDate").value="";
  assert.throws(()=>buildFlowDraft(),/日期/);
});

await checkWorkflow(async()=>{
  ledger=newLedger("交易建仓");
  const key="2025-01",month=addRoot(key,[cash(1000)]);
  for(const side of ["Buy","Sell"]){
    openAssetDialog(null); $("adName").value=side;
    $("adQty").value="2"; $("adPrice").value="100";
    $("ad"+side).listeners.click();
    assert.equal($("niName").value,side);
    const buy=side==="Buy";
    assert.equal($(buy?"fdTo":"fdFrom").value,"__new__");
    $(buy?"fdFrom":"fdTo").value="c";
    assert.equal($("fd-liquidate").hidden,true);
    const count=writes;
    await $("btnFlowOk").listeners.click();
    assert.equal(writes,count+1);
    assert.equal(month.balance.at(-1).qty,buy?2:-2);
    assert.equal(month.balance.at(-1).costBasisCNY,200);
    assert.equal(by(key,"c").value,buy?800:1000);
    assert.equal(month.opening.length,1);
    assert.equal(monthTotals(key).net,1000);
    assert.equal(assetProfitAttribution(key,null).rowPnl[month.balance.at(-1).id],0);
  }
  openAssetDialog(null); $("adBuy").listeners.click(); $("btnFlowCancel").listeners.click();
  assert.equal(month.balance.length,3);
  assert.equal(month.flows.length,2);
  openAssetDialog(null); $("adCls").value="liability"; $("adName").value="贷款"; $("adValue").value="40";
  await $("btnAssetOk").listeners.click();
  assert.equal(month.opening.at(-1).value,40);
  assert.equal(month.flows.length,2);
});

await checkWorkflow(async()=>{
  ledger=newLedger("换汇");
  const key="2025-01",month=addRoot(key,[cash(20000),row("usd","cash",{currency:"USD",value:0}),
    row("f","fund",{currency:"USD",value:0,costBasisCNY:0})]);
  month.fxRates.USD=7;
  openFlowDialog(null); $("fdKind").value="transfer";
  $("fdFrom").value="c"; $("fdTo").value="usd"; buildFlowFields(null);
  assert.match($("fdFxLabel").textContent,/1 CNY = \? USD/);
  $("fdAmount").value="7000*2"; $("fdReceived").value="1900+50";
  $("fdReceived").listeners.input();
  assert.equal(Number($("fdFxRate").value),1950/14000);
  await $("btnFlowOk").listeners.click();
  assert.equal(by(key,"c").value,6000);
  assert.equal(by(key,"usd").value,1950);
  month.flows[0].fxRate=0.139286;
  openFlowDialog(month.flows[0].id);
  assert.equal(Number($("fdReceived").value),1950);
  await $("btnFlowOk").listeners.click();
  assert.equal(month.flows.length,1);
  assert.equal(by(key,"usd").value,1950);
  openFlowDialog(month.flows[0].id);
  $("fdFxRate").value="0.14"; $("fdFxRate").listeners.input();
  assert.equal(Number($("fdReceived").value),1960);
  assert.equal(buildFlowDraft().rec.toAmount,1960);
  $("fdAmount").value="100"; $("fdAmount").listeners.input();
  assert.equal(Number($("fdReceived").value),14);
  $("fdReceived").value="0"; $("fdReceived").listeners.input();
  assert.throws(()=>buildFlowDraft(),/到账金额/);
  $("fdFxRate").value="-1"; $("fdFxRate").listeners.input();
  assert.throws(()=>buildFlowDraft(),/汇率/);
  $("fdKind").value="buy"; $("fdTo").value="f"; buildFlowFields(null);
  assert.equal($("fd-received").hidden,true);
  $("fdAmount").value="50"; $("fdFxRate").value="7";
  await $("btnFlowOk").listeners.click();
  openFlowDialog(month.flows.at(-1).id);
  assert.equal(Number($("fdAmount").value),50);
  assert.equal(buildFlowDraft().rec.amount,350);
  assert.equal(by(key,"f").value,50);
});

await checkWorkflow(async()=>{
  ledger=newLedger("行内盘点");
  const jan="2025-01", feb="2025-02";
  const month=addRoot(jan,[cash(100),row("s","stock",{qty:10,price:20,costBasisCNY:180,auto:true,priceStatus:"warn"}),
    row("l","liability",{value:20})]);
  inventoryEditor={account:ledger,key:jan,drafts:new Map(),confirmed:new Set()};
  assert.ok(await saveInventory());
  assert.equal(writes,0);
  for(const raw of ["","  ","1.2.3","-1","Infinity","NaN"]) assert.throws(()=>parseInventoryValue(by(jan,"s"),raw));
  assert.equal(parseInventoryValue(by(jan,"c"),"-20"),-20);
  inventoryEditor.drafts.set("c","120");
  inventoryEditor.drafts.set("s","22");
  const original=JSON.stringify(ledger);
  const preview=inventoryPreview(month,inventoryChanges(inventoryEditor).updates);
  const pnl=assetProfitAttribution(jan,null,new Map(),preview);
  assert.equal(pnl.rowPnl.s,20);
  assert.equal(pnl.rowPnl.c,0);
  assert.equal(JSON.stringify(ledger),original);
  assert.equal(writes,0);
  await saveInventory();
  assert.equal(writes,1);
  assert.equal(month.balance[0].value,120);
  assert.equal(month.balance[1].price,22);
  inventoryEditor.drafts.set("s","22");
  assert.equal(inventoryChanges(inventoryEditor).updates.length,0);
  inventoryEditor.confirmed.add("s");
  await saveInventory();
  assert.equal(month.flows.length,1);
  assert.equal(month.flows[0].amount,20);
  assert.equal(month.balance[1].priceStatus,"manual");
  assert.equal(month.balance[1].qty,10);
  assert.equal(month.balance[1].costBasisCNY,180);
  assert.equal(assetProfitAttribution(jan,null).rowPnl.s,20);
  await createMonth(feb);
  assert.equal(by(feb,"s").priceChecks,undefined);
  activeMonth=jan;
  const records=inventoryRecords(month), [first,last]=records.filter(r=>r.stock);
  assert.equal(last.delta,0);
  assert.doesNotThrow(()=>loadLedger(ledger));
  const bad=structuredClone(ledger); bad.months[jan].balance[1].priceChecks[0].price=-1;
  assert.throws(()=>loadLedger(bad),/单价盘点/);
  await transact("修正",()=>reviseInventory(first,24));
  assert.equal(by(jan,"s").price,22);
  assert.equal(by(jan,"s").priceChecks[1].before,24);
  await transact("撤销",()=>reviseInventory(last,null));
  assert.equal(by(jan,"s").price,24);
  assert.equal(by(feb,"s").price,22);
  await transact("撤销",()=>reviseInventory(first,null));
  assert.equal(by(jan,"s").price,20);
  assert.equal(by(jan,"s").priceStatus,"warn");
  const balance=records.find(r=>!r.stock);
  await transact("修正",()=>reviseInventory(balance,140,jan+"-10"));
  assert.equal(by(feb,"c").value,140);
  assert.equal(month.flows.length,1);
  await transact("撤销",()=>reviseInventory(balance,null));
  assert.equal(by(feb,"c").value,100);
  inventoryEditor.drafts.set("l","100");
  await saveInventory();
  await transact("还款",()=>ledger.months[feb].flows.push(event("repay","r",feb+"-01",{amount:90,fromAssetId:"c",toAssetId:"l"})));
  const before=JSON.stringify(ledger);
  assert.equal(await transact("取消盘点",()=>reviseInventory(inventoryRecords(month)[0],null)),false);
  assert.equal(JSON.stringify(ledger),before);
  assert.match(alerts.at(-1),/2025-02.*还款/);
  inventoryEditor.drafts.set("c","101"); failWrite=true;
  assert.equal(await saveInventory(),false);
  assert.equal(inventoryEditor.account,ledger);
  assert.equal(inventoryEditor.drafts.get("c"),"101");
  assert.equal(JSON.stringify(ledger),before);
});

await checkWorkflow(async()=>{
  ledger=newLedger("行情与盘点");
  const key=localMonthKey();
  addRoot(key,[row("s","stock",{qty:2,price:20,costBasisCNY:40,auto:true,market:"us",symbol:"AAPL",priceStatus:"pending"})]);
  let finish;
  fetchStockUpdate=()=>new Promise(resolve=>{finish=resolve;});
  const pending=requestQuotes(key);
  inventoryEditor={account:ledger,key,drafts:new Map([["s","24.5"]]),confirmed:new Set()};
  finish({price:99,priceAt:ymd(new Date())});
  await pending;
  assert.equal(by(key,"s").price,20);
  assert.equal(inventoryEditor.drafts.get("s"),"24.5");
  await saveInventory();
  assert.equal(by(key,"s").price,24.5);
  assert.equal(stockNeedsQuote(by(key,"s"),key,true),false);
});

await checkWorkflow(async()=>{
  ledger=newLedger("预览与入账一致");
  const key="2025-01";
  const m=addRoot(key,[cash(100),row("s","stock",{qty:-2,price:20,costBasisCNY:280,currency:"USD"}),
    row("f","fund",{value:100,costBasisCNY:80}),row("h","fixed",{value:200,costBasisCNY:200})]);
  m.fxRates.USD=7;
  inventoryEditor={account:ledger,key,confirmed:new Set(),drafts:new Map([["s","22"],["f","125"],["h","240"]])};
  const preview=inventoryPreview(m,inventoryChanges(inventoryEditor).updates);
  const expected=assetProfitAttribution(key,null,new Map(),preview).rowPnl;
  assert.equal(expected.s,-28);
  assert.equal(expected.f,25);
  assert.equal(expected.h,0);
  assert.equal(m.flows.length,0);
  assert.equal(m.balance[1].price,20);
  assert.ok(await saveInventory());
  assert.equal(writes,1);
  assert.deepEqual(assetProfitAttribution(key,null).rowPnl,expected);
  const totals=monthTotals(key);
  assert.equal(totals.liab,0);
  assert.equal(totals.investments,-183);
  assert.equal(balanceShare(by(key,"s"),-308,totals),"-66.2%");
});

await checkWorkflow(async()=>{
  const long=row("long","stock",{qty:1,price:100});
  const short=row("short","stock",{qty:-1,price:100});
  const loan=row("loan","liability",{value:160});
  const overdraft=cash(-40);
  const totals=balanceTotals([long,short,loan,overdraft],{});
  assert.deepEqual(totals,{net:-200,assets:0,liab:-200,investments:0,cash:-40,positiveAssets:100,longInvestments:100});
  assert.equal(balanceShare(long,100,totals),"100.0%");
  assert.equal(balanceShare(short,-100,totals),"-100.0%");
  assert.equal(balanceShare(loan,-160,totals),"80.0%");
  assert.equal(balanceShare(overdraft,-40,totals),"20.0%");
  assert.equal(balanceShare(short,-100,balanceTotals([short],{})),"—");
  const subtotal=balanceSubtotal([long,short,loan].map(r=>({r})),totals,{short:20},
    new Map([["long",100],["short",-100],["loan",-160]]));
  assert.deepEqual(subtotal,{sum:-160,profit:20,share:"资 100.0% · 空 -100.0% · 债 80.0%"});
});

await checkWorkflow(async()=>{
  ledger=newLedger("盘点显示精度");
  const key="2025-01", amount=98245.12340000001, price=12.345678;
  const month=addRoot(key,[cash(amount),row("s","stock",{qty:1,price,costBasisCNY:10})]);
  assert.equal(inventoryDisplay(cash(amount)),"98245");
  assert.equal(inventoryDisplay(cash(525487.9999999999)),"525488");
  assert.equal(inventoryDisplay(cash(-502357.5)),"-502358");
  assert.equal(inventoryDisplay(by(key,"s")),"12.3457");
  assert.equal(inventoryDisplay({cls:"stock",price:30}),"30.00");
  inventoryEditor={account:ledger,key,drafts:new Map(),confirmed:new Set()};
  await saveInventory();
  assert.equal(writes,0);
  for(const id of ["c","s"]){
    inventoryEditor.drafts.set(id,null);
    inventoryEditor.confirmed.add(id);
  }
  await saveInventory();
  assert.equal(month.flows[0].targetValue,amount);
  assert.equal(month.flows[0].amount,0);
  assert.equal(by(key,"s").price,price);
  inventoryEditor.drafts.set("c","98245");
  inventoryEditor.drafts.set("s","12.34567");
  await saveInventory();
  assert.equal(by(key,"c").value,98245);
  assert.equal(by(key,"s").price,12.34567);
});

await checkWorkflow(async()=>{
  ledger=newLedger("投资资产状态");
  const key="2025-02";
  const stock=row("s","stock",{auto:true,qty:3,price:20,costBasisCNY:60,priceStatus:"warn"});
  const m=addRoot(key,[stock]);
  for(const cls of ["cash","liability","fixed"]){
    assert.equal(priceStatusBadge({cls,manualPriceAt:key}),"");
    assert.equal(priceStatusBadge({cls,auto:true,priceStatus:"warn"}),"");
  }
  assert.equal(priceStatusBadge({cls:"fund",manualPriceAt:"2025-01"}),"");
  assert.equal(priceStatusBadge({cls:"stock",auto:true,priceStatus:"pending"}),"");
  assert.match(priceStatusBadge({cls:"fund",manualPriceAt:key}),/本月已手动确认/);
  assert.match(priceStatusBadge({...stock,priceStatus:"ok",priceAt:'"test'}),/自动更新成功 · &quot;test/);
  assert.match(priceStatusBadge(stock),/自动更新失败，尚未手动调整/);
  assert.match(priceStatusBadge({...stock,manualPriceAt:key}),/本月已手动确认/);
  await transact("手动确认",()=>recordInventory(stock,21));
  assert.match(priceStatusBadge(stock),/本月已手动确认/);
  await transact("撤销确认",()=>reviseInventory(inventoryRecords(m)[0],null));
  assert.match(priceStatusBadge(stock),/自动更新失败/);
  assert.doesNotMatch(priceStatusBadge(stock),/button|tabindex|onclick/);
  assert.doesNotMatch(source("src/js/ui.js"),/data-price-edit|price-status-btn/);
});

await checkWorkflow(async()=>{
  ledger=newLedger("非投资资产修改提示");
  const key="2025-01";
  const m=addRoot(key,[cash(100),row("h","fixed",{value:500,costBasisCNY:500,manualPriceAt:key}),row("l","liability",{value:90})]);
  const badge=id=>priceStatusBadge(by(key,id),manuallyAdjustedIds(m));
  await transact("还款",()=>m.flows.push(event("repay","r",key+"-10",{amount:10,fromAssetId:"c",toAssetId:"l"})));
  for(const id of ["c","h","l"]) assert.equal(badge(id),"");
  await transact("确认原值",()=>recordInventory(by(key,"c"),90));
  await transact("补录支出",()=>m.flows.push(expense("e",key+"-05",15)));
  assert.equal(m.flows[1].amount,15);
  assert.equal(badge("c"),"");
  await transact("手动修改",()=>{
    for(const id of ["c","h","l"]) recordInventory(by(key,id),by(key,id).value+20);
  });
  for(const id of ["c","h","l"]) assert.match(badge(id),/本月手动修改过/);
  assert.equal(manuallyAdjustedIds(loadLedger(ledger).months[key]).size,3);
  await createMonth("2025-02");
  assert.equal(manuallyAdjustedIds(ledger.months["2025-02"]).size,0);
  activeMonth=key;
  const checks=inventoryRecords(m);
  await transact("撤销修改",()=>reviseInventory(checks.find(r=>r.assetId==="h"),null));
  assert.equal(badge("h"),"");
  await transact("修正回原值",()=>reviseInventory(checks.find(r=>r.assetId==="l"),80,key+"-31"));
  assert.equal(badge("l"),"");
  assert.match(badge("c"),/本月手动修改过余额/);
  assert.ok(manuallyAdjustedIds({flows:[{kind:"valuation",toAssetId:"h",amount:-2}]}).has("h"));
});

checkTrends(()=>{
  ledger={months:{"2025-08":{},"2025-11":{},"2026-01":{},"2026-02":{}}};
  Object.assign(trendState,{win:"custom",from:"2025-08",to:"2025-11"});
  assert.deepEqual(trendMonthKeys(),["2025-08","2025-11"]);
  trendState.customMode="recent";
  trendState.count=3;
  assert.deepEqual(trendMonthKeys(),["2025-11","2026-01","2026-02"]);
  trendState.count=18;
  assert.deepEqual(trendMonthKeys(),monthKeys());
  for(const n of [0,-1,1.5,NaN]){
    trendState.count=n;
    assert.deepEqual(trendMonthKeys(),[]);
    assert.match(trendWindowError(),/整数/);
  }
  trendState.customMode="range";
  assert.deepEqual(trendMonthKeys(),["2025-08","2025-11"]);
  trendState.from="2026-01";
  assert.match(trendWindowError(),/晚于/);
  trendState.to="2026-01";
  assert.deepEqual(trendMonthKeys(),["2026-01"]);
});

await checkWorkflow(async()=>{
  ledger=newLedger("资产收益来源");
  const m=addRoot("2025-02",[
    row("old","stock",{qty:0,price:10,costBasisCNY:0,inactive:true}),
    row("fund","fund",{group:"A",value:300,costBasisCNY:300}),
    row("loan","liability",{group:"A",value:250}),
    row("closed","fund",{value:0,costBasisCNY:0}),
    row("short","stock",{group:"B",qty:-1,price:10,costBasisCNY:10}),
    row("cash","cash",{group:"B",value:100}),
    row("zero","cash",{group:"B",value:0}),
    row("usd","stock",{group:"B",currency:"USD",qty:2,price:10,costBasisCNY:140})
  ]);
  m.fxRates.USD=7;
  const rows=assetIncomeRows();
  const ids=html=>[...html.matchAll(/<option value="([^"]+)"/g)].map(match=>match[1]);
  assert.deepEqual(ids(assetOptions("asset",null,rows)),["usd","cash","short","fund"]);
  assert.deepEqual(ids(assetOptions("cash",null,rows)),["cash","zero"]);
  assert.match(assetOptions("asset","old",rows),/value="old" selected/);
  assert.ok(ids(assetOptions("holding",null)).includes("old"));
  assert.equal(m.balance[0].id,"old");
});

// 用真实 Web Crypto 验证密钥包装和旧账本互通，仅替代系统验证器和浏览器存储。
{
  const records=new Map();
  const context={assert,crypto:webcrypto,TextEncoder,TextDecoder,DOMException,btoa,atob,structuredClone,
    window:{isSecureContext:true,PublicKeyCredential:{},addEventListener(){}},
    document:{addEventListener(){}},location:{protocol:"https:"},navigator:{credentials:{}},
    localStorage:{getItem:key=>records.get(key)??null,setItem:(key,val)=>records.set(key,val),removeItem:key=>records.delete(key)},
    records,alert:message=>context.alerts.push(message),alerts:[]};
  await vm.runInNewContext([source("src/js/core.js"),source("src/js/storage.js"),`(async()=>{
    ledger=newLedger("private-ledger");
    const password="test-password";
    const protectedData=await protectLedger(password);
    encryptionKey=protectedData.key;
    encryptionMeta=protectedData.meta;
    const original=await serializeLedger(), salt=original.encryption.salt;
    const id=randomBytes(32), secret=randomBytes(32);
    let input, prompts=0, registrations=0;
    const assertCredential=async({publicKey})=>{
      assert.equal(publicKey.userVerification,"required");
      assert.equal(b64(publicKey.allowCredentials[0].id),b64(id));
      assert.equal(b64(publicKey.extensions.prf.eval.first),input);
      return {rawId:id,getClientExtensionResults:()=>({prf:{results:{first:secret}}})};
    };
    navigator.credentials.create=async({publicKey})=>{
      registrations++;
      assert.equal(publicKey.authenticatorSelection.userVerification,"required");
      assert.equal(publicKey.authenticatorSelection.authenticatorAttachment,"platform");
      assert.ok(!JSON.stringify(publicKey).includes(ledger.name));
      input=b64(publicKey.extensions.prf.eval.first);
      return {rawId:id,getClientExtensionResults:()=>({prf:{enabled:true}})};
    };
    navigator.credentials.get=assertCredential;
    globalThis.renderPasskeyControl=()=>{};
    globalThis.renderLedgerManager=()=>{};
    setStatus=()=>{};
    requestPassword=async()=>{ prompts++; return password; };
    await assert.rejects(createBinding(salt,"wrong",original),/密码不正确/);
    assert.equal(registrations,0);
    await togglePasskey();
    const saved=readBinding(salt);
    assert.ok(saved&&!saved.includes(password)&&!saved.includes(b64(secret)));
    assert.equal(records.size,1);
    assert.equal(prompts,1);
    const opened=await openEncryptedLedger(original,"test");
    assert.equal(opened.data.name,ledger.name);
    assert.equal(opened.key.extractable,false);
    assert.equal(prompts,1);
    encryptionKey=opened.key;
    const backup=await serializeLedger();
    assert.equal((await unlockLedger(backup,password)).data.name,ledger.name);
    assert.equal(backup.schema,"assetory-encrypted-v2");
    assert.equal(backup.encryption.iterations,1000000);
    assert.equal(unb64(backup.encryption.salt).length,32);
    assert.notEqual(backup.iv,original.iv);
    const tampered=structuredClone(backup);
    tampered.encryption.iterations=210000;
    await assert.rejects(unlockLedger(tampered,password),/参数无效/);
    await assert.rejects(decryptLedger(tampered,opened.key),/参数无效/);
    const altered=structuredClone(backup);
    altered.encryption.salt=b64(randomBytes(32));
    await assert.rejects(decryptLedger(altered,opened.key));
    await assert.rejects(unlockLedger(backup,"wrong"),/密码错误/);
    navigator.credentials.get=async()=>{throw new DOMException("cancel","NotAllowedError");};
    assert.equal((await openEncryptedLedger(backup,"test")).data.name,ledger.name);
    assert.equal(prompts,2);
    navigator.credentials.get=assertCredential;
    localStorage.setItem(bindingName(salt),JSON.stringify({...JSON.parse(saved),wrapped:b64(randomBytes(48))}));
    await openEncryptedLedger(backup,"test");
    assert.equal(prompts,3);
    localStorage.setItem(bindingName(salt),saved);
    location.protocol="file:";
    await openEncryptedLedger(backup,"test");
    assert.equal(prompts,4);
    location.protocol="http:";
    location.hostname="localhost";
    await openEncryptedLedger(backup,"test");
    assert.equal(prompts,4);
    location.hostname="example.test";
    await openEncryptedLedger(backup,"test");
    assert.equal(prompts,5);
    location.protocol="https:";
    await togglePasskey();
    assert.equal(records.size,0);
    await togglePasskey();
    assert.ok(readBinding(salt));
    globalThis.transact=async(label,change)=>{change();return true;};
    const passwords=[password,"replacement"];
    requestPassword=async()=>passwords.shift();
    await setLedgerPassword();
    assert.equal(readBinding(salt),null);
    assert.notEqual(encryptionMeta.salt,salt);
    assert.equal((await unlockLedger(await serializeLedger(),"replacement")).data.name,ledger.name);
    assert.equal(alerts.length,0);
    navigator.credentials.create=async()=>({rawId:id,getClientExtensionResults:()=>({prf:{enabled:false}})});
    requestPassword=async()=>"replacement";
    await togglePasskey();
    assert.match(alerts.at(-1),/不支持/);
    assert.equal(records.size,0);
  })()`].join("\n"),context);
}

// 按旧版的固定参数独立生成 v1 密文，验证升级写入失败、重试和密码复用。
{
  const context={crypto:webcrypto,TextEncoder,TextDecoder,btoa,atob,assert,structuredClone,
    window:{addEventListener(){}},document:{addEventListener(){},getElementById:()=>({})},
    console:{error(){}},alerts:[],alert:message=>context.alerts.push(message),
    localStorage:{removeItem(){context.removals++;}},removals:0};
  await vm.runInNewContext([source("src/js/core.js"),source("src/js/storage.js"),`(async()=>{
    const password="legacy-password", encoder=new TextEncoder();
    const salt=randomBytes(16), iv=randomBytes(12);
    const material=await crypto.subtle.importKey("raw",encoder.encode(password),"PBKDF2",false,["deriveKey"]);
    const key=await crypto.subtle.deriveKey({name:"PBKDF2",hash:"SHA-256",iterations:210000,salt},
      material,{name:"AES-GCM",length:256},false,["encrypt"]);
    const data=newLedger("legacy");
    const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,encoder.encode(JSON.stringify(data)));
    const legacy={schema:"assetory-encrypted-v1",encryption:{kdf:"PBKDF2-SHA-256",iterations:210000,salt:b64(salt)},
      iv:b64(iv),ciphertext:b64(ciphertext)};
    const opened=await unlockLedger(legacy,password);
    ledger=loadLedger(opened.data); encryptionKey=opened.key; encryptionMeta=opened.meta;
    const before=await serializeLedger();
    assert.equal(before.schema,legacy.schema);
    assert.equal((await unlockLedger(before,password)).data.name,"legacy");
    for(const fn of ["renderMonthPanel","renderMonthTabs","renderTrend","renderLedgerManager","updateChangedMonths"])
      globalThis[fn]=()=>{};
    requestPassword=async()=>password;
    persist=async()=>{throw new Error("write failed");};
    await setLedgerPassword(true);
    assert.match(alerts.at(-1),/write failed/);
    assert.equal(encryptionKey,opened.key);
    assert.equal(encryptionMeta.schema,legacy.schema);
    assert.equal(removals,0);
    let saved;
    persist=async()=>{saved=await serializeLedger();};
    await setLedgerPassword(true);
    assert.equal(saved.schema,"assetory-encrypted-v2");
    assert.notEqual(saved.encryption.salt,legacy.encryption.salt);
    assert.equal(removals,1);
    assert.equal(JSON.stringify((await unlockLedger(saved,password)).data),JSON.stringify(data));
  })()`].join("\n"),context);
}

console.log("全部回归测试通过");
