// ---------- IndexedDB: 持久化文件句柄 ----------
function idbOpen(dbName=IDB_DB){
  return new Promise((res,rej)=>{
    const req=indexedDB.open(dbName,1);
    req.onupgradeneeded=()=>req.result.createObjectStore(IDB_STORE);
    req.onsuccess=()=>res(req.result); req.onerror=()=>rej(req.error);
  });
}
async function idbSet(key,val){ const db=await idbOpen(); return new Promise((res,rej)=>{
  const tx=db.transaction(IDB_STORE,"readwrite"); tx.objectStore(IDB_STORE).put(val,key);
  tx.oncomplete=()=>res(); tx.onerror=()=>rej(tx.error); }); }
async function idbGetAll(dbName=IDB_DB){ const db=await idbOpen(dbName); return new Promise((res,rej)=>{
  const tx=db.transaction(IDB_STORE,"readonly"); const st=tx.objectStore(IDB_STORE);
  const keys=st.getAllKeys(), vals=st.getAll(); const out={};
  tx.oncomplete=()=>{ keys.result.forEach((k,i)=>out[k]=vals.result[i]); res(out); }; tx.onerror=()=>rej(tx.error); }); }
async function idbDel(key){ const db=await idbOpen(); return new Promise((res,rej)=>{
  const tx=db.transaction(IDB_STORE,"readwrite"); tx.objectStore(IDB_STORE).delete(key);
  tx.oncomplete=()=>res(); tx.onerror=()=>rej(tx.error); }); }
const LS_ACTIVE = "assetory.active";
function activeLedgerName(){ return localStorage.getItem(LS_ACTIVE); }
async function restoreStoredHandles(){ return idbGetAll(); }


function b64(bytes){
  const data=new Uint8Array(bytes); let binary="";
  for(let i=0;i<data.length;i+=0x8000) binary+=String.fromCharCode(...data.subarray(i,i+0x8000));
  return btoa(binary);
}
function unb64(value){ return Uint8Array.from(atob(value),c=>c.charCodeAt(0)); }
const LEGACY_ENCRYPTION="assetory-encrypted-v1";
const CURRENT_ENCRYPTION="assetory-encrypted-v2";
const PASSWORD_KDF="PBKDF2-SHA-256";
const CURRENT_ITERATIONS=1000000;

function isEncryptedLedger(wrapper){
  return wrapper.schema===CURRENT_ENCRYPTION||wrapper.schema===LEGACY_ENCRYPTION;
}
// 只接受已发布的参数组合，避免导入文件任意指定计算量或降级参数。
function readEncryptionMeta(wrapper){
  const legacy=wrapper.schema===LEGACY_ENCRYPTION;
  const {kdf,iterations,salt}=wrapper.encryption||{};
  if(!isEncryptedLedger(wrapper)||kdf!==PASSWORD_KDF||iterations!==(legacy?210000:CURRENT_ITERATIONS)||
    typeof salt!=="string"||unb64(salt).length!==(legacy?16:32)||unb64(wrapper.iv).length!==12)
    throw new Error("加密账本参数无效或版本不受支持");
  return {schema:wrapper.schema,salt,iterations};
}
function ledgerCipher(meta,iv){
  const params={name:"AES-GCM",iv,tagLength:128};
  if(meta.schema===CURRENT_ENCRYPTION){
    const header=[meta.schema,PASSWORD_KDF,meta.iterations,meta.salt];
    params.additionalData=new TextEncoder().encode(JSON.stringify(header));
  }
  return params;
}
async function deriveEncryptionKey(password,meta,extractable=false){
  const material=await crypto.subtle.importKey("raw",new TextEncoder().encode(password),"PBKDF2",false,["deriveKey"]);
  const params={name:"PBKDF2",salt:unb64(meta.salt),iterations:meta.iterations,hash:"SHA-256"};
  return crypto.subtle.deriveKey(params,material,{name:"AES-GCM",length:256},extractable,["encrypt","decrypt"]);
}
async function protectLedger(password){
  if(!crypto.subtle) throw new Error("当前浏览器不支持本地加密");
  const meta={schema:CURRENT_ENCRYPTION,salt:b64(randomBytes(32)),iterations:CURRENT_ITERATIONS};
  return {key:await deriveEncryptionKey(password,meta),meta};
}
async function serializeLedger(){
  if(!encryptionKey) return ledger;
  const meta=encryptionMeta, iv=randomBytes(12);
  const plain=new TextEncoder().encode(JSON.stringify(ledger));
  const ciphertext=await crypto.subtle.encrypt(ledgerCipher(meta,iv),encryptionKey,plain);
  return {schema:meta.schema,encryption:{kdf:PASSWORD_KDF,iterations:meta.iterations,salt:meta.salt},iv:b64(iv),ciphertext:b64(ciphertext)};
}
async function decryptLedger(wrapper,key){
  const meta=readEncryptionMeta(wrapper);
  const plain=await crypto.subtle.decrypt(ledgerCipher(meta,unb64(wrapper.iv)),key,unb64(wrapper.ciphertext));
  return {data:JSON.parse(new TextDecoder().decode(plain)),key,meta};
}
async function unlockLedger(wrapper,password){
  const meta=readEncryptionMeta(wrapper);
  try{
    const key=await deriveEncryptionKey(password,meta);
    return await decryptLedger(wrapper,key);
  }catch(e){ throw new Error("密码错误或加密账本已损坏"); }
}

// 每次设置密码都会生成新盐。浏览器只保存该盐对应的加密密钥包，账本文件格式保持 v1。
function bindingName(salt){ return "assetory.passkey.v1."+salt; }
function canUsePasskeys(){
  const localPreview=location.protocol==="http:"&&location.hostname==="localhost";
  return (location.protocol==="https:"||localPreview)&&window.isSecureContext&&window.PublicKeyCredential&&
    navigator.credentials?.create&&navigator.credentials?.get&&crypto.subtle;
}
function readBinding(salt){
  try{ return localStorage.getItem(bindingName(salt)); }
  catch{ return null; }
}
function randomBytes(size){ return crypto.getRandomValues(new Uint8Array(size)); }
async function credentialSecret(id,input){
  const credential=await navigator.credentials.get({publicKey:{
    challenge:randomBytes(32),userVerification:"required",
    allowCredentials:[{type:"public-key",id:unb64(id)}],
    extensions:{prf:{eval:{first:input}}}
  }});
  if(!credential||b64(credential.rawId)!==id) throw new Error("未选中绑定的通行密钥");
  return credential.getClientExtensionResults().prf?.results?.first;
}
async function wrappingKey(secret){
  if(secret?.byteLength!==32) throw new Error("此通行密钥不支持加密解锁，请使用账本密码");
  return crypto.subtle.importKey("raw",secret,"AES-GCM",false,["wrapKey","unwrapKey"]);
}
function bindingParams(salt,id,iv){
  return {name:"AES-GCM",iv,additionalData:new TextEncoder().encode(bindingName(salt)+"."+id)};
}
async function createBinding(salt,password,wrapper){
  // 仅在绑定时临时派生可包装的密钥，并用当前密文验证密码。
  const key=await deriveEncryptionKey(password,readEncryptionMeta(wrapper),true);
  try{ await decryptLedger(wrapper,key); }
  catch{ throw new Error("账本密码不正确"); }
  const input=randomBytes(32), iv=randomBytes(12);
  const label="Assetory "+b64(randomBytes(6));
  const credential=await navigator.credentials.create({publicKey:{
    challenge:randomBytes(32),rp:{name:"Assetory"},
    user:{id:randomBytes(32),name:label,displayName:label},
    pubKeyCredParams:[{type:"public-key",alg:-7},{type:"public-key",alg:-257}],
    authenticatorSelection:{authenticatorAttachment:"platform",residentKey:"required",userVerification:"required"},
    extensions:{prf:{eval:{first:input}}}
  }});
  if(!credential) throw new Error("未创建通行密钥");
  const id=b64(credential.rawId), prf=credential.getClientExtensionResults().prf;
  if(prf?.enabled===false) throw new Error("此通行密钥不支持加密解锁，请使用账本密码");
  const secret=prf?.results?.first??await credentialSecret(id,input);
  const wrapped=await crypto.subtle.wrapKey("raw",key,await wrappingKey(secret),bindingParams(salt,id,iv));
  return JSON.stringify({id,input:b64(input),iv:b64(iv),wrapped:b64(wrapped)});
}
async function openEncryptedLedger(wrapper,name){
  const {salt}=readEncryptionMeta(wrapper);
  const binding=canUsePasskeys()&&readBinding(salt);
  let hint="请输入账本密码";
  if(binding){
    try{
      const {id,input,iv,wrapped}=JSON.parse(binding);
      const secret=await credentialSecret(id,unb64(input));
      const key=await crypto.subtle.unwrapKey("raw",unb64(wrapped),await wrappingKey(secret),
        bindingParams(salt,id,unb64(iv)),"AES-GCM",false,["encrypt","decrypt"]);
      if(readBinding(salt)!==binding) throw new Error("绑定已变更");
      return await decryptLedger(wrapper,key);
    }catch{ hint="快捷解锁未完成，请输入账本密码。可在账本管理中关闭或重新绑定。"; }
  }
  const password=await requestPassword({title:`打开加密账本：${name}`,hint});
  if(password==null) throw new DOMException("已取消解锁","AbortError");
  return unlockLedger(wrapper,password);
}
let bindingBusy=false;
function renderPasskeyControl(){
  const visible=Boolean(encryptionKey&&!demoMode&&canUsePasskeys());
  $("passkeyControl").hidden=!visible;
  if(!visible) return;
  const enabled=Boolean(readBinding(encryptionMeta.salt));
  $("btnPasskey").disabled=bindingBusy;
  $("btnPasskey").textContent=enabled?"关闭快捷解锁":"启用快捷解锁";
  $("passkeyHint").textContent=enabled?"此浏览器已启用，仍可用账本密码解锁。":"由系统验证，也可能使用设备密码。请保留账本密码。";
}
async function togglePasskey(){
  if(bindingBusy||!encryptionKey||demoMode||!canUsePasskeys()) return;
  const {salt}=encryptionMeta, account=ledger, currentKey=encryptionKey;
  const existing=readBinding(salt);
  bindingBusy=true;
  renderPasskeyControl();
  try{
    if(existing){
      localStorage.removeItem(bindingName(salt));
      setStatus("已关闭此浏览器的快捷解锁");
      return;
    }
    const password=await requestPassword({title:"启用 Touch ID / Face ID",hint:"输入当前账本密码，再按系统提示创建通行密钥。"});
    if(password==null) return;
    if(ledger!==account||encryptionKey!==currentKey) throw new Error("账本已变化，请重新操作");
    const binding=await createBinding(salt,password,await serializeLedger());
    if(ledger!==account||encryptionKey!==currentKey||readBinding(salt)!==existing) throw new Error("账本或绑定已变化，请重新操作");
    localStorage.setItem(bindingName(salt),binding);
    setStatus("已启用快捷解锁");
  }catch(error){
    alert(error.name==="Error"?error.message:"未完成快捷解锁设置，请检查浏览器和通行密钥是否支持此功能。仍可使用原密码。");
  }finally{
    bindingBusy=false;
    renderPasskeyControl();
  }
}

// ---------- 存储层 (严格文件绑定) ----------
function hasUnsavedFallbackChanges(){ return Boolean(ledger&&!demoMode&&!fileHandle&&fallbackDirty); }
function confirmDiscardFallbackChanges(action="继续"){
  if(!hasUnsavedFallbackChanges()) return true;
  return confirm(`当前账本有尚未下载备份的修改。\n${action}会丢失这些修改，是否放弃并继续？`);
}
let fallbackNavigationApproved=false;
window.addEventListener("beforeunload",event=>{
  if(fallbackNavigationApproved||!hasUnsavedFallbackChanges()) return;
  event.preventDefault();
  event.returnValue="";
});
document.addEventListener("click",event=>{
  const link=event.target.closest("a[href]");
  if(!link||!hasUnsavedFallbackChanges()) return;
  const url=new URL(link.href,location.href);
  if(url.href===location.href||!/^https?:$/.test(url.protocol)&&url.protocol!=="file:") return;
  if(!confirmDiscardFallbackChanges("离开当前页面")) event.preventDefault();
  else fallbackNavigationApproved=true;
});
async function persist(){
  if(!ledger) return;
  if(demoMode){
    setStatus("示例账本已修改；请点击「下载示例副本」保存为自己的 JSON");
    renderStorageInfo();
    return;
  }
  if(!fileHandle){
    fallbackDirty=true;
    setStatus("⚠️ 修改仅保留在当前页面内存中，请点击「备份」下载后再离开");
    renderStorageInfo();
    return;
  }
  let w;
  try{
    w = await fileHandle.createWritable();
    await w.write(JSON.stringify(await serializeLedger(),null,2));
    await w.close();
    try{ localStorage.setItem(LS_ACTIVE,ledger.name); }catch(error){ console.warn("无法记录最近账本",error); }
    setStatus(`已自动保存 · ${new Date().toLocaleTimeString()}`);
  }catch(e){
    try{ await w?.abort(); }catch(error){ console.warn("关闭写入失败",error); }
    setStatus("保存失败: "+e.message);
    renderStorageInfo();
    throw new Error("写入文件失败："+e.message+"（可能是权限被回收，请重新用「打开 JSON」授权）");
  }
  renderStorageInfo();
}


// ---------- 账本 加载/创建/打开 (严格文件绑定) ----------
async function verifyPermission(handle, write){
  const opts={mode: write?"readwrite":"read"};
  if((await handle.queryPermission(opts))==="granted") return true;
  if((await handle.requestPermission(opts))==="granted") return true;
  return false;
}
async function useHandle(handle, {isNew, directory}={}){
  let nextLedger=ledger, nextEncryptionKey=encryptionKey, nextEncryptionMeta=encryptionMeta;
  if(!isNew){
    const file=await handle.getFile();
    let obj=JSON.parse(await file.text());
    nextEncryptionKey=null; nextEncryptionMeta=null;
    if(isEncryptedLedger(obj)){
      const unlocked=await openEncryptedLedger(obj,file.name);
      obj=unlocked.data; nextEncryptionKey=unlocked.key; nextEncryptionMeta=unlocked.meta;
    }
    nextLedger=loadLedger(obj);
  }
  await waitForTransaction();
  // 文件解析、密码验证和结构迁移全部成功后，才切换当前运行状态。
  ledger=nextLedger;
  encryptionKey=nextEncryptionKey;
  encryptionMeta=nextEncryptionMeta;
  fileHandle=handle;
  directoryHandle=directory||null;
  demoMode=false;
  fallbackDirty=false;
  activeMonth=ledger.months[localMonthKey()]?localMonthKey():null; balanceEditMode=false; flowEditMode=false;
  registry[ledger.name]=handle;
  await idbSet(ledger.name, handle);      // 句柄持久化,便于刷新后重开
  if(directoryHandle) await idbSet(`dir:${ledger.name}`,directoryHandle);
  localStorage.setItem(LS_ACTIVE, ledger.name);
  if(isNew) await persist();
  renderAll();
  await prepareLedgerMonth();
}

async function openFromFile(){
  if(!HAS_FS){ $("fallbackJsonInput").click(); return false; }
  if(!confirmDiscardFallbackChanges("打开其他账本")) return false;
  try{
    const opts={
      id:"assetory-open",
      types:[{description:"账本 JSON",accept:{"application/json":[".json"]}}]
    };
    // 有当前账本时从其所在目录开始；否则由浏览器恢复上次导入目录。
    if(fileHandle) opts.startIn=fileHandle;
    const [h] = await window.showOpenFilePicker(opts);
    if(!(await verifyPermission(h,true))){ alert("未授予文件读写权限"); return; }
    await useHandle(h,{isNew:false});
    setStatus("已打开账本: "+ledger.name);
  }catch(e){ if(e.name!=="AbortError") alert("打开失败: "+e.message); }
}

async function importFallbackFile(file){
  if(!confirmDiscardFallbackChanges("导入其他账本")) return false;
  try{
    let obj=JSON.parse(await file.text());
    let nextEncryptionKey=null, nextEncryptionMeta=null;
    if(isEncryptedLedger(obj)){
      const unlocked=await openEncryptedLedger(obj,file.name);
      obj=unlocked.data; nextEncryptionKey=unlocked.key; nextEncryptionMeta=unlocked.meta;
    }
    const nextLedger=loadLedger(obj);
    await waitForTransaction();
    ledger=nextLedger; encryptionKey=nextEncryptionKey; encryptionMeta=nextEncryptionMeta;
    fileHandle=null; directoryHandle=null; demoMode=false; fallbackDirty=false; activeMonth=ledger.months[localMonthKey()]?localMonthKey():null; balanceEditMode=false; flowEditMode=false;
    renderAll();
    await prepareLedgerMonth();
    $("openDialog").hidden=true;
    setStatus(`已导入 ${file.name}；请使用「备份」下载编辑后的 JSON`);
  }catch(e){ if(e.name!=="AbortError") alert("导入失败: "+e.message); }
}

async function loadDemoLedger(){
  try{
    // 示例账本始终作为独立 JSON 资源加载，不内嵌进 HTML 构建产物。
    const res=await fetch(new URL("./assetory-demo-ledger.json",location.href),{cache:"no-store"});
    if(!res.ok) throw new Error(`HTTP ${res.status}`);
    const obj=await res.json();
    await waitForTransaction();
    ledger=loadLedger(obj); fileHandle=null; directoryHandle=null; encryptionKey=null; encryptionMeta=null;
    demoMode=true; fallbackDirty=false; activeMonth=Object.keys(obj.months).sort().at(-1)||null; balanceEditMode=false; flowEditMode=false;
    renderAll();
    setStatus("正在体验示例账本；编辑后请下载示例副本或新建自己的账本");
    return true;
  }catch(e){
    console.warn("示例账本加载失败",e);
    return false;
  }
}

// ---------- 账本管理 ----------
async function switchLedger(name){
  if(!name || name===ledger?.name) return;
  if(!confirmDiscardFallbackChanges("切换账本")) return;
  const h=registry[name];
  if(!h){ alert("找不到该账本的文件句柄，请重新打开 JSON 文件"); renderLedgerManager(); return; }
  try{
    if(!(await verifyPermission(h,true))){ alert("未授予文件读写权限"); renderLedgerManager(); return; }
    await useHandle(h,{isNew:false});
    setStatus("已切换到: "+name);
    $("ledgerManagerDialog").hidden=true;
  }catch(e){ alert("切换失败: "+e.message); renderLedgerManager(); }
}
function openCreateDialog(){
  $("newName").value="";
  $("newPassword").value=""; $("newPasswordConfirm").value="";
  $("fsUnsupported").hidden = HAS_FS;
  $("createDialog").hidden=false;
}
async function removeLedgerRecord(name){
  await waitForTransaction();
  if(!registry[name]) return;
  if(ledger?.name===name&&!confirmDiscardFallbackChanges("关闭当前账本")) return;
  if(!confirm(`删除账本「${name}」的本机记录？\n不会删除磁盘上的 JSON 文件。`)) return;
  const isCurrent=ledger?.name===name;
  delete registry[name]; await idbDel(name);
  if(isCurrent){
    ledger=null; fileHandle=null; directoryHandle=null; demoMode=false; activeMonth=null; balanceEditMode=false; flowEditMode=false;
    encryptionKey=null; encryptionMeta=null;
    localStorage.removeItem(LS_ACTIVE);
  }
  await idbDel(`dir:${name}`);
  renderAll();
  if(isCurrent && /^https?:$/.test(location.protocol) && !Object.keys(registry).length && await loadDemoLedger()) return;
  setStatus(isCurrent?`已关闭并移除账本记录: ${name}`:`已移除账本记录: ${name}`);
}
async function renameCurrentLedger(){
  await waitForTransaction();
  if(!ledger) return;
  const oldName=ledger.name;
  const name=(prompt("账本名称（不会修改磁盘文件名）:",oldName)||"").trim();
  if(!name||name===oldName) return;
  if(registry[name]){ alert("已有同名账本，请使用其他名称"); return; }
  const account=ledger, handle=fileHandle, directory=directoryHandle;
  if(!await transact("重命名账本",()=>{ ledger.name=name; })) return;
  if(handle){
    delete registry[oldName]; await idbDel(oldName); await idbDel(`dir:${oldName}`);
    registry[name]=handle; await idbSet(name,handle);
    if(directory) await idbSet(`dir:${name}`,directory);
  }
  if(ledger!==account) return;
  localStorage.setItem(LS_ACTIVE,name);
  renderAll(); renderLedgerManager();
  setStatus("已重命名账本: "+name);
}
async function setLedgerPassword(upgrade=false){
  await waitForTransaction();
  if(!ledger) return;
  const account=ledger, previousKey=encryptionKey, oldSalt=encryptionMeta?.salt;
  if(upgrade&&encryptionMeta?.schema!==LEGACY_ENCRYPTION) return;
  let oldPassword;
  if(encryptionKey){
    oldPassword=await requestPassword({title:upgrade?"升级账本加密":`验证当前密码：${ledger.name}`,
      hint:upgrade?"输入原密码升级。旧版无法打开升级后的文件，快捷解锁需重新绑定。":"修改或取消密码保护前，请先输入当前密码"});
    if(oldPassword==null) return;
    try{
      const wrapper=fileHandle ? JSON.parse(await (await fileHandle.getFile()).text()) : await serializeLedger();
      if(wrapper.encryption?.salt!==oldSalt){ alert("文件已变化，请重新打开账本"); return; }
      await unlockLedger(wrapper,oldPassword);
    }catch(e){ alert("当前密码不正确"); return; }
  }
  const password=upgrade?oldPassword:await requestPassword({
    title:`${encryptionKey?"修改密码保护":"设置密码保护"}：${ledger.name}`,
    hint:encryptionKey?"留空并确认将取消密码保护，账本恢复为明文 JSON。":"可留空以保持明文 JSON。",
    confirm:true
  });
  if(password==null) return;
  try{
    if(!password&&!previousKey){ setStatus("账本保持明文存储"); return; }
    const protectedData=upgrade||password?await protectLedger(password):null;
    while(transactionInProgress) await transactionInProgress;
    if(ledger!==account||encryptionKey!==previousKey){ alert("账本已变化，请重新修改密码"); return; }
    const ok=await transact(upgrade?"升级账本加密":"修改账本密码",()=>{
      encryptionKey=protectedData?.key||null; encryptionMeta=protectedData?.meta||null;
    },{forcePersist:true});
    if(ok){
      if(oldSalt){
        try{ localStorage.removeItem(bindingName(oldSalt)); }
        catch{ alert("原账本副本的快捷解锁绑定未清除，请检查浏览器存储设置"); }
      }
      renderLedgerManager();
      const message=upgrade?"已升级账本加密":password?"已更新账本密码":"已取消密码保护，账本已恢复为明文 JSON";
      setStatus(fileHandle?message:message+"，请点击「备份」下载新文件");
    }
  }catch(e){
    alert("设置密码失败，原密码状态已保留: "+e.message);
  }
}
async function backupCurrentLedger(filename){
  await waitForTransaction();
  if(!ledger){ alert("请先打开账本"); return false; }
  try{
    const stamp=new Date().toISOString().replace(/[:.]/g,"-");
    const blob=new Blob([JSON.stringify(await serializeLedger(),null,2)],{type:"application/json"});
    const a=document.createElement("a"); a.href=URL.createObjectURL(blob);
    a.download=typeof filename==="string"&&filename?filename:`${ledger.name}_backup_${stamp}.json`; a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),0);
    if(!fileHandle&&!demoMode) fallbackDirty=false;
    setStatus("已下载备份: "+a.download);
    return true;
  }catch(error){
    alert("备份失败，未执行后续操作："+(error.message||"无法生成备份文件"));
    return false;
  }
}
