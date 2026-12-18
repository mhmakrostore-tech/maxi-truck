window.addEventListener('unhandledrejection',e=>{
  console.error('Onverwerkte fout:',e.reason);
});

import {
  auth, db, googleProvider,
  signInWithPopup, signInWithEmailAndPassword, onAuthStateChanged, signOut,
  collection, doc, getDocs, getDocsFromServer, runTransaction, setDoc, addDoc, deleteDoc, updateDoc, query, where, onSnapshot, writeBatch, increment
} from './firebase-app.js?v=65-5';

const ADMIN_EMAILS = new Set(['mh.makrostore@gmail.com','sales@maxi.com']);
const TABLET_EMAIL = 'maxitrucktablet@maxitruck.local';

let currentUser = null;
let currentRole = null;
let products = [];
let customers = [];
let sales = [];
let salesReady = false;
let cart = [];
let currentProductPhoto = '';
let currentInvoiceId = makeId('inv');
let pendingPriceChanges = [];
let restockHistory = [];

const money = n => 'CG ' + Number(n || 0).toFixed(2);
const today = () => new Date().toISOString().slice(0,10);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

function makeId(prefix='id'){
  if(window.crypto && crypto.randomUUID) return prefix + '_' + crypto.randomUUID();
  return prefix + '_' + Date.now() + '_' + Math.random().toString(36).slice(2,10);
}
async function compressPhoto(file){
  if(!file) return '';
  const dataUrl=await new Promise((resolve,reject)=>{
    const r=new FileReader(); r.onload=()=>resolve(r.result); r.onerror=reject; r.readAsDataURL(file);
  });
  const img=await new Promise((resolve,reject)=>{
    const im=new Image(); im.onload=()=>resolve(im); im.onerror=reject; im.src=dataUrl;
  });
  const max=640; let w=img.width,h=img.height;
  if(w>h && w>max){h=Math.round(h*max/w);w=max;}
  else if(h>=w && h>max){w=Math.round(w*max/h);h=max;}
  const c=document.createElement('canvas'); c.width=w;c.height=h;
  c.getContext('2d').drawImage(img,0,0,w,h);
  return c.toDataURL('image/jpeg',0.72);
}
function setPhotoPreview(data){
  currentProductPhoto=data||'';
  const wrap=document.getElementById('photoPreviewWrap'), img=document.getElementById('photoPreview');
  if(currentProductPhoto){img.src=currentProductPhoto;wrap.classList.remove('hidden');}
  else{img.removeAttribute('src');wrap.classList.add('hidden');}
}

function commissionForLine(line){
  const pct=Number(line.commission||0)/100;
  if(pct<=0) return 0;
  const qty=Number(line.qty||0);

  // Alleen voor producten die éénmalig als TP zijn aangevinkt.
  if(line.tpCommission){
    if(line.unit==='P12'){
      return Number(line.tpP12CommissionBase||0) * qty * pct;
    }
    if(line.unit==='CRT'){
      return Number(line.tpCrtCommissionBase||0) * qty * pct;
    }
  }

  // Normale verkoop / EACH / andere eenheden.
  return Number(line.commissionBase||0) * qty * pct;
}

function calcLine(line){
  const subtotal=Number(line.price||0)*Number(line.qty||0);
  const obAmount=subtotal*(Number(line.ob||0)/100);
  return {subtotal,obAmount,total:subtotal+obAmount};
}

function seenPriceChangeIds(){
  try{return JSON.parse(localStorage.getItem('maxiTruck_seenPriceChanges_v1')||'[]');}
  catch(e){return [];}
}
function markPriceChangesSeen(ids){
  const seen=new Set(seenPriceChangeIds());
  ids.forEach(id=>seen.add(id));
  localStorage.setItem('maxiTruck_seenPriceChanges_v1',JSON.stringify([...seen].slice(-500)));
}
async function showPendingPriceChanges(){
  if(currentRole!=='sales') return;
  try{
    const snap=await getDocs(collection(db,'priceChanges'));
    const seen=new Set(seenPriceChangeIds());
    pendingPriceChanges=snap.docs.map(d=>({id:d.id,...d.data()}))
      .filter(x=>!seen.has(x.id))
      .sort((a,b)=>String(a.changedAt||'').localeCompare(String(b.changedAt||'')));
    if(!pendingPriceChanges.length)return;

    document.getElementById('priceChangeContent').innerHTML=pendingPriceChanges.map(x=>`
      <div class="price-change-item">
        <div class="price-change-name">${esc(x.productName||'Product')}</div>
        ${x.eachChanged?`<div class="price-change-price">Nieuwe EACH prijs: ${money(x.newEachPrice)}</div>`:''}
        ${x.p12Changed?`<div class="price-change-price">Nieuwe P12 prijs: ${money(x.newP12Price)}</div>`:''}
        ${x.crtChanged?`<div class="price-change-price">Nieuwe CRT prijs: ${money(x.newCrtPrice)}</div>`:''}
      </div>
    `).join('');
    document.getElementById('priceChangeModal').classList.remove('hidden');
  }catch(e){}
}
document.getElementById('priceChangeContinueBtn').onclick=()=>{
  if(pendingPriceChanges.length) markPriceChangesSeen(pendingPriceChanges.map(x=>x.id));
  pendingPriceChanges=[];
  document.getElementById('priceChangeModal').classList.add('hidden');
  openView('sale');
};



function showToast(msg){
  const el=document.getElementById('toast');
  el.textContent=msg; el.classList.remove('hidden');
  setTimeout(()=>el.classList.add('hidden'),2200);
}
function updateNetworkBadge(){
  const el=document.getElementById('networkBadge'); if(!el)return;
  if(navigator.onLine){el.textContent='Online';el.classList.remove('offline');el.classList.add('online');}
  else{el.textContent='Offline';el.classList.remove('online');el.classList.add('offline');}
}
window.addEventListener('online',()=>{updateNetworkBadge();showToast('Internet terug. Synchronisatie loopt automatisch.');});
window.addEventListener('offline',()=>{updateNetworkBadge();showToast('Offline modus actief.');});
updateNetworkBadge();


function showApp(user){
  if(currentUser?.uid!==user.uid){stopLiveProducts();stopLiveCustomers();stopClosingSync();products=[];customers=[];cart=[];catalogReady=false;sales=[];salesReady=false;}
  currentUser=user;
  const userEmail=String(user.email||'').toLowerCase();
  currentRole = ADMIN_EMAILS.has(userEmail) ? 'admin' : (userEmail === TABLET_EMAIL ? 'sales' : null);

  if(!currentRole){
    document.getElementById('authStatus').textContent='Dit account heeft geen toegang tot Maxi-Truck.';
    signOut(auth);
    return;
  }

  document.getElementById('authGate').classList.add('hidden');
  document.getElementById('appHeader').classList.remove('hidden');
  document.getElementById('appTabs').classList.remove('hidden');
  document.getElementById('appMain').classList.remove('hidden');
  document.getElementById('userBadge').textContent = user.email + ' • ' + (currentRole==='admin'?'Beheerder':'Verkoop');

  document.getElementById('truckCustomerSuggestions').classList.add('hidden');
  renderCustomersDatalist();
  applyRoleUI();
  startLiveProducts();
  startLiveCustomers();
  if(currentRole==='admin')startClosingSync();
  loadAll();
}

function hideApp(){
  stopLiveProducts();
  stopLiveCustomers();
  stopClosingSync();
  sales=[];salesReady=false;
  currentUser=null;currentRole=null;catalogReady=false;products=[];customers=[];cart=[];
  document.getElementById('truckCustomerSuggestions').classList.add('hidden');
  document.getElementById('saleCustomer').value='';
  document.getElementById('customerList').replaceChildren();
  document.getElementById('authGate').classList.remove('hidden');
  document.getElementById('appHeader').classList.add('hidden');
  document.getElementById('appTabs').classList.add('hidden');
  document.getElementById('appMain').classList.add('hidden');
}

function applyRoleUI(){
  const tabs=[...document.querySelectorAll('.tabs button')];
  if(currentRole==='sales'){
    tabs.forEach(btn=>{
      if(!['sale','history'].includes(btn.dataset.view)) btn.classList.add('hidden');
      else btn.classList.remove('hidden');
    });
    openView('sale');
  } else {
    tabs.forEach(btn=>btn.classList.remove('hidden'));
    openView('products');
  }
}

function openView(view){
  document.querySelectorAll('.tabs button').forEach(b=>b.classList.toggle('active', b.dataset.view===view));
  document.querySelectorAll('.view').forEach(v=>v.classList.remove('active'));
  const el=document.getElementById('view-'+view);
  if(el) el.classList.add('active');
  if(view==='products') renderNegativeStockAlert();
  if(view==='closing'&&currentRole==='admin')renderClosing();
  if(view==='credit'&&currentRole==='admin')renderCredit();
}

document.querySelectorAll('.tabs button').forEach(btn=>{
  btn.addEventListener('click',()=>{
    openView(btn.dataset.view);
    if(btn.dataset.view==='restock') renderRestock();
  });
});

async function doEmailLogin(){
  const status=document.getElementById('authStatus');
  status.textContent='Bezig met inloggen...';
  try{
    await signInWithEmailAndPassword(
      auth,
      document.getElementById('loginEmail').value.trim(),
      document.getElementById('loginPassword').value
    );
  }catch(e){
    status.textContent='Inloggen mislukt: '+(e.code||e.message||'onbekende fout');
    console.error('Email login fout:',e);
  }
}
document.getElementById('emailLoginBox').addEventListener('submit',async(e)=>{
  e.preventDefault();
  await doEmailLogin();
});
document.getElementById('googleLoginBtn').onclick=async()=>{
  try{ await signInWithPopup(auth, googleProvider); }
  catch(e){document.getElementById('authStatus').textContent='Google-login mislukt: '+e.message;}
};
document.getElementById('logoutBtn').onclick=()=>signOut(auth);
onAuthStateChanged(auth,user=>user?showApp(user):hideApp());

async function loadAll(){
  // Producten hebben hun eigen live listener, ook als een andere collectie
  // niet geladen kan worden. De catalogus mag daar niet op wachten.
  const user=currentUser;
  const results=await Promise.allSettled([loadSales(),loadRestockHistory()]);
  if(currentUser!==user)return;
  results.forEach(r=>{if(r.status==='rejected')console.warn('Gegevens laden mislukt:',r.reason);});
  rememberAutoSyncState();
  renderAll();
  await showPendingPriceChanges();
}
// Klanten hebben een eigen live verbinding. Een fout bij het laden van
// verkopen mag klanten op de tablet niet blokkeren.
let liveCustomersUnsubscribe=null;
let liveCustomersGeneration=0;
function stopLiveCustomers(){
  liveCustomersGeneration++;
  if(liveCustomersUnsubscribe)liveCustomersUnsubscribe();
  liveCustomersUnsubscribe=null;
}
function startLiveCustomers(){
  if(!currentUser||!currentRole||liveCustomersUnsubscribe)return;
  const generation=++liveCustomersGeneration;
  liveCustomersUnsubscribe=onSnapshot(collection(db,'customers'),{includeMetadataChanges:true},snap=>{
    if(generation!==liveCustomersGeneration||!currentUser)return;
    const next=snap.docs.map(d=>({...d.data(),id:d.id})).filter(c=>typeof c.name==='string'&&c.name.trim());
    const sig=dataSignature(next,['id','name']);
    if(sig===currentCustomerSignature())return;
    customers=next;
    autoSyncCustomerSig=sig;
    renderCustomersDatalist();
    if(currentRole==='admin')renderCustomers();
  },error=>{
    if(generation!==liveCustomersGeneration)return;
    liveCustomersUnsubscribe=null;
    console.warn('Klanten synchroniseren mislukt:',error);
    showToast('Klanten niet bijgewerkt. Controleer internet en toegang.');
  });
}
function rememberCustomer(id,name){
  if(!customers.some(c=>c.id===id))customers.push({id,name});
  autoSyncCustomerSig=currentCustomerSignature();
  renderCustomersDatalist();
}
async function loadSales(){
  const user=currentUser;
  const snap=await getDocs(collection(db,'sales'));
  if(user!==currentUser)return;
  sales=snap.docs.map(d=>({id:d.id,...d.data()}));
  salesReady=true;
}

async function loadRestockHistory(){
  try{
    const snap=await getDocs(collection(db,'restocks'));
    restockHistory=snap.docs
      .map(d=>({id:d.id,...d.data()}))
      .sort((a,b)=>String(b.createdAt||'').localeCompare(String(a.createdAt||'')));
  }catch(e){
    console.warn('Voorraad-aanvulhistorie kon niet worden geladen:',e);
    restockHistory=[];
  }
}


let autoSyncBusy=false;
let autoSyncProductSig='';
let autoSyncCustomerSig='';
let autoSyncSalesSig='';

function dataSignature(arr, fields){
  return arr
    .map(x=>fields.map(f=>JSON.stringify(x?.[f]??null)).join('|'))
    .sort()
    .join('||');
}

const productFields=[
  'id','code','name','category','price','p12Price','qtyPrice1Qty','qtyPrice1Price',
  'qtyPrice2Qty','qtyPrice2Price','crtPrice','crtPcs','crtFree','mixCrtEnabled','mixCrtGroup','stock',
  'commission','commissionBase','tpP12CommissionBase','tpCrtCommissionBase',
  'tpCommission','ob','photo','hiddenFromSales'
];
const saleProductFields=productFields.filter(f=>f!=='stock');
function productSignature(list){return dataSignature(list,productFields);}
function currentProductSignature(){return productSignature(products);}

// Eén live Firestore-bron voor beide beheerders en de verkooptablet.
// Elke snapshot vervangt de hele catalogus: verwijderde documenten kunnen
// daardoor niet als oude producten blijven hangen. Offline cache blijft actief.
let liveProductsUnsubscribe=null;
let liveProductsRetry=null;
let liveProductsGeneration=0;
let catalogReady=false;

function stopLiveProducts(){
  liveProductsGeneration++;
  if(liveProductsUnsubscribe)liveProductsUnsubscribe();
  liveProductsUnsubscribe=null;
  if(liveProductsRetry!==null)clearTimeout(liveProductsRetry);
  liveProductsRetry=null;
}

function startLiveProducts(){
  if(!currentUser||!currentRole||liveProductsUnsubscribe)return;
  if(liveProductsRetry!==null){clearTimeout(liveProductsRetry);liveProductsRetry=null;}
  const generation=++liveProductsGeneration;
  liveProductsUnsubscribe=onSnapshot(collection(db,'products'),{includeMetadataChanges:true},snap=>{
    if(generation!==liveProductsGeneration||!currentUser)return;
    const first=!catalogReady;
    catalogReady=true;
    const next=snap.docs.map(d=>({...d.data(),id:d.id}));
    applyProductList(next,{first,remote:!snap.metadata.hasPendingWrites});
  },error=>{
    if(generation!==liveProductsGeneration)return;
    liveProductsUnsubscribe=null;
    console.warn('Live productensynchronisatie mislukt:',error);
    showToast('Producten synchroniseren niet. Controleer de verbinding en toegang.');
    liveProductsRetry=setTimeout(()=>{
      liveProductsRetry=null;
      if(navigator.onLine)startLiveProducts();
    },15000);
  });
}

function refreshLiveProductConnection(){
  if(currentUser&&navigator.onLine&&!liveProductsUnsubscribe)startLiveProducts();
}

// Laat een actief voorraadveld intact totdat de beheerder klaar is met
// typen. De tablet-catalogus en overige tabellen verversen wel direct.
const pendingAdminRefresh=new WeakSet();
function refreshAfterEditing(input,refresh){
  if(pendingAdminRefresh.has(input))return;
  pendingAdminRefresh.add(input);
  input.addEventListener('blur',()=>{
    pendingAdminRefresh.delete(input);
    if(currentRole==='admin')queueMicrotask(refresh);
  },{once:true});
}
function refreshRestockKeepingDrafts(){
  const drafts=new Map([...document.querySelectorAll('[data-restock]')].filter(e=>e.value!=='').map(e=>[e.dataset.restock,e.value]));
  renderRestock();
  document.querySelectorAll('[data-restock]').forEach(e=>{
    if(drafts.has(e.dataset.restock)){
      e.value=drafts.get(e.dataset.restock);
      e.dispatchEvent(new Event('input'));
    }
  });
}
function renderSyncedCatalog({salesChanged,cartChanged}){
  const active=document.activeElement;
  const saleFocus=active?.matches?.('[data-qty-product]')?{product:active.dataset.qtyProduct,unit:active.dataset.qtyUnit}:null;
  if(currentRole==='admin'){
    if(active?.matches?.('[data-stock-id]'))refreshAfterEditing(active,renderProducts);
    else renderProducts();
    if(active?.matches?.('[data-current-stock],[data-restock]'))refreshAfterEditing(active,refreshRestockKeepingDrafts);
    else refreshRestockKeepingDrafts();
    renderNegativeStockAlert();
  }
  if(salesChanged)renderProductSearch();
  if(cartChanged)renderCart();
  if(salesChanged&&saleFocus){
    const input=[...document.querySelectorAll('[data-qty-product]')].find(e=>e.dataset.qtyProduct===saleFocus.product&&e.dataset.qtyUnit===saleFocus.unit);
    if(input)input.focus({preventScroll:true});
  }
}

function applyProductList(next,{first=false,remote=false}={}){
  const nextSig=productSignature(next);
  if(!first&&nextSig===currentProductSignature())return;
  const previousProducts=products;
  const salesChanged=first||dataSignature(next,saleProductFields)!==dataSignature(previousProducts,saleProductFields);
  products=next;
  autoSyncProductSig=nextSig;
  const changes=salePrintBusy?{changed:false,removed:0}:reconcileOpenCart();
  renderSyncedCatalog({salesChanged,cartChanged:changes.changed});
  if(!first&&remote&&currentRole==='sales'&&(salesChanged||changes.changed)){
    showToast(changes.removed?'Product gewijzigd of verwijderd uit de factuur. Controleer de winkelmand.':
      changes.changed?'Product gewijzigd. Factuur automatisch bijgewerkt.':'Producten automatisch bijgewerkt.');
  }
}

function currentCustomerSignature(){
  return dataSignature(customers,['id','name']);
}

function currentSalesSignature(){
  return dataSignature(sales,['id','invoiceNumber','date','createdAt','customer','total']);
}

function rememberAutoSyncState(){
  autoSyncProductSig=currentProductSignature();
  autoSyncCustomerSig=currentCustomerSignature();
  autoSyncSalesSig=currentSalesSignature();
}

async function autoSyncFromFirestore(){
  if(!currentUser || autoSyncBusy || !navigator.onLine) return;
  autoSyncBusy=true;

  try{
    const user=currentUser;
    const salesSnap=await getDocs(collection(db,'sales'));
    if(currentUser!==user)return;
    const newSales=salesSnap.docs.map(d=>({id:d.id,...d.data()}));
    const salesSig=dataSignature(newSales,['id','invoiceNumber','date','createdAt','customer','total']);
    const salesChanged=!salesReady||salesSig!==autoSyncSalesSig;

    if(salesChanged){
      sales=newSales;
      salesReady=true;
      autoSyncSalesSig=salesSig;
      renderHistory();
      renderClosing();
    }

    if(salesChanged){
      showToast('Wijzigingen automatisch bijgewerkt.');
    }
  }catch(e){
    console.warn('Automatisch synchroniseren mislukt:',e);
  }finally{
    autoSyncBusy=false;
  }
}

// Producten en klanten synchroniseren live. Verkoophistorie blijft periodiek verversen.
setInterval(()=>{if(navigator.onLine)startLiveCustomers();autoSyncFromFirestore();},5000);
window.addEventListener('focus',()=>{refreshLiveProductConnection();startLiveCustomers();autoSyncFromFirestore();});
window.addEventListener('online',()=>{refreshLiveProductConnection();startLiveCustomers();autoSyncFromFirestore();});
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden){refreshLiveProductConnection();startLiveCustomers();autoSyncFromFirestore();}
});

function renderAll(){
  renderProducts(); renderProductSearch(); renderCustomers(); renderCustomersDatalist(); renderHistory(); renderClosing(); renderCart(); renderRestock(); renderRestockHistory(); renderNegativeStockAlert();
}


function renderNegativeStockAlert(){
  const panel=document.getElementById('negativeStockAlert');
  if(!panel) return;
  if(currentRole!=='admin'){panel.classList.add('hidden');return;}
  const negative=products.filter(p=>Number(p.stock||0)<0).sort((a,b)=>Number(a.stock)-Number(b.stock));
  panel.classList.toggle('hidden',negative.length===0);
  panel.innerHTML=negative.length ? `<h2>⚠ Voorraad controleren — ${negative.length} product(en) in de min</h2><p>Deze producten zijn verkocht terwijl de geregistreerde voorraad onvoldoende was. Controleer en corrigeer de voorraad.</p><div class="table-wrap"><table><thead><tr><th>Code</th><th>Product</th><th>Voorraad</th></tr></thead><tbody>${negative.map(p=>`<tr><td>${esc(p.code)}</td><td>${esc(p.name)}</td><td><strong style="color:#b91c1c">${Number(p.stock)}</strong></td></tr>`).join('')}</tbody></table></div>` : '';
}
function renderRestock(){
  renderNegativeStockAlert();
  const body=document.getElementById('restockBody');
  if(!body) return;
  const q=(document.getElementById('restockFilter')?.value||'').toLowerCase().trim();
  let arr=products.slice().sort((a,b)=>a.name.localeCompare(b.name));
  if(q) arr=arr.filter(p=>String(p.code).toLowerCase().includes(q)||p.name.toLowerCase().includes(q));

  body.innerHTML=arr.length?arr.map(p=>`
    <tr>
      <td><strong>${esc(p.code)}</strong></td>
      <td>${esc(p.name)}</td>
      <td><input class="restock-current-input" type="number" step="1" value="${Number(p.stock||0)}" data-current-stock="${p.id}" aria-label="Huidige voorraad ${esc(p.name)}" title="Wijzig voorraad en druk Enter of klik buiten dit vak"></td>
      <td><input class="restock-input" type="number" min="0" step="1" placeholder="0" data-restock="${p.id}"></td>
      <td class="restock-new" data-new-stock="${p.id}">${Number(p.stock||0)}</td>
    </tr>
  `).join(''):'<tr><td colspan="5" class="muted">Geen producten gevonden.</td></tr>';

  body.querySelectorAll('[data-current-stock]').forEach(inp=>{
    const p=products.find(x=>x.id===inp.dataset.currentStock);
    if(!p)return;
    const save=async()=>{
      if(inp.disabled)return;
      const raw=inp.value.trim();
      const next=Number(raw);
      if(raw===''||!Number.isInteger(next)){
        showToast('Vul een geldig heel getal in.');
        inp.value=Number(p.stock||0);
        return;
      }
      if(next===Number(p.stock||0))return;
      inp.disabled=true;
      try{
        await updateDoc(doc(db,'products',p.id),{stock:next});
        p.stock=next;
        autoSyncProductSig=currentProductSignature();
        const addInp=body.querySelector(`[data-restock="${p.id}"]`);
        const target=body.querySelector(`[data-new-stock="${p.id}"]`);
        if(target)target.textContent=next+Math.max(0,Number(addInp?.value||0));
        inp.classList.toggle('admin-negative-stock',next<0);
        showToast('Huidige voorraad opgeslagen.');
        renderNegativeStockAlert();
      }catch(e){
        inp.value=Number(p.stock||0);
        showToast('Opslaan mislukt: '+e.message);
      }finally{inp.disabled=false;}
    };
    inp.addEventListener('change',save);
    inp.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();inp.blur();}});
  });
  body.querySelectorAll('[data-restock]').forEach(inp=>{
    inp.addEventListener('input',()=>{
      const p=products.find(x=>x.id===inp.dataset.restock);
      const add=Math.max(0,Number(inp.value||0));
      const target=body.querySelector(`[data-new-stock="${inp.dataset.restock}"]`);
      if(target&&p) target.textContent=Number(p.stock||0)+add;
    });
  });
}


function renderRestockHistory(){
  const el=document.getElementById('restockHistory');
  if(!el) return;

  const arr=restockHistory.slice(0,20);

  if(!arr.length){
    el.innerHTML='<div class="muted">Nog geen opgeslagen aanvullingen.</div>';
    return;
  }

  el.innerHTML=arr.map(entry=>{
    const d=entry.createdAt?new Date(entry.createdAt):null;
    const dateText=d && !Number.isNaN(d.getTime())
      ? `${d.toLocaleDateString('nl-NL')} ${d.toLocaleTimeString('nl-NL',{hour:'2-digit',minute:'2-digit'})}`
      : '';

    return `
      <div class="sale-card">
        <div class="sale-head">
          <span><strong>Voorraad bijgevoegd</strong></span>
          <span>${dateText}</span>
        </div>
        <div class="sale-lines">
          ${(entry.lines||[]).map(l=>`
            <div style="display:grid;grid-template-columns:minmax(180px,1fr) auto;gap:12px;padding:5px 0">
              <span><strong>${esc(l.code||'')}</strong> — ${esc(l.name||'')}</span>
              <span><strong>+${Number(l.added||0)}</strong> &nbsp; ${Number(l.oldStock||0)} → ${Number(l.newStock||0)}</span>
            </div>
          `).join('')}
        </div>
      </div>
    `;
  }).join('');
}

document.getElementById('restockFilter')?.addEventListener('input',renderRestock);

document.getElementById('clearRestockBtn')?.addEventListener('click',()=>{
  document.querySelectorAll('[data-restock]').forEach(inp=>inp.value='');
  renderRestock();
});

document.getElementById('printRestockBtn')?.addEventListener('click',()=>{
  if(currentRole!=='admin'){showToast('Alleen beheerder kan de voorraadlijst printen.');return;}

  const q=(document.getElementById('restockFilter')?.value||'').toLowerCase().trim();
  let arr=products.slice().sort((a,b)=>a.name.localeCompare(b.name));
  if(q) arr=arr.filter(p=>String(p.code).toLowerCase().includes(q)||p.name.toLowerCase().includes(q));

  const rows=arr.map(p=>{
    const inp=document.querySelector(`[data-restock="${p.id}"]`);
    const add=inp && inp.value!=='' ? Number(inp.value||0) : 0;
    const newStock=Number(p.stock||0)+add;
    return `<tr>
      <td>${esc(p.code)}</td>
      <td>${esc(p.name)}</td>
      <td>${Number(p.stock||0)}</td>
      <td>${add>0?add:''}</td>
      <td>${newStock}</td>
    </tr>`;
  }).join('');

  const now=new Date();
  printHtml(`
    <h1>Maxi-Truck — Voorraad aanvullen</h1>
    <p><strong>Datum:</strong> ${now.toLocaleDateString('nl-NL')} &nbsp; <strong>Tijd:</strong> ${now.toLocaleTimeString('nl-NL',{hour:'2-digit',minute:'2-digit'})}</p>
    <table>
      <tr><th>Code</th><th>Product</th><th>Huidige voorraad</th><th>Bijvullen</th><th>Nieuwe voorraad</th></tr>
      ${rows}
    </table>
  `);
});

document.getElementById('saveRestockBtn')?.addEventListener('click',async()=>{
  if(currentRole!=='admin'){showToast('Alleen beheerder kan voorraad aanvullen.');return;}

  const inputs=[...document.querySelectorAll('[data-restock]')];
  const changes=inputs
    .map(inp=>({id:inp.dataset.restock,add:Number(inp.value||0)}))
    .filter(x=>Number.isFinite(x.add)&&x.add>0);

  if(changes.length===0){showToast('Vul minimaal één aantal in.');return;}

  try{
    const savedLines=[];

    for(const ch of changes){
      const p=products.find(x=>x.id===ch.id);
      if(!p) continue;

      const oldStock=Number(p.stock||0);
      const newStock=oldStock+ch.add;

      p.stock=newStock;
      await updateDoc(doc(db,'products',p.id),{stock:newStock});

      savedLines.push({
        productId:p.id,
        code:p.code||'',
        name:p.name||'',
        oldStock,
        added:ch.add,
        newStock
      });
    }

    if(savedLines.length){
      const historyDoc={
        createdAt:new Date().toISOString(),
        createdBy:currentUser?.email||'',
        lines:savedLines
      };

      const ref=await addDoc(collection(db,'restocks'),historyDoc);
      restockHistory.unshift({id:ref.id,...historyDoc});
      restockHistory=restockHistory.slice(0,50);
    }

    autoSyncProductSig=currentProductSignature();
    renderAll();
    document.querySelectorAll('[data-restock]').forEach(inp=>inp.value='');
    showToast(savedLines.length+' voorraadregels opgeslagen en toegevoegd aan historie.');
  }catch(e){
    showToast('Voorraad kon niet volledig worden opgeslagen: '+e.message);
  }
});

function searchableCustomerNames(){
  const names=new Map();
  for(const c of customers){
    const name=String(c.name||'').trim();
    if(name&&!names.has(name.toLowerCase()))names.set(name.toLowerCase(),name);
  }
  return [...names.values()].sort((a,b)=>a.localeCompare(b,'nl',{sensitivity:'base'}));
}
function renderCustomersDatalist(){
  document.getElementById('customerList').innerHTML=searchableCustomerNames()
    .map(name=>`<option value="${esc(name)}"></option>`).join('');
  if(document.activeElement===document.getElementById('saleCustomer'))renderSaleCustomerSuggestions();
}
function renderSaleCustomerSuggestions(){
  const input=document.getElementById('saleCustomer');
  const box=document.getElementById('truckCustomerSuggestions');
  const q=input.value.trim().toLowerCase();
  const names=searchableCustomerNames().filter(name=>name.toLowerCase().includes(q)).slice(0,20);
  box.replaceChildren();
  for(const name of names){
    const button=document.createElement('button');
    button.type='button';button.textContent=name;
    button.onclick=()=>{input.value=name;box.classList.add('hidden');};
    box.appendChild(button);
  }
  box.classList.toggle('hidden',!names.length);
}
(function(){
  const lookup=document.getElementById('truckCustomerLookup');
  const input=document.getElementById('saleCustomer');
  const box=document.getElementById('truckCustomerSuggestions');
  input.addEventListener('focus',renderSaleCustomerSuggestions);
  input.addEventListener('input',renderSaleCustomerSuggestions);
  input.addEventListener('keydown',e=>{if(e.key==='Escape')box.classList.add('hidden');});
  lookup.addEventListener('focusout',()=>setTimeout(()=>{
    if(!lookup.contains(document.activeElement))box.classList.add('hidden');
  },0));
})();

document.getElementById('addCustomerBtn').onclick=async()=>{
  if(currentRole!=='admin'){showToast('Alleen beheerder kan klanten beheren.');return;}
  const name=document.getElementById('newCustomer').value.trim();
  if(!name) return;
  if(customers.some(c=>c.name.toLowerCase()===name.toLowerCase())){showToast('Deze klant bestaat al.');return;}
  const ref=await addDoc(collection(db,'customers'),{name});
  rememberCustomer(ref.id,name); document.getElementById('newCustomer').value=''; renderCustomers(); renderCustomersDatalist();
};

function renderCustomers(){
  const el=document.getElementById('customersList');
  if(!el) return;

  const q=(document.getElementById('customerSearch')?.value||'').toLowerCase().trim();
  let arr=customers.slice().sort((a,b)=>a.name.localeCompare(b.name));
  if(q) arr=arr.filter(c=>c.name.toLowerCase().startsWith(q));

  el.innerHTML=arr.length?arr.map(c=>`
    <div class="customer-row">
      <strong>${esc(c.name)}</strong>
      ${currentRole==='admin'?`
        <button class="icon-btn" data-customer-history="${c.id}">Overzicht</button>
        <button class="danger icon-btn" data-del-customer="${c.id}">Verwijderen</button>
      `:''}
    </div>
  `).join(''):'<div class="muted">Geen klanten gevonden.</div>';

  el.querySelectorAll('[data-customer-history]').forEach(b=>{
    b.onclick=()=>{
      const c=customers.find(x=>x.id===b.dataset.customerHistory);
      if(c) showCustomerPurchaseOverview(c.name);
    };
  });

  el.querySelectorAll('[data-del-customer]').forEach(b=>b.onclick=async()=>{
    await deleteDoc(doc(db,'customers',b.dataset.delCustomer));
    customers=customers.filter(c=>c.id!==b.dataset.delCustomer);
    autoSyncCustomerSig=currentCustomerSignature();
    renderCustomers();
    renderCustomersDatalist();
  });
}

const customerSearch=document.getElementById('customerSearch');
if(customerSearch){
  customerSearch.addEventListener('input',renderCustomers);
}

function customerPurchaseData(customerName){
  const key=String(customerName||'').trim().toLowerCase();
  const customerSales=sales.filter(
    s=>String(s.customer||'').trim().toLowerCase()===key
  );
  const grouped={};

  customerSales.forEach(s=>{
    (s.lines||[]).forEach(l=>{
      const unit=l.label||l.unit||'EACH';
      const groupKey=(l.productId||l.code||l.name||'')+'_'+unit;
      if(!grouped[groupKey]){
        grouped[groupKey]={
          code:l.code||'',
          name:l.name||'',
          unit,
          qty:0,
          total:0,
          lastDate:s.createdAt||s.date||''
        };
      }
      grouped[groupKey].qty+=Number(l.qty||0);
      grouped[groupKey].total+=Number(
        l.total ?? ((l.subtotal ?? (Number(l.price||0)*Number(l.qty||0))) + Number(l.obAmount||0))
      );
      const d=s.createdAt||s.date||'';
      if(String(d)>String(grouped[groupKey].lastDate||'')) grouped[groupKey].lastDate=d;
    });
  });

  return {
    sales:customerSales,
    products:Object.values(grouped).sort((a,b)=>
      a.name.localeCompare(b.name) || String(a.unit).localeCompare(String(b.unit))
    ),
    total:customerSales.reduce((sum,s)=>sum+Number(s.total||0),0)
  };
}

function showCustomerPurchaseOverview(customerName){
  if(currentRole!=='admin') return;
  const data=customerPurchaseData(customerName);

  document.getElementById('customerPurchaseOverlay')?.remove();

  const overlay=document.createElement('div');
  overlay.id='customerPurchaseOverlay';
  overlay.style.cssText='position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:9999;padding:20px;overflow:auto';

  overlay.innerHTML=`
    <div style="background:#fff;max-width:1000px;margin:20px auto;padding:24px;border-radius:16px">
      <div style="display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap">
        <h2 style="margin:0">Aankoopoverzicht — ${esc(customerName)}</h2>
        <button id="closeCustomerPurchase" class="danger icon-btn">Sluiten</button>
      </div>

      ${data.sales.length?`
        <p><strong>Aantal bestellingen:</strong> ${data.sales.length}</p>
        <div style="overflow:auto">
          <table>
            <thead>
              <tr>
                <th>Code</th>
                <th>Product</th>
                <th>Eenheid</th>
                <th>Totaal gekocht</th>
                <th>Laatste aankoop</th>
                <th>Bedrag</th>
              </tr>
            </thead>
            <tbody>
              ${data.products.map(p=>`
                <tr>
                  <td>${esc(p.code)}</td>
                  <td>${esc(p.name)}</td>
                  <td>${esc(p.unit)}</td>
                  <td>${p.qty}</td>
                  <td>${p.lastDate?new Date(p.lastDate).toLocaleDateString('nl-NL'):'-'}</td>
                  <td>${money(p.total)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
        <h3 style="text-align:right">Totaal besteed: ${money(data.total)}</h3>
        <button id="printCustomerPurchase" class="secondary">Print klantoverzicht</button>
      `:`<p class="muted">Geen oude bestellingen gevonden voor deze klant.</p>`}
    </div>
  `;

  document.body.appendChild(overlay);
  document.getElementById('closeCustomerPurchase').onclick=()=>overlay.remove();

  const printBtn=document.getElementById('printCustomerPurchase');
  if(printBtn) printBtn.onclick=()=>printCustomerPurchaseOverview(customerName);
}

function printCustomerPurchaseOverview(customerName){
  const data=customerPurchaseData(customerName);
  printHtml(`
    <h1>Maxi-Truck — Klant aankoopoverzicht</h1>
    <p><strong>Klant:</strong> ${esc(customerName)}</p>
    <p><strong>Datum rapport:</strong> ${new Date().toLocaleDateString('nl-NL')}</p>
    <p><strong>Aantal bestellingen:</strong> ${data.sales.length}</p>
    <table>
      <tr>
        <th>Code</th><th>Product</th><th>Eenheid</th>
        <th>Totaal gekocht</th><th>Laatste aankoop</th><th>Bedrag</th>
      </tr>
      ${data.products.map(p=>`
        <tr>
          <td>${esc(p.code)}</td>
          <td>${esc(p.name)}</td>
          <td>${esc(p.unit)}</td>
          <td>${p.qty}</td>
          <td>${p.lastDate?new Date(p.lastDate).toLocaleDateString('nl-NL'):'-'}</td>
          <td>${money(p.total)}</td>
        </tr>
      `).join('')}
    </table>
    <h2 style="text-align:right">Totaal besteed: ${money(data.total)}</h2>
  `);
}


function fillProductForm(p){
  if(!p) return;
  document.getElementById('productId').value=p.id;
  document.getElementById('pCode').value=p.code||'';
  document.getElementById('pName').value=p.name||'';
  document.getElementById('pCategory').value=p.category||'CANDY';
  document.getElementById('pPrice').value=p.price ?? '';
  document.getElementById('pP12Price').value=p.p12Price ?? '';
  document.getElementById('pQtyPrice1Qty').value=p.qtyPrice1Qty ?? '';
  document.getElementById('pQtyPrice1Price').value=p.qtyPrice1Price ?? '';
  document.getElementById('pQtyPrice2Qty').value=p.qtyPrice2Qty ?? '';
  document.getElementById('pQtyPrice2Price').value=p.qtyPrice2Price ?? '';
  document.getElementById('pCrtPrice').value=p.crtPrice ?? '';
  document.getElementById('pCrtPcs').value=p.crtPcs ?? '';
  document.getElementById('pCrtFree').checked=!!p.crtFree;
  document.getElementById('pMixCrt').checked=!!p.mixCrtEnabled;
  document.getElementById('pMixCrtGroup').value=p.mixCrtGroup||'';
  refreshMixCrtForm();
  document.getElementById('pStock').value=p.stock ?? 0;
  document.getElementById('pCommission').value=p.commission ?? 0;
  document.getElementById('pCommissionBase').value=p.commissionBase ?? '';
  document.getElementById('pTpP12CommissionBase').value=p.tpP12CommissionBase ?? '';
  document.getElementById('pTpCrtCommissionBase').value=p.tpCrtCommissionBase ?? '';
  document.getElementById('pTpCommission').checked=!!p.tpCommission;
  document.getElementById('pOb').value=p.ob ?? 0;
  setPhotoPreview(p.photo||'');
}


function findProductByCode(code){
  const c=String(code||'').trim().toLowerCase();
  if(!c) return null;
  return products.find(p=>String(p.code||'').trim().toLowerCase()===c) || null;
}

async function lookupProductByCode(code,{showMessage=true}={}){
  const status=document.getElementById('codeLookupStatus');
  const clean=String(code||'').trim();
  if(!clean){
    if(status) status.textContent='';
    return null;
  }

  if(status) status.textContent='Code zoeken...';

  // First try already loaded products
  let existing=findProductByCode(clean);
  if(existing){
    fillProductForm(existing);
    if(status) status.textContent='Bestaand product geladen.';
    if(showMessage) showToast('Bestaande code gevonden. Gegevens zijn geladen.');
    return existing;
  }

  // Then query Firestore directly, so it also works if the local list is stale
  try{
    const exactSnap=await getDocs(query(collection(db,'products'),where('code','==',clean)));
    if(!exactSnap.empty){
      const d=exactSnap.docs[0];
      existing={id:d.id,...d.data()};
      if(!products.some(p=>p.id===existing.id)) products.push(existing);
      fillProductForm(existing);
      if(status) status.textContent='Bestaand product geladen.';
      if(showMessage) showToast('Bestaande code gevonden. Gegevens zijn geladen.');
      return existing;
    }

    // Fallback for codes that may have been stored as numbers
    if(/^\d+$/.test(clean)){
      const numeric=Number(clean);
      const numSnap=await getDocs(query(collection(db,'products'),where('code','==',numeric)));
      if(!numSnap.empty){
        const d=numSnap.docs[0];
        existing={id:d.id,...d.data()};
        if(!products.some(p=>p.id===existing.id)) products.push(existing);
        fillProductForm(existing);
        if(status) status.textContent='Bestaand product geladen.';
        if(showMessage) showToast('Bestaande code gevonden. Gegevens zijn geladen.');
        return existing;
      }
    }
  }catch(e){
    console.error('Code zoeken mislukt:',e);
    if(status) status.textContent='Code zoeken kon niet worden voltooid.';
    return null;
  }

  if(status) status.textContent='Nieuwe productcode.';
  return null;
}

let codeLookupTimer=null;
document.getElementById('pCode').addEventListener('input',()=>{
  clearTimeout(codeLookupTimer);
  const code=document.getElementById('pCode').value.trim();
  const status=document.getElementById('codeLookupStatus');
  if(!code){
    if(status) status.textContent='';
    return;
  }
  codeLookupTimer=setTimeout(()=>lookupProductByCode(code,{showMessage:false}),500);
});

document.getElementById('pCode').addEventListener('change',()=>{
  lookupProductByCode(document.getElementById('pCode').value,{showMessage:true});
});

document.getElementById('pCode').addEventListener('blur',()=>{
  lookupProductByCode(document.getElementById('pCode').value,{showMessage:false});
});

function refreshMixCrtForm(){
  const top=document.getElementById('pCategory').value==='TOPPERS';
  const enabled=document.getElementById('pMixCrt');
  const group=document.getElementById('pMixCrtGroup');
  enabled.disabled=!top;
  group.disabled=!top||!enabled.checked;
  if(enabled.checked&&top&&!group.value.trim())group.value='TOPPERS';
  const names=[...new Set(products.filter(p=>p.mixCrtEnabled&&p.mixCrtGroup).map(p=>p.mixCrtGroup))].sort();
  document.getElementById('mixCrtGroupList').innerHTML=names.map(n=>`<option value="${esc(n)}"></option>`).join('');
}
document.getElementById('pCategory').addEventListener('change',refreshMixCrtForm);
document.getElementById('pMixCrt').addEventListener('change',refreshMixCrtForm);

function resetProductForm(){
  ['productId','pCode','pName','pPrice','pP12Price','pQtyPrice1Qty','pQtyPrice1Price','pQtyPrice2Qty','pQtyPrice2Price','pCrtPrice','pCrtPcs','pStock','pCommission','pOb'].forEach(id=>document.getElementById(id).value='');
  document.getElementById('pPhoto').value='';
  document.getElementById('pCategory').value='CANDY';
  document.getElementById('pCrtFree').checked=false;
  document.getElementById('pMixCrt').checked=false;
  document.getElementById('pMixCrtGroup').value='';
  refreshMixCrtForm();
  setPhotoPreview('');
  document.getElementById('pCommissionBase').value='';
  document.getElementById('pTpP12CommissionBase').value='';
  document.getElementById('pTpCrtCommissionBase').value='';
  document.getElementById('pTpCommission').checked=false;
}
document.getElementById('pPhoto').addEventListener('change',async e=>{
  const file=e.target.files && e.target.files[0]; if(!file)return;
  try{setPhotoPreview(await compressPhoto(file));}catch(e){showToast('Foto kon niet worden gelezen.');}
});
document.getElementById('removePhotoBtn').onclick=()=>{document.getElementById('pPhoto').value='';setPhotoPreview('');};

document.getElementById('saveProductBtn').onclick=async()=>{
  if(currentRole!=='admin'){showToast('Alleen beheerder kan producten wijzigen.');return;}
  let id=document.getElementById('productId').value;
  let oldProduct=id?products.find(x=>x.id===id):null;
  const data={
    code:document.getElementById('pCode').value.trim(),
    name:document.getElementById('pName').value.trim(),
    category:document.getElementById('pCategory').value,
    price:Number(document.getElementById('pPrice').value),
    p12Price:document.getElementById('pP12Price').value===''?null:Number(document.getElementById('pP12Price').value),
    qtyPrice1Qty:document.getElementById('pQtyPrice1Qty').value===''?null:Number(document.getElementById('pQtyPrice1Qty').value),
    qtyPrice1Price:document.getElementById('pQtyPrice1Price').value===''?null:Number(document.getElementById('pQtyPrice1Price').value),
    qtyPrice2Qty:document.getElementById('pQtyPrice2Qty').value===''?null:Number(document.getElementById('pQtyPrice2Qty').value),
    qtyPrice2Price:document.getElementById('pQtyPrice2Price').value===''?null:Number(document.getElementById('pQtyPrice2Price').value),
    crtPrice:document.getElementById('pCrtPrice').value===''?null:Number(document.getElementById('pCrtPrice').value),
    crtPcs:document.getElementById('pCrtPcs').value===''?null:Number(document.getElementById('pCrtPcs').value),
    crtFree:document.getElementById('pCrtFree').checked===true,
    mixCrtEnabled:document.getElementById('pCategory').value==='TOPPERS'&&document.getElementById('pMixCrt').checked,
    mixCrtGroup:document.getElementById('pMixCrtGroup').value.trim().replace(/\s+/g,' ').toUpperCase(),
    stock:Number(document.getElementById('pStock').value),
    commission:Number(document.getElementById('pCommission').value||0),
    commissionBase:Number(document.getElementById('pCommissionBase').value||0),
    tpP12CommissionBase:Number(document.getElementById('pTpP12CommissionBase').value||0),
    tpCrtCommissionBase:Number(document.getElementById('pTpCrtCommissionBase').value||0),
    tpCommission:Boolean(document.getElementById('pTpCommission').checked),
    ob:Number(document.getElementById('pOb').value||0),
    photo:currentProductPhoto||''
  };
  if(!data.code||!data.name||!Number.isFinite(data.price)||!Number.isFinite(data.stock)){showToast('Vul alle verplichte velden in.');return;}
  const sameCode=await lookupProductByCode(data.code,{showMessage:false});
  // lookupProductByCode kan een bestaand product laden; gebruik daarna dat echte product-ID.
  if(sameCode){
    const formId=document.getElementById('productId').value;
    if(!id && formId===sameCode.id){
      id=sameCode.id;
      oldProduct=products.find(x=>x.id===id) || sameCode;
    } else if(sameCode.id!==id){
      fillProductForm(sameCode);
      showToast('Deze productcode bestaat al. Bestaande gegevens zijn geladen.');
      return;
    }
  }
  if(data.crtPrice!==null && (!Number.isFinite(data.crtPrice) || !Number.isFinite(data.crtPcs) || data.crtPcs<1)){
    showToast('Vul bij CRT ook het aantal PCS per CRT in.');return;
  }
  if((data.qtyPrice1Qty!==null)!=(data.qtyPrice1Price!==null)){showToast('Vul bij aantalprijs 1 zowel aantal als prijs in.');return;}
  if((data.qtyPrice2Qty!==null)!=(data.qtyPrice2Price!==null)){showToast('Vul bij aantalprijs 2 zowel aantal als prijs in.');return;}
  if(data.qtyPrice1Qty!==null && data.qtyPrice1Qty<2){showToast('Aantalprijs 1 moet minimaal 2 zijn.');return;}
  if(data.qtyPrice2Qty!==null && data.qtyPrice2Qty<2){showToast('Aantalprijs 2 moet minimaal 2 zijn.');return;}
  if(data.mixCrtEnabled){
    if(!data.mixCrtGroup){showToast('Vul de kartongroep in.');return;}
    if(data.crtPrice===null||!Number.isFinite(data.crtPrice)||data.crtPrice<0||!Number.isSafeInteger(data.crtPcs)||data.crtPcs<1){showToast('Vul de CRT-prijs en een heel aantal PCS per CRT in.');return;}
    if(data.crtFree){showToast('CRT combineren geldt voor gesloten kartons zonder +1 FREE.');return;}
  }else data.mixCrtGroup='';
  if(data.crtPrice===null){data.crtPcs=null;data.crtFree=false;}
  const effectiveId=id || document.getElementById('productId').value;
  try{
    if(effectiveId){
      // updateDoc behoudt o.a. hiddenFromSales en maakt een op een andere pc
      // verwijderd product niet onbedoeld opnieuw aan.
      await updateDoc(doc(db,'products',effectiveId),data);
      if(!liveProductsUnsubscribe)applyProductList(products.map(p=>p.id===effectiveId?{...p,...data}:p));
    }else{
      const ref=await addDoc(collection(db,'products'),data);
      if(!liveProductsUnsubscribe&&!products.some(p=>p.id===ref.id))applyProductList([...products,{id:ref.id,...data}]);
    }
  }catch(e){showToast('Product opslaan mislukt: '+e.message);return;}
  if(oldProduct){
    const eachChanged=Number(oldProduct.price)!==Number(data.price);
    const oldCrt=oldProduct.crtPrice==null?null:Number(oldProduct.crtPrice);
    const newCrt=data.crtPrice==null?null:Number(data.crtPrice);
    const crtChanged=oldCrt!==newCrt;
    const oldP12=oldProduct.p12Price==null?null:Number(oldProduct.p12Price);
    const newP12=data.p12Price==null?null:Number(data.p12Price);
    const p12Changed=oldP12!==newP12;
    if(eachChanged||crtChanged||p12Changed){
      await addDoc(collection(db,'priceChanges'),{
        productId:effectiveId,
        productName:data.name,
        eachChanged,
        crtChanged,
        p12Changed,
        oldEachPrice:Number(oldProduct.price||0),
        newEachPrice:Number(data.price||0),
        oldP12Price:oldP12,
        newP12Price:newP12,
        oldCrtPrice:oldCrt,
        newCrtPrice:newCrt,
        changedAt:new Date().toISOString(),
        changedBy:currentUser.email
      });
    }
  }
  autoSyncProductSig=currentProductSignature();
  resetProductForm();
  renderProducts();
  renderProductSearch();
  showToast('Product opgeslagen.');
};
document.getElementById('cancelProductBtn').onclick=resetProductForm;
document.getElementById('productsFilter').addEventListener('input',renderProducts);

function renderProducts(){
  const q=document.getElementById('productsFilter').value.toLowerCase().trim();
  let arr=products.slice().sort((a,b)=>a.name.localeCompare(b.name));
  if(q) arr=arr.filter(p=>p.name.toLowerCase().includes(q)||String(p.code).toLowerCase().includes(q));
  const body=document.getElementById('productsBody');
  body.innerHTML=arr.length?arr.map(p=>`<tr class="admin-product-row ${p.hiddenFromSales?'is-hidden':''}">
    <td>${p.photo?`<img class="product-thumb" src="${p.photo}" alt="">`:''}</td>

    <td><strong>${esc(p.code)}</strong></td>
    <td>${currentRole==='admin'?`<button class="icon-btn admin-edit-btn" data-edit="${esc(p.id)}">Bewerken</button> <button type="button" class="danger icon-btn" data-delete-product="${esc(p.id)}">Verwijderen</button>`:''}</td>
    <td>${currentRole==='admin'?`<button class="icon-btn admin-visibility-btn ${p.hiddenFromSales?'admin-show-btn':'admin-hide-btn'}" data-toggle-hidden="${p.id}" title="Klik om zichtbaarheid te veranderen">${p.hiddenFromSales?'Nee':'Ja'}</button>`:(p.hiddenFromSales?'Nee':'Ja')}</td>
    <td class="${Number(p.stock)<0?'admin-negative-stock':''}">${currentRole==='admin'?`<input type="number" step="1" class="admin-stock-input ${Number(p.stock)<0?'admin-negative-stock':''}" data-stock-id="${p.id}" value="${Number(p.stock)||0}" aria-label="Voorraad van ${esc(p.name)} aanpassen" title="Wijzig voorraad en druk Enter of klik buiten het vak">`:p.stock}</td>
    <td class="admin-product-name" title="${esc(p.name)}">${esc(p.name)}</td>
    <td>${esc(p.category||'-')}${p.category==='TOPPERS'&&p.mixCrtEnabled?`<div style="color:#166534;font-weight:700">CRT: ${esc(p.mixCrtGroup||'TOPPERS')}</div>`:''}</td>
    <td>${money(p.price)}</td>
    <td>${p.p12Price!=null?money(p.p12Price):'-'}</td>
    <td>${p.crtPrice!=null?money(p.crtPrice):'-'}</td>

    <td>${Number(p.commission||0).toFixed(2)}%</td>
    <td>${Number(p.ob||0).toLocaleString("nl-NL",{maximumFractionDigits:2})}%</td>

    

  </tr>`).join(''):'<tr><td colspan="12" class="muted">Geen producten.</td></tr>';
  body.onclick=e=>{
    const row=e.target.closest('tr.admin-product-row');
    if(!row || !body.contains(row))return;
    body.querySelectorAll('tr.admin-product-row.is-selected').forEach(r=>r.classList.remove('is-selected'));
    row.classList.add('is-selected');
  };
  body.querySelectorAll('[data-edit]').forEach(b=>b.onclick=()=>{
    const p=products.find(x=>x.id===b.dataset.edit); if(!p)return;
    fillProductForm(p);
    window.scrollTo({top:0,behavior:'smooth'});
  });
  body.querySelectorAll('[data-delete-product]').forEach(b=>b.onclick=async()=>{
    if(currentRole!=='admin'||b.disabled)return;
    const id=b.dataset.deleteProduct;
    const p=products.find(x=>x.id===id);
    if(!p)return;
    if(!confirm('Product verwijderen: '+p.name+' ('+p.code+')? Het verdwijnt ook van de verkooptablet. Eerdere facturen blijven bewaard.'))return;
    b.disabled=true;
    try{
      await deleteDoc(doc(db,'products',id));
      if(!liveProductsUnsubscribe)applyProductList(products.filter(x=>x.id!==id));
      if(document.getElementById('productId').value===id)resetProductForm();
      showToast('Product verwijderd.');
    }catch(e){showToast('Verwijderen mislukt: '+e.message);}
    finally{b.disabled=false;}
  });
  body.querySelectorAll('[data-stock-id]').forEach(input=>{
    const p=products.find(x=>x.id===input.dataset.stockId);
    if(!p)return;
    const save=async()=>{
      if(input.disabled)return;
      const raw=input.value.trim();
      const next=Number(raw);
      if(raw===''||!Number.isInteger(next)){
        showToast('Vul een geldig heel aantal in.');
        input.value=p.stock;
        return;
      }
      if(next===Number(p.stock))return;
      input.disabled=true;
      try{
        await updateDoc(doc(db,'products',p.id),{stock:next});
        p.stock=next;
        input.classList.toggle('admin-negative-stock',next<0);
        input.closest('td')?.classList.toggle('admin-negative-stock',next<0);
        showToast('Voorraad opgeslagen.');
        renderProducts();
        renderProductSearch();
      }catch(e){
        input.value=p.stock;
        showToast('Voorraad opslaan mislukt: '+e.message);
      }finally{input.disabled=false;}
    };
    input.addEventListener('change',save);
    input.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();input.blur();}});
  });
  body.querySelectorAll('[data-toggle-hidden]').forEach(b=>b.onclick=async()=>{
    if(currentRole!=='admin') return;
    const p=products.find(x=>x.id===b.dataset.toggleHidden);
    if(!p) return;
    const hidden=!p.hiddenFromSales;
    try {
      await updateDoc(doc(db,'products',p.id),{hiddenFromSales:hidden});
      p.hiddenFromSales=hidden;
      renderProducts(); renderProductSearch();
      showToast(hidden?'Product verborgen in SALES.':'Product weer zichtbaar in SALES.');
    } catch(e){ showToast('Opslaan mislukt: '+e.message); }
  });
}

document.getElementById('productSearch').addEventListener('input',renderProductSearch);
document.getElementById('saleCategoryFilter')?.addEventListener('change',renderProductSearch);

// Categorieknoppen voor directe selectie op de verkooptablet.
(function initSaleCategoryButtons(){
  const select=document.getElementById('saleCategoryFilter');
  const group=document.getElementById('saleCategoryButtons');
  if(!select || !group) return;
  const sync=()=>group.querySelectorAll('button').forEach(btn=>{
    const active=btn.dataset.category===select.value;
    btn.classList.toggle('active',active);
    btn.setAttribute('aria-pressed',String(active));
  });
  Array.from(select.options).forEach(option=>{
    const btn=document.createElement('button');
    btn.type='button';
    btn.className='sale-category-button';
    btn.dataset.category=option.value;
    btn.textContent=option.value ? option.textContent : 'ALLE';
    btn.addEventListener('click',()=>{
      document.getElementById('productSearch').value='';
      select.value=option.value;
      select.dispatchEvent(new Event('change',{bubbles:true}));
      document.getElementById('truckCatalogHeading').scrollIntoView({behavior:'auto',block:'start'});
      sync();
    });
    group.appendChild(btn);
  });
  select.addEventListener('change',sync);
  sync();
})();

document.getElementById('truckSearchJump').onclick=()=>{
  const input=document.getElementById('productSearch');
  const select=document.getElementById('saleCategoryFilter');
  select.value='';
  select.dispatchEvent(new Event('change',{bubbles:true}));
  input.scrollIntoView({behavior:'auto',block:'center'});
  input.focus({preventScroll:true});
  input.select();
};

let pendingSaleSearchReset=false;
let saleSearchResetTimer=null;
function clearSearchAfterSelection(mode='now'){
  const search=document.getElementById('productSearch');
  if(search.value.trim()){
    search.value='';
    pendingSaleSearchReset=true;
  }
  if(!pendingSaleSearchReset)return;
  // Keep the focused quantity field alive while the seller types e.g. 12 or 24.
  if(mode==='typing')return;
  if(mode==='now'){renderProductSearch();return;}
  clearTimeout(saleSearchResetTimer);
  saleSearchResetTimer=setTimeout(()=>{
    if(!pendingSaleSearchReset)return;
    if(document.activeElement?.matches?.('#productResults .sale-unit-qty'))return;
    renderProductSearch();
  },150);
}
function renderProductSearch(){
  pendingSaleSearchReset=false;
  clearTimeout(saleSearchResetTimer);
  saleSearchResetTimer=null;
  const q=document.getElementById('productSearch').value.toLowerCase().trim();
  const words=q.split(/\s+/).filter(Boolean);

  const category=(document.getElementById('saleCategoryFilter')?.value||'').trim();

  let arr=products.slice().filter(p=>{
    if(p.hiddenFromSales===true) return false;
    if(category && String(p.category||'CANDY')!==category) return false;
    if(!words.length) return true;
    const hay=(String(p.name||'')+' '+String(p.code||'')).toLowerCase();
    return words.every(w=>hay.includes(w));
  });

  arr.sort((a,b)=>{
    if(!q) return a.name.localeCompare(b.name);
    const an=String(a.name||'').toLowerCase();
    const bn=String(b.name||'').toLowerCase();
    const ac=String(a.code||'').toLowerCase();
    const bc=String(b.code||'').toLowerCase();

    const score=(name,code)=>{
      if(code===q) return 0;
      if(name===q) return 1;
      if(code.startsWith(q)) return 2;
      if(name.startsWith(q)) return 3;
      if(name.split(/\s+/).some(w=>w.startsWith(q))) return 4;
      return 5;
    };

    return score(an,ac)-score(bn,bc) || an.localeCompare(bn);
  });
  const saleRow=(p,unit,label,price)=>{
    const saved=cart.find(l=>l.key===p.id+'_'+unit);
    const qty=saved?String(saved.qty):'';
    return `<div class="sale-unit-row"><div class="sale-unit-info"><b>${label}</b><span>${money(price)}</span></div><div class="sale-qty-control"><button type="button" class="sale-step" data-step="-1" aria-label="${label} verminderen">−</button><input class="sale-unit-qty" type="number" min="1" step="1" placeholder="Aantal" inputmode="numeric" aria-label="Aantal ${label}" data-qty-unit="${unit}" data-qty-product="${p.id}" value="${qty}"><button type="button" class="sale-step" data-step="1" aria-label="${label} verhogen">+</button></div></div>`;
  };
  document.getElementById('productResults').innerHTML=arr.map(p=>`<article class="product-card sale-grid-card">${p.photo?`<img class="product-card-photo" src="${p.photo}" alt="${esc(p.name)}">`:''}<div class="sale-card-category">${esc(p.category||'CANDY')}</div><strong class="sale-card-name">${esc(p.name)}</strong><span class="sale-card-code">${esc(p.code||'')}</span>${p.category==='TOPPERS'&&p.mixCrtEnabled?`<span style="color:#166534;font-size:.85em;font-weight:700">CRT combineren: ${esc(p.mixCrtGroup||'TOPPERS')}</span>`:''}<div class="sale-unit-list">${saleRow(p,'EACH','EACH',p.price)}${p.p12Price!=null?saleRow(p,'P12','P12',p.p12Price):''}${p.crtPrice!=null?saleRow(p,'CRT','CRT'+(p.crtFree?' +1 FREE':''),p.crtPrice):''}${p.qtyPrice1Qty!=null?saleRow(p,'DEAL1',p.qtyPrice1Qty+' EACH',p.qtyPrice1Price):''}${p.qtyPrice2Qty!=null?saleRow(p,'DEAL2',p.qtyPrice2Qty+' EACH',p.qtyPrice2Price):''}</div></article>`).join('')||'<div class="muted">Geen product gevonden.</div>';
  document.querySelectorAll('#productResults .sale-unit-qty').forEach(input=>{
    input.addEventListener('input',()=>{
      const raw=input.value.trim();
      if(raw==='' || raw==='0'){
        setCartQuantity(input.dataset.qtyProduct,input.dataset.qtyUnit,0);
      }else{
        const qty=Number(raw);
        if(Number.isSafeInteger(qty)&&qty>0){
          setCartQuantity(input.dataset.qtyProduct,input.dataset.qtyUnit,qty);
          if(cart.some(l=>l.key===input.dataset.qtyProduct+'_'+input.dataset.qtyUnit&&l.qty===qty))clearSearchAfterSelection('typing');
        }
      }
    });
    input.addEventListener('change',()=>{
      const qty=Number(input.value);
      if(!Number.isSafeInteger(qty)||qty<0){
        const saved=cart.find(l=>l.key===input.dataset.qtyProduct+'_'+input.dataset.qtyUnit);
        input.value=saved?String(saved.qty):'';
      }else{
        // Ook bij Android-toetsenborden die pas bij verlaten een change-event sturen.
        setCartQuantity(input.dataset.qtyProduct,input.dataset.qtyUnit,qty);
        if(qty===0)input.value='';
        else if(cart.some(l=>l.key===input.dataset.qtyProduct+'_'+input.dataset.qtyUnit&&l.qty===qty))clearSearchAfterSelection('after-input');
      }
    });
    input.addEventListener('blur',()=>{if(pendingSaleSearchReset)clearSearchAfterSelection('after-input');});
    input.addEventListener('keydown',e=>{
      if(e.key==='Enter'){e.preventDefault();input.blur();}
    });
  });
  document.querySelectorAll('#productResults .sale-step').forEach(button=>button.addEventListener('click',()=>{
    const input=button.parentElement.querySelector('.sale-unit-qty');
    const current=Math.max(0,Math.floor(Number(input.value)||0));
    const next=Math.max(0,current+Number(button.dataset.step));
    input.value=next?String(next):'';
    setCartQuantity(input.dataset.qtyProduct,input.dataset.qtyUnit,next);
    if(Number(button.dataset.step)>0&&next>0&&cart.some(l=>l.key===input.dataset.qtyProduct+'_'+input.dataset.qtyUnit&&l.qty===next))clearSearchAfterSelection();
  }));
}

function setCartQuantity(id,unit,qty){
  const key=id+'_'+unit;
  const existing=cart.find(l=>l.key===key);
  if(qty===0){
    if(existing){cart.splice(cart.indexOf(existing),1);renderCart();}
    return;
  }
  if(!Number.isSafeInteger(qty)||qty<1)return;
  if(existing){existing.qty=qty;renderCart();}
  else addToCart(id,unit,qty);
}

function cartLineForProduct(p,unit,qty){
  if(!p||p.hiddenFromSales===true)return null;
  let unitsPerSale=1,unitPrice=Number(p.price||0),freePerCrt=0,label='EACH';
  if(unit==='P12'){
    if(p.p12Price==null)return null;
    unitsPerSale=12;unitPrice=Number(p.p12Price);label='P12';
  }else if(unit==='DEAL1'||unit==='DEAL2'){
    const count=unit==='DEAL1'?p.qtyPrice1Qty:p.qtyPrice2Qty;
    const price=unit==='DEAL1'?p.qtyPrice1Price:p.qtyPrice2Price;
    if(count==null||price==null)return null;
    unitsPerSale=Number(count);unitPrice=Number(price);label=`${unitsPerSale} EACH`;
  }else if(unit==='CRT'){
    if(p.crtPrice==null||!Number.isFinite(Number(p.crtPrice))||Number(p.crtPrice)<0)return null;
    unitsPerSale=Math.floor(Number(p.crtPcs));
    if(!Number.isFinite(unitsPerSale)||unitsPerSale<1)return null;
    unitPrice=Number(p.crtPrice);freePerCrt=p.crtFree?1:0;label='CRT';
  }else if(unit!=='EACH'){return null;}
  if(!Number.isFinite(unitPrice)||unitPrice<0||!Number.isFinite(unitsPerSale)||unitsPerSale<1)return null;
  return {
    key:p.id+'_'+unit,productId:p.id,code:p.code,name:p.name,price:unitPrice,
    commission:p.commission||0,commissionBase:p.commissionBase||0,
    tpP12CommissionBase:p.tpP12CommissionBase||0,tpCrtCommissionBase:p.tpCrtCommissionBase||0,
    tpCommission:!!p.tpCommission,ob:p.ob||0,qty,unit,label,unitsPerSale,freePerCrt,
    stockUnitsPerSale:unitsPerSale+freePerCrt,
    mixCrtEnabled:p.category==='TOPPERS'&&p.mixCrtEnabled===true&&!p.crtFree,
    mixCrtGroup:String(p.mixCrtGroup||'').trim().replace(/\s+/g,' ').toUpperCase(),
    mixCrtPcs:Number(p.crtPcs||0),
    mixCrtPrice:p.crtPrice==null?null:Number(p.crtPrice),
    mixEachPrice:Number(p.price||0),
    mixP12Price:p.p12Price==null?null:Number(p.p12Price)
  };
}

// A composite carton is a pricing adjustment, not a new product/stock line.
function priceCart(lines){
  const result=lines.map(l=>({...calcLine(l),mixPcs:0,mixAdjustment:0}));
  const groups=new Map(),summaries=[];
  const cents=n=>Math.round(Number(n)*100);
  for(const [i,l] of lines.entries()){
    const size=l.mixCrtPcs,price=l.mixCrtPrice;
    if(!l.mixCrtEnabled||!l.mixCrtGroup||!Number.isSafeInteger(size)||size<1||
       price===null||!Number.isFinite(price)||price<0||!Number.isSafeInteger(l.qty)||l.qty<1||
       !['EACH','P12'].includes(l.unit)||!Number.isFinite(l.price)||l.price<0)continue;
    if(!Number.isFinite(l.mixEachPrice)||l.mixEachPrice<0||
       (l.mixP12Price!==null&&(!Number.isFinite(l.mixP12Price)||l.mixP12Price<0)))continue;
    // A sealed P12 is never split. It can form a carton only when the carton
    // contains a whole number of packs of twelve.
    if(l.unit==='P12'&&size%12!==0)continue;
    // Exact matching prices: even the same group and 72 PCS do not allow
    // a combination if ANY configured sale price differs.
    const key=JSON.stringify([l.mixCrtGroup,size,price,Number(l.ob||0),l.mixEachPrice,l.mixP12Price]);
    if(!groups.has(key))groups.set(key,{name:l.mixCrtGroup,size,price:cents(price),indices:[]});
    groups.get(key).indices.push(i);
  }
  for(const g of groups.values()){
    const count=g.indices.reduce((n,i)=>n+lines[i].qty*lines[i].unitsPerSale,0);
    const cartons=Math.floor(count/g.size);
    if(!cartons)continue;
    const matched=cartons*g.size,target=cartons*g.price;
    if(!Number.isSafeInteger(matched)||!Number.isSafeInteger(target))continue;
    let remaining=matched,allocated=0,normal=0;
    // Allocate complete P12 packs before filling the remaining slots with EACH.
    const order=g.indices.slice().sort((a,b)=>lines[b].unitsPerSale-lines[a].unitsPerSale||a-b);
    for(const i of order){
      const l=lines[i],units=l.unitsPerSale;
      const qty=Math.min(l.qty,Math.floor(remaining/units));
      if(!qty)continue;
      const pcs=qty*units;
      remaining-=pcs;
      const nextAllocated=Math.round(target*(matched-remaining)/matched);
      const portion=nextAllocated-allocated;
      allocated=nextAllocated;
      const standard=cents(l.price)*qty;
      normal+=standard;
      const adj=standard-portion;
      const subtotal=(cents(l.price)*(l.qty-qty)+portion)/100;
      const obAmount=subtotal*(Number(l.ob||0)/100);
      result[i]={subtotal,obAmount,total:subtotal+obAmount,mixPcs:pcs,mixAdjustment:adj/100};
    }
    summaries.push({group:g.name,cartons,pcsPerCrt:g.size,cartonPrice:g.price/100,subtotal:target/100,adjustment:(normal-target)/100});
  }
  return {lines:result,summaries};
}
function mixSummaryText(summaries){
  return (summaries||[]).map(g=>`<div>${g.cartons} × CRT ${esc(g.group)} (${g.pcsPerCrt} PCS per CRT) × ${money(g.cartonPrice)} = ${money(g.subtotal)} excl. OB</div>`).join('');
}
function mixLineNote(pcs,adjustment){
  return pcs?`<div style="font-size:.85em;color:inherit">CRT-prijs: ${pcs} PCS${adjustment? ' • correctie '+(adjustment>0?'−':'+')+money(Math.abs(adjustment)):''}</div>`:'';
}

function reconcileOpenCart(){
  let changed=false,removed=0;
  const byId=new Map(products.map(p=>[p.id,p]));
  const next=[];
  for(const old of cart){
    const updated=cartLineForProduct(byId.get(old.productId),old.unit||'EACH',old.qty);
    if(!updated){removed++;changed=true;continue;}
    // Laat een ongewijzigde regel intact, inclusief de ingevoerde hoeveelheid.
    if(Object.keys(updated).some(key=>updated[key]!==old[key])){next.push(updated);changed=true;}
    else next.push(old);
  }
  if(changed)cart=next;
  return {changed,removed};
}

function addToCart(id,unit='EACH',requestedQty=1){
  const p=products.find(x=>x.id===id);
  if(!p||p.hiddenFromSales===true){showToast('Product niet beschikbaar.');return;}
  const addQty=Math.max(1,Math.floor(Number(requestedQty)||1));
  const key=id+'_'+unit;
  const existing=cart.find(x=>x.key===key);
  const newQty=(existing?Number(existing.qty||0):0)+addQty;
  const line=cartLineForProduct(p,unit,newQty);
  if(!line){
    showToast(unit==='CRT'?'Vul bij Producten eerst de CRT-prijs en PCS per CRT in.':unit+'-prijs of aantal is niet ingesteld.');
    document.querySelectorAll('#productResults .sale-unit-qty').forEach(input=>{if(input.dataset.qtyProduct===id&&input.dataset.qtyUnit===unit)input.value=existing?String(existing.qty):'';});
    return;
  }
  if(existing)cart[cart.indexOf(existing)]=line;
  else cart.push(line);
  renderCart();
  if(unit==='CRT')showToast(`${addQty} CRT toegevoegd aan de factuur.`);
}
function renderCart(){
  const body=document.getElementById('cartBody');
  const empty=document.getElementById('cartEmpty');
  const table=document.getElementById('cartTable');
  if(cart.length===0){empty.classList.remove('hidden');table.classList.add('hidden');}
  else{empty.classList.add('hidden');table.classList.remove('hidden');}

  const pricing=priceCart(cart);
  body.innerHTML=cart.map((l,i)=>`
    <tr>
      <td><strong>${esc(l.code)}</strong></td>
      <td>
        ${esc(l.name)} <span class="unit-badge">${esc(l.label||l.unit)}</span>
        ${l.unit==='CRT'?`<div class="muted">${l.unitsPerSale} PCS per CRT${l.freePerCrt?` + ${l.freePerCrt} FREE`:''}</div>`:''}
      </td>
      <td>
        <div class="qty-stepper">
          <button type="button" class="qty-btn" data-dec="${i}" aria-label="Aantal verlagen">−</button>
          <span class="qty-value">${Number(l.qty||1)}</span>
          <button type="button" class="qty-btn" data-inc="${i}" aria-label="Aantal verhogen">+</button>
        </div>
      </td>
      <td>${money(l.price)}</td>
      <td>${money(pricing.lines[i].subtotal)}${mixLineNote(pricing.lines[i].mixPcs,pricing.lines[i].mixAdjustment)}</td>
      <td><button class="danger icon-btn" data-remove="${i}">X</button></td>
    </tr>
  `).join('');

  body.querySelectorAll('[data-dec]').forEach(b=>b.onclick=()=>{
    const i=Number(b.dataset.dec);
    const l=cart[i];
    if(!l) return;
    l.qty=Math.max(1,Number(l.qty||1)-1);
    renderCart();
  });

  body.querySelectorAll('[data-inc]').forEach(b=>b.onclick=()=>{
    const i=Number(b.dataset.inc);
    const l=cart[i];
    if(!l) return;

    const p=products.find(x=>x.id===l.productId);
    const nextQty=Number(l.qty||1)+1;
    const unitsPerSale=Number(l.stockUnitsPerSale||l.unitsPerSale||1);
    const pcsNeeded=nextQty*unitsPerSale;


    l.qty=nextQty;
    renderCart();
  });

  body.querySelectorAll('[data-remove]').forEach(b=>b.onclick=()=>{
    cart.splice(Number(b.dataset.remove),1);
    renderCart();
  });

  const subtotal=pricing.lines.reduce((s,l)=>s+l.subtotal,0);
  const obTotal=pricing.lines.reduce((s,l)=>s+l.obAmount,0);
  const mixSummary=document.getElementById('truckMixSummary');
  mixSummary.innerHTML=mixSummaryText(pricing.summaries);
  mixSummary.classList.toggle('hidden',!pricing.summaries.length);
  document.getElementById('cartSubtotal').textContent=money(subtotal);
  document.getElementById('cartObTotal').textContent=money(obTotal);
  document.getElementById('cartTotal').textContent=money(subtotal+obTotal);
  document.querySelectorAll('#productResults .sale-unit-qty').forEach(input=>{
    if(document.activeElement===input)return;
    const line=cart.find(l=>l.key===input.dataset.qtyProduct+'_'+input.dataset.qtyUnit);
    input.value=line?String(line.qty):'';
  });
  const countBadge=document.getElementById('cartCount');
  if(countBadge)countBadge.textContent=String(cart.reduce((n,l)=>n+(Number(l.qty)||0),0));
  document.getElementById('truckCartAmount').textContent=money(subtotal+obTotal);
}
document.getElementById('clearCartBtn').onclick=()=>{cart=[];renderCart();};


function nextInvoiceNumber(){
  const d=today().replaceAll('-','');
  const prefix='MT-'+d+'-';
  const nums=sales.map(s=>String(s.invoiceNumber||'')).filter(x=>x.startsWith(prefix))
    .map(x=>Number(x.slice(prefix.length))).filter(Number.isFinite);
  const next=(nums.length?Math.max(...nums):0)+1;
  return prefix+String(next).padStart(3,'0');
}

async function saveCurrentSale({printAfter=false}={}){
  if(!catalogReady){showToast('Producten worden nog geladen. Probeer opnieuw.');return null;}
  if(cart.length===0){showToast('Voeg eerst producten toe.');return null;}
  const adjusted=reconcileOpenCart();
  if(adjusted.changed){
    renderProductSearch();renderCart();
    showToast('Producten zijn gewijzigd. Controleer de factuur en print opnieuw.');
    return null;
  }
  const typedCustomer=document.getElementById('saleCustomer').value.trim()||'Contant';
  const knownCustomer=customers.find(c=>String(c.name||'').trim().toLowerCase()===typedCustomer.toLowerCase());
  const customer=knownCustomer?knownCustomer.name:typedCustomer;
  const draft=cart.map(l=>({...l}));
  const newCustomerRef=customer.toLowerCase()!=='contant'&&!knownCustomer?doc(db,'customers',makeId('cust')):null;

  const pricing=priceCart(draft);
  const lines=draft.map((l,i)=>{
    const c=pricing.lines[i];
    return {
      productId:l.productId,code:l.code,name:l.name,price:l.price,commission:l.commission,ob:l.ob||0,qty:l.qty,
      unit:l.unit||'EACH',label:l.label||l.unit||'EACH',unitsPerSale:Number(l.unitsPerSale||1),
      freePerCrt:Number(l.freePerCrt||0),
      freeQty:(l.unit==='CRT'?Number(l.qty||0)*Number(l.freePerCrt||0):0),
      stockPcs:Number(l.qty||0)*Number(l.stockUnitsPerSale||l.unitsPerSale||1),
      subtotal:c.subtotal,obAmount:c.obAmount,total:c.total,
      mixPcs:c.mixPcs,mixAdjustment:c.mixAdjustment,
      commissionBaseUsed:(
        l.tpCommission && l.unit==='P12' ? Number(l.tpP12CommissionBase||0) :
        l.tpCommission && l.unit==='CRT' ? Number(l.tpCrtCommissionBase||0) :
        Number(l.commissionBase||0)
      ),
      commissionAmount:commissionForLine(l)
    };
  });
  const subtotal=lines.reduce((s,l)=>s+l.subtotal,0);
  const obTotal=lines.reduce((s,l)=>s+l.obAmount,0);
  const total=subtotal+obTotal;

  const createdAt=new Date().toISOString();
  const invoiceNumber=nextInvoiceNumber();
  const sale={
    invoiceId:currentInvoiceId,invoiceNumber,date:today(),createdAt,customer,lines,
    subtotal,obTotal,total,
    mixCartons:pricing.summaries,
    commissionTotal:lines.reduce((s,l)=>s+l.commissionAmount,0),
    createdBy:currentUser.email
  };

  const batch=writeBatch(db);
  batch.set(doc(db,'sales',currentInvoiceId),sale);
  if(newCustomerRef)batch.set(newCustomerRef,{name:customer});
  const stockDeltas=new Map();
  for(const l of lines)stockDeltas.set(l.productId,(stockDeltas.get(l.productId)||0)+Number(l.stockPcs||l.qty||0));
  for(const [id,pcs] of stockDeltas)batch.update(doc(db,'products',id),{stock:increment(-pcs)});
  // Bij gelijktijdig verwijderen weigert Firestore de hele batch, zodat geen
  // factuur zonder bijbehorende voorraadmutatie kan ontstaan.
  await batch.commit();
  if(newCustomerRef)rememberCustomer(newCustomerRef.id,customer);
  const idx=sales.findIndex(s=>s.id===currentInvoiceId);
  if(idx>=0) sales[idx]={id:currentInvoiceId,...sale}; else sales.push({id:currentInvoiceId,...sale});
  if(!liveProductsUnsubscribe)applyProductList(products.map(p=>stockDeltas.has(p.id)?{...p,stock:Number(p.stock||0)-stockDeltas.get(p.id)}:p));

  const printable={...sale};
  cart=[]; currentInvoiceId=makeId('inv');
  document.getElementById('saleCustomer').value='';
  document.getElementById('truckCustomerSuggestions').classList.add('hidden');
  autoSyncProductSig=currentProductSignature();
  autoSyncSalesSig=currentSalesSignature();
  // De verkoop is al opgeslagen. Een weergavefout mag printen niet verhinderen.
  try { renderAll(); } catch(err) { console.error('Weergave na opgeslagen verkoop:',err); renderCart(); }
  showToast(navigator.onLine?'Invoice opgeslagen.':'Invoice offline opgeslagen; synchroniseert later.');
  if(printAfter) printSavedInvoice(printable);
  return printable;
}



function printSavedInvoice(sale){
  const invoiceHtml = `<h1>Maxi-Truck</h1>
  <div class="invoice-meta">
    <div><strong>Factuurnummer:</strong> ${esc(sale.invoiceNumber||sale.invoiceId)}</div>
    <div><strong>Klant:</strong> ${esc(sale.customer)}</div>
    <div><strong>Datum:</strong> ${new Date(sale.createdAt).toLocaleDateString('nl-NL')}</div>
    <div><strong>Tijd:</strong> ${new Date(sale.createdAt).toLocaleTimeString('nl-NL',{hour:'2-digit',minute:'2-digit'})}</div>
  </div>
  <table><tr><th>Code</th><th>Product</th><th>Aantal</th><th>Prijs excl. OB</th><th>Bedrag</th></tr>
  ${sale.lines.map(l=>`<tr><td>${esc(l.code)}</td><td>${esc(l.name)} (${esc(l.label||l.unit||'EACH')})</td><td>${l.qty}</td><td>${money(l.price)}</td><td>${money(l.subtotal)}${mixLineNote(l.mixPcs,l.mixAdjustment)}</td></tr>${l.freeQty?`<tr><td></td><td>+ FREE</td><td>${l.freeQty}</td><td>CG 0.00</td><td>CG 0.00</td></tr>`:''}`).join('')}
  </table>
  ${mixSummaryText(sale.mixCartons)}
  <hr>
  <p style="text-align:right"><strong>Subtotaal excl. OB:</strong> ${money(sale.subtotal)}</p>
  <p style="text-align:right"><strong>OB:</strong> ${money(sale.obTotal)}</p>
  <h2 style="text-align:right">Totaal incl. OB: ${money(sale.total)}</h2>`;
  // Two physical copies from one saved sale; no duplicate sale or stock deduction.
  // Print the two copies in the current tab, without a popup after the async save.
  const panel=document.getElementById('truckReceiptPanel');
  document.getElementById('truckReceiptContent').innerHTML=`<section class="invoice-copy">${invoiceHtml}<p><strong>KLANT</strong></p></section><section class="invoice-copy">${invoiceHtml}<p><strong>MAXI-TRUCK</strong></p></section>`;
  panel.classList.add('receipt-open');
  panel.setAttribute('aria-hidden','false');
  document.body.classList.add('truck-receipt-print');
  panel.scrollTop=0;
  requestAnimationFrame(()=>requestAnimationFrame(()=>{
    if(panel.classList.contains('receipt-open'))try{window.print();}catch(err){console.warn('Printdialoog niet geopend:',err);}
  }));
}
document.getElementById('truckReceiptPrint').onclick=()=>window.print();
document.getElementById('truckReceiptClose').onclick=()=>{
  const panel=document.getElementById('truckReceiptPanel');
  panel.classList.remove('receipt-open');
  panel.setAttribute('aria-hidden','true');
  document.body.classList.remove('truck-receipt-print');
};
document.getElementById('truckCartJump').onclick=()=>{
  document.getElementById('invoiceCard').scrollIntoView({behavior:'auto',block:'start'});
};

let salePrintBusy=false;
document.getElementById('printSaleBtn').onclick=async()=>{
  if(salePrintBusy)return;
  salePrintBusy=true;
  const btn=document.getElementById('printSaleBtn');
  btn.disabled=true;
  const originalLabel=btn.textContent;
  btn.textContent='Verkoop opslaan…';
  const saleView=document.getElementById('view-sale');
  saleView.inert=true;
  try { await saveCurrentSale({printAfter:true}); }
  catch(err){console.error('Verkoop opslaan/printen mislukt:',err);showToast('Opslaan mislukt. Probeer opnieuw; controleer eerst verkoopgeschiedenis.');}
  finally {
    salePrintBusy=false;btn.disabled=false;btn.textContent=originalLabel;saleView.inert=false;
    const adjusted=reconcileOpenCart();
    if(adjusted.changed){renderProductSearch();renderCart();}
  }
};

document.getElementById('historyDate').value=today();
document.getElementById('historyDate').addEventListener('change',renderHistory);
function renderHistory(){
  const date=document.getElementById('historyDate').value||today();
  const arr=sales.filter(s=>s.date===date).sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
  document.getElementById('salesHistory').innerHTML=arr.length?arr.map((s,i)=>`<div class="sale-card"><div class="sale-head"><span>${esc(s.invoiceNumber||'')} • ${esc(s.customer)}</span><span>${money(s.total)}</span></div><div>${new Date(s.createdAt).toLocaleDateString('nl-NL')} ${new Date(s.createdAt).toLocaleTimeString('nl-NL',{hour:'2-digit',minute:'2-digit'})}</div><div class="sale-lines">${s.lines.map(l=>`${esc(l.code)} — ${esc(l.name)} (${esc(l.label||l.unit||'EACH')}) × ${l.qty} = ${money(l.subtotal ?? (l.price*l.qty))} excl. OB${mixLineNote(l.mixPcs,l.mixAdjustment)}${l.freeQty?`<br>+ FREE × ${l.freeQty} = CG 0.00`:''}`).join('<br>')}${mixSummaryText(s.mixCartons)}<br><strong>OB:</strong> ${money(s.obTotal||0)} • <strong>Totaal incl. OB:</strong> ${money(s.total)}</div><button type="button" class="secondary" data-truck-reprint="${i}">Bon opnieuw printen</button></div>`).join(''):'<div class="muted">Geen verkopen op deze datum.</div>';
  document.querySelectorAll('[data-truck-reprint]').forEach(b=>b.onclick=()=>printSavedInvoice(arr[Number(b.dataset.truckReprint)]));
}

function closingData(date){
  const daySales=sales.filter(s=>s.date===date), grouped={};
  daySales.forEach(s=>s.lines.forEach(l=>{
    const k=l.productId||l.code;
    const groupKey=k+'_'+(l.unit||'EACH');
    if(!grouped[groupKey])grouped[groupKey]={code:l.code,name:l.name,unit:l.unit||'EACH',qty:0,freeQty:0,stockPcs:0,total:0,subtotal:0,obTotal:0,commission:0};
    grouped[groupKey].qty+=l.qty;
    grouped[groupKey].freeQty+=Number(l.freeQty||0);
    grouped[groupKey].stockPcs+=Number(l.stockPcs||l.qty||0);
    grouped[groupKey].subtotal+=(l.subtotal ?? (l.price*l.qty));
    grouped[groupKey].obTotal+=(l.obAmount||0);
    grouped[groupKey].total+=l.total;
    grouped[groupKey].commission+=l.commissionAmount||0;
  }));
  return {
    products:Object.values(grouped).sort((a,b)=>a.name.localeCompare(b.name)),
    subtotal:daySales.reduce((s,x)=>s+(x.subtotal ?? (x.total-(x.obTotal||0))),0),
    obTotal:daySales.reduce((s,x)=>s+(x.obTotal||0),0),
    total:daySales.reduce((s,x)=>s+x.total,0),
    commission:daySales.reduce((s,x)=>s+(x.commissionTotal||0),0)
  };
}
// Dagafsluiting en openstaande credit gebruiken de bestaande collectie 'closings'.
// Elke regel is gekoppeld aan het unieke Firestore-verkoopdocument, niet aan het
// bonnummer of de klantnaam. Bedragen worden intern in gehele centen berekend.
let closingRecords=new Map();
let closingDrafts=new Map();
let closingUnsubscribe=null;
let closingSyncEpoch=0;
let closingReady=false;
let closingSyncError='';
let closingSaveBusy=false;
let creditPaymentBusy=false;
let creditSelected=null;

const ledgerEl=id=>document.getElementById(id);
const ledgerCents=n=>Math.round(Number((Number(n)||0).toFixed(2))*100);
const ledgerMoney=n=>money(n/100);
const ledgerAmount=n=>(n/100).toFixed(2);
const ledgerDate=()=>ledgerEl('closingDate').value||today();
const ledgerRev=record=>Number(record?.ledgerRevision||0);
const ledgerRows=record=>Array.isArray(record?.ledgerRows)?record.ledgerRows:[];
const ledgerPayments=record=>Array.isArray(record?.ledgerPayments)?record.ledgerPayments:[];
const ledgerSaleDate=(date)=>sales.filter(s=>s.date===date).sort((a,b)=>
  String(a.customer||'Contant').localeCompare(String(b.customer||'Contant'),'nl',{sensitivity:'base'})||
  String(a.createdAt||'').localeCompare(String(b.createdAt||''))||String(a.id).localeCompare(String(b.id)));
const saleKey=s=>String(s.customer||'Contant').trim().toLocaleLowerCase('nl');
const ledgerSaleName=s=>String(s.customer||'Contant');
const isAnonymousSale=s=>!String(s.customer||'').trim()||saleKey(s)==='contant';
const ledgerDaySignature=(list,date)=>JSON.stringify(list.filter(s=>s.date===date)
  .map(s=>[s.id,s.customer,s.invoiceNumber,ledgerCents(s.total)]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));

function ledgerParse(raw){
  const t=String(raw??'').trim().replace(',','.');
  if(t==='')return {cents:0,valid:true,entered:false};
  if(!/^-?(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(t))return {cents:0,valid:false,entered:true};
  const cents=Math.round(Number(t)*100);
  return {cents,valid:Number.isSafeInteger(cents),entered:true};
}

function startClosingSync(){
  if(currentRole!=='admin')return;
  if(closingUnsubscribe)closingUnsubscribe();
  const epoch=++closingSyncEpoch;
  closingReady=false;closingSyncError='';
  closingUnsubscribe=onSnapshot(collection(db,'closings'),{includeMetadataChanges:true},snap=>{
    if(epoch!==closingSyncEpoch||currentRole!=='admin')return;
    closingRecords=new Map(snap.docs.map(d=>[d.id,d.data()]));
    closingReady=!snap.metadata.fromCache;
    closingSyncError='';
    renderClosing();renderCredit();
  },err=>{
    if(epoch!==closingSyncEpoch||currentRole!=='admin')return;
    closingReady=false;
    closingSyncError='Dagafsluitingen en credit konden niet worden geladen. '+(err.code||err.message||'');
    renderClosing();renderCredit();
    console.error('Dagafsluiting synchronisatie:',err);
  });
}
function stopClosingSync(){
  ++closingSyncEpoch;
  if(closingUnsubscribe)closingUnsubscribe();
  closingUnsubscribe=null;closingRecords=new Map();closingDrafts=new Map();closingReady=false;closingSyncError='';
  closingSaveBusy=false;creditPaymentBusy=false;creditSelected=null;
  ledgerEl('creditPaymentCard')?.classList.add('hidden');
  if(ledgerEl('creditPaymentAmount'))ledgerEl('creditPaymentAmount').value='';
}
function canWriteLedger(){
  return currentRole==='admin'&&closingReady&&navigator.onLine;
}
function showLedgerStatus(id,msg){
  const el=ledgerEl(id);
  el.textContent=msg;
  el.classList.toggle('hidden',!msg);
}
function ledgerSyncMessage(){
  return closingSyncError||(!navigator.onLine?'Offline: opgeslagen gegevens kunnen verouderd zijn. Betalingen en dagafsluitingen kunnen alleen online worden opgeslagen.':!closingReady?'Dagafsluitingen en credit worden geladen…':'');
}
function paidFor(record,saleId){
  return ledgerPayments(record).filter(p=>p.saleId===saleId)
    .reduce((n,p)=>n+Number(p.amountCents||0),0);
}
function blankLedgerRow(s,stored){
  const totalCents=ledgerCents(s.total);
  const sameTotal=stored&&stored.totalCents===totalCents;
  return {
    cash:stored&&(stored.cashEntered||stored.cashCents!==0)?ledgerAmount(stored.cashCents):'',
    online:stored&&(stored.onlineEntered||stored.onlineCents!==0)?ledgerAmount(stored.onlineCents):'',
    credit:stored&&(stored.creditEntered||stored.creditCents!==0)?ledgerAmount(stored.creditCents):'',
    checked:!!(sameTotal&&stored.checked),totalCents
  };
}
function getClosingDraft(date){
  const saved=closingRecords.get(date);
  let draft=closingDrafts.get(date);
  if(!draft||(!draft.dirty&&draft.baseRev!==ledgerRev(saved))){
    draft={baseRev:ledgerRev(saved),dirty:false,rows:new Map(),groupInputs:new Map(),baseRecord:saved};
    closingDrafts.set(date,draft);
  }
  const stored=new Map(ledgerRows(draft.baseRecord).map(r=>[r.saleId,r]));
  for(const s of ledgerSaleDate(date)){
    let row=draft.rows.get(s.id);
    if(!row)draft.rows.set(s.id,blankLedgerRow(s,stored.get(s.id)));
    else if(row.totalCents!==ledgerCents(s.total)){
      row.totalCents=ledgerCents(s.total);
      row.checked=false;
    }
  }
  return draft;
}
function rowState(s,row){
  const cash=ledgerParse(row.cash),online=ledgerParse(row.online),credit=ledgerParse(row.credit);
  const total=ledgerCents(s.total),entered=cash.entered||online.entered||credit.entered;
  let error='';
  if(!cash.valid||!online.valid||!credit.valid)error='Gebruik een bedrag met maximaal 2 decimalen.';
  else if(total>=0&&(cash.cents<0||online.cents<0))error='Gebruik geen negatieve bedragen.';
  else if(total<0&&(cash.cents>0||online.cents>0))error='Gebruik negatieve bedragen voor deze negatieve bon.';
  else if(credit.cents<0||credit.cents>Math.max(0,total))error='CREDIT moet tussen 0 en het bonbedrag liggen.';
  else if(credit.cents>0&&isAnonymousSale(s))error='CREDIT vereist een klantnaam; Contant is geen creditklant.';
  const diff=cash.cents+online.cents+credit.cents-total;
  if(!Number.isSafeInteger(diff))error='Bedrag is te groot.';
  const match=!error&&entered&&diff===0;
  return {cash,online,credit,total,entered,diff,match,error,checked:match&&row.checked};
}
function dayLedger(date){
  const draft=getClosingDraft(date);
  const list=ledgerSaleDate(date).map(s=>({sale:s,row:draft.rows.get(s.id),state:rowState(s,draft.rows.get(s.id))}));
  const totals={sales:0,cash:0,online:0,credit:0,diff:0,checked:0,invalid:0,entered:0,oldCash:0,oldOnline:0};
  for(const {state:t} of list){
    totals.sales+=t.total; totals.cash+=t.cash.cents; totals.online+=t.online.cents;totals.credit+=t.credit.cents;
    totals.diff+=t.diff;totals.checked+=Number(!!t.checked);totals.invalid+=Number(!!t.error);totals.entered+=Number(t.entered);
  }
  const payments=dailyCreditPayments(date);
  for(const p of payments){
    if(p.method==='CASH')totals.oldCash+=p.amountCents;
    else if(p.method==='ONLINE')totals.oldOnline+=p.amountCents;
  }
  return {date,draft,list,totals,payments};
}
function dailyCreditPayments(date){
  const list=[];
  for(const [sourceDate,record] of closingRecords){
    const rows=new Map(ledgerRows(record).map(r=>[r.saleId,r]));
    for(const payment of ledgerPayments(record)){
      if(payment.paymentDate!==date)continue;
      const r=rows.get(payment.saleId);
      list.push({...payment,sourceDate,customer:r?.customer||'Onbekend',invoiceNumber:r?.invoiceNumber||payment.saleId});
    }
  }
  return list.sort((a,b)=>String(a.customer).localeCompare(String(b.customer),'nl')||String(a.createdAt).localeCompare(String(b.createdAt)));
}
function ledgerInput(s,field,value,disabled){
  return '<input type="text" inputmode="decimal" autocomplete="off" data-ledger-sale="'+esc(s.id)+'" data-ledger-field="'+field+'" aria-label="'+field.toUpperCase()+' voor bon '+esc(s.invoiceNumber||s.id)+'" value="'+esc(value)+'" placeholder="0.00" '+(disabled?'disabled':'')+'>';
}
function updateLedgerRow(tr,s,row){
  const t=rowState(s,row),check=tr.querySelector('[data-ledger-check]');
  tr.classList.toggle('ledger-ok',t.checked&&t.credit.cents===0);
  tr.classList.toggle('ledger-credit',t.checked&&t.credit.cents>0);
  tr.classList.toggle('ledger-error',!!t.error||(t.entered&&t.diff!==0));
  const diff=tr.querySelector('[data-ledger-diff]');
  diff.textContent=t.error?t.error:ledgerMoney(t.diff);
  diff.className=t.error?'ledger-red':(t.diff===0?'ledger-amount ledger-green':'ledger-amount ledger-red');
  check.checked=!!t.checked;
  check.disabled=!t.match||!canWriteLedger()||closingSaveBusy;
}
function ledgerGroupData(items){
  const result={cash:'',online:'',credit:''};
  for(const field of Object.keys(result)){
    const parsed=items.map(i=>ledgerParse(i.row[field]));
    if(parsed.some(p=>p.entered))result[field]=ledgerAmount(parsed.reduce((n,p)=>n+p.cents,0));
  }
  return result;
}
function groupRawState(group,total){
  const cash=ledgerParse(group.cash),online=ledgerParse(group.online),credit=ledgerParse(group.credit);
  const valid=[cash,online,credit].every(p=>p.valid&&p.cents>=0)&&credit.cents<=total;
  return {cash,online,credit,valid,diff:cash.cents+online.cents+credit.cents-total};
}
function distributeGroup(items,amounts){
  const allocated=items.map(i=>({item:i,cash:0,online:0,credit:0,left:i.state.total}));
  // Credit aan de laatste bonnen koppelen, geld aan de oudste beschikbare
  // bonnen. Zo hoeft een gecombineerd ontvangen klantbedrag niet handmatig
  // over meerdere bonnen te worden verdeeld.
  let remaining=amounts.credit.cents;
  for(const row of [...allocated].reverse()){
    row.credit=Math.min(remaining,row.left);row.left-=row.credit;remaining-=row.credit;
  }
  for(const method of ['cash','online']){
    remaining=amounts[method].cents;
    for(const row of allocated){row[method]=Math.min(remaining,row.left);row.left-=row[method];remaining-=row[method];}
    allocated[allocated.length-1][method]+=remaining;
  }
  for(const a of allocated){
    for(const field of ['cash','online','credit'])a.item.row[field]=a[field]!==0||amounts[field].entered?ledgerAmount(a[field]):'';
    a.item.row.checked=false;
  }
}
function renderClosing(){
  if(currentRole!=='admin')return;
  const date=ledgerDate(),d=closingData(date),view=dayLedger(date),saved=closingRecords.get(date);
  const active=document.activeElement;
  const focus=active?.matches?.('[data-ledger-field]')?{id:active.dataset.ledgerSale,field:active.dataset.ledgerField,start:active.selectionStart,end:active.selectionEnd}:null;
  const disabled=!canWriteLedger()||!salesReady||closingSaveBusy;
  const body=ledgerEl('closingLedgerBody');
  const groups=new Map();
  for(const item of view.list){
    const key=saleKey(item.sale);
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(item);
  }
  let table='';
  for(const items of groups.values()){
    const first=items[0].sale,total=items.reduce((n,i)=>n+i.state.total,0);
    if(items.length>1){
      const key=saleKey(first),raw=view.draft.groupInputs.get(key)||ledgerGroupData(items);
      const locked=items.some(({sale:s,state:t})=>paidFor(saved,s.id)>0||t.total<0);
      if(locked)table+='<tr class="ledger-group"><td colspan="7">'+esc(ledgerSaleName(first))+' — '+items.length+' bonnen • '+ledgerMoney(total)+' (controle per bon)</td></tr>';
      else{
        const inputs=['cash','online','credit'].map(field=>'<td><input type="text" inputmode="decimal" aria-label="'+field.toUpperCase()+' totaal '+esc(ledgerSaleName(first))+'" data-group-key="'+esc(key)+'" data-group-field="'+field+'" placeholder="0.00" value="'+esc(raw[field])+'" '+(disabled?'disabled':'')+'></td>').join('');
        const pending=view.draft.groupInputs.has(key),g=groupRawState(raw,total),allChecked=items.every(i=>i.state.checked);
        table+='<tr class="ledger-group" data-ledger-group="'+esc(key)+'"><td>'+esc(ledgerSaleName(first))+'<div class="ledger-note">'+items.length+' bonnen — totaal invoeren</div></td><td>'+ledgerMoney(total)+'</td>'+inputs+
          '<td data-group-diff>'+esc(g.valid?ledgerMoney(g.diff):'Controleer invoer')+'</td><td><button type="button" class="secondary" data-group-apply="'+esc(key)+'" '+(disabled||!pending||!g.valid?'disabled':'')+'>Verdelen</button><br><label><input type="checkbox" data-group-check="'+esc(key)+'" '+(allChecked?'checked ':'')+(disabled||pending||!items.every(i=>i.state.match)?'disabled':'')+'> OK</label></td></tr>';
      }
    }
    for(const {sale:s,row,state:t} of items){
      const locked=paidFor(saved,s.id)>0;
      const name=items.length===1?'<strong>'+esc(ledgerSaleName(s))+'</strong><br>':'';
      const cls=t.checked?(t.credit.cents>0?'ledger-credit':'ledger-ok'):(t.error||(t.entered&&t.diff!==0)?'ledger-error':'');
      table+='<tr data-ledger-row="'+esc(s.id)+'" class="'+cls+'"><td>'+name+esc(s.invoiceNumber||s.id)+(locked?'<div class="ledger-note">Afbetaling geboekt; bedragen vastgezet.</div>':'')+'</td><td class="ledger-amount">'+ledgerMoney(t.total)+'</td>'+
        '<td>'+ledgerInput(s,'cash',row.cash,disabled||locked)+'</td><td>'+ledgerInput(s,'online',row.online,disabled||locked)+'</td><td>'+ledgerInput(s,'credit',row.credit,disabled||locked)+'</td>'+
        '<td data-ledger-diff class="'+(t.error||t.diff!==0?'ledger-red':'ledger-green')+'">'+esc(t.error||ledgerMoney(t.diff))+'</td><td><input type="checkbox" data-ledger-check="'+esc(s.id)+'" aria-label="Bon '+esc(s.invoiceNumber||s.id)+' gecontroleerd" '+(t.checked?'checked ':'')+(disabled||!t.match?'disabled':'')+'></td></tr>';
    }
  }
  body.innerHTML=table||'<tr><td colspan="7" class="muted">'+(salesReady?'Geen verkopen op deze datum.':'Verkopen worden geladen…')+'</td></tr>';
  if(focus){
    const input=[...body.querySelectorAll('[data-ledger-field]')].find(i=>i.dataset.ledgerSale===focus.id&&i.dataset.ledgerField===focus.field);
    if(input&&!input.disabled){input.focus({preventScroll:true});try{input.setSelectionRange(focus.start,focus.end);}catch(e){}}
  }
  ledgerEl('closingSummary').innerHTML=d.products.length?`<div class="summary-box">${d.products.map(p=>`<div class="closing-row"><div><strong>${esc(p.code)}</strong> — ${esc(p.name)} <span class="unit-badge">${esc(p.unit||'EACH')}</span></div><div>${p.qty} ${p.unit==='CRT'?'CRT':'EACH'}${p.unit==='CRT'?` (${p.stockPcs} PCS${p.freeQty?`, incl. ${p.freeQty} FREE`:''})`:''}</div><div>${money(p.total)}</div></div>`).join('')}<div class="summary-line"><strong>Subtotaal excl. OB</strong><strong>${money(d.subtotal)}</strong></div><div class="summary-line"><strong>OB</strong><strong>${money(d.obTotal)}</strong></div><div class="summary-line"><strong>Totaal incl. OB</strong><strong>${money(d.total)}</strong></div><div class="summary-line"><strong>Totale commissie</strong><strong>${money(d.commission)}</strong></div></div>`:'<div class="muted">Nog geen verkopen voor deze dag.</div>';
  ledgerEl('creditDailyPayments').innerHTML=view.payments.length?'<table class="ledger-table"><thead><tr><th>Klant / bon</th><th>Verkoopdatum</th><th>Betaalwijze</th><th>Ontvangen</th></tr></thead><tbody>'+view.payments.map(p=>'<tr><td>'+esc(p.customer)+'<br>'+esc(p.invoiceNumber)+'</td><td>'+esc(p.sourceDate)+'</td><td>'+esc(p.method)+'</td><td class="ledger-amount">'+ledgerMoney(p.amountCents)+'</td></tr>').join('')+'</tbody></table>':'<div class="muted">Geen afbetalingen op deze datum.</div>';
  let status=ledgerSyncMessage();
  if(!salesReady&&!status)status='Verkopen worden geladen. Controle is nog niet beschikbaar.';
  showLedgerStatus('closingLoadStatus',status);
  const legacy=saved&&!Array.isArray(saved.ledgerRows);
  showLedgerStatus('closingLegacyInfo',legacy?'Deze dag werd eerder afgesloten zonder controle per klant. Eerder geteld: '+money(saved.countedCash)+'. Er worden geen oude creditbedragen aangenomen; vul deze dag alleen opnieuw in als je de bonnen wilt uitsplitsen.':'');
  ledgerEl('closingCommission').value=money(d.commission);
  updateLedgerTotals(view);
}
function closingSalesNeedSave(view){
  const record=closingRecords.get(view.date);
  if(!Array.isArray(record?.ledgerRows))return false;
  const stored=ledgerRows(record);
  return stored.length!==view.list.length||view.list.some(({sale:s,state:t})=>{
    const r=stored.find(row=>row.saleId===s.id);
    return !r||r.totalCents!==t.total||r.customer!==ledgerSaleName(s)||r.invoiceNumber!==String(s.invoiceNumber||s.id);
  });
}
function updateLedgerTotals(view=dayLedger(ledgerDate())){
  const {totals:t,draft,list,date}=view;
  ledgerEl('closingSalesTotal').value=ledgerMoney(t.sales);
  ledgerEl('countedCash').value=ledgerMoney(t.cash+t.oldCash);
  ledgerEl('closingOnlineTotal').value=ledgerMoney(t.online+t.oldOnline);
  ledgerEl('closingCreditTotal').value=ledgerMoney(t.credit);
  ledgerEl('closingReceivedTotal').value=ledgerMoney(t.cash+t.online+t.oldCash+t.oldOnline);
  const diff=ledgerEl('cashDifference');
  diff.value=ledgerMoney(t.diff);
  diff.classList.toggle('ledger-red',t.diff!==0);
  diff.classList.toggle('ledger-green',t.diff===0);
  ledgerEl('closingPaymentBreakdown').textContent='Verkoopbonnen: CASH '+ledgerMoney(t.cash)+' • ONLINE '+ledgerMoney(t.online)+' | Afbetalingen: CASH '+ledgerMoney(t.oldCash)+' • ONLINE '+ledgerMoney(t.oldOnline);
  const conflict=draft.baseRev!==ledgerRev(closingRecords.get(date));
  ledgerEl('closingConflict').classList.toggle('hidden',!conflict);
  ledgerEl('saveClosingBtn').disabled=!salesReady||!canWriteLedger()||closingSaveBusy||conflict||!!t.invalid||draft.groupInputs.size>0;
  ledgerEl('printClosingBtn').disabled=!salesReady||!closingReady||!!t.invalid||conflict||draft.groupInputs.size>0;
  ledgerEl('closingCheckStatus').textContent=t.checked+' van '+list.length+' bonnen gecontroleerd'+(t.invalid?' • '+t.invalid+' ongeldige invoerregel(s)':'')+(draft.groupInputs.size?' • Klik Verdelen bij het klanttotaal':'')+(draft.dirty?' • Niet opgeslagen':closingSalesNeedSave(view)?' • Nieuwe of gewijzigde bonnen — opnieuw opslaan':'');
  const saved=closingRecords.get(date);
  showLedgerStatus('closingSavedMsg',!draft.dirty&&!closingSalesNeedSave(view)&&saved?.ledgerSavedAt?'Opgeslagen • '+new Date(saved.ledgerSavedAt).toLocaleString('nl-NL'):'');
}
ledgerEl('closingDate').value=today();
ledgerEl('closingDate').addEventListener('change',renderClosing);
ledgerEl('closingLedgerBody').addEventListener('input',event=>{
  const el=event.target;
  if(!canWriteLedger()||closingSaveBusy)return;
  if(el.matches('[data-group-field]')){
    const view=dayLedger(ledgerDate()),key=el.dataset.groupKey,items=view.list.filter(i=>saleKey(i.sale)===key);
    const row=el.closest('tr'),raw=ledgerGroupData(items);
    for(const input of row.querySelectorAll('[data-group-field]'))raw[input.dataset.groupField]=input.value;
    view.draft.groupInputs.set(key,raw);view.draft.dirty=true;
    const g=groupRawState(raw,items.reduce((n,i)=>n+i.state.total,0));
    row.querySelector('[data-group-diff]').textContent=g.valid?ledgerMoney(g.diff):'Controleer invoer';
    row.querySelector('[data-group-apply]').disabled=!g.valid;
    const check=row.querySelector('[data-group-check]');check.checked=false;check.disabled=true;
    updateLedgerTotals(view);return;
  }
  if(!el.matches('[data-ledger-field]'))return;
  const date=ledgerDate(),draft=getClosingDraft(date);
  const s=sales.find(x=>x.id===el.dataset.ledgerSale&&x.date===date);
  if(!s||paidFor(closingRecords.get(date),s.id)>0)return;
  const row=draft.rows.get(s.id);
  if(row[el.dataset.ledgerField]!==el.value){row[el.dataset.ledgerField]=el.value;row.checked=false;draft.dirty=true;}
  updateLedgerRow(el.closest('tr'),s,row);
  refreshLedgerGroup(saleKey(s));updateLedgerTotals();
});
function refreshLedgerGroup(key){
  const view=dayLedger(ledgerDate());
  if(view.draft.groupInputs.has(key))return;
  const tr=[...ledgerEl('closingLedgerBody').querySelectorAll('[data-ledger-group]')].find(r=>r.dataset.ledgerGroup===key);
  if(!tr)return;
  const items=view.list.filter(i=>saleKey(i.sale)===key),raw=ledgerGroupData(items);
  for(const input of tr.querySelectorAll('[data-group-field]'))input.value=raw[input.dataset.groupField];
  const g=groupRawState(raw,items.reduce((n,i)=>n+i.state.total,0));
  tr.querySelector('[data-group-diff]').textContent=g.valid?ledgerMoney(g.diff):'Controleer invoer';
  const check=tr.querySelector('[data-group-check]');check.disabled=!items.every(i=>i.state.match);check.checked=items.every(i=>i.state.checked);
}
ledgerEl('closingLedgerBody').addEventListener('click',event=>{
  const button=event.target.closest('[data-group-apply]');
  if(!button||button.disabled||!canWriteLedger()||closingSaveBusy)return;
  const view=dayLedger(ledgerDate()),key=button.dataset.groupApply,raw=view.draft.groupInputs.get(key);
  const items=view.list.filter(i=>saleKey(i.sale)===key);
  if(!raw||items.length<2||items.some(i=>i.state.total<0||paidFor(closingRecords.get(view.date),i.sale.id)>0))return;
  const g=groupRawState(raw,items.reduce((n,i)=>n+i.state.total,0));
  if(!g.valid)return;
  if(g.credit.cents&&items.some(i=>isAnonymousSale(i.sale))){alert('CREDIT vereist een klantnaam.');return;}
  distributeGroup(items,g);
  view.draft.groupInputs.delete(key);view.draft.dirty=true;renderClosing();
});
ledgerEl('closingLedgerBody').addEventListener('change' ,event=>{
  const el=event.target;
  if(!canWriteLedger()||closingSaveBusy)return;
  if(el.matches('[data-group-check]')){
    const view=dayLedger(ledgerDate()),key=el.dataset.groupCheck,items=view.list.filter(i=>saleKey(i.sale)===key);
    if(view.draft.groupInputs.has(key)||!items.every(i=>i.state.match))return;
    for(const i of items)i.row.checked=el.checked;
    view.draft.dirty=true;renderClosing();return;
  }
  if(!el.matches('[data-ledger-check]'))return;
  const date=ledgerDate(),draft=getClosingDraft(date);
  const s=sales.find(x=>x.id===el.dataset.ledgerCheck&&x.date===date);
  if(!s)return;
  const row=draft.rows.get(s.id);
  row.checked=el.checked&&rowState(s,row).match;draft.dirty=true;
  updateLedgerRow(el.closest('tr'),s,row);refreshLedgerGroup(saleKey(s));updateLedgerTotals();
});
ledgerEl('reloadClosingBtn').onclick=()=>{
  const date=ledgerDate();
  if(closingDrafts.get(date)?.dirty&&!confirm('Niet-opgeslagen wijzigingen op deze dag weggooien en de gegevens van de andere beheerder laden?'))return;
  closingDrafts.delete(date);renderClosing();
  if(closingSyncError&&navigator.onLine)startClosingSync();
};
window.addEventListener('online',()=>{if(currentRole==='admin'){if(closingSyncError)startClosingSync();renderClosing();renderCredit();}});
window.addEventListener('offline',()=>{if(currentRole==='admin'){renderClosing();renderCredit();}});
window.addEventListener('beforeunload',event=>{
  if(currentRole==='admin'&&[...closingDrafts.values()].some(d=>d.dirty)){event.preventDefault();event.returnValue='';}
});

function storeLedgerRow(item){
  const {sale:s,state:t}=item;
  return {saleId:s.id,invoiceNumber:String(s.invoiceNumber||s.id),customer:ledgerSaleName(s),totalCents:t.total,
    cashCents:t.cash.cents,onlineCents:t.online.cents,creditCents:t.credit.cents,
    cashEntered:t.cash.entered,onlineEntered:t.online.entered,creditEntered:t.credit.entered,
    checked:!!t.checked};
}
ledgerEl('saveClosingBtn').onclick=async()=>{
  if(!canWriteLedger()||!salesReady||closingSaveBusy)return;
  const date=ledgerDate(),view=dayLedger(date),d=closingData(date),{draft,totals:t,list}=view;
  if(t.invalid||draft.groupInputs.size||draft.baseRev!==ledgerRev(closingRecords.get(date)))return;
  if(list.some(i=>!i.state.checked)&&!confirm('Niet alle bonnen zijn gecontroleerd. Toch opslaan met de getoonde bedragen en eventuele verschillen?'))return;
  const newRows=list.map(storeLedgerRow),oldRows=ledgerRows(draft.baseRecord);
  if(oldRows.some(r=>r.creditCents>0&&(!newRows.some(n=>n.saleId===r.saleId)))){
    alert('Een eerder opgeslagen creditbon ontbreekt in de verkopen. Opslaan is gestopt om openstaand credit te beschermen.');return;
  }
  if(oldRows.some(r=>r.creditCents>(newRows.find(n=>n.saleId===r.saleId)?.creditCents??0))&&
      !confirm('Een eerder geregistreerd creditbedrag wordt verlaagd. Klopt deze correctie?'))return;
  const user=currentUser,epoch=closingSyncEpoch;
  closingSaveBusy=true;renderClosing();
  try{
    // Controleer direct vóór het opslaan of er op de tablet nieuwe bonnen zijn.
    const fresh=await getDocsFromServer(collection(db,'sales'));
    if(user!==currentUser||epoch!==closingSyncEpoch)return;
    const freshSales=fresh.docs.map(x=>({id:x.id,...x.data()}));
    // Vergelijk met de bonnen die de beheerder bij aanvang controleerde.
    if(ledgerDaySignature(freshSales,date)!==ledgerDaySignature(list.map(i=>i.sale),date)){
      sales=freshSales;autoSyncSalesSig=currentSalesSignature();salesReady=true;
      renderHistory();renderClosing();
      alert('Er zijn nieuwe of gewijzigde bonnen op deze dag. Controleer de bonnen en sla opnieuw op.');return;
    }
    const ref=doc(db,'closings',date),savedAt=new Date().toISOString();
    const patch=await runTransaction(db,async tx=>{
      const snap=await tx.get(ref),record=snap.exists()?snap.data():{};
      if(ledgerRev(record)!==draft.baseRev)throw Error('LEDGER_CONFLICT');
      // Een betaling maakt de oorspronkelijke verdeling definitief. Nooit een
      // bestaande schuld wijzigen of verwijderen terwijl daarop is afbetaald.
      for(const r of ledgerRows(record)){
        const n=newRows.find(x=>x.saleId===r.saleId);
        if(paidFor(record,r.saleId)>0&&(!n||['cashCents','onlineCents','creditCents','totalCents'].some(k=>n[k]!==r[k])))throw Error('CREDIT_LOCKED');
      }
      const next={date,salesTotal:t.sales/100,countedCash:(t.cash+t.oldCash)/100,
        difference:t.diff/100,commission:d.commission,savedAt,
        cashReceived:(t.cash+t.oldCash)/100,onlineReceived:(t.online+t.oldOnline)/100,creditTotal:t.credit/100,
        receivedTotal:(t.cash+t.online+t.oldCash+t.oldOnline)/100,
        dayCreditPayments:(t.oldCash+t.oldOnline)/100,
        ledgerRows:newRows,ledgerRevision:ledgerRev(record)+1,ledgerSavedAt:savedAt,ledgerSavedBy:user.email};
      if(snap.exists()&&!Array.isArray(record.ledgerRows)){
        if(Number.isFinite(record.countedCash))next.legacyCountedCash=record.countedCash;
        if(Number.isFinite(record.difference))next.legacyDifference=record.difference;
      }
      tx.set(ref,next,{merge:true});
      return {...record,...next};
    });
    if(user!==currentUser||epoch!==closingSyncEpoch)return;
    if(ledgerRev(closingRecords.get(date))<=ledgerRev(patch))closingRecords.set(date,patch);
    closingDrafts.delete(date);renderClosing();renderCredit();
    showToast('Dagafsluiting opgeslagen.');
  }catch(err){
    if(user!==currentUser||epoch!==closingSyncEpoch)return;
    console.error('Dagafsluiting opslaan:',err);
    alert(err.message==='LEDGER_CONFLICT'?'Een andere beheerder heeft deze dag gewijzigd. Gebruik Opnieuw laden en controleer de bedragen.':err.message==='CREDIT_LOCKED'?'Er is al op deze creditbon afbetaald. De oorspronkelijke verdeling mag niet worden gewijzigd.':'Dagafsluiting niet opgeslagen. Controleer internet of Firebase-rechten. '+(err.code||err.message||''));
  }finally{if(user===currentUser&&epoch===closingSyncEpoch){closingSaveBusy=false;renderClosing();}}
};

function creditEntries(){
  const entries=[];
  for(const [date,record] of closingRecords){
    for(const row of ledgerRows(record)){
      if(!(row.creditCents>0))continue;
      const payments=ledgerPayments(record).filter(p=>p.saleId===row.saleId).sort((a,b)=>String(a.paymentDate).localeCompare(String(b.paymentDate))||String(a.createdAt).localeCompare(String(b.createdAt)));
      const paid=payments.reduce((n,p)=>n+p.amountCents,0);
      entries.push({key:date+'|'+row.saleId,date,row,payments,paid,balance:row.creditCents-paid});
    }
  }
  return entries.sort((a,b)=>String(a.row.customer).localeCompare(String(b.row.customer),'nl',{sensitivity:'base'})||a.date.localeCompare(b.date)||String(a.row.invoiceNumber).localeCompare(String(b.row.invoiceNumber)));
}
function renderCredit(){
  if(currentRole!=='admin')return;
  const all=creditEntries(),open=all.filter(x=>x.balance>0),q=ledgerEl('creditSearch').value.trim().toLowerCase(),showPaid=ledgerEl('creditShowPaid').checked;
  showLedgerStatus('creditLoadStatus',ledgerSyncMessage());
  ledgerEl('creditOutstandingTotal').textContent=closingReady||closingRecords.size?ledgerMoney(open.reduce((n,e)=>n+e.balance,0)):'—';
  ledgerEl('creditOutstandingCount').textContent=closingReady||closingRecords.size?String(open.length):'—';
  const filtered=(showPaid?all:open).filter(e=>!q||(''+e.row.customer+' '+e.row.invoiceNumber).toLowerCase().includes(q));
  const list=ledgerEl('creditList');
  const expanded=new Set([...list.querySelectorAll('details[open]')].map(d=>d.dataset.creditHistory));
  let html='<table class="ledger-table"><thead><tr><th>Klant / bon</th><th>Verkoopdatum</th><th>Bonbedrag</th><th>Oorspr. CREDIT</th><th>Afbetaald</th><th>Nog te betalen</th><th></th></tr></thead><tbody>';
  let prev=null;
  for(const e of filtered){
    if(e.row.customer.toLowerCase()!==prev){
      const group=filtered.filter(x=>x.row.customer.toLowerCase()===e.row.customer.toLowerCase());
      html+='<tr class="ledger-group"><td colspan="7">'+esc(e.row.customer)+' — openstaand '+ledgerMoney(group.reduce((n,x)=>n+x.balance,0))+'</td></tr>';
      prev=e.row.customer.toLowerCase();
    }
    const history=e.payments.length?'<details data-credit-history="'+esc(e.key)+'" '+(expanded.has(e.key)?'open':'')+'><summary>'+e.payments.length+' betaling(en)</summary>'+e.payments.map(p=>'<div>'+esc(p.paymentDate)+' • '+esc(p.method)+' • '+ledgerMoney(p.amountCents)+'</div>').join('')+'</details>':'<div class="muted">Geen afbetalingen</div>';
    html+='<tr><td><strong>'+esc(e.row.invoiceNumber)+'</strong>'+history+'</td><td>'+esc(e.date)+'</td><td class="ledger-amount">'+ledgerMoney(e.row.totalCents)+'</td><td class="ledger-amount">'+ledgerMoney(e.row.creditCents)+'</td><td class="ledger-amount">'+ledgerMoney(e.paid)+'</td><td class="ledger-amount '+(e.balance>0?'ledger-red':'ledger-green')+'">'+ledgerMoney(e.balance)+'</td><td>'+
      (e.balance>0?'<button type="button" class="secondary" data-credit-key="'+esc(e.key)+'" '+(!canWriteLedger()||creditPaymentBusy?'disabled':'')+'>Betaling</button>':'<strong class="ledger-green">Betaald</strong>')+'</td></tr>';
  }
  html+='</tbody></table>';
  list.innerHTML=filtered.length?html:'<div class="muted">'+(!closingReady&&!closingRecords.size?'Creditgegevens worden geladen.':q?'Geen bonnen gevonden.':showPaid?'Nog geen creditbonnen.':'Geen openstaande creditbonnen.')+'</div>';
  renderCreditPaymentForm();
}
function renderCreditPaymentForm(){
  const e=creditEntries().find(x=>x.key===creditSelected);
  if(!e){ledgerEl('creditPaymentCard').classList.add('hidden');return;}
  ledgerEl('creditPaymentCard').classList.remove('hidden');
  ledgerEl('creditSelectedInfo').innerHTML='<p><strong>'+esc(e.row.customer)+'</strong> • '+esc(e.row.invoiceNumber)+' • verkoop '+esc(e.date)+'</p><p>Nog te betalen: <strong class="'+(e.balance>0?'ledger-red':'ledger-green')+'">'+ledgerMoney(e.balance)+'</strong></p>';
  ledgerEl('creditPaymentDate').min=e.date;ledgerEl('creditPaymentDate').max=today();
  const a=ledgerParse(ledgerEl('creditPaymentAmount').value),pDate=ledgerEl('creditPaymentDate').value;
  const valid=a.valid&&a.entered&&a.cents>0&&a.cents<=e.balance&&pDate>=e.date&&pDate<=today();
  ledgerEl('creditPaymentRemaining').textContent=a.valid&&a.cents>=0&&a.cents<=e.balance?'Na betaling openstaand: '+ledgerMoney(e.balance-a.cents):'Vul een geldig bedrag in tot maximaal '+ledgerMoney(e.balance)+'.';
  ledgerEl('saveCreditPaymentBtn').disabled=!canWriteLedger()||creditPaymentBusy||!valid;
  for(const id of ['creditPaymentDate','creditPaymentAmount','creditPaymentMethod','cancelCreditPaymentBtn'])ledgerEl(id).disabled=creditPaymentBusy;
}
ledgerEl('creditSearch').addEventListener('input',renderCredit);
ledgerEl('creditShowPaid').addEventListener('change',renderCredit);
ledgerEl('creditList').addEventListener('click',event=>{
  const button=event.target.closest('[data-credit-key]');
  if(!button||!canWriteLedger()||creditPaymentBusy)return;
  creditSelected=button.dataset.creditKey;
  ledgerEl('creditPaymentDate').value=today();
  ledgerEl('creditPaymentAmount').value='';ledgerEl('creditPaymentMethod').value='CASH';
  showLedgerStatus('creditPaymentError','');
  renderCreditPaymentForm();
  ledgerEl('creditPaymentCard').scrollIntoView({behavior:'smooth',block:'nearest'});
  ledgerEl('creditPaymentAmount').focus({preventScroll:true});
});
ledgerEl('cancelCreditPaymentBtn').onclick=()=>{
  if(creditPaymentBusy)return;
  creditSelected=null;ledgerEl('creditPaymentCard').classList.add('hidden');
};
for(const id of ['creditPaymentDate','creditPaymentAmount','creditPaymentMethod']){
  ledgerEl(id).addEventListener('input',()=>{showLedgerStatus('creditPaymentError','');renderCreditPaymentForm();});
}
ledgerEl('saveCreditPaymentBtn').onclick=async()=>{
  if(!canWriteLedger()||creditPaymentBusy)return;
  const entry=creditEntries().find(x=>x.key===creditSelected);
  if(!entry)return;
  const amount=ledgerParse(ledgerEl('creditPaymentAmount').value),paymentDate=ledgerEl('creditPaymentDate').value,method=ledgerEl('creditPaymentMethod').value;
  if(!amount.valid||amount.cents<=0||amount.cents>entry.balance||paymentDate<entry.date||paymentDate>today()||!['CASH','ONLINE'].includes(method)){
    showLedgerStatus('creditPaymentError','Controleer het bedrag, de datum en de betaalwijze.');return;
  }
  if(!confirm('Betaling opslaan voor '+entry.row.customer+' ('+entry.row.invoiceNumber+')?\n'+ledgerMoney(amount.cents)+' '+method+' op '+paymentDate))return;
  const user=currentUser,epoch=closingSyncEpoch;
  const payment={id:makeId('mtpay'),saleId:entry.row.saleId,paymentDate,method,amountCents:amount.cents,createdAt:new Date().toISOString(),createdBy:user.email};
  creditPaymentBusy=true;showLedgerStatus('creditPaymentError','');renderCredit();
  try{
    const ref=doc(db,'closings',entry.date);
    const next=await runTransaction(db,async tx=>{
      const snap=await tx.get(ref);
      if(!snap.exists())throw Error('CREDIT_NOT_FOUND');
      const record=snap.data(),row=ledgerRows(record).find(r=>r.saleId===entry.row.saleId);
      if(!row||!(row.creditCents>0))throw Error('CREDIT_NOT_FOUND');
      const payments=ledgerPayments(record);
      if(payments.some(p=>p.id===payment.id))return record;
      if(amount.cents>row.creditCents-paidFor(record,row.saleId))throw Error('CREDIT_BALANCE_CHANGED');
      const patch={ledgerPayments:[...payments,payment],ledgerRevision:ledgerRev(record)+1};
      tx.update(ref,patch);
      return {...record,...patch};
    });
    if(user!==currentUser||epoch!==closingSyncEpoch)return;
    if(ledgerRev(closingRecords.get(entry.date))<=ledgerRev(next))closingRecords.set(entry.date,next);
    ledgerEl('creditPaymentAmount').value='';renderClosing();renderCredit();
    showToast('Betaling opgeslagen.');
  }catch(err){
    if(user!==currentUser||epoch!==closingSyncEpoch)return;
    console.error('Creditbetaling opslaan:',err);
    showLedgerStatus('creditPaymentError',err.message==='CREDIT_BALANCE_CHANGED'?'Het openstaande bedrag is intussen gewijzigd door een andere beheerder. Controleer het bedrag opnieuw.':err.message==='CREDIT_NOT_FOUND'?'Deze creditbon staat niet meer open.':'Betaling niet bevestigd. Controleer de betalingsgeschiedenis en internet/Firebase-rechten voordat je opnieuw opslaat. '+(err.code||err.message||''));
  }finally{if(user===currentUser&&epoch===closingSyncEpoch){creditPaymentBusy=false;renderCredit();}}
};

ledgerEl('printClosingBtn').onclick=()=>{
  if(currentRole!=='admin'||!salesReady||!closingReady)return;
  const date=ledgerDate(),d=closingData(date),view=dayLedger(date),t=view.totals;
  if(t.invalid||view.draft.groupInputs.size||view.draft.baseRev!==ledgerRev(closingRecords.get(date)))return;
  const saved=closingRecords.get(date);
  const concept=view.draft.dirty||closingSalesNeedSave(view)||!saved?.ledgerSavedAt;
  printHtml('<h1>Maxi-Truck — Dagafsluiting</h1><p><strong>Datum:</strong> '+esc(date)+(concept?' • CONCEPT (niet opgeslagen)':'')+'</p>'+
    '<h2>Controle per klant</h2><table><tr><th>Klant / bon</th><th>Bon</th><th>CASH</th><th>ONLINE</th><th>CREDIT</th><th>Verschil</th><th>OK</th></tr>'+
    view.list.map(({sale:s,state:r})=>'<tr><td>'+esc(ledgerSaleName(s))+'<br>'+esc(s.invoiceNumber||s.id)+'</td><td>'+ledgerMoney(r.total)+'</td><td>'+ledgerMoney(r.cash.cents)+'</td><td>'+ledgerMoney(r.online.cents)+'</td><td>'+ledgerMoney(r.credit.cents)+'</td><td>'+ledgerMoney(r.diff)+'</td><td>'+(r.checked?'✓':'—')+'</td></tr>').join('')+'</table>'+
    '<h2>Afbetalingen creditbonnen</h2><table><tr><th>Klant / bon</th><th>Verkoopdatum</th><th>Betaalwijze</th><th>Ontvangen</th></tr>'+
    (view.payments.map(p=>'<tr><td>'+esc(p.customer)+'<br>'+esc(p.invoiceNumber)+'</td><td>'+esc(p.sourceDate)+'</td><td>'+esc(p.method)+'</td><td>'+ledgerMoney(p.amountCents)+'</td></tr>').join('')||'<tr><td colspan="4">Geen afbetalingen</td></tr>')+'</table>'+
    '<p><strong>Totale verkoop:</strong> '+ledgerMoney(t.sales)+'</p><p><strong>CASH ontvangen (incl. afbetalingen):</strong> '+ledgerMoney(t.cash+t.oldCash)+'</p><p><strong>ONLINE ontvangen (incl. afbetalingen):</strong> '+ledgerMoney(t.online+t.oldOnline)+'</p><p><strong>Totaal ontvangen:</strong> '+ledgerMoney(t.cash+t.online+t.oldCash+t.oldOnline)+'</p><p><strong>Nieuwe CREDIT:</strong> '+ledgerMoney(t.credit)+'</p><p><strong>Verschil bonnen:</strong> '+ledgerMoney(t.diff)+'</p><p><strong>Totale commissie:</strong> '+money(d.commission)+'</p>'+
    '<h2>Verkochte producten</h2><table><tr><th>Code</th><th>Product</th><th>Aantal</th><th>Totaal</th></tr>'+d.products.map(p=>'<tr><td>'+esc(p.code)+'</td><td>'+esc(p.name)+'</td><td>'+p.qty+'</td><td>'+money(p.total)+'</td></tr>').join('')+'</table>');
};

function printHtml(html){
  const w=window.open('','_blank','width=850,height=700');
  if(!w){showToast('Sta pop-ups toe om te printen.');return;}
  w.document.write(`<!doctype html><html><head><title>Maxi-Truck</title><style>body{font-family:Arial;padding:24px}table{width:100%;border-collapse:collapse}th,td{padding:8px;border-bottom:1px solid #ddd;text-align:left}.invoice-copy+.invoice-copy{break-before:page;page-break-before:always}@media print{.invoice-copy{break-inside:avoid}}</style></head><body>${html}</body></html>`);
  w.document.close(); w.focus(); setTimeout(()=>w.print(),300);
}


document.getElementById('clearProductSearchBtn')?.addEventListener('click',()=>{
  const el=document.getElementById('productSearch');
  if(!el) return;
  el.value='';
  renderProductSearch();
  el.focus();
});

document.getElementById('backToTopBtn')?.addEventListener('click',()=>{
  window.scrollTo({top:0,behavior:'smooth'});
});

window.addEventListener('scroll',()=>{
  const btn=document.getElementById('backToTopBtn');
  if(btn) btn.style.display=window.scrollY>350?'block':'none';
});

if('serviceWorker' in navigator){
  window.addEventListener('load',async()=>{
    try{
      const regs=await navigator.serviceWorker.getRegistrations();
      for(const reg of regs) await reg.unregister();
    }catch(e){}
  });
}

// Vergroot productfoto met één tik, sluit met kruis, buiten de foto of Escape.
(() => {
  const overlay = document.getElementById('photoZoom');
  const large = document.getElementById('photoZoomImage');
  const close = () => { overlay.classList.add('hidden'); large.removeAttribute('src'); };
  document.addEventListener('click', (event) => {
    const img = event.target.closest('img.product-card-photo, img.product-thumb, img#photoPreview');
    if (!img || !img.getAttribute('src')) return;
    large.src = img.src;
    large.alt = img.alt || 'Vergrote productfoto';
    overlay.classList.remove('hidden');
  });
  document.getElementById('photoZoomClose').addEventListener('click', close);
  overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !overlay.classList.contains('hidden')) close(); });
})();

// Winkelmandje in compacte tabletweergave
(function(){
  const toggle=document.getElementById('tabletCartToggle');
  const close=document.getElementById('tabletCartClose');
  const card=document.getElementById('invoiceCard');
  if(!toggle||!card)return;
  function setOpen(open){
    card.classList.toggle('tablet-cart-open',open);
    toggle.setAttribute('aria-expanded',String(open));
    if(open)card.scrollIntoView({behavior:'smooth',block:'start'});
  }
  toggle.addEventListener('click',()=>setOpen(!card.classList.contains('tablet-cart-open')));
  close?.addEventListener('click',()=>setOpen(false));
})();
