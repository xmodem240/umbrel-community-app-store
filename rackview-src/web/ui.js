// RackView - the panel, the forms and the server calls.
import * as M from './model.js';
import {MODELS} from './models.js';
import {createScene} from './scene.js';
import {qrcode} from './vendor/qrcode.js';

const $=s=>document.querySelector(s),B=$('#body');
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const shared=location.pathname.startsWith('/r/'); // opened from a QR code: read only
const S={racks:[],settings:{networks:[],dns:'',switches:[]},rid:null,dev:null,port:null,tab:'rack',form:null,xray:false,net:false,scan:null,publicPort:8796,version:''};
const rack=()=>S.racks.find(r=>r.id===S.rid);
const mem={get:k=>{try{return localStorage.getItem('rackview.'+k)}catch{return null}},set:(k,v)=>{try{localStorage.setItem('rackview.'+k,v)}catch{}}};
let scene=null;

/* ---------- Server ---------- */
async function api(method,path,body,type='application/json'){
  let r;try{r=await fetch(path,{method,headers:{'X-RackView':'1',...(body!==undefined?{'Content-Type':type}:{})},body:body===undefined?undefined:type==='application/json'?JSON.stringify(body):body})}
  catch{throw Error('RackView does not answer. Check that the app is running, then try again.')}
  let d;try{d=await r.json()}catch{throw Error(r.redirected||r.status===401?'Your Umbrel login has ended. Load this page again.':'RackView gave an answer that cannot be read. Load this page again.')}
  if(!r.ok)throw Object.assign(Error(d.error||'The request failed.'),{conflict:d.conflict});
  return d}
async function refresh(){const d=await api('GET','/api/state');Object.assign(S,{racks:d.racks,settings:d.settings,publicPort:d.publicPort,version:d.version});if(!rack())S.rid=S.racks[0]?.id||null;return d}
let toastT;function toast(text,undo){const t=$('#toast');clearTimeout(toastT);t.replaceChildren(Object.assign(document.createElement('span'),{textContent:text}));
  if(undo){const b=Object.assign(document.createElement('button'),{textContent:'Undo'});b.onclick=()=>{t.classList.remove('on');undo()};t.append(b)}
  t.classList.add('on');toastT=setTimeout(()=>t.classList.remove('on'),undo?9000:5000)}
const fail=e=>{const w=B.querySelector('.warn[data-err]');if(w&&S.form){w.textContent=e.message;w.scrollIntoView({block:'nearest'})}else toast(e.message)};
let busy=false;
/* Change a copy, save it, then show it. Undo saves the copy from before. */
async function save(change,text,{undo=true,on=rack()}={}){
  if(busy)return false;busy=true;const old=on,next=M.clone(old);
  try{change(next);const d=await api('PUT','/api/racks/'+old.id,{rev:old.rev,rack:next});put(d.rack);S.form=null;draw();
    toast(text,undo?()=>save(r=>{for(const k of['name','u','frame','public','devices','links','ends'])r[k]=M.clone(old)[k]},'Change undone',{undo:false,on:S.racks.find(r=>r.id===old.id)}):null);return true}
  catch(e){if(e.conflict){await refresh().catch(()=>{});S.form=null;draw();toast(e.message)}else fail(e);return false}
  finally{busy=false}}
const put=r=>{const i=S.racks.findIndex(x=>x.id===r.id);i<0?S.racks.push(r):S.racks[i]=r};
const ask=(title,text,yes)=>new Promise(ok=>{const d=$('#ask');$('#ask-t').textContent=title;$('#ask-p').textContent=text;$('#ask-y').textContent=yes;
  const end=v=>{d.onclose=null;d.close();ok(v)};$('#ask-y').onclick=()=>end(true);$('#ask-n').onclick=()=>end(false);d.onclose=()=>ok(false);d.showModal()});

/* ---------- Drawing ---------- */
let shown=null;
function light(){const r=rack();let links=[],ends=[];
  if(r&&S.net){const p=M.internetPath(r,S.dev&&M.device(r,S.dev)?.kind!=='panel'?S.dev:null);if(p)({links,ends}=p)}
  else if(r&&S.port!=null)({links,ends}=M.trace(r,S.dev,S.port));
  scene?.show({dev:S.dev,port:S.net?null:S.port,xray:S.xray,links,ends});
  $('#xray').setAttribute('aria-pressed',S.xray);$('#net').setAttribute('aria-pressed',S.net)}
function draw(){const r=rack();
  if(r&&S.dev&&!M.device(r,S.dev))S.dev=S.port=null;if(r&&S.port!=null&&!M.device(r,S.dev).ports.includes(S.port))S.port=null;
  $('#racks select').innerHTML=S.racks.map(x=>`<option value="${x.id}" ${x.id===S.rid?'selected':''}>${esc(x.name)}</option>`).join('');
  $('#racks').hidden=shared||!S.racks.length;$('#find').hidden=$('#bar').hidden=!r;$('#bar').hidden=!r||!scene;$('#tabs').hidden=shared||!r;
  if(scene&&shown!==r){scene.load(r||{u:8,frame:'rack',devices:[],links:[],ends:[]});if(shown?.id!==r?.id||shown?.u!==r?.u)scene.home(true);shown=r}
  light();panel()}
function select(d,p=null){Object.assign(S,{dev:d,port:p,net:false,tab:'rack',form:null});light();panel();d?scene?.focus(d,p):scene?.home();mem.set('rack',S.rid)}

const steps=a=>`<ol class="path">${a.map(s=>`<li style="--c:${s.c||M.COLORS.grey}"><b>${esc(s.t)}</b><span>${esc([s.s,s.note&&'cable '+s.note].filter(Boolean).join(', '))}</span></li>`).join('')}</ol>`;
const cap=s=>s[0].toUpperCase()+s.slice(1);
const opt=(v,t,on)=>`<option value="${esc(v)}" ${on?'selected':''}>${esc(t)}</option>`;
const F=(label,name,value='',attr='',hint='')=>`<label class="f">${label}<input name="${name}" id="f-${name}" value="${esc(value)}" autocomplete="off" ${attr}>${hint?`<small>${hint}</small>`:''}</label>`;
const buttons=(yes,extra='')=>`<p class="warn" data-err role="alert"></p><div class="acts"><button class="main">${yes}</button><button type="button" data-act="cancel">Cancel</button>${extra}</div>`;
const edit=(act,text,cls='')=>shared?'':`<button data-act="${act}" class="${cls}">${text}</button>`;

function panel(){
  const r=rack(),st=S.settings;$('#app').classList.toggle('form',!!S.form||S.tab!=='rack');
  for(const b of document.querySelectorAll('#tabs button'))b.setAttribute('aria-pressed',b.dataset.tab===S.tab);
  if(!r||S.form==='new')B.innerHTML=newRack(r);
  else if(S.tab==='found')B.innerHTML=foundView(r,st);
  else if(S.tab==='label')B.innerHTML=labelView(r);
  else if(S.form)B.innerHTML=FORMS[S.form](r);
  else if(S.net)B.innerHTML=netView(r);
  else if(S.port!=null)B.innerHTML=portView(r);
  else if(S.dev)B.innerHTML=devView(r);
  else B.innerHTML=rackView(r);
  B.scrollTop=0;if(S.form==='device')units()}

const newRack=r=>`<h2>${r?'New rack':'Start your first rack'}</h2><p class="sub">You can change everything later.</p><div class="acts" style="display:grid"><button class="main" data-start="router">Router and modem on a shelf</button><button data-start="empty">Empty 12-unit rack</button><button data-start="sample">Sample rack to try</button>${r?'<button data-act="cancel">Cancel</button>':''}</div>${r?'':`<h3>You have a backup?</h3><label class="btn">Restore a backup<input type="file" id="restore" accept=".zip" hidden></label>`}`;
const rackView=r=>`<h2>${esc(r.name)}</h2><p class="sub">${r.devices.length?'Tap a device, then tap a port to see where its cable goes.':'This rack is empty. Add the first device.'}</p>
  <div class="list">${[...r.devices].sort((a,b)=>b.u-a.u).map(d=>{const u=M.cablesOn(r,d.id,d.ports);return`<button data-dev="${d.id}"><b>${esc(d.name)}</b><span>${d.ports.length?`${u} of ${d.ports.length} in use`:''}</span></button>`}).join('')}</div>
  ${shared?'<p class="note">You can view this rack. You cannot change it.</p>':`<div class="acts">${edit('add','Add device','main')}${edit('rack','Rack settings')}${edit('csv','CSV import and export')}${edit('backup','Backup')}</div><p class="note">RackView ${esc(S.version)}</p>`}`;
function devView(r){const d=M.device(r,S.dev),u=M.cablesOn(r,d.id,d.ports),named=d.ports.some(p=>/\D/.test(p))&&d.ports.length<20;
  return`<h2>${esc(d.name)}</h2><p class="sub">${[d.model||M.KINDS[d.kind].label,d.ip,d.mac,d.ports.length?`${u} of ${d.ports.length} ports in use`:''].filter(Boolean).map(esc).join('<br>')}</p>
  <div class="ports ${named?'wide':''}">${d.ports.map((p,i)=>{const l=M.linkAt(r,d.id,p),e=M.endAt(r,d.id,p);return`<button data-i="${i}" class="${l||e?'':'free'}" style="${l||e?'--c:'+(l?M.COLORS[l.color]:M.COLORS.grey):''}" aria-label="${esc(M.goesTo(r,d.id,p))}">${esc(p.replace(/^Uplink/i,'Up'))}</button>`}).join('')}</div>
  ${d.notes?`<p class="pre">${esc(d.notes)}</p>`:''}${d.photos?.length?`<div class="shots">${d.photos.map((p,i)=>`<a href="/photos/${p}" target="_blank" rel="noopener"><img src="/photos/${p}" alt="Photo ${i+1} of ${esc(d.name)}" loading="lazy"></a>`).join('')}</div>`:''}
  <div class="acts">${edit('device','Edit device')}${edit('front',d.front?'Change front picture':'Add front picture')}<button data-act="back">All devices</button></div>`}
function portView(r){const d=M.device(r,S.dev),t=M.trace(r,S.dev,S.port),panelPort=d.kind==='panel',mine=M.endAt(r,S.dev,S.port);
  return`<h2><mark>${esc(d.name)}, ${esc(M.portText(S.port))}</mark></h2>${t.free?'<p class="sub" style="margin-top:12px">This port is free. No cable is recorded.</p>':steps(t.steps)}${t.end?.notes?`<p class="pre">${esc(t.end.notes)}</p>`:''}
  <div class="acts">${edit('cable',t.link?'Change cable':'Connect a cable',t.free?'main':'')}${panelPort||!t.link?edit('end',mine?'Edit far end':'Enter the far end'):''}${t.link?edit('unplug','Remove cable','bad'):''}<button data-act="todev">All ports</button></div>
  ${shared?'':`<p class="note">${panelPort?'The far end is the wall jack and the device behind this panel port.':t.link?'This cable stays in the rack.':'Use a cable for a connection in this rack. Use the far end for a device outside it.'}</p>`}`}
function netView(r){const d=S.dev&&M.device(r,S.dev),p=M.internetPath(r,d&&d.kind!=='panel'?d.id:null);
  return`<h2>Path to the internet</h2>${p?steps(p.steps):`<p class="sub">${r.ends.some(e=>e.net)?'No cable path reaches the internet line.':'No internet line is recorded. Open the port where your internet service comes in, enter its far end, and switch on “This is the internet line”.'}</p>`}`}

/* ---------- Forms ---------- */
let photos=[];
const FORMS={
  rack:r=>`<h2>Rack settings</h2><form data-form="rack">${F('Name','name',r.name,'required maxlength="60"')}<div class="two">${F('Height in units','u',r.u,'type="number" min="1" max="60" required')}<label class="f">Mounting<select name="frame">${opt('rack','Rack frame',r.frame==='rack')}${opt('shelf','Wall shelves',r.frame==='shelf')}</select></label></div>${buttons('Save rack','<button type="button" class="bad" data-act="delrack">Delete rack</button>')}</form>`,
  device:r=>{const d=S.dev?M.device(r,S.dev):null,k=d?.kind||'switch',K=M.KINDS[k],p=d?M.splitPorts(d.ports):K;
    return`<h2>${d?'Edit device':'Add device'}</h2><form data-form="device">${F('Model','model',d?.model||'','maxlength="60" list="models" placeholder="Example: FortiGate 100F"','Optional. For Extreme and Fortinet models, RackView fills in the ports.')}<datalist id="models">${MODELS.map(m=>`<option value="${esc(m[0])}">`).join('')}</datalist>${F('Name','name',d?.name||'','required maxlength="60" placeholder="Example: ASUS router"')}
    <label class="f">Type<select name="kind" id="f-kind">${Object.entries(M.KINDS).map(([a,b])=>opt(a,b.label,a===k)).join('')}</select></label>
    <div class="two">${F('Height in units','h',d?.h||K.h,'type="number" min="1" max="12" required')}<label class="f">Position<select name="u" id="f-u"></select></label></div>
    ${F('Numbered ports','count',p.count,`type="number" min="0" max="${M.LIMIT.numbered}" required`,'Ports 1, 2, 3 and so on. Enter 0 for none.')}
    ${F('Named ports','named',p.named.join(', '),'maxlength="420"','Put a comma between the names. Example: WAN, LAN 1, LAN 2')}
    <div class="two">${F('IP address','ip',d?.ip||'','maxlength="45" inputmode="decimal"')}${F('MAC address','mac',d?.mac||'','maxlength="17"')}</div>
    <label class="f">Notes<textarea name="notes" maxlength="2000">${esc(d?.notes||'')}</textarea></label>
    <div><b>Photos</b><div class="shots" id="shots">${shots()}</div><label class="btn" style="margin-top:8px">Add a photo<input type="file" id="photo" accept="image/*" hidden></label></div>
    ${buttons(d?'Save device':'Add device',d?'<button type="button" class="bad" data-act="deldev">Delete device</button>':'')}</form>`},
  cable:r=>{const l=M.linkAt(r,S.dev,S.port),o=l&&M.otherSide(l,S.dev,S.port),list=r.devices.filter(d=>d.ports.some(p=>d.id!==S.dev||p!==S.port)),to=o?o[0]:(list.find(d=>d.id!==S.dev)||list[0])?.id;
    return`<h2>${l?'Change cable':'Connect a cable'}</h2><p class="sub">From ${esc(M.device(r,S.dev).name)}, ${esc(M.portText(S.port))}</p>${list.length?`<form data-form="cable"><label class="f">To device<select name="to" id="f-to">${list.map(d=>opt(d.id,d.name,d.id===to)).join('')}</select></label><label class="f">To port<select name="port" id="f-port">${portOptions(r,to,o)}</select></label>
    <fieldset class="dots"><legend>Color</legend>${Object.entries(M.COLORS).map(([n,c])=>`<input type="radio" name="color" value="${n}" aria-label="${cap(n)}" title="${cap(n)}" style="--c:${c}" ${(l?.color||mem.get('color')||'blue')===n?'checked':''}>`).join('')}</fieldset>${F('Cable label','label',l?.label||'','maxlength="40"','The text on the cable, if there is any.')}${buttons('Save cable')}</form>`:'<p class="warn">Add a second device first.</p><div class="acts"><button data-act="cancel">Cancel</button></div>'}`},
  end:r=>{const e=M.endAt(r,S.dev,S.port)||{};
    return`<h2>Far end</h2><p class="sub">${esc(M.device(r,S.dev).name)}, ${esc(M.portText(S.port))}</p><form data-form="end">${F('Device','name',e.name,'maxlength="60" placeholder="Example: Living room TV"')}<div class="two">${F('Room','room',e.room,'maxlength="60"')}${F('Wall jack','jack',e.jack,'maxlength="20"')}</div><div class="two">${F('IP address','ip',e.ip,'maxlength="45" inputmode="decimal"')}${F('MAC address','mac',e.mac,'maxlength="17"')}</div><label class="f">Notes<textarea name="notes" maxlength="2000">${esc(e.notes||'')}</textarea></label><label class="sw"><input type="checkbox" role="switch" name="net" ${e.net?'checked':''}>This is the internet line</label>${buttons('Save far end',M.endAt(r,S.dev,S.port)?'<button type="button" class="bad" data-act="delend">Clear far end</button>':'')}</form>`},
  csv:()=>`<h2>CSV import and export</h2><p class="sub">Use a spreadsheet to enter many cables. Add the devices here first, because the file refers to them by name.</p><div class="acts"><button class="main" data-act="csvout">Export CSV</button><label class="btn">Import CSV<input type="file" id="csvin" accept=".csv,text/csv,text/plain" hidden></label><button data-act="cancel">Close</button></div><div id="csvmsg" role="status"></div><p class="note">Export first to get a file with the correct columns. An import replaces the cable on each port that is in the file.</p>`,
  backup:()=>`<h2>Backup</h2><p class="sub">One file with all racks, cables and photos. SNMP communities are not in it.</p><div class="acts"><a class="btn" href="/api/backup" download>Download backup</a><label class="btn">Restore a backup<input type="file" id="restore" accept=".zip" hidden></label><button data-act="cancel">Close</button></div><p class="note">A restore replaces every rack that you have now.</p>`,
  scan:()=>{const s=S.settings;return`<h2>Scan settings</h2><form data-form="scan"><label class="f">Networks to scan<textarea name="networks" placeholder="192.168.50.0/24">${esc(s.networks.join('\n'))}</textarea><small>One on each line. Private networks only. At work, get approval before you scan.</small></label>${F('Router address','dns',s.dns,'placeholder="192.168.50.1" inputmode="decimal"','Most routers can tell RackView the names of your devices.')}<h3>Managed switches</h3><p class="sub">Optional. A managed switch or firewall with SNMP v2c can report the port of each device. Most home routers cannot.</p><div id="sws">${s.switches.map(swRow).join('')}</div><div><button type="button" data-act="addsw">Add managed switch</button></div>${buttons('Save settings')}</form>`}
};
const swRow=s=>`<div class="swrow" data-id="${esc(s.id)}" style="display:grid;gap:8px;border-bottom:1px solid var(--line);padding:8px 0 14px"><div class="two"><label class="f">Address<input data-k="host" value="${esc(s.host||'')}" inputmode="decimal" autocomplete="off"></label><label class="f">SNMP community<input data-k="community" type="password" autocomplete="new-password" placeholder="${s.host?'Saved':''}"></label></div><label class="f">This switch in your racks<select data-k="at">${opt('','Not chosen',!s.dev)}${S.racks.flatMap(r=>r.devices.filter(d=>['switch','mini','router','firewall','fwsmall'].includes(d.kind)).map(d=>opt(r.id+' '+d.id,r.name+': '+d.name,s.rack===r.id&&s.dev===d.id))).join('')}</select></label><label class="f">Stack member<input data-k="slot" type="number" min="1" max="16" value="${s.slot||1}"><small>Use 1 for a single switch. For a stack, add one entry for each member.</small></label><div><button type="button" class="bad" data-act="delsw">Remove switch</button></div></div>`;
const shots=()=>photos.map((p,i)=>`<div><img src="/photos/${p}" alt="Photo ${i+1}"><button type="button" data-unshot="${i}" style="width:100%;margin-top:4px">Remove</button></div>`).join('');
function portOptions(r,to,cur){return M.device(r,to).ports.filter(p=>to!==S.dev||p!==S.port).map(p=>{const l=M.linkAt(r,to,p),mine=cur&&cur[0]===to&&cur[1]===p,e=!l&&M.device(r,to).kind!=='panel'&&M.endAt(r,to,p);return opt(p,cap(M.portText(p))+(mine?' (now)':l||e?' (in use)':''),mine||!cur&&false)}).join('')}
function firstFree(){const s=$('#f-port');if(!s)return;const o=[...s.options];(o.find(x=>x.text.endsWith('(now)'))||o.find(x=>!x.text.endsWith('(in use)'))||o[0]||{}).selected=true}
/* Only the positions where the device fits. Unit 1 is at the bottom, as printed on a rack. */
function units(){const r=rack(),d=S.dev&&M.device(r,S.dev),h=+$('#f-h').value||1,s=$('#f-u'),was=s.value!==''?+s.value:d?.u??M.freeUnit(r,h),out=[];
  for(let u=r.u-h;u>=0;u--)if(M.fits(r,u,h,d?.id))out.push(u);
  s.innerHTML=out.map(u=>opt(u,h>1?`Units ${u+1} to ${u+h}`:`Unit ${u+1}`,u===was)).join('')||opt('','No space',true)}

const SUBMIT={
  rack:f=>save(r=>{r.name=f.name;r.u=+f.u;r.frame=f.frame},'Rack saved'),
  async device(f){const r=rack(),id=S.dev||M.newId(),named=f.named.split(',').map(s=>s.trim()).filter(Boolean),ports=M.portsFor(+f.count,named),old=S.dev&&M.device(r,id);
    if(named.length>M.LIMIT.named)return fail(Error(`Too many named ports. The limit is ${M.LIMIT.named}.`));
    if(named.some(p=>/^\d+$/.test(p)))return fail(Error('A named port needs at least one letter.'));
    if(f.u==='')return fail(Error('There is no space of this height. Make the rack higher in Rack settings, or move a device.'));
    if(old){const n=M.cablesOn(r,id,M.portChange(old,ports).gone);if(n&&!await ask('Remove ports that are in use?',`${n} of the ports that you remove ${n===1?'has':'have'} a cable or a far end. RackView also deletes that data.`,'Remove ports'))return}
    const v={name:f.name,model:f.model,kind:f.kind,u:+f.u,h:+f.h,ip:f.ip,mac:f.mac,notes:f.notes,photos:[...photos]};
    if(await save(x=>{if(old){if(old.kind==='panel'&&f.kind!=='panel')x.ends=x.ends.filter(e=>e.dev!==id||!M.linkAt(x,id,e.port));M.setPorts(x,id,ports);Object.assign(M.device(x,id),v)}else x.devices.push({id,...v,ports,front:null})},old?'Device saved':'Device added')&&!old)select(id)},
  async cable(f){mem.set('color',f.color);const a=[S.dev,S.port],b=[f.to,f.port],r=rack(),now=M.linkAt(r,...a),hit=M.linkAt(r,...b),e=!hit&&M.device(r,b[0]).kind!=='panel'&&M.endAt(r,...b),mine=M.device(r,a[0]).kind!=='panel'&&M.endAt(r,...a);
    if((hit&&hit!==now||e||mine)&&!await ask('Replace what is there?',mine?'This port has a far end. A cable in the rack replaces it.':`${M.goesTo(r,...b)}. Your new cable replaces that connection.`,'Replace'))return;
    await save(x=>M.connect(x,a,b,f.color,f.label),'Cable saved');scene?.focus(S.dev,S.port)},
  end:f=>save(r=>M.setEnd(r,S.dev,S.port,f),'Far end saved'),
  async scan(f){const sw=[...document.querySelectorAll('.swrow')].map(n=>{const g=k=>n.querySelector(`[data-k=${k}]`).value.trim(),[rk,dv]=g('at').split(' ');return{id:n.dataset.id,host:g('host'),community:g('community'),slot:+g('slot')||1,rack:rk||'',dev:dv||''}});
    try{const d=await api('PUT','/api/settings',{networks:f.networks.split(/[\s,]+/).filter(Boolean),dns:f.dns.trim(),switches:sw});S.settings=d.settings;S.form=null;panel();toast('Scan settings saved')}catch(e){fail(e)}}
};

/* ---------- Found devices ---------- */
function foundView(r,st){
  if(S.form==='scan')return FORMS.scan();
  const s=S.scan||{found:[]},rows=s.found.map((h,i)=>({h,i,k:M.known(S.racks,h),g:M.suggest(S.racks,st.switches,h)})),fresh=rows.filter(x=>!x.k),old=rows.filter(x=>x.k);
  const info=({h})=>[h.ip,h.mac,h.hint,h.at[0]&&(h.at[0].behind>1?`${h.at[0].name}: behind ${h.at[0].port} with ${h.at[0].behind-1} more`:`${h.at[0].name}: ${h.at[0].port}`)].filter(Boolean).map(esc).join('<br>');
  const ports=M.openPorts(r),name=h=>h.name||h.hint||'Unnamed device';
  return`<h2>Found on the network</h2><p class="sub">${st.networks.length||st.switches.length?`RackView scans ${esc([...st.networks,...st.switches.map(x=>x.host)].join(', '))}.`:'Enter your home network to start. RackView scans only what you enter.'}</p>
  <div class="acts">${s.running?'<button data-act="scanstop">Stop the scan</button>':`<button data-act="scan" ${st.networks.length||st.switches.length?'class="main"':'hidden'}>${s.at?'Scan again':'Scan now'}</button><button data-act="scanset" ${st.networks.length||st.switches.length?'':'class="main"'}>Scan settings</button>`}</div>
  ${s.running?`<progress max="${s.total||1}" value="${s.done}" aria-label="Scan progress"></progress><p class="sub">${s.done} of ${s.total} addresses checked, ${s.found.length} devices found</p>`:''}
  ${(s.problems||[]).map(p=>`<p class="warn">${esc(p)}</p>`).join('')}
  ${s.at&&!s.running&&!s.found.length?'<p class="note">No device answered. Check the network address in Scan settings.</p>':''}
  ${fresh.length?`<h3>${fresh.length} not in your racks yet</h3><ul class="rows">${fresh.map(x=>`<li><div><b>${esc(name(x.h))}</b><span>${info(x)}</span></div>${s.running?'':`<div class="do">${x.g?`<button class="main" data-put="${x.i}">Put on ${esc(M.device(x.g[0],x.g[1]).name)}, ${esc(M.portText(x.g[2]))}</button>`:''}<select data-pick="${x.i}" aria-label="Port for ${esc(name(x.h))}"><option value="">Choose a port in ${esc(r.name)}</option>${ports.map(([d,p],i)=>opt(i,M.device(r,d).name+', '+M.portText(p)+(M.endAt(r,d,p)?.room?' ('+M.endAt(r,d,p).room+')':''))).join('')}${r.devices.filter(d=>!d.ip).map(d=>opt('d'+d.id,'This is '+d.name)).join('')}</select></div>`}</li>`).join('')}</ul><p class="note">A Wi-Fi device has no port, so you can leave it here. ${st.switches.length?'':'Without a managed switch, nothing on the network can report the port of a device. You choose the port.'}</p>`:''}
  ${old.length?`<h3>${old.length} already in your racks</h3><ul class="rows">${old.map(x=>`<li><div><b>${esc(name(x.h))}</b><span>${info(x)}<br>${esc(x.k[0].name+': '+M.device(x.k[0],x.k[1]).name+(x.k[2]!=null?', '+M.portText(x.k[2]):''))}</span></div></li>`).join('')}</ul>`:''}`}
let pollT;async function poll(){clearTimeout(pollT);try{const was=S.scan?.running;S.scan=await api('GET','/api/scan');if(S.tab==='found'&&!S.form&&(S.scan.running||was||!was&&S.scan.at)){const y=B.scrollTop;if(!B.contains(document.activeElement)||document.activeElement.tagName!=='SELECT'){panel();B.scrollTop=y}}if(S.scan.running)pollT=setTimeout(poll,900)}catch(e){toast(e.message)}}
const place=(h,r,d,p)=>save(x=>{const e=M.endAt(x,d,p)||{};M.setEnd(x,d,p,{...e,name:h.name||h.hint||e.name||'Unnamed device',ip:h.ip,mac:h.mac})},`Put on ${M.device(r,d).name}, ${M.portText(p)}`,{on:r});

/* ---------- QR label ---------- */
const host=()=>mem.get('host')||location.hostname;
const codeURL=r=>`http://${host()}:${S.publicPort}/r/${r.token}`;
function tag(r){const q=qrcode(0,'M');q.addData(codeURL(r));q.make();return`<div class="tag">${q.createSvgTag({cellSize:4,margin:0,scalable:true})}<b>${esc(r.name)}</b><span>Scan for ports and cables</span></div>`}
const labelView=r=>`<h2>QR label</h2><p class="sub">Print it and put it on the rack.</p><label class="sw" style="margin-top:8px"><input type="checkbox" role="switch" id="open" ${r.public?'checked':''}>Open without a login</label>
  <p class="sub">${r.public?'Any person on your network can view this rack with the code. They see names, ports, rooms and cables. They do not see IP addresses, notes or photos, and they cannot make changes.':'Sharing is off. A person who scans the code sees nothing.'}</p>${tag(r)}
  <label class="f">Address in the code<input id="host" value="${esc(host())}" autocomplete="off" spellcheck="false"><small>The name or IP address that phones use for your Umbrel. If a phone cannot find the name, use the IP address.</small></label>
  <div class="acts"><button class="main" data-act="print">Print label</button><a class="btn" href="${esc(codeURL(r))}" target="_blank" rel="noopener">Open the page</a><button data-act="token">Make a new code</button></div><p class="note">The phone must be on your home network or on Tailscale. A new code stops the old label from working.</p>`;

/* ---------- Files ---------- */
/* Photos are made smaller in the browser. This also removes the location that a phone puts in them. */
async function shrink(file){let img;try{img=await createImageBitmap(file,{imageOrientation:'from-image'})}catch{throw Error('This photo cannot be read. Use a JPEG or PNG photo.')}
  const k=Math.min(1,1600/Math.max(img.width,img.height)),c=document.createElement('canvas');c.width=Math.max(1,Math.round(img.width*k));c.height=Math.max(1,Math.round(img.height*k));c.getContext('2d').drawImage(img,0,0,c.width,c.height);return new Promise(ok=>c.toBlob(ok,'image/jpeg',.82))}
function download(name,text,type){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([text],{type}));a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),4000)}
async function restore(file){if(S.racks.length&&!await ask('Replace all racks?','The backup replaces every rack, cable and photo that you have now.','Replace all'))return;
  try{await api('POST','/api/restore',file,'application/zip');S.rid=null;Object.assign(S,{dev:null,port:null,form:null,tab:'rack'});await refresh();draw();toast('Backup restored')}catch(e){toast(e.message)}}

/* ---------- Front picture ----------
   1. Tap the four corners of the device: this makes a photo taken at an angle straight.
   2. Mark the ports in blocks. The first and the last port of a block are tapped. */
const FR={
  step:null,src:null,corners:[],strip:null,pid:null,at:{},a:0,b:0,rows:2,first:null,big:false,
  async open(f){try{const img=await createImageBitmap(f,{imageOrientation:'from-image'}),k=Math.min(1,2400/Math.max(img.width,img.height)),c=document.createElement('canvas');c.width=Math.round(img.width*k);c.height=Math.round(img.height*k);c.getContext('2d').drawImage(img,0,0,c.width,c.height);Object.assign(FR,{step:'corners',src:c,corners:[],big:false});panel();FR.paint()}catch{fail(Error('This picture cannot be read. Use a JPEG or PNG picture.'))}},
  start(){const d=M.device(rack(),S.dev);Object.assign(FR,{step:null,src:null,strip:null,corners:[],pid:d.front?.photo||null,at:{...d.front?.at},first:null,big:true});openForm('front')},
  async mark(){const d=M.device(rack(),S.dev);if(!FR.strip){const img=new Image;img.src='/photos/'+FR.pid;await img.decode();const c=document.createElement('canvas');c.width=img.width;c.height=img.height;c.getContext('2d').drawImage(img,0,0);FR.strip=c}
    FR.step='ports';FR.first=null;FR.big=true;FR.next(d);panel();FR.paint()},
  next(d){const i=d.ports.findIndex(p=>!FR.at[p]);if(i<0){FR.a=-1;return}const num=/^\d+$/.test(d.ports[i]),left=d.ports.slice(i).findIndex(p=>/^\d+$/.test(p)!==num||FR.at[p]),n=left<0?d.ports.length-i:left,size=FR.size&&num?FR.size:num?12:1;FR.a=i;FR.b=i+Math.min(n,size)-1;if(!num)FR.rows=1},
  pickBlock(id){const v=+$('#'+id).value;if(id==='fr-a'){FR.a=v;FR.b=Math.max(v,FR.b)}else if(id==='fr-b')FR.b=Math.max(FR.a,v);else FR.rows=v;FR.first=null;panel();FR.paint()},
  tap(x,y){if(FR.step==='corners'){if(FR.corners.length<4)FR.corners.push([x,y]);if(FR.corners.length===4)$('#fr-go').disabled=false;FR.say()}
    else if(FR.a>=0){const d=M.device(rack(),S.dev),ps=d.ports.slice(FR.a,FR.b+1);
      if(ps.length===1)FR.at[ps[0]]=[x,y];else if(!FR.first){FR.first=[x,y];FR.say();return FR.paint()}else Object.assign(FR.at,M.between(ps,FR.first,[x,y],FR.rows));
      if(/^\d+$/.test(ps[0]))FR.size=ps.length;FR.first=null;FR.next(d);const w=$('#fr-w').scrollLeft;panel();FR.paint();$('#fr-w').scrollLeft=w;return}
    FR.paint()},
  say(){$('#fr-say').textContent=FR.text()},
  text(){if(FR.step==='corners')return['Tap the top left corner of the device.','Tap the top right corner.','Tap the bottom right corner.','Tap the bottom left corner.','All corners are marked.'][FR.corners.length];
    const d=M.device(rack(),S.dev);if(FR.a<0)return'All ports are marked. Save the picture.';return FR.first?`Tap ${M.portText(d.ports[FR.b])}, the last port of this block.`:`Tap ${M.portText(d.ports[FR.a])}${FR.b>FR.a?', the first port of this block':''}.`},
  paint(){const v=$('#fr-c');if(!v)return;const c=FR.step==='corners'?FR.src:FR.strip,d=M.device(rack(),S.dev),g=v.getContext('2d');v.width=c.width;v.height=c.height;g.drawImage(c,0,0);const u=c.width/(v.clientWidth||c.width);
    g.lineWidth=3*u;g.strokeStyle='#ffd21f';g.fillStyle='#1c1712';const dot=(x,y,r=9)=>{g.beginPath();g.arc(x*c.width,y*c.height,r*u,0,7);g.lineWidth=5*u;g.strokeStyle='#1c1712';g.stroke();g.lineWidth=2.5*u;g.strokeStyle='#ffd21f';g.stroke()};
    if(FR.step==='corners'){FR.corners.forEach(p=>dot(...p));if(FR.corners.length>1){g.beginPath();FR.corners.forEach(([x,y],i)=>g[i?'lineTo':'moveTo'](x*c.width,y*c.height));if(FR.corners.length===4)g.closePath();g.stroke()}}
    else{for(const p of d.ports)if(FR.at[p])dot(...FR.at[p],6);if(FR.first)dot(...FR.first,10)}},
  /* Four corners to a straight strip, by the projective map from the strip to the photo. */
  async straighten(){const d=M.device(rack(),S.dev),K=M.KINDS[d.kind],W=2000,H=Math.round(W*d.h*.4445/K.w),s=FR.src,sw=s.width,sh=s.height,m=M.projection(FR.corners.map(([x,y])=>[x*(sw-1),y*(sh-1)]));
    if(!m)return fail(Error('These corners do not make a rectangle. Mark them again.'));
    const a=s.getContext('2d').getImageData(0,0,sw,sh).data,c=document.createElement('canvas');c.width=W;c.height=H;const g=c.getContext('2d'),o=g.createImageData(W,H),b=o.data;
    for(let y=0,i=0;y<H;y++)for(let x=0;x<W;x++,i+=4){const u=(x+.5)/W,v=(y+.5)/H,q=m[6]*u+m[7]*v+1,px=Math.min(sw-1.001,Math.max(0,(m[0]*u+m[1]*v+m[2])/q)),py=Math.min(sh-1.001,Math.max(0,(m[3]*u+m[4]*v+m[5])/q)),X=px|0,Y=py|0,fx=px-X,fy=py-Y,k=(Y*sw+X)*4,l=k+sw*4;
      for(let n=0;n<3;n++)b[i+n]=(a[k+n]*(1-fx)+a[k+4+n]*fx)*(1-fy)+(a[l+n]*(1-fx)+a[l+4+n]*fx)*fy;b[i+3]=255}
    g.putImageData(o,0,0);try{FR.pid=(await api('POST','/api/photos',await new Promise(ok=>c.toBlob(ok,'image/jpeg',.88)),'image/jpeg')).id}catch(e){return fail(e)}
    FR.strip=c;FR.at={};await FR.mark()}
};
FORMS.front=r=>{const d=M.device(r,S.dev),file=t=>`<label class="btn">${t}<input type="file" id="frontfile" accept="image/*" hidden></label>`,cv=`<p id="fr-say" class="say" role="status">${esc(FR.text())}</p><div id="fr-w"><canvas id="fr-c" style="width:${FR.big?250:100}%"></canvas></div>`,zoom=`<button data-act="frzoom">${FR.big?'Smaller':'Larger'}</button>`;
  if(FR.step==='corners')return`<h2>Mark the corners</h2>${cv}<div class="acts"><button class="main" id="fr-go" data-act="frgo" ${FR.corners.length===4?'':'disabled'}>Continue</button><button data-act="frback">Mark again</button>${zoom}<button data-act="cancel">Cancel</button></div><p class="warn" data-err role="alert"></p>`;
  if(FR.step==='ports'){const o=on=>d.ports.map((p,i)=>opt(i,cap(M.portText(p)),i===on)).join(''),n=d.ports.filter(p=>FR.at[p]).length;
    return`<h2>Mark the ports</h2>${cv}<form><div class="two"><label class="f">First port<select id="fr-a">${o(FR.a)}</select></label><label class="f">Last port<select id="fr-b">${o(FR.b)}</select></label></div><label class="f">Rows in this block<select id="fr-r">${opt(1,'One row',FR.rows===1)}${opt(2,'Two rows, 1 above 2',FR.rows===2)}</select></label></form><p class="note">${n} of ${d.ports.length} ports are marked. A block is a group of ports with no gap in it. For a wrong block, choose its ports and tap them again.</p><div class="acts"><button class="main" data-act="frsave">Save picture</button>${zoom}<button data-act="cancel">Cancel</button></div><p class="warn" data-err role="alert"></p>`}
  return`<h2>Front picture</h2><p class="sub">Use your own picture of ${esc(d.name)} on the 3D rack. Take it from the front with the cables out of the way, or use the product picture from the data sheet.</p><div class="acts">${file(d.front?'Choose another picture':'Choose a picture')}${d.front?'<button data-act="frmark">Mark the ports again</button><button class="bad" data-act="frdel">Remove picture</button>':''}<button data-act="cancel">Cancel</button></div><p class="warn" data-err role="alert"></p><p class="note">The picture stays on your Umbrel. A person who scans the QR code does not see it.</p>`};
B.addEventListener('click',e=>{if(e.target.id!=='fr-c')return;const b=e.target.getBoundingClientRect(),q=v=>Math.min(1,Math.max(0,v));FR.tap(q((e.clientX-b.left)/b.width),q((e.clientY-b.top)/b.height))});

/* ---------- Actions ---------- */
const openForm=f=>{S.form=f;panel()};
const ACT={
  cancel:()=>openForm(null),back:()=>select(null),todev:()=>select(S.dev),
  add(){S.dev=S.port=null;photos=[];openForm('device')},device(){photos=[...M.device(rack(),S.dev).photos];openForm('device')},
  rack:()=>openForm('rack'),csv:()=>openForm('csv'),backup:()=>openForm('backup'),cable(){openForm('cable');firstFree()},end:()=>openForm('end'),
  unplug:()=>save(r=>M.unplug(r,S.dev,S.port),'Cable removed'),delend:()=>save(r=>M.setEnd(r,S.dev,S.port,null),'Far end cleared'),
  deldev(){const id=S.dev;save(r=>M.removeDevice(r,id),'Device deleted').then(ok=>ok&&scene?.home())},
  async delrack(){const r=rack();if(!await ask(`Delete ${r.name}?`,'This deletes the rack with all its devices and cables. You cannot undo it.','Delete rack'))return;try{await api('DELETE','/api/racks/'+r.id);S.rid=null;S.form=null;S.dev=S.port=null;await refresh();draw();toast('Rack deleted')}catch(e){fail(e)}},
  front:()=>FR.start(),frmark:()=>FR.mark().catch(()=>fail(Error('The picture cannot be loaded.'))),frgo:()=>FR.straighten(),frback(){FR.corners=[];panel();FR.paint()},frzoom(){FR.big=!FR.big;panel();FR.paint()},
  frsave:()=>save(r=>{M.device(r,S.dev).front={photo:FR.pid,at:FR.at}},'Front picture saved'),frdel:()=>save(r=>{M.device(r,S.dev).front=null},'Front picture removed'),
  scanset:()=>openForm('scan'),async scan(){try{await api('POST','/api/scan');await poll()}catch(e){toast(e.message)}},async scanstop(){try{await api('DELETE','/api/scan')}catch(e){toast(e.message)}},
  addsw(){$('#sws').insertAdjacentHTML('beforeend',swRow({id:M.newId()}))},
  print(){$('#print').innerHTML=tag(rack());window.print()},
  async token(){const r=rack();if(!await ask('Make a new code?','The label that you printed stops working. Print a new one.','Make new code'))return;try{put((await api('POST',`/api/racks/${r.id}/token`)).rack);draw();toast('New code made')}catch(e){toast(e.message)}}
};
ACT.csvout=()=>{const r=rack();download((r.name.replace(/[^\p{L}\p{N} _-]/gu,'').trim()||'rack')+'.csv','\ufeff'+M.toCSV(r),'text/csv')};
B.addEventListener('click',async e=>{const b=e.target.closest('button');if(!b)return;const D=b.dataset;
  if(D.act==='delsw')return b.closest('.swrow').remove();if(D.act)return ACT[D.act]();
  if(D.dev)return select(D.dev);if(D.i!==undefined)return select(S.dev,M.device(rack(),S.dev).ports[D.i]);
  if(D.unshot!==undefined){photos.splice(+D.unshot,1);$('#shots').innerHTML=shots();return}
  if(D.put!==undefined){const h=S.scan.found[D.put],g=M.suggest(S.racks,S.settings.switches,h);if(g)place(h,...g);return}
  if(D.start){try{b.disabled=true;const d=await api('POST','/api/racks',{rack:M.TEMPLATES[D.start]()});put(d.rack);Object.assign(S,{rid:d.rack.id,dev:null,port:null,form:null,tab:'rack',net:false});mem.set('rack',S.rid);draw();scene?.home(true)}catch(x){b.disabled=false;toast(x.message)}}});
B.addEventListener('submit',e=>{e.preventDefault();const f=e.target,v=Object.fromEntries(new FormData(f));if(f.net)v.net=f.net.checked;SUBMIT[f.dataset.form](v)});
B.addEventListener('input',e=>{if(e.target.id==='f-h')units()});
B.addEventListener('change',async e=>{const t=e.target,f=t.files?.[0];
  if(t.id==='f-kind'&&!S.dev){const K=M.KINDS[t.value];$('#f-h').value=K.h;$('#f-count').value=K.count;$('#f-named').value=K.named.join(', ');units()}
  if(t.id==='f-model'){const m=M.findModel(MODELS,t.value);if(m&&(!S.dev||M.device(rack(),S.dev).model!==m[0])){t.value=m[0];$('#f-kind').value=m[1];$('#f-h').value=m[2];$('#f-count').value=m[3];$('#f-named').value=m[4].join(', ');if(!$('#f-name').value)$('#f-name').value=m[0];units();toast(`${m[0]}: ${m[3]+m[4].length} ports filled in. Compare them with your device.`)}}
  if(t.id==='frontfile'&&f){t.value='';FR.open(f)}
  if(t.id==='fr-a'||t.id==='fr-b'||t.id==='fr-r')FR.pickBlock(t.id);
  if(t.id==='f-to'){const l=M.linkAt(rack(),S.dev,S.port);$('#f-port').innerHTML=portOptions(rack(),t.value,l&&M.otherSide(l,S.dev,S.port));firstFree()}
  if(t.id==='open')save(r=>{r.public=t.checked},t.checked?'Sharing is on':'Sharing is off',{undo:false}).then(ok=>ok||panel());
  if(t.id==='host'){const v=t.value.trim();/^[a-z0-9.-]{1,253}$/i.test(v)?mem.set('host',v):toast('Enter a name or an IP address only. Example: umbrel.local');panel()}
  if(t.dataset.pick){const h=S.scan.found[t.dataset.pick],r=rack(),v=t.value;if(v==='')return;if(v[0]==='d')save(x=>Object.assign(M.device(x,v.slice(1)),{ip:h.ip,mac:h.mac||M.device(x,v.slice(1)).mac}),`Saved on ${M.device(r,v.slice(1)).name}`);else place(h,r,...M.openPorts(r)[+v])}
  if(t.id==='photo'&&f){t.value='';if(photos.length>=8)return fail(Error('A device can have 8 photos.'));try{photos.push((await api('POST','/api/photos',await shrink(f),'image/jpeg')).id);if($('#shots'))$('#shots').innerHTML=shots()}catch(x){fail(x)}}
  if(t.id==='restore'&&f){t.value='';restore(f)}
  if(t.id==='csvin'&&f){t.value='';if(f.size>2e6)return toast('This file is too large.');const x=M.fromCSV(rack(),await f.text());
    if(x.errors.length)$('#csvmsg').innerHTML=`<p class="warn">Nothing was imported. Correct these lines:</p><ul>${x.errors.slice(0,12).map(s=>`<li>${esc(s)}</li>`).join('')}</ul>${x.errors.length>12?`<p>${x.errors.length-12} more</p>`:''}`;
    else save(r=>{r.links=x.rack.links;r.ends=x.rack.ends},`${x.added} connections imported`)}});

$('#tabs').addEventListener('click',e=>{const t=e.target.dataset.tab;if(!t)return;if(t==='rack'&&S.tab==='rack')return select(null);S.tab=t;S.form=null;S.net=false;light();panel();if(t==='found')poll()});
$('#rack').addEventListener('change',e=>{Object.assign(S,{rid:e.target.value,dev:null,port:null,net:false,form:null,tab:S.tab});mem.set('rack',S.rid);draw()});
$('#new').onclick=()=>{S.tab='rack';openForm('new')};
const xray=()=>{S.xray=!S.xray;light()};$('#xray').onclick=xray;
$('#net').onclick=()=>{S.net=!S.net;S.tab='rack';S.form=null;light();panel();scene?.home()};
$('#reset').onclick=()=>select(null);
addEventListener('keydown',e=>{if(e.ctrlKey||e.metaKey||e.altKey||$('#ask').open||/INPUT|SELECT|TEXTAREA/.test(e.target.tagName))return;if(e.key==='x'||e.key==='X')xray();if(e.key==='Escape')S.form?openForm(null):S.port!=null?select(S.dev):select(null)});

const hunt=()=>{const q=$('#q').value,H=$('#hits');if(!q.trim())return void(H.innerHTML='');const o=M.search(rack(),q);
  H.innerHTML=o.length?o.slice(0,12).map(x=>`<button data-d="${x.d}" data-p="${x.p==null?-1:M.device(rack(),x.d).ports.indexOf(x.p)}"><b>${esc(x.t)}</b><br>${esc(x.s)}</button>`).join(''):'<p>No match in this rack. Try a room or a device name.</p>'};
$('#q').addEventListener('input',hunt);
$('#q').addEventListener('keydown',e=>{if(e.key==='Enter')$('#hits button')?.click();if(e.key==='Escape'){$('#q').value='';hunt()}});
$('#hits').addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;$('#q').value='';hunt();$('#q').blur();const i=+b.dataset.p;select(b.dataset.d,i<0?null:M.device(rack(),b.dataset.d).ports[i])});

/* ---------- Start ---------- */
const hover=(h,e)=>{const t=$('#tip'),r=rack();if(!h||!r)return void(t.style.display='none');t.textContent=h.p!=null?M.goesTo(r,h.d,h.p):M.device(r,h.d).name;t.style.display='block';
  const b=$('#stage').getBoundingClientRect();t.style.left=Math.max(4,Math.min(e.clientX-b.left+14,b.width-t.offsetWidth-6))+'px';t.style.top=Math.max(4,e.clientY-b.top-42)+'px'};
async function start(){
  try{
    if(shared){const d=await api('GET','/api/public/'+location.pathname.slice(3));S.racks=[{...d.rack,id:'shared'}];S.rid='shared';document.title=d.rack.name+' - RackView'}
    else{S.rid=mem.get('rack');const d=await refresh();if(d.notice)toast(d.notice)}
  }catch(e){$('#load').textContent=shared?'This rack is not shared. Ask the owner to switch on sharing, or scan a new label.':e.message;$('#find').hidden=$('#racks').hidden=true;return}
  try{await Promise.race([Promise.all(['800 40px Overpass','600 40px Overpass'].map(f=>document.fonts.load(f))),new Promise(r=>setTimeout(r,2500))])}catch{}
  try{scene=createScene($('#stage'),{pick:(d,p)=>rack()&&select(d,p),hover})}catch{$('#load').textContent='This browser cannot show 3D. Use the list to see ports and cables.'}
  if(scene)$('#load').remove();draw();scene?.start();if(!shared)poll();window.rackview={S,scene,M}}
start();
