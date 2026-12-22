// RackView - the 3D rack. Unit: 1 = 100 mm. The front of the rack is at z = 0.
import * as T from './vendor/three.js';
import {KINDS,COLORS,splitPorts,linkAt,endAt,otherSide} from './model.js';

export const U=.4445;
const FULL=4.826,NAME=1.12;
/* Port centres, from the lower middle of the front. Numbered ports first, named ports after them. */
export function layout(d){
  const K=KINDS[d.kind],H=d.h*U,{count,named}=splitPorts(d.ports),out=new Map,wide=K.w>4;
  const left=-K.w/2+(wide?NAME:.12),right=K.w/2-(wide?.27:.12),area=right-left;
  const nr=count>24||count>8&&d.kind!=='panel'?2:1,cols=Math.ceil(count/nr),mr=named.length>7?2:1,mc=Math.ceil(named.length/mr);
  // Everything shrinks together when the ports need more room than the front has.
  const g6=cols>=12?.05:0,gap=mc&&cols?.15:0,need=cols*.155+Math.floor((cols-1)/6)*g6+gap+mc*.26,k=Math.min(1,area/need);
  const mp=.26*k,np=.155*k,groups=g6*k,total=need*k;
  const x0=wide?right-total:-total/2,base=wide?H/2:.17,two=(rows,row)=>rows===2?base+(row?-.092:.092):base-(wide?.02:0);
  d.ports.filter(p=>/^\d+$/.test(p)).forEach((p,i)=>{const c=nr===2?i>>1:i,row=nr===2?i%2:0;out.set(p,{x:x0+np*(c+.5)+Math.floor(c/6)*groups,y:two(nr,row),row,rows:nr,size:Math.min(1,np/.14)})});
  named.forEach((p,i)=>{const c=mr===2?i>>1:i,row=mr===2?i%2:0;out.set(p,{x:right-(wide?0:(area-total)/2)-mp*(mc-c-.5),y:two(mr,row),row,rows:mr,size:Math.min(1,mp/.15),named:true,room:mp})});
  // On a picture the ports are where the user marked them.
  const at=Object.entries(d.front?.at||{}).filter(([p])=>out.has(p)).map(([p,[x,y]])=>[p,(x-.5)*K.w,(1-y)*H]);
  let close=.14;at.forEach(([,x,y],i)=>{for(let j=0;j<i;j++)close=Math.min(close,Math.max(.03,Math.hypot(x-at[j][1],y-at[j][2])))});
  for(const[p,x,y]of at)out.set(p,{x,y,row:0,rows:1,size:close/.14});
  return out}

export function createScene(stage,on){
  const calm=matchMedia('(prefers-reduced-motion:reduce)').matches;
  const R=new T.WebGLRenderer({antialias:true}); // throws when the browser has no WebGL
  R.setPixelRatio(Math.min(devicePixelRatio,2));R.shadowMap.enabled=true;R.shadowMap.type=T.PCFShadowMap;
  const cv=R.domElement;stage.prepend(cv);cv.setAttribute('role','img');cv.setAttribute('aria-label','3D rack. Drag to turn it. The panel lists the same devices and ports.');
  const scene=new T.Scene(),cam=new T.PerspectiveCamera(32,1,.1,300),ctl=new T.OrbitControls(cam,cv);
  Object.assign(ctl,{enableDamping:!calm,minAzimuthAngle:-1.25,maxAzimuthAngle:1.25,minPolarAngle:.75,maxPolarAngle:1.75,minDistance:1.6});
  const hemi=new T.HemisphereLight('#fff6e6','#7a5c3c',2.1),sun=new T.DirectionalLight('#fffaf0',2.6);
  sun.castShadow=true;sun.shadow.mapSize.set(2048,2048);sun.shadow.bias=-.0006;sun.shadow.radius=4;scene.add(hemi,sun,sun.target);
  let seed=7;const rnd=()=>(seed=seed*16807%2147483647)/2147483647;
  const tex=(w,h,f)=>{const c=document.createElement('canvas');c.width=w;c.height=h;f(c.getContext('2d'),w,h);const t=new T.CanvasTexture(c);t.colorSpace=T.SRGBColorSpace;t.anisotropy=R.capabilities.getMaxAnisotropy();return t};
  const ply=tex(1024,1024,(g,w,h)=>{g.fillStyle='#d0a46e';g.fillRect(0,0,w,h);
    for(let i=0;i<330;i++){const x=rnd()*w,a=6+rnd()*22,o=rnd()*6;g.strokeStyle=`rgba(${rnd()<.5?'110,66,26':'240,206,150'},${.05+rnd()*.13})`;g.lineWidth=1+rnd()*4;g.beginPath();for(let y=-10;y<=h+10;y+=32)g.lineTo(x+Math.sin(y/h*Math.PI*2+o)*a,y);g.stroke()}
    for(const[x,y]of[[230,300],[720,690],[560,120]])for(let k=9;k--;){g.strokeStyle=`rgba(105,60,22,${.3-k*.028})`;g.lineWidth=2.5;g.beginPath();g.ellipse(x,y,5+k*4,14+k*13,0,0,7);g.stroke()}});
  ply.wrapS=ply.wrapT=T.RepeatWrapping;ply.repeat.set(6,4);
  const wallM=new T.MeshStandardMaterial({map:ply,roughness:.9}),floorM=new T.MeshStandardMaterial({color:'#8d8a85',roughness:.95});
  const wall=new T.Mesh(new T.PlaneGeometry(90,60),wallM),floor=new T.Mesh(new T.PlaneGeometry(90,60),floorM);
  floor.rotation.x=-Math.PI/2;wall.receiveShadow=floor.receiveShadow=true;scene.add(wall,floor);
  const yellow=new T.MeshBasicMaterial({color:'#ffd21f'}),ring=new T.Group(),beads=new T.Group(),beadG=new T.SphereGeometry(.048,12,8);
  for(const[x,y,w,h]of[[0,.075,.17,.02],[0,-.075,.17,.02],[.075,0,.02,.17],[-.075,0,.02,.17]]){const m=new T.Mesh(new T.BoxGeometry(w,h,.03),yellow);m.position.set(x,y,0);ring.add(m)}
  ring.visible=false;scene.add(ring,beads);
  let rack={u:12,devices:[],links:[],ends:[]},G=new T.Group(),cables=[],xmats=[],edges=[],ports=[],faces=new Map,view={dev:null,port:null,xray:false,links:[],ends:[]};
  const std=o=>new T.MeshStandardMaterial(o),key=(d,p)=>d+'\n'+p,at=(d,p)=>ports.by.get(key(d,p));

  function face(d){const K=KINDS[d.kind],H=d.h*U,s=560,wide=K.w>4;
    if(d.front){const t=tex(Math.round(K.w*s),Math.round(H*s),(g,w,h)=>{g.fillStyle=K.color;g.fillRect(0,0,w,h)}),img=new Image;
      img.onload=()=>{const c=t.image;c.getContext('2d').drawImage(img,0,0,c.width,c.height);t.needsUpdate=true;dirty=true};img.src='/photos/'+d.front.photo;return t}
    return tex(Math.round(K.w*s),Math.round(H*s),(g,w,h)=>{
      const X=x=>(x+K.w/2)*s,Y=y=>h-y*s;g.fillStyle=K.color;g.fillRect(0,0,w,h);
      const sh=g.createLinearGradient(0,0,0,h);sh.addColorStop(0,'rgba(255,255,255,.16)');sh.addColorStop(.12,'rgba(255,255,255,0)');sh.addColorStop(1,'rgba(0,0,0,.2)');g.fillStyle=sh;g.fillRect(0,0,w,h);
      if(wide)for(const x of[-2.31,2.31])for(let u=0;u<d.h;u++)for(const y of[.1,.345]){g.fillStyle='#0008';g.beginPath();g.ellipse(X(x),Y(u*U+y),24,14,0,0,7);g.fill();g.fillStyle='#a9abad';g.beginPath();g.arc(X(x),Y(u*U+y),11,0,7);g.fill()}
      const pos=layout(d),first=Math.min(K.w/2-.3,...[...pos.values()].map(p=>p.x-.12));
      if(K.bays&&first>1)for(let r=0;r<d.h;r++)for(let c=0;c<4;c++){const x=X(-.85+c*.53),y=Y(H-.06-r*U);g.fillStyle='#111214';g.fillRect(x,y,.49*s,.33*s);g.strokeStyle='#4b4e54';g.lineWidth=4;g.strokeRect(x,y,.49*s,.33*s);g.fillStyle='#4b4e54';g.fillRect(x+16,y+.33*s-34,.49*s-32,14);g.fillStyle='#45d07a';g.fillRect(x+18,y+18,12,12)}
      if(K.lcd&&first>1.6){g.fillStyle='#0b2b3a';g.fillRect(X(-.35),Y(H/2+.18),.8*s,.36*s);g.fillStyle='#9fe3ff';for(let i=0;i<4;i++)g.fillRect(X(-.27+i*.17),Y(H/2+.1),.13*s,.2*s);for(let i=0;i<12;i++){g.fillStyle='#000';g.fillRect(X(.7+i*.055),Y(H/2+.24),14,.48*s)}}
      const px=74,room=(wide?Math.min(first+K.w/2-.26,K.bays?1.25:1.7):K.w-.24)*s-40;g.font=`800 ${px}px Overpass,Arial`;
      let name=d.name,tw=g.measureText(name).width,f=Math.min(1,room/tw);
      if(f<.6){f=.6;while(name.length>3&&g.measureText(name+'…').width*f>room)name=name.slice(0,-1);name=name.trimEnd()+'…';tw=g.measureText(name).width}
      const ny=wide?H/2:H-.09,nh=wide?.2:.14,k=wide?1:.72;g.fillStyle='#fff';g.fillRect(X(-K.w/2+(wide?.22:.1)),Y(ny+nh/2),tw*f*k+40*k,nh*s);g.fillStyle='#1c1712';g.font=`800 ${px*f*k}px Overpass,Arial`;g.textBaseline='middle';g.fillText(name,X(-K.w/2+(wide?.22:.1))+20*k,Y(ny)+4);
      g.textAlign='center';
      for(const[p,q]of pos){const x=X(q.x),y=Y(q.y),z=q.size,a=.062*s*z;
        g.fillStyle=/^#[12]/.test(K.color)?'#3a3a3e':'#55585d';g.fillRect(x-a-4,y-a+2,a*2+8,a*2-4);g.fillStyle='#08080a';g.fillRect(x-a+3,y-a+9,a*2-6,a*2-18);
        g.fillStyle='#c79a3a';for(let i=0;i<8;i++)g.fillRect(x+(i*6.4-24)*z,q.row?y+a-22*z:y-a+10,3*z,13*z);
        if(K.led&&(linkAt(rack,d.id,p)||endAt(rack,d.id,p))){g.fillStyle='#3fe07a';g.fillRect(x+a-15,q.row?y-a+4:y+a-15,11,9)}
        g.fillStyle=K.ink;let t=p.replace(/^Uplink/i,'Up'),fs=q.rows===2?30*z:(q.named?30:36)*z;g.font=`600 ${fs}px Overpass,Arial`;
        if(q.named){const m=g.measureText(t).width,max=q.room*s-8;if(m>max)g.font=`600 ${Math.max(15,fs*max/m)}px Overpass,Arial`}
        g.fillText(t,x,q.rows===2?(q.row?y+a+15:y-a-11):wide?y-a-22:y+a+14)}})}
  function solid(geo,mat,x,y,z,line){const m=new T.Mesh(geo,mat);m.position.set(x,y,z);m.castShadow=m.receiveShadow=true;G.add(m);for(const k of[mat].flat())if(!xmats.includes(k))xmats.push(k);
    if(line){const e=new T.LineSegments(new T.EdgesGeometry(geo),new T.LineBasicMaterial({color:line}));e.position.copy(m.position);e.visible=false;G.add(e);edges.push(e)}return m}
  function tube(pts,color,data,rad=.03){const c=new T.CatmullRomCurve3(pts.map(p=>new T.Vector3(...p)),false,'centripetal'),m=new T.Mesh(new T.TubeGeometry(c,pts.length*9,rad,8),std({color,roughness:.55}));m.castShadow=true;m.userData={...data,curve:c};G.add(m);cables.push(m)}

  function load(r){
    G.traverse(o=>{o.geometry?.dispose();if(o.material)for(const m of[o.material].flat()){m.map?.dispose();m.dispose()}});scene.remove(G);
    rack=r;G=new T.Group();cables=[];xmats=[];edges=[];ports=[];ports.by=new Map;faces=new Map;seed=11;
    const H=r.u*U,line='#8fb7d8',black=std({color:'#1b1b1d',roughness:.6,metalness:.3}),shelf=r.frame==='shelf',low=shelf?-9:-.5;
    floor.position.set(0,low,24.8);wall.position.set(0,low+29,shelf?-3.7:-5.2);
    if(!shelf){const post=new T.BoxGeometry(.18,H+.3,.18);for(const x of[-2.5,2.5])for(const z of[-.12,-3.9])solid(post,black,x,H/2,z,line);
      for(const y of[-.22,H+.22])solid(new T.BoxGeometry(5.18,.16,4),black,0,y,-2,line)}
    const oak=std({color:'#8a5a30',roughness:.8}),plug=new T.BoxGeometry(.105,.095,.17),boot=new T.BoxGeometry(.07,.06,.12);
    for(const d of r.devices){const K=KINDS[d.kind],y=d.u*U,h=d.h*U,side=std({color:K.color,roughness:.6,metalness:.15}),front=std({map:face(d),roughness:.55}),full=K.w>4,z=full?0:-.12;
      solid(new T.BoxGeometry(full?4.4:K.w-.02,h-.05,K.d),side,0,y+h/2,-K.d/2-.03+z,'#cfe6f7');
      const f=solid(new T.BoxGeometry(K.w,h-.03,.03),[side,side,side,side,front,side],0,y+h/2,-.015+z);f.userData.dev=d.id;faces.set(d.id,f);
      if(shelf){solid(new T.BoxGeometry(5.6,.09,3.4),oak,0,y-.05,-1.75,line);for(const x of[-2.3,2.3])solid(new T.BoxGeometry(.12,.5,.12),black,x,y-.34,-3.5)}
      else if(!full)solid(new T.BoxGeometry(4.7,.03,2.6),black,0,y+.005,-1.4,line);
      if(K.aerials)for(const x of[-1.35,-.45,.45,1.35]){const m=solid(new T.BoxGeometry(.09,1,.05),side,x,y+h+.35,-K.d-.08);m.rotation.z=x*-.12}
      for(const[p,q]of layout(d)){const o={d:d.id,p,size:q.size,v:new T.Vector3(q.x,y+q.y,z+.01)};ports.push(o);ports.by.set(key(d.id,p),o)}}
    for(const l of r.links){const a=at(...l.a),b=at(...l.b),[hi,lo]=a.v.y>=b.v.y?[a.v,b.v]:[b.v,a.v],j=rnd(),color=COLORS[l.color];
      for(const o of[a,b]){const m=std({color,roughness:.5});for(const[g,z]of[[plug,.07],[boot,.2]]){const q=new T.Mesh(g,m);q.position.copy(o.v).setZ(o.v.z+z-.01);q.scale.set(o.size,o.size,1);q.castShadow=true;q.userData={link:l};G.add(q);cables.push(q)}}
      const near=hi.y-lo.y<U*1.7,z=.36+j*.14,sx=(hi.x+lo.x>0?1:-1)*(2.36+j*.13),dx=hi.x-lo.x,h0=hi.z+.21,l0=lo.z+.21;
      tube(near&&Math.abs(dx)<2.6?[[hi.x,hi.y,h0],[hi.x,hi.y-.02,z],[(hi.x+lo.x)/2,lo.y-.06-j*.1,z+.12],[lo.x,lo.y-.02,z-.04],[lo.x,lo.y,l0]]
        :near?[[hi.x,hi.y,h0],[hi.x-dx*.1,hi.y-.08,z],[hi.x-dx*.5,lo.y-.3-j*.1,z+.12],[lo.x+dx*.1,lo.y-.08,z],[lo.x,lo.y,l0]]
        :[[hi.x,hi.y,h0],[hi.x+(sx-hi.x)*.08,hi.y-.03,z],[hi.x+(sx-hi.x)*.6,hi.y-.14,z+.1],[sx,hi.y-.42,z],[sx,(hi.y+lo.y)/2,z-.05],[sx,lo.y+.25,z],[lo.x+(sx-lo.x)*.5,lo.y-.02,z],[lo.x,lo.y,l0]],color,{link:l})}
    // Cables that leave the rack: behind a patch panel, or from the front of any other device.
    for(const e of r.ends){const v=at(e.dev,e.port).v,d=r.devices.find(d=>d.id===e.dev),j=rnd()*.4,k=rnd()*.4,c=e.net?COLORS.yellow:'#7f8f9f',back=shelf?-3.5:-3.1;
      if(d.kind==='panel')tube([[v.x,v.y,-.4],[v.x,v.y-.03,-.9],[v.x*.5+.9,v.y-.1,-1.9],[1.5+j,v.y+.2,back+k*.4],[1.5+j,H,back+k*.4],[1.5+j,H+4,back+k*.4],[1.5+j,H+22,back+k*.4]],c,{end:e},.026);
      else{const m=std({color:c,roughness:.5});for(const[g,z]of[[plug,.07],[boot,.2]]){const q=new T.Mesh(g,m);q.position.copy(v).setZ(v.z+z-.01);q.castShadow=true;q.userData={end:e};G.add(q);cables.push(q)}
        const sx=(v.x>=0?1:-1)*(2.9+j*.5),z=.4+k*.4;tube([[v.x,v.y,v.z+.21],[v.x+(sx-v.x)*.1,v.y-.05,z],[v.x+(sx-v.x)*.65,v.y-.16,z],[sx,v.y+.12,-.3],[sx,v.y+1.1,back+.2],[sx,H+3,back+k*.3],[sx,H+22,back+k*.3]],c,{end:e},.026)}}
    scene.add(G);sun.position.set(-7,H+9,13);sun.target.position.set(0,H/2,0);const m=Math.max(14,H/2+6);
    Object.assign(sun.shadow.camera,{left:-m,right:m,top:m,bottom:-m,far:70});sun.shadow.camera.updateProjectionMatrix();show({})}

  /* Colours that depend on the selection and X-ray. links and ends are the ones to light up. */
  function show(v){Object.assign(view,v);const x=view.xray,hot=new Set([...view.links,...view.ends]);
    scene.background=new T.Color(x?'#17120d':'#c99c66');wallM.color.set(x?'#241a10':'#fff');floorM.color.set(x?'#14110e':'#8d8a85');hemi.intensity=x?1.6:2.1;R.shadowMap.enabled=!x;
    for(const m of xmats){m.transparent=x;m.opacity=x?.1:1;m.depthWrite=!x;m.needsUpdate=true}
    for(const e of edges)e.visible=x;
    for(const m of cables){const y=hot.has(m.userData.link||m.userData.end),dim=hot.size&&!y,k=m.material;m.userData.on=y;
      k.transparent=!!dim;k.opacity=dim?(x?.16:.28):1;k.depthWrite=!dim;m.castShadow=!dim;k.emissive.set(y||x?k.color:'#000');k.emissiveIntensity=y?.45:x?.3:0;k.needsUpdate=true}
    const p=view.port!=null&&at(view.dev,view.port);ring.visible=!!p;if(p){ring.position.copy(p.v).setZ(p.v.z+.02);ring.scale.set(p.size,p.size,1)}
    beads.clear();for(const m of cables)if(m.userData.on&&m.userData.curve)for(let i=0;i<3;i++){const b=new T.Mesh(beadG,yellow);b.userData={c:m.userData.curve,o:i/3};m.userData.curve.getPointAt(i/3+.15,b.position);beads.add(b)}
    dirty=true}

  /* Camera */
  let fly=null,dirty=true;
  const go=(b,d,cut)=>{fly={a:cam.position.clone(),b,c:ctl.target.clone(),d,t:cut||calm?1:0,s:performance.now()};dirty=true};
  const fit=(w,h)=>{const t=Math.tan(cam.fov*Math.PI/360);return Math.max(h/2/t,w/2/t/cam.aspect)};
  function home(cut){const H=rack.u*U,small=stage.clientHeight<450,shelf=rack.frame==='shelf',d=fit(6.8,H+(small?2.7:1.8)+(shelf?.6:0))+.5,a=.36;ctl.maxDistance=d*1.6+4;
    go(new T.Vector3(Math.sin(a)*d,H/2+d*.13,Math.cos(a)*d-.9),new T.Vector3(0,H/2-(small?.75:.4)+(shelf?.3:0),-.9),cut)}
  function focus(d,p,cut){const D=rack.devices.find(x=>x.id===d);if(!D)return home(cut);const K=KINDS[D.kind],q=p!=null&&at(d,p),l=q&&linkAt(rack,d,p),mid=(D.u+D.h/2)*U;
    if(!q){const z=fit(Math.max(3.6,K.w+.5),Math.max(1.9,D.h*U+1));return go(new T.Vector3(.5,mid+.5,z),new T.Vector3(0,mid-.1,0),cut)}
    let{x,y}=q.v,h=2.2,w=2.4;if(l){const v=at(...otherSide(l,d,p)).v,big=Math.abs(y-v.y)>1.3;h=Math.abs(y-v.y)+1.7;w=Math.abs(x-v.x)+(big?3.6:1.9);y=(y+v.y)/2;x=(x+v.x)/2;if(big)x=x*.5+(q.v.x+v.x>0?.8:-.8)}
    const z=fit(w,h)+.5;go(new T.Vector3(x+z*.16,y+z*.12,z),new T.Vector3(x,y-.12,0),cut)}
  function size(){const w=stage.clientWidth,h=stage.clientHeight;if(!w||!h)return;R.setSize(w,h);cam.aspect=w/h;cam.updateProjectionMatrix();view.dev?focus(view.dev,view.port,true):home(true)}
  ctl.addEventListener('change',()=>{dirty=true});ctl.addEventListener('start',()=>{fly=null});
  function frame(now){
    if(fly){fly.t=fly.t===1?1:Math.min(1,Math.max(0,now-fly.s)/520);const e=1-(1-fly.t)**3;cam.position.lerpVectors(fly.a,fly.b,e);ctl.target.lerpVectors(fly.c,fly.d,e);if(fly.t===1)fly=null;dirty=true}
    ctl.update();
    if(beads.children.length&&!calm){for(const b of beads.children)b.userData.c.getPointAt((now/2600+b.userData.o)%1,b.position);dirty=true}
    if(dirty){dirty=false;R.render(scene,cam)}requestAnimationFrame(frame)}

  /* What is under the pointer. Ports count only when they are large enough on screen to choose. */
  const ray=new T.Raycaster,v2=new T.Vector2,tmp=new T.Vector3;
  function pick(e){const b=cv.getBoundingClientRect(),x=e.clientX-b.left,y=e.clientY-b.top,s=v=>{tmp.copy(v).project(cam);return[(tmp.x+1)/2*b.width,(1-tmp.y)/2*b.height]};
    const t=ctl.target,o=s(new T.Vector3(t.x,t.y,0)),o2=s(new T.Vector3(t.x+.144,t.y,0)),pitch=Math.hypot(o[0]-o2[0],o[1]-o2[1]);
    v2.set(x/b.width*2-1,1-y/b.height*2);ray.setFromCamera(v2,cam);
    if(pitch>9){let best=null,bd=Math.max(9,pitch*.62);for(const p of ports){const q=s(p.v),k=Math.hypot(q[0]-x,q[1]-y);if(k<bd){bd=k;best=p}}if(best)return{d:best.d,p:best.p};
      const c=ray.intersectObjects(cables)[0];if(c){const u=c.object.userData;return u.link?{d:u.link.a[0],p:u.link.a[1]}:{d:u.end.dev,p:u.end.port}}}
    const f=ray.intersectObjects([...faces.values()])[0];return f?{d:f.object.userData.dev,p:null}:null}
  let down=null;
  cv.addEventListener('pointerdown',e=>{down=[e.clientX,e.clientY];on.hover(null)});
  cv.addEventListener('pointerup',e=>{const d=down;down=null;if(d&&Math.hypot(e.clientX-d[0],e.clientY-d[1])<=6){const h=pick(e);if(h)on.pick(h.d,h.p)}});
  cv.addEventListener('pointermove',e=>{if(e.pointerType==='mouse'&&!e.buttons){const h=pick(e);cv.style.cursor=h?'pointer':'grab';on.hover(h,e)}});
  cv.addEventListener('pointerleave',()=>on.hover(null));
  let started=false;
  const start=()=>{if(started)return size();started=true;size();const ro=new ResizeObserver(size);ro.observe(stage);requestAnimationFrame(frame)};
  const screen=(d,p)=>{const b=cv.getBoundingClientRect(),v=at(d,p).v.clone().project(cam);return[b.left+(v.x+1)/2*b.width,b.top+(1-v.y)/2*b.height]};
  return{load,show,home,focus,start,screen}}
