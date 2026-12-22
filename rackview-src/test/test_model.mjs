// RackView - rack logic:   node --test test/test_model.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as M from '../web/model.js';
import {layout,U} from '../web/scene.js';
import {MODELS} from '../web/models.js';
const names=t=>t.steps.map(s=>s.t);
const S=()=>M.TEMPLATES.sample();

test('trace is the same from both ends of a patch cable',()=>{const r=S();
  assert.deepEqual(names(M.trace(r,'sw','12')),['Main switch','Patch panel','Wall jack E1','Bedroom TV']);
  assert.deepEqual(names(M.trace(r,'pp','10')),['Main switch','Patch panel','Wall jack E1','Bedroom TV']);
  assert.equal(M.goesTo(r,'sw','12'),'Main switch, port 12 goes to Bedroom TV');
  assert.equal(M.goesTo(r,'sw','2'),'Main switch, port 2: free');
  assert.equal(M.goesTo(r,'nas','LAN 1'),'NAS, LAN 1 goes to Main switch');assert.equal(M.goesTo(r,'sw','18'),'Main switch, port 18 goes to NAS')});
test('internet path',()=>{const r=S();
  assert.deepEqual(names(M.internetPath(r)),['Main switch','Firewall','Fiber modem','Internet provider']);
  assert.deepEqual(names(M.internetPath(r,'nas')),['NAS','Main switch','Firewall','Fiber modem','Internet provider']);
  M.unplug(r,'fw','WAN 1');assert.equal(M.internetPath(r),null);
  assert.deepEqual(names(M.internetPath(M.TEMPLATES.router())),['Router','Modem','Internet provider']);
  // A panel does not join its ports to each other.
  const p=S();M.unplug(p,'sw','Uplink 1');M.connect(p,['pp','20'],['fw','LAN 2'],'blue');assert.equal(M.internetPath(p),null)});
test('a new cable replaces what was there',()=>{const r=S();
  M.connect(r,['sw','12'],['dvr','LAN'],'red');
  assert.equal(M.linkAt(r,'pp','10'),undefined);assert.equal(M.linkAt(r,'sw','22'),undefined);assert.equal(r.links.filter(l=>l.a[0]==='dvr'||l.b[0]==='dvr').length,1);
  M.setEnd(r,'sw','2',{name:'Desk PC'});M.connect(r,['sw','2'],['pp','20'],'blue');assert.equal(M.endAt(r,'sw','2'),undefined)});
test('port changes keep cables where they can',()=>{const r=S();
  M.setPorts(r,'fw',['WAN','WAN 2','LAN 1','LAN 2','LAN 3','LAN 4','LAN 5']);assert.ok(M.linkAt(r,'fw','WAN'));
  assert.equal(M.cablesOn(r,'sw',M.portChange(M.device(r,'sw'),M.portsFor(16,['Uplink 1','Uplink 2'])).gone),5);
  M.setPorts(r,'sw',M.portsFor(16,['Uplink 1','Uplink 2']));assert.equal(M.linkAt(r,'sw','17'),undefined);assert.ok(M.linkAt(r,'sw','Uplink 1'));
  // Swapped names are not a rename of one into the other.
  const q=S();M.setPorts(q,'nas',['LAN 2','LAN 1']);assert.equal(M.linkAt(q,'nas','LAN 1').b[1],'18')});
test('positions',()=>{const r=S();assert.equal(M.freeUnit(r,1),9);assert.equal(M.freeUnit(r,2),-1);assert.ok(M.fits(r,4,2,'nas'));assert.ok(!M.fits(r,3,2,'nas'));assert.ok(!M.fits(r,11,2,'pp'))});
test('CSV: out and in gives the same rack',()=>{const r=S();r.links[0].label='=1+1, "x"';M.device(r,'um').name="'-Umbrel";r.ends[0].notes='two\nlines';
  const csv=M.toCSV(r);assert.ok(csv.includes(`"'=1+1, ""x"""`));for(const row of M.parseCSV(csv))for(const c of row)assert.ok(!/^[=+\-@]/.test(c),c);
  const e=M.clone(r);e.links=[];e.ends=[];const x=M.fromCSV(e,'\ufeff'+csv);assert.deepEqual(x.errors,[]);
  const key=o=>[...o].map(v=>JSON.stringify(Object.entries(v).sort())).sort();assert.deepEqual(key(x.rack.links),key(r.links));assert.deepEqual(key(x.rack.ends),key(r.ends))});
test('CSV: errors change nothing',()=>{const r=S(),h='device,port,to_device,to_port,color\n';
  for(const[row,w]of[['Nope,1,NAS,LAN 1,red','no device'],['Main switch,99,NAS,LAN 1,red','no port'],['Main switch,2,NAS,LAN 1,pink','unknown color'],['Main switch,2,,,','no cable'],['Main switch,2,Main switch,2,','itself'],['Main switch,2,NAS,LAN 1,\nMain switch,2,NAS,LAN 2,','more than one']]){const x=M.fromCSV(r,h+row);assert.ok(x.errors[0]?.includes(w),row+' '+x.errors);assert.equal(x.rack,r)}
  assert.ok(M.fromCSV(r,'a,b\n1,2').errors.length);assert.equal(M.fromCSV(r,'Device;Port;To Device;To Port\r\nmain switch;Port 2;nas;lan 1\r\n').added,1)});
test('found devices',()=>{const r={...S(),id:'r1'},sw=[{id:'s',rack:'r1',dev:'sw'}],h=(port,behind=1)=>({ip:'192.168.1.99',mac:'',at:[{switch:'s',port,behind}]});
  assert.deepEqual(M.suggest([r],sw,h('GigabitEthernet1/0/14')).slice(1),['pp','11']); // follows the patch cable to the panel
  assert.deepEqual(M.suggest([r],sw,h('port2')).slice(1),['sw','2']);
  assert.equal(M.suggest([r],sw,h('port17')),null);      // the Umbrel is there already
  assert.equal(M.suggest([r],sw,h('port2',5)),null);     // five devices: another switch
  assert.equal(M.suggest([r],sw,h('port99')),null);
  assert.deepEqual(M.known([r],{ip:'192.168.1.33',mac:''}).slice(1),['pp','10']);assert.equal(M.known([r],{ip:'',mac:''}),null);
  assert.ok(M.openPorts(r).some(([d,p])=>d==='pp'&&p==='11')&&!M.openPorts(r).some(([d,p])=>d==='pp'&&p==='10'))});
test('every port has its own place on the front',()=>{
  const sets=[...Object.values(M.KINDS).map(k=>[k.count,k.named]),[48,['Uplink 1','Uplink 2','Uplink 3','Uplink 4']],[24,Array.from({length:16},(_,i)=>'P'+i+'x')],[48,Array.from({length:16},(_,i)=>'P'+i+'x')],[5,['WAN']]];
  for(const kind of Object.keys(M.KINDS))for(const[n,named]of sets){const K=M.KINDS[kind],d={kind,h:K.h,ports:M.portsFor(n,named)},pos=[...layout(d).values()];
    assert.equal(pos.length,d.ports.length);
    for(const p of pos){assert.ok(Number.isFinite(p.x)&&p.size>0,kind);assert.ok(Math.abs(p.x)<K.w/2,`${kind} ${n}+${named.length} x ${p.x}`);assert.ok(p.y>.03&&p.y<K.h*U)}
    for(let i=0;i<pos.length;i++)for(let j=0;j<i;j++)assert.ok(Math.hypot(pos[i].x-pos[j].x,pos[i].y-pos[j].y)>.025,`${kind} ${n}+${named.length} overlap ${i} ${j}`)}});

test('stack members and special ports',()=>{const r={...S(),id:'r1'},h=port=>({ip:'192.168.1.99',mac:'',at:[{switch:'s',port,behind:1}]}),at=(slot,p)=>M.suggest([r],[{id:'s',rack:'r1',dev:'sw',slot}],h(p))?.slice(1);
  assert.deepEqual(at(1,'1:2'),['sw','2']);assert.deepEqual(at(1,'2'),['sw','2']);assert.equal(at(1,'2:2'),undefined);assert.deepEqual(at(2,'2:2'),['sw','2']);
  assert.equal(at(1,'2/0/2'),undefined);for(const p of['x2','ha2','mgmt2','wan2','Vlan2','sfp2'])assert.equal(at(1,p),undefined,p)});
test('model list',()=>{assert.ok(MODELS.length>200);assert.equal(M.findModel(MODELS,'fg-100f')[0],'FortiGate 100F');assert.equal(M.findModel(MODELS,'x440-g2-48P-10GE4')[1],'switch');assert.equal(M.findModel(MODELS,'nope'),null);assert.equal(M.findModel(MODELS,''),null);
  for(const[n,kind,h,c,named]of MODELS){const ports=M.portsFor(c,named);assert.ok(M.KINDS[kind]&&h>=1&&h<=12&&c<=M.LIMIT.numbered&&named.length<=M.LIMIT.named,n);assert.equal(new Set(ports).size,ports.length,n);assert.ok(ports.every(p=>p&&p.length<=16&&!p.includes(',')),n);assert.ok(named.every(p=>/\D/.test(p)),n);assert.ok(named.join(', ').length<=420,n);
    const pos=[...layout({kind,h,ports}).values()],K=M.KINDS[kind];for(const p of pos)assert.ok(Math.abs(p.x)<K.w/2&&p.size>0,n)}});
test('picture: ports between two marks',()=>{const b=M.between(['1','2','3','4','5','6'],[0,.2],[1,.8],2);assert.deepEqual(b,{1:[0,.2],2:[0,.8],3:[.5,.2],4:[.5,.8],5:[1,.2],6:[1,.8]});
  assert.deepEqual(M.between(['1','2'],[.1,.2],[.1,.8],2),{1:[.1,.2],2:[.1,.8]});assert.deepEqual(M.between(['a','b','c'],[0,0],[1,.5],1),{a:[0,0],b:[.5,.25],c:[1,.5]});
  const r=S(),fw=M.device(r,'fw');fw.front={photo:'x',at:{'WAN 1':[.25,.5],'LAN 5':[.9,.5]}};const p=layout(fw).get('WAN 1');assert.ok(Math.abs(p.x+4.826/4)<1e-9&&Math.abs(p.y-U/2)<1e-9);
  M.setPorts(r,'fw',['WAN','WAN 2','LAN 1','LAN 2','LAN 3','LAN 4','X']);assert.deepEqual(Object.keys(fw.front.at),['WAN','X']);M.setPorts(r,'fw',['WAN']);assert.deepEqual(Object.keys(fw.front.at),['WAN'])});
test('picture: corners',()=>{const c=[[10,20],[210,40],[190,90],[30,100]],m=M.projection(c),at=(u,v)=>{const q=m[6]*u+m[7]*v+1;return[(m[0]*u+m[1]*v+m[2])/q,(m[3]*u+m[4]*v+m[5])/q]};
  [[0,0],[1,0],[1,1],[0,1]].forEach(([u,v],i)=>at(u,v).forEach((n,k)=>assert.ok(Math.abs(n-c[i][k])<1e-6)));
  assert.equal(M.projection([[0,0],[1,1],[1,0],[0,1]]),null);assert.equal(M.projection([[1,0],[0,0],[0,1],[1,1]]),null);assert.equal(M.projection([[0,0],[0,0],[0,0],[0,0]]),null)});
