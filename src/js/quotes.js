async function quoteFetch(url,options={}){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),15000);
  try{ return await fetch(url,{...options,signal:controller.signal}); }
  finally{ clearTimeout(timer); }
}
async function fetchFxRates(currencies,monthKey){
  const date=ymd(targetDate(monthKey));
  const symbols=[...new Set([...currencies,"CNY"])].filter(c=>c!=="USD").join(",");
  const response=await quoteFetch(`https://api.frankfurter.dev/v1/${date}?base=USD&symbols=${encodeURIComponent(symbols)}`);
  if(!response.ok) throw new Error("汇率服务暂不可用");
  const data=await response.json(), rates=data.rates||{};
  if(!(rates.CNY>0)) throw new Error("没有人民币汇率");
  const out={};
  for(const currency of currencies){
    const divisor=currency==="USD"?1:rates[currency];
    if(divisor>0){
      const rate=rates.CNY/divisor;
      out[currency]=Math.round(rate*1000)/1000||rate;
    }
  }
  return {rates:out,date:data.date||date};
}

// ---------- 股价自动更新（腾讯；美股历史报价回退新浪） ----------
function ymd(d){ return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0"); }
// 目标日期: 当月月末与今天取较早者(未到月末→今天)
function targetDate(monthKey){
  const [y,mo]=monthKey.split("-").map(Number);
  const monthEnd=new Date(y,mo,0);
  const today=new Date();
  return (monthEnd<today?monthEnd:today);
}
function isCurMonth(monthKey){
  const now=new Date();
  return monthKey===now.getFullYear()+"-"+String(now.getMonth()+1).padStart(2,"0");
}
// 从日线数组中挑 <= 目标日 的最后一个交易日, 且必须贴近目标(避免落到远古数据)
function pickClose(rows, monthKey){
  const tgt=ymd(targetDate(monthKey));
  rows=(rows||[]).filter(r=>r.date && !isNaN(r.close));
  let pick=null;
  for(const r of rows){ if(r.date<=tgt) pick=r; else break; }
  if(!pick) throw new Error("目标日期前无交易数据");
  if(!(pick.close>0)) throw new Error("收盘价无效");
  const gap=(new Date(tgt)-new Date(pick.date))/86400000;
  if(gap>10) throw new Error(`最近交易日(${pick.date})距目标(${tgt})过远,数据缺失`);
  return { price:pick.close, date:pick.date };
}

function normalizedMarket(market){
  const raw=String(market||"").trim().toLowerCase().replace(/[\s._-]/g,"");
  if(["us","usa","美股","美国","美国股票","nasdaq","nyse","amex"].includes(raw)) return "us";
  if(["hk","港股","香港"].includes(raw)) return "hk";
  return "cn";
}
function normalizedUsSymbol(symbol){
  return String(symbol||"").trim().toUpperCase()
    .replace(/^(?:US|NASDAQ|NYSE|AMEX)[:.]/,"")
    .replace(/\.(?:US|O|N|AM)$/," ").trim();
}
// 腾讯代码: A股 sh600519 / sh510500 / 港股 hk00700 / 美股 usAAPL
function tencentCode(market, symbol){
  const s=(symbol||"").trim(); const m=normalizedMarket(market);
  if(m==="hk") return "hk"+s.replace(/\D/g,"").padStart(5,"0");
  if(m==="us") return "us"+normalizedUsSymbol(s);
  if(/^(sh|sz)/i.test(s)) return s.toLowerCase();
  // 沪市除 6 开头股票外，也包括 5 开头 ETF/基金和 9 开头 B 股。
  return (/^[569]/.test(s)?"sh":"sz")+s;
}
function parseTencentQuote(raw,fallbackDate=ymd(new Date())){
  if(Array.isArray(raw)) raw=raw.join("~");
  const fields=String(raw||"").split("~");
  const price=parseFloat(fields[3]);
  if(!Number.isFinite(price)||price<=0) return null;
  const quoteDate=(String(raw).match(/\d{4}-\d{2}-\d{2}/)||[])[0]||fallbackDate;
  return {price,date:quoteDate};
}
function quoteNearTarget(quote,monthKey){
  if(!quote?.date) return false;
  const target=ymd(targetDate(monthKey));
  const gap=(new Date(`${target}T00:00:00`)-new Date(`${quote.date}T00:00:00`))/86400000;
  return gap>=0&&gap<=10;
}
// 腾讯实时接口允许跨域读取，直接 fetch 比动态脚本注入更稳定，尤其适用于 PWA。
async function tencentRealtime(code){
  const res=await quoteFetch(`https://qt.gtimg.cn/q=${encodeURIComponent(code)}`,{cache:"no-store"});
  if(!res.ok) throw new Error(`报价接口 HTTP ${res.status}`);
  const text=await res.text();
  const raw=text.match(/="([^"]*)"/)?.[1];
  const quote=parseTencentQuote(raw);
  if(!quote) throw new Error("无有效实时价格");
  return {...quote,src:"实时"};
}
// 腾讯日K线: 部分美股不提供 day 数组，但会在同一响应里提供最新收盘报价。
async function tencentKline(code, monthKey){
  const beg=monthKey+"-01", end=ymd(targetDate(monthKey));
  const url=`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${code},day,${beg},${end},40,bfq`;
  const res=await quoteFetch(url);
  if(!res.ok) throw new Error(`腾讯日线 HTTP ${res.status}`);
  const data=await res.json();
  const node=data.data && data.data[code];
  const arr=(node && (node.day||node.qfqday))||[];
  if(arr.length){
    const rows=arr.map(r=>({date:r[0], close:parseFloat(r[2])}));
    return pickClose(rows,monthKey);
  }
  const quote=parseTencentQuote(node?.qt?.[code]);
  if(quoteNearTarget(quote,monthKey)) return {...quote,src:"月末报价"};
  throw new Error(quote?.date?`日线为空，报价日期 ${quote.date} 不适用于 ${monthKey}`:"腾讯无可用日线或报价");
}
// 新浪美股日线使用 JSONP，可在浏览器端跨域读取，作为腾讯未覆盖旧月份时的回退。
let sinaRequestQueue=Promise.resolve();
function sinaUsKline(symbol,monthKey){
  const request=sinaRequestQueue.then(()=>loadSinaUsKline(symbol,monthKey));
  sinaRequestQueue=request.catch(()=>{});
  return request;
}
function loadSinaUsKline(symbol,monthKey){
  return new Promise((resolve,reject)=>{
    const callback="__assetorySinaData";
    const script=document.createElement("script");
    let settled=false;
    // 新浪脚本通过全局 var 写入数据，该属性在严格模式下不可 delete，只能安全置空。
    const cleanup=()=>{ clearTimeout(timer); script.remove(); try{ window[callback]=undefined; }catch(error){ /* 全局 var 不可删除，置空失败也不影响报价结果 */ } };
    const fail=(message,error)=>{ cleanup(); reject(error instanceof Error?error:new Error(message)); };
    const succeed=rows=>{
      try{
        settled=true;
        cleanup();
        const parsed=(rows||[]).map(row=>({date:row.d,close:parseFloat(row.c)}));
        const result={...pickClose(parsed,monthKey),src:"新浪历史收盘"};
        resolve(result);
      }catch(error){ fail(`新浪历史报价无效：${error.message}`,error); }
    };
    const timer=setTimeout(()=>{ if(!settled) fail("新浪历史报价超时"); },30000);
    window[callback]=undefined;
    script.async=true;
    script.src=`https://stock.finance.sina.com.cn/usstock/api/jsonp.php/var%20${callback}=/US_MinKService.getDailyK?symbol=${encodeURIComponent(normalizedUsSymbol(symbol))}&_=${Date.now()}`;
    script.onload=()=>{
      const rows=window[callback];
      if(!settled) Array.isArray(rows)?succeed(rows):fail("新浪历史报价响应格式无效");
    };
    script.onerror=event=>fail("新浪历史报价加载失败",new Error(String(event?.type||"script error")));
    document.head.appendChild(script);
  });
}
// 综合获取
async function fetchStockPrice(market, symbol, monthKey){
  const m=normalizedMarket(market);
  const code=tencentCode(market, symbol);
  // 当前月: 直接用实时价(最近交易日)
  if(isCurMonth(monthKey)){
    try{ const quote=await tencentRealtime(code); if(quoteNearTarget(quote,monthKey)) return quote; }
    catch(e){ /* 落到历史逻辑 */ }
  }
  // 历史月统一走腾讯。美股在腾讯未覆盖目标月时，回退新浪 JSONP 日线。
  let out;
  if(m==="us"){
    try{ out=await tencentKline(code, monthKey); }
    catch(tencentError){
      try{ out=await sinaUsKline(symbol,monthKey); }
      catch(sinaError){
        throw new Error(`腾讯：${tencentError.message}；新浪：${sinaError.message}`);
      }
    }
  }else{
    out=await tencentKline(code, monthKey);
  }
  if(!(out && out.price>0)) throw new Error("未获取到有效收盘价");
  return out;
}
async function fetchStockUpdate(row,monthKey){
  const {price,date,src}=await fetchStockPrice(row.market,row.symbol,monthKey);
  if(!(price>0)) throw new Error("价格为0");
  return {price,date,priceAt:`${date}${src?"("+src+")":""}`};
}
function applyStockUpdate(month,row,result){
  row.price=result.price;
  row.priceStatus="ok";
  row.priceAt=result.priceAt;
  row.priceCheckedOn=ymd(new Date());
  row.manualPriceAt=null;
}
function stockNeedsQuote(row,key,retry=false){
  if(row.cls!=="stock"||!row.auto||!row.symbol||row.inactive||row.manualPriceAt===key||row.priceStatus==="manual") return false;
  if(row.priceStatus==="warn") return retry||row.priceCheckedOn!==ymd(new Date());
  if(row.priceStatus==="pending"||!(row.price>0)) return true;
  if(!isCurMonth(key)) return false;
  return (row.priceCheckedOn||row.priceAt?.slice(0,10))!==ymd(new Date());
}
function fxNeedsQuote(rates,currency,key,retry=false){
  const status=rates._status?.[currency];
  if(status==="manual") return false;
  const checked=rates._checkedOn?.[currency]||rates._date;
  if(status==="warn") return retry||checked!==ymd(new Date());
  if(!rates[currency]||status==="pending"||rates[currency]===1&&!status) return true;
  if(!isCurMonth(key)) return false;
  return checked!==ymd(new Date());
}
function quoteIdentity(row){
  return JSON.stringify([row.auto,row.market,row.symbol,row.price,row.priceStatus,row.priceAt,row.priceCheckedOn,row.manualPriceAt]);
}
function fxIdentity(rates,currency){
  return JSON.stringify([rates[currency],rates._status?.[currency],rates._checkedOn?.[currency]]);
}
// 每个账本、月份、行情参数只保留一个进行中的请求；结果写入时重新核对目标及手工修改。
const quoteRequests=new WeakMap();
const stockRequests=new Map();
function sharedStockQuote(target,key){
  const code=`${key}:${tencentCode(target.market,target.symbol)}`;
  if(!stockRequests.has(code)){
    const request=fetchStockUpdate(target,key).catch(()=>null).finally(()=>stockRequests.delete(code));
    stockRequests.set(code,request);
  }
  return stockRequests.get(code);
}
async function requestNeededQuotes(key,{retry=false,stocks=true,fx=true,stockId=null}={}){
  if(!ledger||demoMode&&!retry||!ledger.months[key]) return;
  const account=ledger, month=account.months[key];
  const pending=quoteRequests.get(account)||new Set();
  quoteRequests.set(account,pending);
  const available=month.balance.filter(row=>stocks&&(!stockId||row.id===stockId)&&stockNeedsQuote(row,key,retry));
  const targets=available.map(row=>({id:row.id,identity:quoteIdentity(row),market:row.market,symbol:row.symbol,
    token:`${key}:stock:${row.id}:${quoteIdentity(row)}`})).filter(target=>!pending.has(target.token));
  const currencies=(fx?usedCurrencies(key):[]).filter(c=>c!=="CNY"&&fxNeedsQuote(month.fxRates,c,key,retry)&&!pending.has(`${key}:fx:${c}`)).map(c=>({currency:c,identity:fxIdentity(month.fxRates,c)}));
  const tokens=[...targets.map(t=>t.token),...currencies.map(t=>`${key}:fx:${t.currency}`)];
  if(!tokens.length) return;
  tokens.forEach(token=>pending.add(token));
  try{
    // 合并同一股票代码的请求，汇率只请求实际缺失或过期的币种。
    for(const target of targets) target.result=sharedStockQuote(target,key);
    const fxResult=currencies.length?fetchFxRates(currencies.map(t=>t.currency),key).catch(()=>null):null;
    const [priceResults,rates]=await Promise.all([Promise.all(targets.map(t=>t.result)),fxResult]);
    while(transactionInProgress) await transactionInProgress;
    if(ledger!==account||ledger.months[key]!==month) return;
    const validStocks=targets.map((t,i)=>({...t,result:priceResults[i]})).filter(t=>{
      const row=month.balance.find(r=>r.id===t.id);
      const editing=inventoryEditor?.account===account&&inventoryEditor.key===key&&inventoryEditor.drafts.has(t.id);
      return row&&!row.inactive&&!editing&&quoteIdentity(row)===t.identity;
    });
    const validFx=currencies.filter(t=>usedCurrencies(key).includes(t.currency)&&fxIdentity(month.fxRates,t.currency)===t.identity);
    if(!validStocks.length&&!validFx.length) return;
    await transact("更新行情",()=>{
      const checked=ymd(new Date());
      for(const target of validStocks){
        const row=month.balance.find(r=>r.id===target.id);
        if(target.result) applyStockUpdate(month,row,target.result);
        else { row.priceStatus="warn"; row.priceCheckedOn=checked; }
      }
      const f=month.fxRates;
      for(const {currency} of validFx){
        const rate=rates?.rates[currency];
        f._status={...f._status,[currency]:rate>0?"ok":"warn"};
        f._checkedOn={...f._checkedOn,[currency]:checked};
        if(rate>0){ f[currency]=rate; f._date=rates.date; }
      }
    });
  }finally{
    tokens.forEach(token=>pending.delete(token));
  }
}
function updateOnePrice(idx){
  const row=ledger?.months[activeMonth]?.balance[idx];
  if(row) return requestNeededQuotes(activeMonth,{retry:true,fx:false,stockId:row.id});
}
