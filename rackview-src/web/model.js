// RackView - rack logic with no screen code, so that it can be tested in Node.
export const COLORS={blue:'#1f6fd6',white:'#efece6',yellow:'#f2b705',red:'#d5301f',green:'#1f9a4c',grey:'#8b8f94',purple:'#7a3fb0',orange:'#e8731a',black:'#2a2a2c'};
// w and d: size of the front in units of 100 mm. ports: how a new device starts.
export const KINDS={
  panel:{label:'Patch panel',h:1,w:4.826,d:.35,color:'#1d1d1f',ink:'#fff',count:24,named:[]},
  switch:{label:'Switch, rack size',h:1,w:4.826,d:2.6,color:'#e4e5e6',ink:'#1c1712',led:1,count:24,named:['Uplink 1','Uplink 2']},
  mini:{label:'Switch, small',h:1,w:2.6,d:1.1,color:'#2f3a4a',ink:'#fff',led:1,count:8,named:[]},
  router:{label:'Router',h:1,w:3.2,d:1.8,color:'#1f2024',ink:'#fff',led:1,count:0,named:['WAN','LAN 1','LAN 2','LAN 3','LAN 4'],aerials:1},
  firewall:{label:'Firewall',h:1,w:4.826,d:1.9,color:'#f4f4f2',ink:'#1c1712',led:1,count:0,named:['WAN 1','WAN 2','LAN 1','LAN 2','LAN 3','LAN 4','LAN 5']},
  fwsmall:{label:'Firewall, small',h:1,w:2.6,d:1.6,color:'#f4f4f2',ink:'#1c1712',led:1,count:5,named:['WAN1','WAN2','DMZ']},
  modem:{label:'Modem or fiber box',h:1,w:2.2,d:1.5,color:'#f1f0ec',ink:'#1c1712',led:1,count:0,named:['LAN','Line']},
  box:{label:'Small device',h:1,w:2.2,d:1.8,color:'#34363a',ink:'#fff',led:1,count:0,named:['LAN']},
  server:{label:'Server or storage',h:2,w:4.826,d:3.4,color:'#232427',ink:'#fff',led:1,bays:1,count:0,named:['LAN 1','LAN 2']},
  ups:{label:'Battery backup',h:2,w:4.826,d:3.2,color:'#18181a',ink:'#fff',lcd:1,count:0,named:['LAN']},
  blank:{label:'Blank plate',h:1,w:4.826,d:.1,color:'#232326',ink:'#fff',count:0,named:[]}
};
export const LIMIT={numbered:80,named:24,u:60};
const numbered=p=>/^\d+$/.test(p);
export const portsFor=(count,named)=>[...Array(count)].map((_,i)=>String(i+1)).concat(named);
export const splitPorts=ports=>({count:ports.filter(numbered).length,named:ports.filter(p=>!numbered(p))});
export const portText=p=>numbered(p)?'port '+p:p;
const capText=p=>{const t=portText(p);return t[0].toUpperCase()+t.slice(1)};
export const newId=()=>{const a='abcdefghijkmnpqrstuvwxyz23456789';return Array.from(crypto.getRandomValues(new Uint8Array(8)),b=>a[b%32]).join('')};
export const clone=r=>JSON.parse(JSON.stringify(r));

export const device=(r,id)=>r.devices.find(d=>d.id===id);
const is=(e,d,p)=>e[0]===d&&e[1]===p;
export const linkAt=(r,d,p)=>r.links.find(l=>is(l.a,d,p)||is(l.b,d,p));
export const otherSide=(l,d,p)=>is(l.a,d,p)?l.b:l.a;
export const endAt=(r,d,p)=>r.ends.find(e=>e.dev===d&&e.port===p);
const isPanel=(r,id)=>device(r,id)?.kind==='panel';

/* Where a port goes, end to end, through a patch panel. */
export function trace(r,d,p){
  const link=linkAt(r,d,p),steps=[],links=[],ends=[];let path=[[d,p]];
  if(link){links.push(link);const o=otherSide(link,d,p);
    // The patch panel comes last, because the wall cable starts there.
    path=isPanel(r,d)&&!isPanel(r,o[0])?[o,[d,p]]:[[d,p],o]}
  path.forEach(([a,b],i)=>steps.push({t:device(r,a).name,s:capText(b),c:i===0&&link?COLORS[link.color]:COLORS.grey,note:i===0&&link?link.label:'',port:[a,b]}));
  const last=path.at(-1),end=endAt(r,...last)||(path.length>1&&endAt(r,...path[0]))||null;
  if(end){ends.push(end);
    if(end.jack||end.room&&(end.name||end.net))steps.push({t:end.jack?'Wall jack '+end.jack:end.room,s:end.jack?end.room:'',c:COLORS.grey});
    if(end.net)steps.push({t:end.name||'Internet provider',s:'Internet line'});
    else steps.push({t:end.name||(end.jack||!end.room?'Unknown device':end.room),s:end.name?end.ip||'':'Not identified yet'})}
  return{steps,links,ends,link,end,free:!link&&!end}
}
export const goesTo=(r,d,p)=>{const t=trace(r,d,p),n=`${device(r,d).name}, ${portText(p)}`;if(t.free)return n+': free';
  const s=t.steps.at(-1),me=s.port&&is(s.port,d,p)?t.steps[0]:s;return`${n} goes to ${me.t}`};

/* The cables from a device to the internet line. null: no line is recorded, or no path reaches it. */
export function internetPath(r,from){
  const net=r.ends.find(e=>e.net);if(!net)return null;
  const goal=net.dev,start=from||[...r.devices].filter(d=>d.id!==goal&&d.kind!=='panel').sort((a,b)=>r.links.filter(l=>l.a[0]===b.id||l.b[0]===b.id).length-r.links.filter(l=>l.a[0]===a.id||l.b[0]===a.id).length)[0]?.id||goal;
  const seen=new Map([[start,null]]),queue=[start];
  while(queue.length){const d=queue.shift();if(d===goal)break;
    if(d!==start&&isPanel(r,d))continue; // a panel only joins its own front and rear
    for(const l of r.links){const me=l.a[0]===d?l.a:l.b[0]===d?l.b:null;if(!me)continue;const o=me===l.a?l.b:l.a;if(!seen.has(o[0])){seen.set(o[0],{l,me});queue.push(o[0])}}}
  if(!seen.has(goal))return null;
  const hops=[];for(let d=goal,h;h=seen.get(d);d=h.me[0])hops.unshift(h);
  return{links:hops.map(h=>h.l),ends:[net],steps:[...hops.map(h=>({t:device(r,h.me[0]).name,s:capText(h.me[1]),c:COLORS[h.l.color],port:h.me})),{t:device(r,goal).name,s:capText(net.port),c:COLORS.yellow,port:[goal,net.port]},{t:net.name||'Internet provider',s:'Internet line'}]}
}

/* ---------- Changes. Each one edits the copy it gets. ---------- */
export function freeUnit(r,h,skip){const used=new Set(r.devices.filter(d=>d.id!==skip).flatMap(d=>[...Array(d.h)].map((_,i)=>d.u+i)));
  for(let u=r.u-h;u>=0;u--)if([...Array(h)].every((_,i)=>!used.has(u+i)))return u;return-1}
export const fits=(r,u,h,skip)=>u>=0&&u+h<=r.u&&r.devices.every(d=>d.id===skip||u+h<=d.u||d.u+d.h<=u);
export function dropPorts(r,d,gone){const hit=e=>e[0]===d&&gone.has(e[1]);r.links=r.links.filter(l=>!hit(l.a)&&!hit(l.b));r.ends=r.ends.filter(e=>!hit([e.dev,e.port]))}
/* New port names. When the number of named ports is the same, a new name keeps its cable. */
export function portChange(dev,ports){const a=splitPorts(dev.ports).named,b=splitPorts(ports).named,ren=new Map;
  if(a.length===b.length)a.forEach((p,i)=>{if(p!==b[i]&&!b.includes(p)&&!a.includes(b[i]))ren.set(p,b[i])});
  return{ren,gone:new Set(dev.ports.filter(p=>!ports.includes(p)&&!ren.has(p)))}}
export const cablesOn=(r,d,ports)=>[...ports].filter(p=>linkAt(r,d,p)||endAt(r,d,p)).length;
export function setPorts(r,id,ports){const dev=device(r,id),{ren,gone}=portChange(dev,ports);dropPorts(r,id,gone);
  const f=e=>e[0]===id&&ren.has(e[1])?[id,ren.get(e[1])]:e;r.links.forEach(l=>{l.a=f(l.a);l.b=f(l.b)});r.ends.forEach(e=>{[e.dev,e.port]=f([e.dev,e.port])});dev.ports=ports;
  if(dev.front)dev.front.at=Object.fromEntries(Object.entries(dev.front.at).map(([p,xy])=>[ren.get(p)||p,xy]).filter(([p])=>ports.includes(p)))}
/* Ports in a block on a picture: the first and the last one are marked, the others lie between them.
   Two rows: the numbers go down, then right (1 above 2, 3 above 4). */
export function between(ports,a,b,rows){const m=ports.length-1,n=rows===2?m>>1:m,out={};
  ports.forEach((p,i)=>{const c=rows===2?i>>1:i,low=rows===2&&i%2;out[p]=[a[0]+(b[0]-a[0])*(n?c/n:i?1:0),rows===2?(low?b[1]:a[1]):a[1]+(b[1]-a[1])*(n?c/n:0)]});return out}
export function removeDevice(r,id){dropPorts(r,id,new Set(device(r,id).ports));r.devices=r.devices.filter(d=>d.id!==id)}
export function unplug(r,d,p){r.links=r.links.filter(l=>!is(l.a,d,p)&&!is(l.b,d,p))}
export function connect(r,a,b,color,label=''){
  unplug(r,...a);unplug(r,...b);
  for(const e of[a,b])if(!isPanel(r,e[0]))r.ends=r.ends.filter(x=>!is([x.dev,x.port],...e));
  r.links.push({a,b,color,label})}
export function setEnd(r,d,p,v){r.ends=r.ends.filter(e=>!(e.dev===d&&e.port===p));
  if(v&&(v.net||v.room||v.jack||v.name||v.ip||v.mac||v.notes)){if(!isPanel(r,d))unplug(r,d,p);r.ends.push({dev:d,port:p,net:!!v.net,room:v.room||'',jack:v.jack||'',name:v.name||'',ip:v.ip||'',mac:v.mac||'',notes:v.notes||''})}}

/* ---------- Found devices ---------- */
/* Where a found device is recorded already: [rack, device id, port or null]. */
export function known(racks,h){const eq=x=>h.ip&&x.ip===h.ip||h.mac&&x.mac===h.mac;
  for(const r of racks){const e=r.ends.find(eq);if(e)return[r,e.dev,e.port];const d=r.devices.find(eq);if(d)return[r,d.id,null]}return null}
/* The switch port from SNMP, as a port in a rack. A port with many devices behind it leads to
   another switch, so it proves nothing about where this one is plugged in. */
export function suggest(racks,switches,h){
  for(const a of h.at||[]){if(a.behind>1)continue;const s=switches.find(s=>s.id===a.switch),slot=+(a.port.match(/(\d+)[:/](?:\d+[:/])?\d+$/)?.[1]||1);if(!s||slot!==(s.slot||1))continue;const r=racks.find(r=>r.id===s.rack),d=r&&device(r,s.dev);if(!d)continue;
    const n=a.port.match(/^(?:port|internal|lan|e|eth|ethernet|g|gi|ge|gigabitethernet|fa|fastethernet|slot)?[ -]?(?:\d+[:/])*(\d+)$/i)?.[1],p=d.ports.find(p=>p.toLowerCase()===a.port.toLowerCase())||(n&&d.ports.find(p=>p===String(+n)));if(!p)continue;
    const l=linkAt(r,d.id,p);if(!l)return[r,d.id,p];const o=otherSide(l,d.id,p);if(isPanel(r,o[0]))return[r,...o]}
  return null}
/* Ports that can take a found device: free, or on a panel with no device named yet. */
export const openPorts=r=>r.devices.flatMap(d=>d.ports.filter(p=>{const e=endAt(r,d.id,p);return!(e&&(e.name||e.net))&&(d.kind==='panel'||!linkAt(r,d.id,p))}).map(p=>[d.id,p]));

export function search(r,q){q=q.trim().toLowerCase();if(!q)return[];const out=[];
  for(const d of r.devices)if([d.name,d.model,d.ip,d.notes].some(s=>s&&s.toLowerCase().includes(q)))out.push({d:d.id,p:null,t:d.name,s:KINDS[d.kind].label});
  for(const e of r.ends)if([e.name,e.room,e.ip,e.mac,e.notes,e.jack&&'jack '+e.jack].some(s=>s&&s.toLowerCase().includes(q)))out.push({d:e.dev,p:e.port,t:e.name||'Unknown device',s:[e.room,device(r,e.dev).name+' '+portText(e.port)].filter(Boolean).join(', ')});
  for(const l of r.links)if(l.label&&l.label.toLowerCase().includes(q))out.push({d:l.a[0],p:l.a[1],t:'Cable '+l.label,s:device(r,l.a[0]).name+' '+portText(l.a[1])});
  return out}

/* ---------- CSV ---------- */
export const CSV=['device','port','to_device','to_port','color','label','room','wall_jack','far_device','ip','mac','internet','notes'];
// A spreadsheet runs a cell that starts with one of these. An apostrophe in front makes it text.
const cell=v=>{v=String(v??'');if(/^['=+\-@\t\r]/.test(v))v="'"+v;return/[",\n\r]/.test(v)?'"'+v.replace(/"/g,'""')+'"':v};
const uncell=v=>/^'['=+\-@\t\r]/.test(v)?v.slice(1):v;
export function toCSV(r){const rows=[CSV];
  for(const l of r.links)rows.push([device(r,l.a[0]).name,l.a[1],device(r,l.b[0]).name,l.b[1],l.color,l.label]);
  for(const e of r.ends)rows.push([device(r,e.dev).name,e.port,'','','','',e.room,e.jack,e.name,e.ip,e.mac,e.net?'yes':'',e.notes]);
  return rows.map(x=>CSV.map((_,i)=>cell(x[i])).join(',')).join('\r\n')+'\r\n'}
export function parseCSV(s){s=s.replace(/^\ufeff/,'');const rows=[[]];let v='',q=false,sep=/^[^\n]*;/.test(s)&&!/^[^\n]*,/.test(s)?';':',';
  for(let i=0;i<s.length;i++){const c=s[i];
    if(q){if(c==='"'){if(s[i+1]==='"'){v+='"';i++}else q=false}else v+=c}
    else if(c==='"'&&!v)q=true;else if(c===sep){rows.at(-1).push(v);v=''}
    else if(c==='\n'){rows.at(-1).push(v.replace(/\r$/,''));v='';rows.push([])}else v+=c}
  rows.at(-1).push(v);return rows.filter(x=>x.some(c=>c.trim()))}
/* Adds the rows to the rack. Returns {rack, added, errors}; the rack changes only when no row is wrong. */
export function fromCSV(rack,text){
  const r=clone(rack),rows=parseCSV(text),head=(rows.shift()||[]).map(h=>h.trim().toLowerCase().replace(/[ -]+/g,'_')),errors=[];let added=0;
  if(!head.includes('device')||!head.includes('port'))return{rack,added:0,errors:['The first line must have the columns "device" and "port".']};
  const find=(name,port,line)=>{const m=r.devices.filter(d=>d.name.toLowerCase()===name.toLowerCase());
    if(m.length!==1){errors.push(`Line ${line}: ${m.length?'more than one device has':'no device has'} the name "${name}".`);return null}
    const p=m[0].ports.find(p=>p.toLowerCase()===port.toLowerCase().replace(/^port /,''));if(!p){errors.push(`Line ${line}: "${name}" has no port "${port}".`);return null}return[m[0].id,p]};
  const used=new Set;
  rows.forEach((row,i)=>{const line=i+2,g=k=>uncell((row[head.indexOf(k)]??'').trim()),a=find(g('device'),g('port'),line);if(!a)return;
    const once=(e,side)=>{const k=JSON.stringify([e,side]);if(used.has(k)){errors.push(`Line ${line}: this port is in the file more than one time.`);return false}used.add(k);return true};
    const far={room:g('room'),jack:g('wall_jack'),name:g('far_device'),ip:g('ip'),mac:g('mac').toLowerCase().replace(/-/g,':'),notes:g('notes'),net:/^(yes|y|true|1)$/i.test(g('internet'))},hasFar=Object.values(far).some(Boolean);
    let b=null;if(g('to_device')){b=find(g('to_device'),g('to_port'),line);if(!b)return;
      if(a[0]===b[0]&&a[1]===b[1])return void errors.push(`Line ${line}: a cable cannot connect a port to itself.`);
      const c=g('color').toLowerCase()||'blue';if(!COLORS[c])return void errors.push(`Line ${line}: unknown color "${c}".`);
      if(!once(a,'cable')||!once(b,'cable'))return;connect(r,a,b,c,g('label'));added++}
    if(hasFar){const t=b&&!isPanel(r,a[0])&&isPanel(r,b[0])?b:a;
      if(b&&!isPanel(r,t[0]))return void errors.push(`Line ${line}: only a patch panel port can have a cable and a far end.`);
      if(!once(t,'far'))return;setEnd(r,...t,far);added++}
    if(!b&&!hasFar)errors.push(`Line ${line}: there is no cable and no far end.`)});
  return errors.length?{rack,added:0,errors}:{rack:r,added,errors}}

/* ---------- Starting points ---------- */
const dev=(id,name,kind,u,ports,ip='')=>({id,name,kind,u,h:KINDS[kind].h,ports:ports||portsFor(KINDS[kind].count,KINDS[kind].named),ip,mac:'',notes:'',photos:[],model:'',front:null});
const end=(d,p,room,jack,name,ip='',net=false)=>({dev:d,port:String(p),room,jack,name,ip,mac:'',notes:'',net});
export const TEMPLATES={
  router:()=>({name:'Home network',u:4,frame:'shelf',public:false,devices:[dev('router','Router','router',2),dev('modem','Modem','modem',0)],
    links:[{a:['router','WAN'],b:['modem','LAN'],color:'yellow',label:''}],ends:[end('modem','Line','','','Internet provider','',true)]}),
  empty:()=>({name:'New rack',u:12,frame:'rack',public:false,devices:[],links:[],ends:[]}),
  sample:()=>({name:'Sample rack',u:12,frame:'rack',public:false,
    devices:[dev('pp','Patch panel','panel',11),dev('sw','Main switch','switch',10,null,'192.168.1.2'),dev('fw','Firewall','firewall',8,null,'192.168.1.1'),dev('md','Fiber modem','modem',7),dev('um','Umbrel','box',6,null,'192.168.1.10'),dev('nas','NAS','server',4,null,'192.168.1.11'),dev('dvr','Camera DVR','box',3,null,'192.168.1.12'),dev('ups','Battery backup','ups',0)],
    links:[['pp',1,'sw',1,'blue'],['pp',2,'sw',3,'blue'],['pp',3,'sw',5,'blue'],['pp',4,'sw',4,'blue'],['pp',5,'sw',7,'yellow'],['pp',6,'sw',8,'yellow'],['pp',7,'sw',9,'green'],['pp',8,'sw',10,'green'],['pp',9,'sw',11,'green'],['pp',10,'sw',12,'blue'],['pp',11,'sw',14,'white'],['pp',12,'sw',13,'blue'],['um','LAN','sw',17,'purple'],['nas','LAN 1','sw',18,'purple'],['nas','LAN 2','sw',20,'purple'],['dvr','LAN','sw',22,'green'],['ups','LAN','sw',24,'grey'],['sw','Uplink 1','fw','LAN 1','white'],['fw','WAN 1','md','LAN','red']].map(([a,b,c,d,color])=>({a:[a,String(b)],b:[c,String(d)],color,label:''})),
    ends:[['Office','A1','Work laptop dock',21],['Office','A2','Printer',22],['Living room','B1','Living room TV',31],['Living room','B2','Streaming box',32],['Hallway','C1','Access point, main floor',5],['Upstairs','C2','Access point, upstairs',6],['Front door','D1','Front door camera',41],['Driveway','D2','Driveway camera',42],['Back yard','D3','Back yard camera',43],['Bedroom','E1','Bedroom TV',33],['Garage','F1','',0],['Basement','G1','Game console',35]].map(([room,j,n,i],k)=>end('pp',k+1,room,j,n,i?'192.168.1.'+i:'')).concat(end('md','Line','','','Internet provider','',true))})
};

/* A model from the list, however the user writes it: "fortigate-100f", "FG-100F", "x440-g2-48p-10ge4". */
export function findModel(list,q){const k=s=>s.toLowerCase().replace(/^extreme( networks)?/,'').replace(/^fg-?(?=\d)/,'fortigate').replace(/^fs-?(?=\d)/,'fortiswitch').replace(/[^a-z0-9+]/g,''),w=k(q);return w?list.find(m=>k(m[0])===w)||null:null}

/* The projective map from the unit square to four corners (top left, then clockwise):
   x=(m0*u+m1*v+m2)/(m6*u+m7*v+1), y=(m3*u+m4*v+m5)/(...). null when the corners are not convex. */
export function projection([a,b,c,d]){
  const turn=(p,q,r)=>(q[0]-p[0])*(r[1]-q[1])-(q[1]-p[1])*(r[0]-q[0]);if([turn(a,b,c),turn(b,c,d),turn(c,d,a),turn(d,a,b)].some(t=>!(t>0)))return null;
  const sx=a[0]-b[0]+c[0]-d[0],sy=a[1]-b[1]+c[1]-d[1],x1=b[0]-c[0],x2=d[0]-c[0],y1=b[1]-c[1],y2=d[1]-c[1],k=x1*y2-x2*y1,g=(sx*y2-x2*sy)/k,h=(x1*sy-sx*y1)/k;
  return[b[0]-a[0]+g*b[0],d[0]-a[0]+h*d[0],a[0],b[1]-a[1]+g*b[1],d[1]-a[1]+h*d[1],a[1],g,h]}
